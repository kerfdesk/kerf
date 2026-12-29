// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A mock Hyperliquid exchange for integration tests of the desk, served on 127.0.0.1 over real
//! sockets: `POST /info`, `POST /exchange` and the `/ws` socket, answered in the exchange's JSON
//! shapes.
//!
//! Behind them, a matching engine: a book per market with price-time priority on the market's
//! price grid and lot; post-only, IOC and GTC orders, reduce-only, cancels by order id and by
//! client id, `batchModify` (the replacement gets a new order id and no builder fee) and
//! `scheduleCancel`; fills with the account's fees (a spot buy pays in the token bought, a spot sell
//! and every perp fill in USDC, the builder fee on top of all but a spot buy), perp positions, spot
//! balances and holds, and the realized PnL of every fill. Every answer and every push arrives a few
//! milliseconds late, as over a network. Signatures are not checked: every action is the account's.
//!
//! The rest of the market stands still, except on the carry's spot pair: there a resting order of
//! the account is joined from behind, stepped in front of once per side (so the desk re-prices once
//! each way), then hit by a taker in pieces.
//!
//! Beside the validator perps there is one HIP-3 dex (`xyz`, a growth-mode market and a standard
//! one). Market trigger orders (exchange stops, which are reduce-only, and stop-entries) rest until
//! the mark crosses their trigger, then execute as a market order bounded by their limit; a
//! position that closes takes its reduce-only orders with it.
//!
//! Contexts: the documented stream `pac` (every perp dex in one frame: a snapshot, then every five
//! seconds what changed, as raw-DEFLATE + base64, without `premium` and `impactPxs`) and, as the
//! exchange still serves it though its documentation does not list it, `assetCtxs`
//! ([`MockExchange::silence_asset_ctxs`] stops it answering, as if it were removed).
//!
//! A test drives the rest of the market itself ([`MockExchange::quote`], [`MockExchange::taker`],
//! [`MockExchange::set_book`], [`MockExchange::shock`]) and asks for faults: refusals with the
//! exchange's texts, HTTP 429 / 502 / 503 on `/exchange` (the action applied or not), late answers, duplicated
//! fill pushes, lost order updates, a fill racing a `batchModify`, an account snapshot that lags,
//! a spent request budget, funding payments.
//!
//! Funding: [`MockExchange::pay_funding`] settles one hour on every open position, as the exchange
//! does: one row per coin, all with the same timestamp, the amount rounded to six decimals. The
//! rows are answered by `userFunding` (both times inclusive, 500 rows an answer, oldest first),
//! pushed on `userFundings` (whose snapshot holds the newest 100) and counted in `cumFunding`
//! (`sinceOpen` starts over when a position opens from flat or flips, `sinceChange` with every
//! change of size). A test can lose the pushes, send them twice, settle in the middle of an
//! unwind, and settle on hundreds of coins at once.

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use hl_core::now_ms;
use hl_core::px::{self, Grid, Round};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::str::FromStr;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// The carry's spot pair (HYPE/USDC, its coin on testnet), its base token and its perp.
pub(crate) const SPOT_COIN: &str = "@1035";
pub(crate) const SPOT_NAME: &str = "HYPE/USDC";
pub(crate) const BASE_TOKEN: &str = "HYPE";
pub(crate) const PERP_COIN: &str = "HYPE";
/// The account's fee rates (`userFees`): the base tier.
const PERP_TAKER: &str = "0.00045";
const PERP_MAKER: &str = "0.00015";
const SPOT_TAKER: &str = "0.0007";
const SPOT_MAKER: &str = "0.0004";
/// The perps' hourly funding.
pub(crate) const FUNDING: &str = "0.0000125";
/// What the account approved for the desk's builder (`maxBuilderFee`), tenths of a basis point.
const APPROVED_BUILDER_TENTHS: u64 = 5;
const USDC_TOKEN: u64 = 0;
/// Every other trader, in trade prints.
const MARKET_ADDRESS: &str = "0x0000000000000000000000000000000000000001";
/// One-way network delay of an answer or a push, in milliseconds (uniform in the range).
const LATENCY_MS: (u64, u64) = (3, 18);
/// The market whose `bbo` the desk follows as the beacon of its trading socket.
const BEACON_COIN: &str = crate::core::BEACON_COIN;

/// Whether `sub` is the beacon stream.
fn is_beacon(sub: &Sub) -> bool {
    matches!(sub, Sub::Bbo(coin) if coin == BEACON_COIN)
}
/// The scripted market of the carry's spot pair, from the moment an order of the account rests:
/// someone joins behind it, someone steps in front of it (once per side), and once the account
/// has moved up to the new best price, a taker hits its order in pieces - each a share of the first
/// order on that side, the last one whatever is left.
const JOIN_AFTER_MS: u64 = 40;
const STEP_IN_FRONT_AFTER_MS: u64 = 250;
/// Pieces wait this long for the account to follow the order that stepped in front (it follows in
/// a few tens of milliseconds; a loaded machine must not make the taker hit the order it leaves).
const FOLLOW_WAIT_MS: u64 = 5_000;
const REST_BEFORE_PIECE_MS: u64 = 300;
const PIECE_EVERY_MS: u64 = 350;
const PIECES: [&str; 2] = ["0.4", "0.35"];
const TICK_MS: u64 = 25;
/// Prints kept per market for a new `trades` subscriber.
const RECENT_PRINTS: usize = 20;
/// The most rows one `userFunding` answer holds, and the rows of a `userFundings` snapshot.
const FUNDING_PAGE: usize = 500;
const FUNDING_SNAPSHOT: usize = 100;
/// The fills the stream lists when it is subscribed.
const FILLS_SNAPSHOT: usize = 30;
/// The HIP-3 dex: its name, its place in `perpDexs` (asset ids start at 100,000 + 10,000 per
/// place), its growth-mode market and its standard one.
pub(crate) const HIP3_DEX: &str = "xyz";
pub(crate) const HIP3_DEX_INDEX: u32 = 1;
pub(crate) const HIP3_GROWTH_COIN: &str = "xyz:GROW";
pub(crate) const HIP3_STANDARD_COIN: &str = "xyz:STD";
/// Further HIP-3 dexes the mock lists when a test asks for them ([`MockExchange::list_more_dexes`]):
/// each has one market that nobody trades. With all nine, the desk sees eleven dexes, as on mainnet.
pub(crate) const MORE_DEXES: [&str; 9] = [
    "dexa", "dexb", "dexc", "dexd", "dexe", "dexf", "dexg", "dexh", "dexi",
];
/// The request budget of the account (`userRateLimit`).
const RATE_CAP: u64 = 10_000;

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).expect("a decimal literal")
}

fn num(value: &Value) -> Option<Decimal> {
    value.as_str().and_then(|s| Decimal::from_str(s).ok())
}

fn text(value: Decimal) -> String {
    px::wire(value)
}

fn ok(kind: &str, statuses: Vec<Value>) -> Value {
    json!({ "status": "ok", "response": { "type": kind, "data": { "statuses": statuses } } })
}

fn ok_default() -> Value {
    json!({ "status": "ok", "response": { "type": "default" } })
}

fn refused(message: impl Into<String>) -> Value {
    json!({ "status": "err", "response": message.into() })
}

fn error(message: impl Into<String>) -> Value {
    json!({ "error": message.into() })
}

/// How many actions of the address-based rate limit one action counts as: every order or cancel of
/// a batch is one.
fn action_weight(action: &Value) -> u64 {
    ["orders", "cancels", "modifies"]
        .iter()
        .find_map(|key| action[*key].as_array().map(|list| list.len() as u64))
        .unwrap_or(1)
        .max(1)
}

fn hash(tid: u64) -> String {
    format!("0x{tid:064x}")
}

fn splitmix(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

#[derive(Debug, Clone)]
struct Def {
    coin: String,
    asset: u32,
    /// position in the perp universe or the spot universe
    index: u32,
    sz_decimals: u32,
    /// spot pairs: the base token's index and name
    base: Option<(u64, &'static str)>,
    /// perps: the dex that lists it (empty: the validators')
    dex: &'static str,
    /// HIP-3: the deployer turned growth mode on
    growth: bool,
    max_leverage: u32,
    funding: Decimal,
    oracle: Decimal,
    prev_day_px: Decimal,
    day_ntl_vlm: Decimal,
}

impl Def {
    fn spot(&self) -> bool {
        self.base.is_some()
    }

    fn grid(&self) -> Grid {
        if self.spot() {
            Grid::spot(self.sz_decimals)
        } else {
            Grid::perp(self.sz_decimals)
        }
    }
}

#[derive(Debug, Clone)]
struct Order {
    oid: u64,
    /// the account under test; everything else is the rest of the market
    ours: bool,
    cloid: Option<String>,
    is_buy: bool,
    px: Decimal,
    /// what is left
    sz: Decimal,
    orig_sz: Decimal,
    reduce_only: bool,
    tif: String,
    timestamp: u64,
    /// builder fee of the action that placed it, tenths of a bp (`batchModify` carries none)
    builder_tenths: u64,
    /// another trader with an address of its own (`None`: the rest of the market, one address)
    owner: Option<String>,
}

/// A trigger order of the account, resting until the mark crosses `trigger_px`; `order.px` is the
/// limit its market order is bounded by.
#[derive(Debug, Clone)]
struct Trigger {
    m: usize,
    order: Order,
    trigger_px: Decimal,
    take_profit: bool,
}

impl Trigger {
    /// A stop-loss sell and a take-profit buy fire at or below their trigger, the other two at
    /// or above.
    fn fires_at(&self, mark: Decimal) -> bool {
        if self.order.is_buy == self.take_profit {
            mark <= self.trigger_px
        } else {
            mark >= self.trigger_px
        }
    }
}

/// An order of the account as the exchange holds it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MockOrder {
    pub coin: String,
    pub oid: u64,
    pub is_buy: bool,
    pub px: Decimal,
    pub sz: Decimal,
    pub reduce_only: bool,
    pub builder_tenths: u64,
    /// trigger orders only
    pub trigger_px: Option<Decimal>,
}

/// One `/exchange` request as it arrived, and the HTTP status it was answered with.
#[derive(Debug, Clone)]
pub(crate) struct MockRequest {
    pub time: u64,
    pub action: Value,
    pub status: u16,
    /// the `expiresAfter` the request carried next to its nonce (v1.2.3)
    pub expires_after: Option<u64>,
    /// (best bid, best ask) of the market of the action's first order, as the request found it
    pub touch: (Option<Decimal>, Option<Decimal>),
    /// what the matching engine answered (null for a request the gateway turned away)
    pub answer: Value,
}

impl MockRequest {
    pub(crate) fn kind(&self) -> &str {
        self.action["type"].as_str().unwrap_or_default()
    }
}

/// One `/info` request as it arrived: what was asked, and how many rows the answer had (when it
/// was a list - what Hyperliquid charges some reads by).
#[derive(Debug, Clone)]
pub(crate) struct MockInfo {
    pub request: Value,
    pub rows: Option<usize>,
}

impl MockInfo {
    pub(crate) fn kind(&self) -> &str {
        self.request["type"].as_str().unwrap_or_default()
    }
}

/// Faults a test asked for.
#[derive(Default)]
struct Chaos {
    /// Refusals handed to the next matching orders, oldest first.
    refusals: Vec<Refusal>,
    /// Whole payloads refused at pre-validation: the next `order` or cancel requests of more than
    /// one element are answered with ONE error, whatever their length, and nothing is done.
    batch_refusals: VecDeque<String>,
    /// HTTP statuses answered to the next `/exchange` requests: (status, whether the action is
    /// applied before its answer is lost).
    exchange_http: VecDeque<(u16, bool)>,
    /// `batchModify` keeps the builder fee of the order it replaces.
    modify_keeps_builder: bool,
    /// Every `userFills` push goes out twice.
    duplicate_fills: bool,
    /// `orderUpdates` pushes are lost.
    drop_order_updates: bool,
    /// `userFills` pushes are lost.
    drop_fills: bool,
    /// `orderUpdates` pushes come this many ms late: none is lost, and their order is kept.
    late_order_updates_ms: u64,
    /// Answers of `/exchange` wait this long more: the streams outrun them.
    answer_delay_ms: u64,
    /// Answers of `candleSnapshot` wait this long more, and how many are waiting now.
    candle_delay_ms: u64,
    candles_waiting: usize,
    /// The exchange's price corridor: an order priced further than this from the ORACLE (a
    /// fraction of it) is refused - with the exchange's numbered sentence, or with its "too far
    /// from oracle" that names no number.
    price_band: Option<(Decimal, bool)>,
    /// The account revoked the builder's approval: every order with a builder code is refused.
    builder_revoked: bool,
    /// The exchange does not know the agent that signs (expired, replaced).
    agent_gone: bool,
    /// Requests of `/exchange` take this long to arrive: an action with an `expiresAfter` that
    /// is shorter is refused for it.
    arrival_delay_ms: u64,
    /// The exchange's clock is this many ms ahead of this machine's (negative: behind).
    clock_offset_ms: i64,
    /// Actions refused because they arrived after their `expiresAfter`, and what each cost of
    /// the address-based rate limit (five times the usual, as Hyperliquid's documentation says; the
    /// mock counts it per order of a batch, which the documentation does not say).
    expired_refusals: u64,
    expired_weight: u64,
    /// Every `/exchange` request received while `agent_gone`.
    agent_gone_hits: u64,
    /// A taker fills this much of the order the next `batchModify` on the market replaces, after
    /// the request was sized and before it is applied; with the flag, another takes the whole
    /// replacement as soon as it rests.
    modify_race: Option<(usize, Decimal, bool)>,
    /// `clearinghouseState` keeps answering what it answered at the freeze, until this time.
    frozen_account: Option<(u64, HashMap<String, Value>)>,
    /// `userRateLimit` reports this many requests used.
    rate_used: Option<u64>,
    /// `userFundings` pushes are lost / go out twice.
    lose_funding_pushes: bool,
    duplicate_funding_pushes: bool,
    /// Funding is settled right after this many more perp fills of the account.
    funding_after_perp_fills: Option<usize>,
    /// HTTP statuses answered to the next `/info` requests of these types (`""`: any type), for
    /// this user only when one is named.
    info_http: VecDeque<(String, Option<String>, u16)>,
    /// Dexes whose `/info` requests (those that name a `dex`) are answered with 502 until healed.
    dead_dexes: HashSet<String>,
    /// Dexes whose `frontendOpenOrders` is taken and stays open, with no answer, until released.
    mute_dexes: HashSet<String>,
    /// Dexes whose `metaAndAssetCtxs` is held until released: the read stays open, nothing is sent.
    meta_held: HashSet<String>,
    /// `metaAndAssetCtxs` reads of a dex that are answered with 502, as many as are left.
    meta_refusals: HashMap<String, usize>,
    /// `metaAndAssetCtxs` reads of HIP-3 dexes open now, and the most there were at once.
    meta_open: usize,
    meta_peak: usize,
}

struct Refusal {
    m: usize,
    /// `Alo`, `Ioc`, `Gtc` or `Trigger`; `None`: any order of the market
    tif: Option<&'static str>,
    text: String,
    left: usize,
}

/// (price, size, orders)
type Level = (Decimal, Decimal, u32);

struct Market {
    def: Def,
    /// price-time priority: best price first, oldest first within a price
    bids: Vec<Order>,
    asks: Vec<Order>,
    /// the book as last pushed (20 levels a side): what `l2` subscribers hold, the base of diffs
    sent: (Vec<Level>, Vec<Level>),
    sent_time: u64,
    prints: VecDeque<Value>,
}

impl Market {
    fn side(&self, bids: bool) -> &Vec<Order> {
        if bids {
            &self.bids
        } else {
            &self.asks
        }
    }

    fn side_mut(&mut self, bids: bool) -> &mut Vec<Order> {
        if bids {
            &mut self.bids
        } else {
            &mut self.asks
        }
    }

    fn rest(&mut self, order: Order) {
        let is_buy = order.is_buy;
        let side = self.side_mut(is_buy);
        let at = side
            .iter()
            .position(|o| {
                if is_buy {
                    o.px < order.px
                } else {
                    o.px > order.px
                }
            })
            .unwrap_or(side.len());
        side.insert(at, order);
    }

    fn levels(&self, bids: bool) -> Vec<Level> {
        let mut out: Vec<Level> = Vec::new();
        for order in self.side(bids) {
            if let Some(level) = out.last_mut().filter(|level| level.0 == order.px) {
                level.1 += order.sz;
                level.2 += 1;
            } else if out.len() == 20 {
                break;
            } else {
                out.push((order.px, order.sz, 1));
            }
        }
        out
    }

    fn best(&self, bids: bool) -> Option<Decimal> {
        self.side(bids).first().map(|o| o.px)
    }

    fn mid(&self) -> Option<Decimal> {
        Some((self.best(true)? + self.best(false)?) / Decimal::TWO)
    }

    fn mark(&self) -> Decimal {
        self.mid().unwrap_or(self.def.oracle)
    }

    /// Where an order of the account rests: (bid side, index).
    fn find_ours(&self, matches: impl Fn(&Order) -> bool) -> Option<(bool, usize)> {
        [true, false].into_iter().find_map(|bids| {
            self.side(bids)
                .iter()
                .position(|o| o.ours && matches(o))
                .map(|i| (bids, i))
        })
    }
}

#[derive(Debug, Clone, Default)]
struct Position {
    szi: Decimal,
    entry_px: Decimal,
    /// funding paid (negative: received) since the position opened and since its size changed
    funding_since_open: Decimal,
    funding_since_change: Decimal,
}

#[derive(Debug, Clone, Default)]
struct Balance {
    total: Decimal,
    /// what the balance cost, USDC
    entry_ntl: Decimal,
}

/// One fill of the account, as the exchange reported it.
#[derive(Debug, Clone)]
pub(crate) struct MockFill {
    pub coin: String,
    pub tid: u64,
    pub oid: u64,
    pub time: u64,
    pub is_buy: bool,
    pub px: Decimal,
    pub sz: Decimal,
    /// took liquidity
    pub crossed: bool,
    /// in `fee_token`, the builder fee included
    pub fee: Decimal,
    pub fee_token: String,
    pub builder_fee: Option<Decimal>,
    pub closed_pnl: Decimal,
}

impl MockFill {
    /// The fee in dollars: a spot buy's fee is an amount of the token bought, worth `fee * px`.
    pub(crate) fn fee_usd(&self) -> Decimal {
        if self.fee_token == "USDC" {
            self.fee
        } else {
            self.fee * self.px
        }
    }
}

/// A sub-account of a master: what `subAccounts` lists, and what its own `clearinghouseState` and
/// `spotClearinghouseState` answer.
#[derive(Debug, Clone)]
pub(crate) struct MockSub {
    pub address: String,
    pub name: String,
    /// the perps account value and the USDC in spot, as the wire has them
    pub perps: String,
    pub spot: String,
    /// the `subAccounts` answer carries the two states (the real one does); false: it lists the
    /// sub-account bare, and its balances have to be read one by one
    pub embedded: bool,
}

impl MockSub {
    fn clearing(&self) -> Value {
        let summary = json!({ "accountValue": self.perps, "totalNtlPos": "0.0", "totalRawUsd": "0.0", "totalMarginUsed": "0.0" });
        json!({ "marginSummary": summary, "crossMarginSummary": summary, "withdrawable": self.perps, "assetPositions": [] })
    }

    fn spot_state(&self) -> Value {
        json!({ "balances": [{ "coin": "USDC", "token": 0, "total": self.spot, "hold": "0.0", "entryNtl": "0.0" }] })
    }
}

/// What the desk asked for and subscribed to during a run.
#[derive(Debug, Clone, Default)]
pub(crate) struct Coverage {
    pub info: BTreeMap<String, u64>,
    /// `/info` requests by the user they asked about
    pub info_users: BTreeMap<String, u64>,
    pub subscriptions: BTreeMap<String, u64>,
    pub actions: BTreeMap<String, u64>,
    /// requests, subscriptions, order types and actions the mock does not know
    pub unknown: Vec<String>,
}

/// What the mock does with a subscription to `assetCtxs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssetCtxsMode {
    /// a snapshot at once and a frame every five seconds, with `premium` and `impactPxs`
    Serve,
    /// the subscription is acknowledged and nothing else is ever sent
    Silent,
    /// the subscription is refused with an `error` frame, as an unknown one is
    Refuse,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Sub {
    L2(String),
    Bbo(String),
    L2Book(String),
    Ctx(String),
    DexCtxs(String),
    /// the documented stream of every perp dex's contexts
    Pac,
    Fast,
    AllMids,
    Trades(String),
    OrderUpdates,
    UserFills,
    UserFundings,
    /// another account's `userFills` (lowercase address): what Top traders streams
    Watch(String),
    /// a feed that never speaks here (another account's other streams, candles)
    Quiet(String),
}

struct Conn {
    id: u64,
    /// frames with the time they are due on the wire
    tx: mpsc::UnboundedSender<(u64, String)>,
    subs: HashSet<Sub>,
    /// Open and silent: the socket stays connected and nothing more is written to it - no data,
    /// no answer to a subscription, no pong. What the client writes is still read.
    silent: bool,
}

/// The scripted taker of one side of the carry's spot pair.
#[derive(Debug, Default)]
struct Script {
    /// piece sizes, from the account's first resting order on that side
    plan: Vec<Decimal>,
    done: usize,
    stepped_ms: Option<u64>,
    last_ms: u64,
}

/// What one request changed, pushed in this order once it is done: the account's fills, its
/// order updates, trade prints, books.
#[derive(Default)]
struct Outbox {
    /// fills of other traders that an account of their own makes (their address, the wire row)
    watched: Vec<(String, Value)>,
    fills: Vec<Value>,
    updates: Vec<Value>,
    trades: Vec<(usize, Value)>,
    books: Vec<usize>,
}

struct Exchange {
    user: String,
    agent: String,
    markets: Vec<Market>,
    by_coin: HashMap<String, usize>,
    by_asset: HashMap<u32, usize>,
    tokens: Vec<(u64, &'static str, u32, u32, Option<&'static str>)>,
    perp_usdc: Decimal,
    positions: BTreeMap<String, Position>,
    leverage: HashMap<String, (u32, bool)>,
    spot: BTreeMap<u64, Balance>,
    fills: Vec<MockFill>,
    fills_wire: Vec<Value>,
    /// every order of the account and its last status (`orderStatus`)
    history: HashMap<u64, (usize, Order, String, u64)>,
    next_oid: u64,
    next_tid: u64,
    rng: u64,
    clock: u64,
    conns: Vec<Conn>,
    next_conn: u64,
    /// A quiet market: no data frame is written to any socket (books, prints, contexts, order
    /// events), while the protocol's own answers - `pong`, subscription responses - still are.
    quiet: bool,
    /// The fan-out stalled: no stream writes anything, the beacon (BTC's `bbo`) included;
    /// `pong` still answers.
    stalled: bool,
    /// `orderUpdates` frames on their way for longer than the rest, with the time each is due
    late_updates: VecDeque<(u64, Value)>,
    nonces: HashSet<u64>,
    dms: Option<u64>,
    /// every `scheduleCancel` accepted (`None` disarms), and how often the switch fired
    dms_log: Vec<Option<u64>>,
    dms_fired: u32,
    coverage: Coverage,
    /// [the account's buys, its sells] on the carry's spot pair
    scripts: [Script; 2],
    seen: HashMap<u64, u64>,
    joined: HashSet<u64>,
    last_ctx_ms: u64,
    last_dex_ms: u64,
    /// the `pac` stream: when it last went out, how often it does, and what every subscriber holds
    /// after the last frame (the baseline of the next diff)
    last_pac_ms: u64,
    pac_every_ms: u64,
    pac_sent: Vec<(String, Vec<Value>)>,
    /// how the exchange treats `assetCtxs` (the stream its documentation does not list)
    asset_ctxs: AssetCtxsMode,
    /// subscriptions to it refused with an error frame
    asset_ctxs_refused: u64,
    triggers: Vec<Trigger>,
    /// funding the account paid per perp since the start, USDC (negative: received)
    funding_paid: BTreeMap<String, Decimal>,
    /// every funding payment, oldest first, as a row of the `userFundings` stream
    funding_rows: Vec<Value>,
    last_funding_ms: u64,
    /// what `candleSnapshot` answers, by coin (wire rows)
    candles: HashMap<String, Vec<Value>>,
    /// markets that trade every second: their candles are those of the range and the interval asked for
    living: std::collections::HashSet<String>,
    requests: Vec<MockRequest>,
    /// every `/info` request, in the order they arrived
    info_log: Vec<MockInfo>,
    chaos: Chaos,
    /// positions of the other traders that have an address of their own: (size, liquidation
    /// price) by coin
    others: HashMap<String, BTreeMap<String, (Decimal, Option<Decimal>)>>,
    /// what `userFillsByTime` answers about another trader (wire rows, oldest first)
    other_fills: HashMap<String, Vec<Value>>,
    /// the stream of other traders' fills (see `mock_exchange_watch.rs`)
    watch: WatchState,
    /// the sub-accounts `subAccounts` lists, by master (lowercase)
    sub_accounts: HashMap<String, Vec<MockSub>>,
    /// the referral program as the account sees it: the code it is bound to, its cumulative
    /// volume, and the daily volumes `userFees` lists (date, userCross, userAdd), oldest first
    referral_code: Option<String>,
    cum_vlm: String,
    daily_vlm: Vec<(String, String, String)>,
    /// how many of [`MORE_DEXES`] `perpDexs` lists after the HIP-3 dex
    more_dexes: usize,
    /// `setReferrer` is refused with this text while it is set
    referrer_refusal: Option<String>,
}

impl Exchange {
    fn new(user: &str, agent: &str) -> Exchange {
        let mut defs = Vec::new();
        for (index, (coin, sz_decimals, max_leverage, oracle)) in [
            ("BTC", 5, 40, "60000"),
            ("ETH", 4, 25, "2000"),
            ("HYPE", 2, 10, "40.02"),
        ]
        .into_iter()
        .enumerate()
        {
            defs.push(Def {
                coin: coin.to_string(),
                asset: index as u32,
                index: index as u32,
                sz_decimals,
                base: None,
                dex: "",
                growth: false,
                max_leverage,
                funding: dec(FUNDING),
                oracle: dec(oracle),
                prev_day_px: dec(oracle),
                day_ntl_vlm: dec("50000000"),
            });
        }
        for (index, (coin, sz_decimals, growth, oracle)) in [
            (HIP3_GROWTH_COIN, 3, true, "250"),
            (HIP3_STANDARD_COIN, 2, false, "100"),
        ]
        .into_iter()
        .enumerate()
        {
            defs.push(Def {
                coin: coin.to_string(),
                asset: hl_core::hip3::asset_id(HIP3_DEX_INDEX, index as u32),
                index: index as u32,
                sz_decimals,
                base: None,
                dex: HIP3_DEX,
                growth,
                max_leverage: 10,
                funding: dec(FUNDING),
                oracle: dec(oracle),
                prev_day_px: dec(oracle),
                day_ntl_vlm: dec("5000000"),
            });
        }
        for (coin, index, sz_decimals, base, mark, volume) in [
            ("PURR/USDC", 0, 0, (1, "PURR"), "0.07", "250000"),
            (SPOT_COIN, 1035, 2, (150, BASE_TOKEN), "40", "1000000"),
        ] {
            defs.push(Def {
                coin: coin.to_string(),
                asset: 10_000 + index,
                index,
                sz_decimals,
                base: Some(base),
                dex: "",
                growth: false,
                max_leverage: 1,
                funding: Decimal::ZERO,
                oracle: dec(mark),
                prev_day_px: dec(mark),
                day_ntl_vlm: dec(volume),
            });
        }
        let markets: Vec<Market> = defs
            .into_iter()
            .map(|def| Market {
                def,
                bids: Vec::new(),
                asks: Vec::new(),
                sent: (Vec::new(), Vec::new()),
                sent_time: 0,
                prints: VecDeque::new(),
            })
            .collect();
        let mut exchange = Exchange {
            user: user.to_ascii_lowercase(),
            agent: agent.to_ascii_lowercase(),
            by_coin: markets
                .iter()
                .enumerate()
                .map(|(i, m)| (m.def.coin.clone(), i))
                .collect(),
            by_asset: markets
                .iter()
                .enumerate()
                .map(|(i, m)| (m.def.asset, i))
                .collect(),
            markets,
            // (index, name, szDecimals, weiDecimals, full name)
            tokens: vec![
                (USDC_TOKEN, "USDC", 8, 8, None),
                (1, "PURR", 0, 5, None),
                (150, BASE_TOKEN, 2, 8, Some("Hyperliquid")),
            ],
            perp_usdc: dec("1000"),
            positions: BTreeMap::new(),
            leverage: HashMap::new(),
            spot: BTreeMap::from([(
                USDC_TOKEN,
                Balance {
                    total: dec("1000"),
                    entry_ntl: Decimal::ZERO,
                },
            )]),
            fills: Vec::new(),
            fills_wire: Vec::new(),
            history: HashMap::new(),
            next_oid: 9_000_000,
            next_tid: 700_000_000,
            rng: 0x6b65_7266_6d6f_636b,
            clock: 0,
            conns: Vec::new(),
            next_conn: 1,
            quiet: false,
            stalled: false,
            late_updates: VecDeque::new(),
            nonces: HashSet::new(),
            dms: None,
            dms_log: Vec::new(),
            dms_fired: 0,
            coverage: Coverage::default(),
            scripts: [Script::default(), Script::default()],
            seen: HashMap::new(),
            joined: HashSet::new(),
            last_ctx_ms: 0,
            last_dex_ms: 0,
            last_pac_ms: 0,
            pac_every_ms: 5_000,
            pac_sent: Vec::new(),
            asset_ctxs: AssetCtxsMode::Serve,
            asset_ctxs_refused: 0,
            triggers: Vec::new(),
            funding_paid: BTreeMap::new(),
            funding_rows: Vec::new(),
            last_funding_ms: 0,
            candles: HashMap::new(),
            living: Default::default(),
            requests: Vec::new(),
            info_log: Vec::new(),
            chaos: Chaos::default(),
            others: HashMap::new(),
            other_fills: HashMap::new(),
            watch: WatchState::default(),
            sub_accounts: HashMap::new(),
            referral_code: None,
            cum_vlm: "0.0".to_string(),
            daily_vlm: Vec::new(),
            more_dexes: 0,
            referrer_refusal: None,
        };
        let ladder = |best: &[(&str, &str)]| {
            best.iter()
                .map(|(px, sz)| (dec(px), dec(sz)))
                .collect::<Vec<_>>()
        };
        exchange.seed(
            HIP3_GROWTH_COIN,
            ladder(&[("249.95", "1"), ("249.9", "2"), ("249.85", "4")]),
            ladder(&[("250.05", "1"), ("250.1", "2"), ("250.15", "4")]),
        );
        exchange.seed(
            HIP3_STANDARD_COIN,
            ladder(&[("99.98", "2"), ("99.96", "4"), ("99.94", "8")]),
            ladder(&[("100.02", "2"), ("100.04", "4"), ("100.06", "8")]),
        );
        exchange.seed(
            "BTC",
            ladder(&[("59999", "0.5"), ("59998", "1"), ("59997", "2")]),
            ladder(&[("60001", "0.5"), ("60002", "1"), ("60003", "2")]),
        );
        exchange.seed(
            "ETH",
            ladder(&[("1999.9", "2"), ("1999.8", "4")]),
            ladder(&[("2000.1", "2"), ("2000.2", "4")]),
        );
        exchange.seed(
            PERP_COIN,
            ladder(&[
                ("40.010", "0.6"),
                ("40.005", "2"),
                ("40.000", "3"),
                ("39.995", "4"),
                ("39.990", "5"),
            ]),
            ladder(&[
                ("40.030", "0.6"),
                ("40.035", "2"),
                ("40.040", "3"),
                ("40.045", "4"),
                ("40.050", "5"),
            ]),
        );
        exchange.seed(
            "PURR/USDC",
            ladder(&[("0.0699", "50000"), ("0.0698", "80000")]),
            ladder(&[("0.0701", "50000"), ("0.0702", "80000")]),
        );
        exchange.seed(
            SPOT_COIN,
            ladder(&[
                ("39.990", "1"),
                ("39.980", "2"),
                ("39.970", "3"),
                ("39.960", "4"),
                ("39.950", "5"),
            ]),
            ladder(&[
                ("40.010", "1"),
                ("40.020", "2"),
                ("40.030", "3"),
                ("40.040", "4"),
                ("40.050", "5"),
            ]),
        );
        let now = now_ms();
        for market in &mut exchange.markets {
            market.sent = (market.levels(true), market.levels(false));
            market.sent_time = now;
        }
        exchange
    }

    fn seed(&mut self, coin: &str, bids: Vec<(Decimal, Decimal)>, asks: Vec<(Decimal, Decimal)>) {
        let m = self.by_coin[coin];
        for (is_buy, levels) in [(true, bids), (false, asks)] {
            for (px, sz) in levels {
                let order = self.market_order(is_buy, px, sz);
                self.markets[m].rest(order);
            }
        }
    }

    /// An order of the rest of the market.
    fn market_order(&mut self, is_buy: bool, px: Decimal, sz: Decimal) -> Order {
        let oid = self.oid();
        Order {
            oid,
            ours: false,
            cloid: None,
            is_buy,
            px,
            sz,
            orig_sz: sz,
            reduce_only: false,
            tif: "Gtc".into(),
            timestamp: now_ms(),
            builder_tenths: 0,
            owner: None,
        }
    }

    fn oid(&mut self) -> u64 {
        self.next_oid += 1;
        self.next_oid
    }

    fn latency(&mut self) -> u64 {
        LATENCY_MS.0 + splitmix(&mut self.rng) % (LATENCY_MS.1 - LATENCY_MS.0 + 1)
    }

    /// The exchange's clock: never steps back.
    fn now(&mut self) -> u64 {
        let shifted = (now_ms() as i64 + self.chaos.clock_offset_ms).max(0) as u64;
        self.clock = self.clock.max(shifted);
        self.clock
    }

    fn info(&mut self, request: &Value) -> Result<Value, String> {
        let kind = request["type"].as_str().unwrap_or_default().to_string();
        *self.coverage.info.entry(kind.clone()).or_default() += 1;
        let user = request["user"]
            .as_str()
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        if !user.is_empty() {
            *self.coverage.info_users.entry(user.clone()).or_default() += 1;
        }
        let ours = user == self.user;
        let now = self.now();
        Ok(match kind.as_str() {
            "exchangeStatus" => json!({ "time": now, "specialStatuses": null }),
            "userFees" => json!({
                "userCrossRate": PERP_TAKER, "userAddRate": PERP_MAKER,
                "userSpotCrossRate": SPOT_TAKER, "userSpotAddRate": SPOT_MAKER,
                "activeReferralDiscount": "0.0",
                "dailyUserVlm": self.daily_vlm.iter().map(|(date, cross, add)| json!({
                    "date": date, "userCross": cross, "userAdd": add, "exchange": "0.0",
                })).collect::<Vec<_>>(),
            }),
            "referral" if ours => json!({
                "referredBy": self.referral_code.as_ref().map(|code| json!({
                    "referrer": "0x00000000000000000000000000000000000ca11e", "code": code,
                })),
                "cumVlm": self.cum_vlm,
                "unclaimedRewards": "0.0", "claimedRewards": "0.0", "builderRewards": "0.0",
                "referrerState": { "stage": "needToCreateCode", "data": { "required": "1000.0" } },
                "rewardHistory": [],
            }),
            "perpDexs" => {
                let mut dexes = vec![
                    Value::Null,
                    json!({ "name": HIP3_DEX, "fullName": "XYZ", "deployer": MARKET_ADDRESS, "assetToStreamingOiCap": [] }),
                ];
                dexes.extend(MORE_DEXES[..self.more_dexes].iter().map(|name| {
                    json!({ "name": name, "fullName": name.to_uppercase(), "deployer": MARKET_ADDRESS, "assetToStreamingOiCap": [] })
                }));
                Value::Array(dexes)
            }
            "meta" => self.perp_meta(self.known_dex(request)?),
            "metaAndAssetCtxs" => {
                let dex = self.known_dex(request)?;
                let mut ctxs: Vec<Value> = self
                    .perps(dex)
                    .into_iter()
                    .map(|m| self.perp_ctx(m))
                    .collect();
                if self.is_more_dex(dex) {
                    ctxs.push(json!({
                        "funding": "0.0000125", "openInterest": "1000.0", "prevDayPx": "10.0", "dayNtlVlm": "1000.0",
                        "premium": "0.0", "oraclePx": "10.0", "markPx": "10.0", "midPx": "10.0",
                        "impactPxs": ["9.99", "10.01"], "dayBaseVlm": "100.0",
                    }));
                }
                json!([self.perp_meta(dex), ctxs])
            }
            "spotMeta" => self.spot_meta(),
            "spotMetaAndAssetCtxs" => {
                let ctxs: Vec<Value> = (0..self.markets.len())
                    .filter(|m| self.markets[*m].def.spot())
                    .map(|m| self.spot_ctx(m))
                    .collect();
                json!([self.spot_meta(), ctxs])
            }
            "allMids" => self.mids(),
            "l2Book" => match request["coin"].as_str().and_then(|c| self.by_coin.get(c)) {
                Some(&m) => self.book_snapshot(m),
                None => Value::Null,
            },
            "subAccounts" => match self.sub_accounts.get(&user) {
                // a master without sub-accounts is answered with null
                None => Value::Null,
                Some(subs) => json!(subs
                    .iter()
                    .map(|sub| json!({
                        "name": sub.name, "subAccountUser": sub.address, "master": user,
                        "clearinghouseState": if sub.embedded { sub.clearing() } else { json!({}) },
                        "spotState": if sub.embedded { sub.spot_state() } else { json!({}) },
                    }))
                    .collect::<Vec<_>>()),
            },
            "userRole" if ours => json!({ "role": "user" }),
            "userRole" if user == self.agent => {
                json!({ "role": "agent", "data": { "user": self.user } })
            }
            "userRole" => json!({ "role": "missing" }),
            "maxBuilderFee" => json!(if ours { APPROVED_BUILDER_TENTHS } else { 0 }),
            "userAbstraction" => json!("disabled"),
            "clearinghouseState" => {
                let dex = self.known_dex(request)?;
                if self
                    .chaos
                    .frozen_account
                    .as_ref()
                    .is_some_and(|(until, _)| now >= *until)
                {
                    self.chaos.frozen_account = None;
                }
                match self
                    .chaos
                    .frozen_account
                    .as_ref()
                    .and_then(|(_, states)| states.get(dex))
                    .filter(|_| ours)
                {
                    Some(state) => state.clone(),
                    None if !ours && self.sub_of(&user).is_some() => {
                        self.sub_of(&user).map_or(Value::Null, MockSub::clearing)
                    }
                    None if !ours && self.others.contains_key(&user) => {
                        self.other_clearinghouse(&user, now, dex)
                    }
                    None => self.clearinghouse(ours, now, dex),
                }
            }
            "spotClearinghouseState" if !ours && self.sub_of(&user).is_some() => {
                self.sub_of(&user).map_or(Value::Null, MockSub::spot_state)
            }
            "spotClearinghouseState" => self.spot_clearinghouse(ours),
            "frontendOpenOrders" | "openOrders" => {
                let dex = self.known_dex(request)?;
                let orders: Vec<Value> = if ours {
                    self.open_orders_wire(dex)
                } else {
                    Vec::new()
                };
                json!(orders)
            }
            "userFills" => json!(if ours {
                self.fills_wire
                    .iter()
                    .rev()
                    .take(2_000)
                    .cloned()
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            }),
            "userFillsByTime" => {
                let from = request["startTime"].as_u64().unwrap_or(0);
                let to = request["endTime"].as_u64().unwrap_or(u64::MAX);
                let fills: Vec<Value> = if ours {
                    self.fills_wire
                        .iter()
                        .filter(|f| f["time"].as_u64().is_some_and(|t| t >= from && t <= to))
                        .take(2_000)
                        .cloned()
                        .collect()
                } else {
                    self.other_fills
                        .get(&user)
                        .into_iter()
                        .flatten()
                        .filter(|f| f["time"].as_u64().is_some_and(|t| t >= from && t <= to))
                        .take(2_000)
                        .cloned()
                        .collect()
                };
                json!(fills)
            }
            "orderStatus" => self.order_status(ours, &request["oid"]),
            "userRateLimit" => {
                let volume: Decimal = self.fills.iter().map(|f| f.px * f.sz).sum();
                let used = self.chaos.rate_used.unwrap_or(self.nonces.len() as u64);
                json!({ "cumVlm": text(volume), "nRequestsUsed": used, "nRequestsCap": RATE_CAP })
            }
            "userFunding" => {
                let from = request["startTime"].as_u64().unwrap_or(0);
                let to = request["endTime"].as_u64().unwrap_or(u64::MAX);
                let rows: Vec<Value> = self
                    .funding_rows
                    .iter()
                    .filter(|_| ours)
                    .filter(|row| row["time"].as_u64().is_some_and(|t| t >= from && t <= to))
                    .take(FUNDING_PAGE)
                    .map(|row| {
                        let mut delta = row.clone();
                        delta["type"] = json!("funding");
                        if let Some(fields) = delta.as_object_mut() {
                            fields.remove("time");
                        }
                        json!({ "time": row["time"], "hash": hash(0), "delta": delta })
                    })
                    .collect();
                json!(rows)
            }
            "fundingHistory" => {
                let coin = request["coin"].as_str().unwrap_or_default();
                let from = request["startTime"].as_u64().unwrap_or(0);
                match self
                    .by_coin
                    .get(coin)
                    .map(|&m| &self.markets[m].def)
                    .filter(|d| !d.spot())
                {
                    Some(def) => {
                        let hour = 3_600_000;
                        let first = from.div_ceil(hour) * hour;
                        let rows: Vec<Value> = (first..now)
                            .step_by(hour as usize)
                            .map(|t| json!({ "coin": coin, "fundingRate": text(def.funding), "premium": "0.0003", "time": t }))
                            .collect();
                        json!(rows)
                    }
                    None => json!([]),
                }
            }
            "activeAssetData" => {
                let coin = request["coin"].as_str().unwrap_or_default().to_string();
                let (value, cross) = self.leverage_of(&coin);
                let mark = self
                    .by_coin
                    .get(&coin)
                    .map(|&m| self.markets[m].mark())
                    .unwrap_or_default();
                json!({ "user": user, "coin": coin, "leverage": { "type": if cross { "cross" } else { "isolated" }, "value": value }, "markPx": text(mark) })
            }
            "candleSnapshot" => {
                let coin = request["req"]["coin"].as_str().unwrap_or_default();
                if self.living.contains(coin) {
                    return Ok(living_candles(&request["req"]));
                }
                json!(self.candles.get(coin).cloned().unwrap_or_default())
            }
            other => {
                self.coverage.unknown.push(format!("info {other}"));
                return Err(format!("Failed to deserialize the JSON body into the target type: unknown variant `{other}`"));
            }
        })
    }

    /// The `dex` of a request, refused unless the exchange has it.
    /// The sub-account at `address` (lowercase), whoever its master is.
    fn sub_of(&self, address: &str) -> Option<&MockSub> {
        self.sub_accounts
            .values()
            .flatten()
            .find(|sub| sub.address == address)
    }

    fn known_dex(&self, request: &Value) -> Result<&'static str, String> {
        match request["dex"].as_str().unwrap_or_default() {
            "" => Ok(""),
            HIP3_DEX => Ok(HIP3_DEX),
            other => MORE_DEXES[..self.more_dexes]
                .iter()
                .find(|name| **name == other)
                .copied()
                .ok_or_else(|| format!("unknown perp dex {other}")),
        }
    }

    fn is_more_dex(&self, dex: &str) -> bool {
        MORE_DEXES[..self.more_dexes].contains(&dex)
    }

    /// The perps of one dex, in the order of its universe.
    fn perps(&self, dex: &str) -> Vec<usize> {
        (0..self.markets.len())
            .filter(|m| !self.markets[*m].def.spot() && self.markets[*m].def.dex == dex)
            .collect()
    }

    fn perp_meta(&self, dex: &str) -> Value {
        if self.is_more_dex(dex) {
            // one market that is listed and never traded
            let asset = json!({ "szDecimals": 2, "name": format!("{dex}:ONE"), "maxLeverage": 5, "marginTableId": 5, "deployerFeeScale": "1.0", "growthMode": "" });
            return json!({ "universe": [asset], "marginTables": [], "collateralToken": 0 });
        }
        let universe: Vec<Value> = self
            .perps(dex)
            .into_iter()
            .map(|m| {
                let def = &self.markets[m].def;
                let mut asset = json!({ "szDecimals": def.sz_decimals, "name": def.coin, "maxLeverage": def.max_leverage, "marginTableId": def.max_leverage });
                if !dex.is_empty() {
                    asset["deployerFeeScale"] = json!("1.0");
                    asset["growthMode"] = json!(if def.growth { "enabled" } else { "" });
                }
                asset
            })
            .collect();
        json!({ "universe": universe, "marginTables": [], "collateralToken": 0 })
    }

    fn spot_meta(&self) -> Value {
        let tokens: Vec<Value> = self
            .tokens
            .iter()
            .map(|(index, name, sz_decimals, wei_decimals, full_name)| {
                json!({ "name": name, "szDecimals": sz_decimals, "weiDecimals": wei_decimals, "index": index, "tokenId": format!("0x{index:032x}"), "isCanonical": *index < 2, "evmContract": null, "fullName": full_name })
            })
            .collect();
        let universe: Vec<Value> = self
            .markets
            .iter()
            .filter_map(|m| m.def.base.map(|(token, _)| json!({ "tokens": [token, USDC_TOKEN], "name": m.def.coin, "index": m.def.index, "isCanonical": m.def.index == 0 })))
            .collect();
        json!({ "universe": universe, "tokens": tokens })
    }

    fn perp_ctx(&self, m: usize) -> Value {
        let market = &self.markets[m];
        let def = &market.def;
        let impact = market
            .best(true)
            .zip(market.best(false))
            .map(|(bid, ask)| json!([text(bid), text(ask)]));
        json!({
            "funding": text(def.funding), "openInterest": "250000.0", "prevDayPx": text(def.prev_day_px), "dayNtlVlm": text(def.day_ntl_vlm),
            "premium": "0.0003", "oraclePx": text(def.oracle), "markPx": text(market.mark()), "midPx": market.mid().map(text),
            "impactPxs": impact, "dayBaseVlm": "1250000.0",
        })
    }

    fn spot_ctx(&self, m: usize) -> Value {
        let market = &self.markets[m];
        let def = &market.def;
        json!({
            "prevDayPx": text(def.prev_day_px), "dayNtlVlm": text(def.day_ntl_vlm), "markPx": text(market.mark()), "midPx": market.mid().map(text),
            "circulatingSupply": "1000000.0", "coin": def.coin, "totalSupply": "1000000.0", "dayBaseVlm": "25000.0",
        })
    }

    fn mids(&self) -> Value {
        let mids: serde_json::Map<String, Value> = self
            .markets
            .iter()
            .filter_map(|m| m.mid().map(|mid| (m.def.coin.clone(), json!(text(mid)))))
            .collect();
        Value::Object(mids)
    }

    fn leverage_of(&self, coin: &str) -> (u32, bool) {
        let max = self
            .by_coin
            .get(coin)
            .map(|&m| self.markets[m].def.max_leverage)
            .unwrap_or(10);
        self.leverage
            .get(coin)
            .copied()
            .unwrap_or((max.min(10), true))
    }

    /// Perps account value (USDC plus unrealized PnL) and the margin the positions use, leaving
    /// out the position of `except`.
    fn margin(&self, except: Option<&str>) -> (Decimal, Decimal) {
        let (mut upnl, mut used) = (Decimal::ZERO, Decimal::ZERO);
        for (coin, position) in self.positions.iter().filter(|(_, p)| !p.szi.is_zero()) {
            let mark = self
                .by_coin
                .get(coin)
                .map(|&m| self.markets[m].mark())
                .unwrap_or(position.entry_px);
            upnl += (mark - position.entry_px) * position.szi;
            if Some(coin.as_str()) != except {
                used += position.szi.abs() * mark / Decimal::from(self.leverage_of(coin).0);
            }
        }
        (self.perp_usdc + upnl, used)
    }

    /// The account on one dex. The cash is the validator dex's: the mock keeps one USDC balance
    /// for every perp.
    /// The account of another trader with an address of its own: its positions at the mark, with
    /// the liquidation price a test gave it.
    fn other_clearinghouse(&self, user: &str, now: u64, dex: &str) -> Value {
        let mut positions = Vec::new();
        let mut total = Decimal::ZERO;
        for (coin, (szi, liq)) in self.others.get(user).into_iter().flatten() {
            let Some(&m) = self
                .by_coin
                .get(coin)
                .filter(|m| self.markets[**m].def.dex == dex)
            else {
                continue;
            };
            if szi.is_zero() {
                continue;
            }
            let mark = self.markets[m].mark();
            let value = szi.abs() * mark;
            total += value;
            positions.push(json!({ "type": "oneWay", "position": {
                "coin": coin, "szi": text(*szi),
                "leverage": { "type": "cross", "value": 10 },
                "entryPx": text(mark), "positionValue": text(value.round_dp(6)), "unrealizedPnl": "0.0",
                "liquidationPx": liq.map(text), "marginUsed": text((value / Decimal::TEN).round_dp(6)),
            } }));
        }
        let summary = json!({ "accountValue": text(total.round_dp(6)), "totalNtlPos": text(total.round_dp(6)), "totalRawUsd": "0.0", "totalMarginUsed": "0.0" });
        json!({ "marginSummary": summary, "crossMarginSummary": summary, "assetPositions": positions, "time": now })
    }

    fn clearinghouse(&self, ours: bool, now: u64, dex: &str) -> Value {
        let mut positions = Vec::new();
        let (mut total_ntl, mut used, mut upnl) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
        if ours {
            for (coin, position) in self.positions.iter().filter(|(_, p)| !p.szi.is_zero()) {
                let Some(&m) = self
                    .by_coin
                    .get(coin)
                    .filter(|m| self.markets[**m].def.dex == dex)
                else {
                    continue;
                };
                let funding = text(
                    self.funding_paid
                        .get(coin)
                        .copied()
                        .unwrap_or_default()
                        .round_dp(6),
                );
                let (since_open, since_change) = (
                    text(position.funding_since_open),
                    text(position.funding_since_change),
                );
                let mark = self.markets[m].mark();
                let (leverage, cross) = self.leverage_of(coin);
                let value = position.szi.abs() * mark;
                let pnl = (mark - position.entry_px) * position.szi;
                let margin = value / Decimal::from(leverage);
                total_ntl += value;
                used += margin;
                upnl += pnl;
                positions.push(json!({ "type": "oneWay", "position": {
                    "coin": coin, "szi": text(position.szi),
                    "leverage": { "type": if cross { "cross" } else { "isolated" }, "value": leverage },
                    "entryPx": text(position.entry_px.round_dp(8)), "positionValue": text(value.round_dp(6)), "unrealizedPnl": text(pnl.round_dp(6)),
                    "returnOnEquity": text((pnl / margin).round_dp(8)), "liquidationPx": null, "marginUsed": text(margin.round_dp(6)),
                    "maxLeverage": self.markets[m].def.max_leverage, "cumFunding": { "allTime": funding, "sinceOpen": since_open, "sinceChange": since_change },
                } }));
            }
        }
        let cash = if ours && dex.is_empty() {
            self.perp_usdc
        } else {
            Decimal::ZERO
        };
        let value = cash + upnl;
        let summary = json!({ "accountValue": text(value.round_dp(6)), "totalNtlPos": text(total_ntl.round_dp(6)), "totalRawUsd": text(cash.round_dp(6)), "totalMarginUsed": text(used.round_dp(6)) });
        json!({
            "marginSummary": summary, "crossMarginSummary": summary, "crossMaintenanceMarginUsed": text((used / Decimal::TWO).round_dp(6)),
            "withdrawable": text((value - used).max(Decimal::ZERO).round_dp(6)), "assetPositions": positions, "time": now,
        })
    }

    /// What the account's resting spot orders hold (USDC for the buys, the token for the sells),
    /// the order with id `except` left out.
    fn holds(&self, except: Option<u64>) -> HashMap<u64, Decimal> {
        let mut holds: HashMap<u64, Decimal> = HashMap::new();
        for market in &self.markets {
            let Some((token, _)) = market.def.base else {
                continue;
            };
            let ours = |o: &&Order| o.ours && Some(o.oid) != except;
            for order in market.bids.iter().filter(ours) {
                *holds.entry(USDC_TOKEN).or_default() += order.px * order.sz;
            }
            for order in market.asks.iter().filter(ours) {
                *holds.entry(token).or_default() += order.sz;
            }
        }
        holds
    }

    /// Free to trade: the balance less the holds (a modify frees what the order it replaces holds).
    fn spot_available(&self, token: u64, except: Option<u64>) -> Decimal {
        let held = self.holds(except).get(&token).copied().unwrap_or_default();
        self.spot.get(&token).map(|b| b.total).unwrap_or_default() - held
    }

    fn spot_clearinghouse(&self, ours: bool) -> Value {
        if !ours {
            return json!({ "balances": [] });
        }
        let holds = self.holds(None);
        let balances: Vec<Value> = self
            .spot
            .iter()
            .map(|(token, balance)| {
                let name = self.tokens.iter().find(|t| t.0 == *token).map(|t| t.1).unwrap_or("?");
                let hold = holds.get(token).copied().unwrap_or_default();
                json!({ "coin": name, "token": token, "hold": text(hold), "total": text(balance.total), "entryNtl": text(balance.entry_ntl.round_dp(6)) })
            })
            .collect();
        json!({ "balances": balances })
    }

    fn order_wire(&self, m: usize, order: &Order) -> Value {
        let mut wire = json!({
            "coin": self.markets[m].def.coin, "side": if order.is_buy { "B" } else { "A" }, "limitPx": text(order.px), "sz": text(order.sz),
            "oid": order.oid, "timestamp": order.timestamp, "origSz": text(order.orig_sz), "reduceOnly": order.reduce_only,
            "triggerCondition": "N/A", "isTrigger": false, "triggerPx": "0.0", "children": [], "isPositionTpsl": false, "orderType": "Limit", "tif": order.tif,
        });
        if let Some(cloid) = &order.cloid {
            wire["cloid"] = json!(cloid);
        }
        wire
    }

    fn open_orders_wire(&self, dex: &str) -> Vec<Value> {
        let mut out = Vec::new();
        for (m, market) in self
            .markets
            .iter()
            .enumerate()
            .filter(|(_, market)| market.def.dex == dex)
        {
            for order in market
                .bids
                .iter()
                .chain(market.asks.iter())
                .filter(|o| o.ours)
            {
                out.push(self.order_wire(m, order));
            }
        }
        for trigger in self
            .triggers
            .iter()
            .filter(|t| self.markets[t.m].def.dex == dex)
        {
            out.push(self.trigger_wire(trigger));
        }
        out
    }

    fn trigger_wire(&self, trigger: &Trigger) -> Value {
        let mut wire = self.order_wire(trigger.m, &trigger.order);
        let below = trigger.order.is_buy == trigger.take_profit;
        wire["isTrigger"] = json!(true);
        wire["triggerPx"] = json!(text(trigger.trigger_px));
        wire["triggerCondition"] = json!(format!(
            "Price {} {}",
            if below { "below" } else { "above" },
            text(trigger.trigger_px)
        ));
        wire["orderType"] = json!(if trigger.take_profit {
            "Take Profit Market"
        } else {
            "Stop Market"
        });
        wire["tif"] = Value::Null;
        wire
    }

    fn order_status(&self, ours: bool, key: &Value) -> Value {
        let found = self.history.values().find(|(_, order, _, _)| match key {
            Value::Number(n) => n.as_u64() == Some(order.oid),
            Value::String(cloid) => order.cloid.as_deref() == Some(cloid.as_str()),
            _ => false,
        });
        match found.filter(|_| ours) {
            Some((m, order, status, at)) => {
                json!({ "status": "order", "order": { "order": self.order_wire(*m, order), "status": status, "statusTimestamp": at } })
            }
            None => json!({ "status": "unknownOid" }),
        }
    }

    fn exchange(&mut self, body: &Value, out: &mut Outbox) -> Value {
        let action = &body["action"];
        let kind = action["type"].as_str().unwrap_or_default().to_string();
        *self.coverage.actions.entry(kind.clone()).or_default() += 1;
        let Some(nonce) = body["nonce"].as_u64() else {
            return refused("Failed to deserialize the JSON body: missing field `nonce`");
        };
        if body["signature"]["r"].as_str().is_none() {
            return refused("Failed to deserialize the JSON body: missing field `signature`");
        }
        // An action that arrives after its `expiresAfter` is refused, and costs five times the
        // usual address-based rate limit (the documentation: "actions consume 5x the usual address-based
        // rate limit when canceled due to a stale `expiresAfter` field"). The exchange's words are not
        // documented (it says only that the action "will be rejected"): this mock says that it expired.
        if let Some(expires) = body["expiresAfter"].as_u64() {
            let arrived = self.now();
            if arrived > expires {
                self.chaos.expired_refusals += 1;
                self.chaos.expired_weight += 5 * action_weight(action);
                return refused(format!(
                    "Action expired: it arrived at {arrived}, after its expiresAfter {expires}"
                ));
            }
        }
        if !self.nonces.insert(nonce) {
            return refused(format!("Invalid nonce: duplicate nonce {nonce}"));
        }
        if self.chaos.agent_gone {
            self.chaos.agent_gone_hits += 1;
            return refused(
                "User or API Wallet 0x7d1f3a25c0b6e4f89a1d2c3b4a5968778695a4b3 does not exist.",
            );
        }
        match kind.as_str() {
            "order" => {
                let builder = action.get("builder").filter(|b| !b.is_null());
                let tenths = builder.and_then(|b| b["f"].as_u64()).unwrap_or(0);
                if builder.is_some()
                    && (tenths > APPROVED_BUILDER_TENTHS || self.chaos.builder_revoked)
                {
                    return refused("Builder fee has not been approved.");
                }
                let Some(orders) = action["orders"].as_array() else {
                    return refused("Failed to deserialize the action");
                };
                if orders.len() > 1 {
                    if let Some(text) = self.chaos.batch_refusals.pop_front() {
                        return ok("order", vec![error(text)]);
                    }
                }
                let mut statuses = Vec::new();
                for wire in orders {
                    let status = match self.parse_order(wire, tenths) {
                        Ok(order) => match self.refusal_for(&order) {
                            Some(message) => error(message),
                            None if order.trigger.is_some() => self.rest_trigger(order, out),
                            None => match self.check(&order, None) {
                                Ok(sz) => self.place(order, sz, None, out),
                                Err(message) => error(message),
                            },
                        },
                        Err(message) => error(message),
                    };
                    statuses.push(status);
                }
                ok("order", statuses)
            }
            "cancel" | "cancelByCloid" => {
                let Some(cancels) = action["cancels"].as_array() else {
                    return refused("Failed to deserialize the action");
                };
                let by_cloid = kind == "cancelByCloid";
                // the fast flag: a trigger order takes no such cancel (it stays where it is)
                let fast = action["f"].as_bool().unwrap_or(false);
                if cancels.len() > 1 {
                    if let Some(text) = self.chaos.batch_refusals.pop_front() {
                        return ok("cancel", vec![error(text)]);
                    }
                }
                let mut statuses = Vec::new();
                for cancel in cancels {
                    let asset = if by_cloid {
                        &cancel["asset"]
                    } else {
                        &cancel["a"]
                    }
                    .as_u64()
                    .unwrap_or(u64::MAX) as u32;
                    let found = self.by_asset.get(&asset).copied().and_then(|m| {
                        let place = self.markets[m].find_ours(|o| {
                            if by_cloid {
                                o.cloid.as_deref() == cancel["cloid"].as_str()
                            } else {
                                Some(o.oid) == cancel["o"].as_u64()
                            }
                        });
                        place.map(|(bids, i)| (m, bids, i))
                    });
                    let resting_trigger = self.triggers.iter().position(|t| {
                        self.markets[t.m].def.asset == asset
                            && if by_cloid {
                                t.order.cloid.as_deref() == cancel["cloid"].as_str()
                            } else {
                                Some(t.order.oid) == cancel["o"].as_u64()
                            }
                    });
                    statuses.push(match (found, resting_trigger) {
                        (Some((m, bids, i)), _) => {
                            let order = self.markets[m].side_mut(bids).remove(i);
                            self.finish(m, &order, "canceled", out);
                            out.books.push(m);
                            json!("success")
                        }
                        (None, Some(_)) if fast => {
                            error("Fast cancel cannot be used for trigger orders.".to_string())
                        }
                        (None, Some(i)) => {
                            let trigger = self.triggers.remove(i);
                            self.finish(trigger.m, &trigger.order, "canceled", out);
                            json!("success")
                        }
                        (None, None) => error(format!(
                            "Order was never placed, already canceled, or filled. asset={asset}"
                        )),
                    });
                }
                ok("cancel", statuses)
            }
            "batchModify" => {
                let Some(modifies) = action["modifies"].as_array() else {
                    return refused("Failed to deserialize the action");
                };
                let statuses = modifies
                    .iter()
                    .map(|modify| self.modify(modify, out))
                    .collect();
                ok("order", statuses)
            }
            "scheduleCancel" => match action.get("time").and_then(Value::as_u64) {
                Some(at) if at < self.now() + 5_000 => {
                    refused("Scheduled cancel time too early, must be at least 5 seconds from now.")
                }
                at => {
                    self.dms = at;
                    self.dms_log.push(at);
                    ok_default()
                }
            },
            "setReferrer" => {
                let code = action["code"].as_str().unwrap_or_default();
                if let Some(text) = &self.referrer_refusal {
                    return refused(text.clone());
                }
                if self.referral_code.is_some() {
                    return refused("Referrer already set");
                }
                if !code.eq_ignore_ascii_case("KERF") {
                    return refused(format!("Referral code {code} does not exist"));
                }
                self.referral_code = Some(code.to_ascii_uppercase());
                ok_default()
            }
            "updateLeverage" => {
                let asset = action["asset"].as_u64().unwrap_or(u64::MAX) as u32;
                let Some(&m) = self.by_asset.get(&asset) else {
                    return refused(format!("Invalid asset {asset}"));
                };
                let leverage = action["leverage"].as_u64().unwrap_or(0) as u32;
                if leverage == 0 || leverage > self.markets[m].def.max_leverage {
                    return refused("Invalid leverage value");
                }
                let coin = self.markets[m].def.coin.clone();
                self.leverage.insert(
                    coin,
                    (leverage, action["isCross"].as_bool().unwrap_or(true)),
                );
                ok_default()
            }
            other => {
                self.coverage.unknown.push(format!("action {other}"));
                refused(format!(
                    "Failed to deserialize the action: unknown variant `{other}`"
                ))
            }
        }
    }

    fn parse_order(&mut self, wire: &Value, builder_tenths: u64) -> Result<NewOrder, String> {
        let asset = wire["a"].as_u64().ok_or("Order has invalid asset.")? as u32;
        let m = *self
            .by_asset
            .get(&asset)
            .ok_or_else(|| format!("Order has invalid asset. asset={asset}"))?;
        let is_buy = wire["b"].as_bool().ok_or("Order has invalid side.")?;
        let px =
            num(&wire["p"]).ok_or_else(|| format!("Order has invalid price. asset={asset}"))?;
        let sz = num(&wire["s"]).ok_or_else(|| format!("Order has invalid size. asset={asset}"))?;
        let reduce_only = wire["r"].as_bool().unwrap_or(false);
        let trigger = &wire["t"]["trigger"];
        let (tif, trigger) = match wire["t"]["limit"]["tif"].as_str() {
            Some(tif @ ("Alo" | "Ioc" | "Gtc")) => (tif, None),
            Some(tif) => return Err(format!("Invalid TIF {tif}. asset={asset}")),
            // a market trigger: an exchange stop (reduce-only) or a stop-entry
            // (a limit trigger is taken too, and fires here as a market one)
            None if trigger["isMarket"].is_boolean() => {
                let at = num(&trigger["triggerPx"])
                    .ok_or_else(|| format!("Order has invalid trigger price. asset={asset}"))?;
                match trigger["tpsl"].as_str() {
                    Some("sl") => ("Trigger", Some((at, false))),
                    Some("tp") => ("Trigger", Some((at, true))),
                    _ => return Err(format!("Invalid TP/SL type. asset={asset}")),
                }
            }
            None => {
                self.coverage
                    .unknown
                    .push(format!("order type {}", wire["t"]));
                return Err(format!(
                    "Order type not simulated by the mock exchange: {}",
                    wire["t"]
                ));
            }
        };
        Ok(NewOrder {
            m,
            is_buy,
            px,
            sz,
            reduce_only,
            tif: tif.to_string(),
            cloid: wire["c"].as_str().map(String::from),
            builder_tenths,
            trigger,
        })
    }

    /// The refusal a test queued for an order like this one, if any.
    fn refusal_for(&mut self, order: &NewOrder) -> Option<String> {
        let at = self
            .chaos
            .refusals
            .iter()
            .position(|r| r.m == order.m && r.tif.is_none_or(|tif| tif == order.tif))?;
        let refusal = &mut self.chaos.refusals[at];
        let text = refusal.text.clone();
        refusal.left -= 1;
        if refusal.left == 0 {
            self.chaos.refusals.remove(at);
        }
        Some(text)
    }

    /// A market trigger of the account: it rests off the book until the mark crosses its trigger
    /// price. A reduce-only one needs a position to reduce; a stop-entry does not.
    fn rest_trigger(&mut self, new: NewOrder, out: &mut Outbox) -> Value {
        let Some((trigger_px, take_profit)) = new.trigger else {
            return error("not a trigger order");
        };
        let def = &self.markets[new.m].def;
        let asset = def.asset;
        if def.spot() {
            return error(format!(
                "Trigger orders are not supported on spot. asset={asset}"
            ));
        }
        if !px::is_valid_px(new.px, def.grid()) || !px::is_valid_px(trigger_px, def.grid()) {
            return error(format!(
                "Price must be divisible by tick size. asset={asset}"
            ));
        }
        if new.sz <= Decimal::ZERO || new.sz.normalize().scale() > def.sz_decimals {
            return error(format!("Order has invalid size. asset={asset}"));
        }
        let position = self
            .positions
            .get(&def.coin)
            .map(|p| p.szi)
            .unwrap_or_default();
        if new.reduce_only && (position.is_zero() || (position > Decimal::ZERO) == new.is_buy) {
            return error(format!(
                "Reduce only order would increase position. asset={asset}"
            ));
        }
        // the exchange takes no trigger the price is already past
        let mark = self.markets[new.m].mark();
        let below = new.is_buy == take_profit;
        if (below && mark <= trigger_px) || (!below && mark >= trigger_px) {
            return error(format!("Invalid TP/SL price. asset={asset}"));
        }
        let (oid, now) = (self.oid(), self.now());
        let order = Order {
            oid,
            ours: true,
            cloid: new.cloid,
            is_buy: new.is_buy,
            px: new.px,
            sz: new.sz,
            orig_sz: new.sz,
            reduce_only: new.reduce_only,
            tif: new.tif,
            timestamp: now,
            builder_tenths: new.builder_tenths,
            owner: None,
        };
        self.history
            .insert(oid, (new.m, order.clone(), "open".into(), now));
        let update = self.update_wire(new.m, &order, "open", now);
        out.updates.push(update);
        let mut answer = json!({ "oid": oid });
        if let Some(cloid) = &order.cloid {
            answer["cloid"] = json!(cloid);
        }
        self.triggers.push(Trigger {
            m: new.m,
            order,
            trigger_px,
            take_profit,
        });
        json!({ "resting": answer })
    }

    /// Fires every trigger whose price the mark has crossed: a market order of its size within
    /// its limit, cut to the position, under the trigger's own order id.
    fn fire_triggers(&mut self, out: &mut Outbox) {
        while let Some(at) = self
            .triggers
            .iter()
            .position(|t| t.fires_at(self.markets[t.m].mark()))
        {
            let Trigger { m, order, .. } = self.triggers.remove(at);
            let now = self.now();
            let update = self.update_wire(m, &order, "triggered", now);
            out.updates.push(update);
            let new = NewOrder {
                m,
                is_buy: order.is_buy,
                px: order.px,
                sz: order.sz,
                reduce_only: order.reduce_only,
                tif: "Ioc".into(),
                cloid: order.cloid.clone(),
                builder_tenths: order.builder_tenths,
                trigger: None,
            };
            match self.check(&new, None) {
                Ok(sz) => {
                    self.place(new, sz, Some(order.oid), out);
                }
                // nothing left to reduce
                Err(_) if order.reduce_only => self.finish(m, &order, "reduceOnlyCanceled", out),
                // a stop-entry the account cannot carry any more (margin)
                Err(_) => self.finish(m, &order, "marginCanceled", out),
            }
        }
    }

    /// A position that closed takes the account's reduce-only orders of its market with it,
    /// triggers and resting limit orders alike.
    fn drop_reduce_only_of_flat(&mut self, out: &mut Outbox) {
        let flat = |exchange: &Exchange, m: usize| {
            exchange
                .positions
                .get(&exchange.markets[m].def.coin)
                .is_none_or(|p| p.szi.is_zero())
        };
        while let Some(at) = self
            .triggers
            .iter()
            .position(|t| t.order.reduce_only && flat(self, t.m))
        {
            let trigger = self.triggers.remove(at);
            self.finish(trigger.m, &trigger.order, "reduceOnlyCanceled", out);
        }
        for m in 0..self.markets.len() {
            if self.markets[m].def.spot() || !flat(self, m) {
                continue;
            }
            for bids in [true, false] {
                while let Some(i) = self.markets[m]
                    .side(bids)
                    .iter()
                    .position(|o| o.ours && o.reduce_only)
                {
                    let order = self.markets[m].side_mut(bids).remove(i);
                    self.finish(m, &order, "reduceOnlyCanceled", out);
                    out.books.push(m);
                }
            }
        }
    }

    /// What follows from a request or a move of the market, then the pushes of all of it.
    fn settle(&mut self, mut out: Outbox) {
        self.fire_triggers(&mut out);
        self.drop_reduce_only_of_flat(&mut out);
        self.flush(out);
        if self.chaos.funding_after_perp_fills == Some(0) {
            self.chaos.funding_after_perp_fills = None;
            self.pay_funding();
        }
    }

    /// The exchange's checks before an order touches the book. Returns the size it trades (a
    /// reduce-only order is cut to the position). `replacing`: the order a modify replaces.
    fn check(&self, order: &NewOrder, replacing: Option<u64>) -> Result<Decimal, String> {
        let market = &self.markets[order.m];
        let def = &market.def;
        let asset = def.asset;
        if !px::is_valid_px(order.px, def.grid()) {
            return Err(format!(
                "Price must be divisible by tick size. asset={asset}"
            ));
        }
        if order.sz <= Decimal::ZERO || order.sz.normalize().scale() > def.sz_decimals {
            return Err(format!("Order has invalid size. asset={asset}"));
        }
        if let Some((band, numbered)) = self.chaos.price_band {
            let away = ((order.px - def.oracle) / def.oracle).abs();
            if away > band {
                return Err(if numbered {
                    format!(
                        "Order price cannot be more than {}% away from the reference price",
                        (band * Decimal::ONE_HUNDRED).normalize()
                    )
                } else {
                    "Order price too far from oracle".to_string()
                });
            }
        }
        if def.spot() && order.reduce_only {
            return Err(format!(
                "Reduce only orders are not supported on spot. asset={asset}"
            ));
        }
        let position = self
            .positions
            .get(&def.coin)
            .map(|p| p.szi)
            .unwrap_or_default();
        let mut sz = order.sz;
        if order.reduce_only {
            if position.is_zero() || (position > Decimal::ZERO) == order.is_buy {
                return Err(format!(
                    "Reduce only order would increase position. asset={asset}"
                ));
            }
            sz = sz.min(position.abs());
        }
        let closes_all = order.reduce_only && sz >= position.abs();
        if order.px * sz < Decimal::TEN && !closes_all {
            return Err(format!(
                "Order must have minimum value of $10. asset={asset}"
            ));
        }
        match def.base {
            Some((token, _)) => {
                let (need, token) = if order.is_buy {
                    (order.px * sz, USDC_TOKEN)
                } else {
                    (sz, token)
                };
                if need > self.spot_available(token, replacing) {
                    return Err(format!("Insufficient spot balance asset={asset}"));
                }
            }
            None if !order.reduce_only => {
                let after = position + if order.is_buy { sz } else { -sz };
                let (equity, used) = self.margin(Some(&def.coin));
                if after.abs() * order.px / Decimal::from(self.leverage_of(&def.coin).0)
                    > equity - used
                {
                    return Err(format!("Insufficient margin to place order. asset={asset}"));
                }
            }
            None => {}
        }
        if order.tif == "Alo"
            && market.best(!order.is_buy).is_some_and(|best| {
                if order.is_buy {
                    best <= order.px
                } else {
                    best >= order.px
                }
            })
        {
            let side = |bids: bool| market.best(bids).map(text).unwrap_or_default();
            return Err(format!(
                "Post only order would have immediately matched, bbo was {}@{}. asset={asset}",
                side(true),
                side(false)
            ));
        }
        Ok(sz)
    }

    /// `fired`: the order id of the trigger this market order comes from (it keeps that id, and
    /// ends with a status of its own even when it finds nothing to match).
    fn place(&mut self, new: NewOrder, sz: Decimal, fired: Option<u64>, out: &mut Outbox) -> Value {
        let oid = match fired {
            Some(oid) => oid,
            None => self.oid(),
        };
        let now = self.now();
        let asset = self.markets[new.m].def.asset;
        let mut order = Order {
            oid,
            ours: true,
            cloid: new.cloid,
            is_buy: new.is_buy,
            px: new.px,
            sz,
            orig_sz: sz,
            reduce_only: new.reduce_only,
            tif: new.tif,
            timestamp: now,
            builder_tenths: new.builder_tenths,
            owner: None,
        };
        let with_cloid = |mut answer: Value, cloid: &Option<String>| {
            if let Some(cloid) = cloid {
                answer["cloid"] = json!(cloid);
            }
            answer
        };
        if order.tif != "Alo" {
            let (filled, cost) = self.take(new.m, &mut order, out);
            if order.tif == "Ioc" || order.sz.is_zero() {
                if filled.is_zero() {
                    if fired.is_some() {
                        self.finish(new.m, &order, "canceled", out);
                    }
                    return error(format!("Order could not immediately match against any resting orders. asset={asset}"));
                }
                let status = if order.sz.is_zero() {
                    "filled"
                } else {
                    "canceled"
                };
                self.finish(new.m, &order, status, out);
                let answer = json!({ "totalSz": text(filled), "avgPx": text((cost / filled).round_dp(10)), "oid": oid });
                return json!({ "filled": with_cloid(answer, &order.cloid) });
            }
        }
        // post-only, or what a GTC order left
        self.markets[new.m].rest(order.clone());
        self.history
            .insert(oid, (new.m, order.clone(), "open".into(), now));
        let update = self.update_wire(new.m, &order, "open", now);
        out.updates.push(update);
        out.books.push(new.m);
        json!({ "resting": with_cloid(json!({ "oid": oid }), &order.cloid) })
    }

    /// `batchModify`: the order is canceled and its replacement placed with a new order id and
    /// the size in the request, whatever the order filled since that was decided. The action has
    /// no builder field: the replacement pays no builder fee, unless the test says the exchange
    /// carries the old order's over. A replacement the checks refuse leaves the order as it was.
    fn modify(&mut self, modify: &Value, out: &mut Outbox) -> Value {
        let mut new = match self.parse_order(&modify["order"], 0) {
            Ok(new) if new.trigger.is_none() => new,
            Ok(new) => return self.modify_trigger(&modify["oid"], new, out),
            Err(message) => return error(message),
        };
        let target = &modify["oid"];
        let find = |exchange: &Exchange| {
            exchange.markets[new.m].find_ours(|o| match target {
                Value::Number(n) => n.as_u64() == Some(o.oid),
                Value::String(cloid) => o.cloid.as_deref() == Some(cloid.as_str()),
                _ => false,
            })
        };
        let Some((bids, i)) = find(self) else {
            return error("Cannot modify canceled or filled order");
        };
        // a taker reaches the order while the request is on its way
        let race = self.chaos.modify_race.take_if(|(m, _, _)| *m == new.m);
        if let Some((_, race, _)) = race {
            let old = self.markets[new.m].side(bids)[i].clone();
            let ahead: Decimal = self.markets[new.m].side(bids)[..i]
                .iter()
                .map(|o| o.sz)
                .sum();
            self.taker(new.m, !old.is_buy, old.px, ahead + race.min(old.sz), out);
        }
        let Some((bids, i)) = find(self) else {
            return error("Cannot modify canceled or filled order");
        };
        if let Some(message) = self.refusal_for(&new) {
            return error(message);
        }
        let old_oid = self.markets[new.m].side(bids)[i].oid;
        let sz = match self.check(&new, Some(old_oid)) {
            Ok(sz) => sz,
            Err(message) => return error(message),
        };
        let old = self.markets[new.m].side_mut(bids).remove(i);
        if self.chaos.modify_keeps_builder {
            new.builder_tenths = old.builder_tenths;
        }
        self.finish(new.m, &old, "canceled", out);
        out.books.push(new.m);
        let (m, is_buy, px) = (new.m, new.is_buy, new.px);
        let answer = self.place(new, sz, None, out);
        if let (Some((_, _, true)), Some(oid)) = (race, answer["resting"]["oid"].as_u64()) {
            if let Some((bids, i)) = self.markets[m].find_ours(|o| o.oid == oid) {
                let through: Decimal = self.markets[m].side(bids)[..=i].iter().map(|o| o.sz).sum();
                self.taker(m, !is_buy, px, through, out);
            }
        }
        answer
    }

    /// `batchModify` of a trigger order: as with a resting one, it is canceled and its replacement rests under a new
    /// order id. A replacement the checks refuse leaves the order as it was.
    fn modify_trigger(&mut self, target: &Value, new: NewOrder, out: &mut Outbox) -> Value {
        let found = self.triggers.iter().position(|t| {
            t.m == new.m
                && match target {
                    Value::Number(n) => n.as_u64() == Some(t.order.oid),
                    Value::String(cloid) => t.order.cloid.as_deref() == Some(cloid.as_str()),
                    _ => false,
                }
        });
        let Some(at) = found else {
            return error("Cannot modify canceled or filled order");
        };
        if let Some(message) = self.refusal_for(&new) {
            return error(message);
        }
        let before = out.updates.len();
        let answer = self.rest_trigger(new, out);
        if answer.get("resting").is_none() {
            return answer;
        }
        // the replaced order ends first, then its replacement opens
        let opened: Vec<_> = out.updates.drain(before..).collect();
        let old = self.triggers.remove(at);
        self.finish(old.m, &old.order, "canceled", out);
        out.updates.extend(opened);
        answer
    }

    /// Matches `taker` against the other side of the book, best price first, oldest first within a
    /// price. Returns the size filled and its cost.
    ///
    /// Every print (and fill) of the order carries one time, as on Hyperliquid, where an order is
    /// matched within one block: readers of the `trades` stream (X-Ray) tell one order from the
    /// next by it. A clock read per print would split a sweep over several levels into orders of
    /// their own whenever the matching crosses a millisecond.
    fn take(&mut self, m: usize, taker: &mut Order, out: &mut Outbox) -> (Decimal, Decimal) {
        let (mut filled, mut cost) = (Decimal::ZERO, Decimal::ZERO);
        let time = self.now();
        while taker.sz > Decimal::ZERO {
            let side = self.markets[m].side_mut(!taker.is_buy);
            let Some(first) = side.first_mut() else { break };
            if !(if taker.is_buy {
                first.px <= taker.px
            } else {
                first.px >= taker.px
            }) {
                break;
            }
            // An account does not trade with itself: its resting order is canceled and the taker goes on to the next
            // one (Hyperliquid's self-trade prevention). Nothing fills and nothing is printed.
            if taker.ours && first.ours {
                let own = side.remove(0);
                self.finish(m, &own, "selfTradeCanceled", out);
                out.books.push(m);
                continue;
            }
            let (px, sz) = (first.px, taker.sz.min(first.sz));
            first.sz -= sz;
            let maker = if first.sz.is_zero() {
                side.remove(0)
            } else {
                first.clone()
            };
            taker.sz -= sz;
            filled += sz;
            cost += px * sz;
            self.trade(m, &maker, taker, px, sz, time, out);
        }
        if filled > Decimal::ZERO {
            out.books.push(m);
        }
        (filled, cost)
    }

    /// One print of a taker order at `time`, the time of the whole order (see [`Exchange::take`]).
    #[allow(clippy::too_many_arguments)]
    fn trade(
        &mut self,
        m: usize,
        maker: &Order,
        taker: &Order,
        px: Decimal,
        sz: Decimal,
        time: u64,
        out: &mut Outbox,
    ) {
        self.next_tid += 1;
        let tid = self.next_tid;
        let (buyer, seller) = if taker.is_buy {
            (taker, maker)
        } else {
            (maker, taker)
        };
        let who = |order: &Order| {
            if order.ours {
                self.user.clone()
            } else {
                order
                    .owner
                    .clone()
                    .unwrap_or_else(|| MARKET_ADDRESS.to_string())
            }
        };
        let print = json!({
            "coin": self.markets[m].def.coin, "side": if taker.is_buy { "B" } else { "A" }, "px": text(px), "sz": text(sz),
            "time": time, "hash": hash(tid), "tid": tid, "users": [who(buyer), who(seller)],
        });
        out.trades.push((m, print));
        let coin = self.markets[m].def.coin.clone();
        for (order, signed) in [(buyer, sz), (seller, -sz)] {
            if let Some(owner) = &order.owner {
                let held = self
                    .others
                    .entry(owner.clone())
                    .or_default()
                    .entry(coin.clone())
                    .or_insert((Decimal::ZERO, None));
                let start = held.0;
                held.0 += signed;
                if !self.watch.muted {
                    out.watched.push((
                        owner.clone(),
                        Self::watched_fill(&coin, px, signed, start, tid, time),
                    ));
                }
            }
        }
        if maker.ours {
            self.fill_ours(m, maker, px, sz, false, tid, time, out);
            if maker.sz.is_zero() {
                self.finish(m, maker, "filled", out);
            }
        }
        if taker.ours {
            self.fill_ours(m, taker, px, sz, true, tid, time, out);
        }
    }

    /// A fill of the account: its fee, its realized PnL, the balances and the position it changes.
    #[allow(clippy::too_many_arguments)]
    fn fill_ours(
        &mut self,
        m: usize,
        order: &Order,
        px: Decimal,
        sz: Decimal,
        crossed: bool,
        tid: u64,
        time: u64,
        out: &mut Outbox,
    ) {
        let def = self.markets[m].def.clone();
        let notional = px * sz;
        let builder_fee = (order.builder_tenths > 0).then(|| {
            (notional * Decimal::from(order.builder_tenths) / Decimal::from(100_000)).round_dp(6)
        });
        let (fee, fee_token, builder_fee, closed, start, dir) = match def.base {
            Some((token, name)) => {
                let rate = dec(if crossed { SPOT_TAKER } else { SPOT_MAKER });
                let held = self.spot.entry(token).or_default().total;
                if order.is_buy {
                    // paid in the token bought; builder codes do not apply to the buying side
                    let fee = (sz * rate).round_dp(8);
                    let balance = self.spot.entry(token).or_default();
                    balance.total += sz - fee;
                    balance.entry_ntl += notional;
                    self.spot.entry(USDC_TOKEN).or_default().total -= notional;
                    (fee, name.to_string(), None, Decimal::ZERO, held, "Buy")
                } else {
                    let fee = (notional * rate).round_dp(6) + builder_fee.unwrap_or_default();
                    let balance = self.spot.entry(token).or_default();
                    // Realized against the cost of the tokens held (`entryNtl` over `total`, so per
                    // token it carries the fee a buy kept in the token): the mock's reading of a
                    // spot sell's closedPnl, not checked against the live exchange.
                    let basis = if balance.total > Decimal::ZERO {
                        balance.entry_ntl * sz / balance.total
                    } else {
                        Decimal::ZERO
                    };
                    balance.total -= sz;
                    balance.entry_ntl -= basis;
                    self.spot.entry(USDC_TOKEN).or_default().total += notional - fee;
                    (
                        fee,
                        "USDC".to_string(),
                        builder_fee,
                        notional - basis,
                        held,
                        "Sell",
                    )
                }
            }
            None => {
                let rate = dec(if crossed { PERP_TAKER } else { PERP_MAKER });
                let fee = (notional * rate).round_dp(6) + builder_fee.unwrap_or_default();
                let position = self.positions.entry(def.coin.clone()).or_default();
                let start = position.szi;
                let (closed, dir) =
                    if position.szi.is_zero() || (position.szi > Decimal::ZERO) == order.is_buy {
                        let size = position.szi.abs();
                        position.entry_px = (position.entry_px * size + notional) / (size + sz);
                        (
                            Decimal::ZERO,
                            if order.is_buy {
                                "Open Long"
                            } else {
                                "Open Short"
                            },
                        )
                    } else {
                        let closing = sz.min(position.szi.abs());
                        let long = position.szi > Decimal::ZERO;
                        let closed = closing
                            * (px - position.entry_px)
                            * if long {
                                Decimal::ONE
                            } else {
                                Decimal::NEGATIVE_ONE
                            };
                        if sz > position.szi.abs() {
                            position.entry_px = px;
                        }
                        (closed, if long { "Close Long" } else { "Close Short" })
                    };
                position.szi += if order.is_buy { sz } else { -sz };
                if position.szi.is_zero() {
                    position.entry_px = Decimal::ZERO;
                }
                let opened_anew =
                    start.is_zero() || (start > Decimal::ZERO) != (position.szi > Decimal::ZERO);
                if opened_anew {
                    position.funding_since_open = Decimal::ZERO;
                }
                position.funding_since_change = Decimal::ZERO;
                self.perp_usdc += closed - fee;
                if let Some(left) = self.chaos.funding_after_perp_fills.as_mut() {
                    *left = left.saturating_sub(1);
                }
                (fee, "USDC".to_string(), builder_fee, closed, start, dir)
            }
        };
        let closed = closed.round_dp(6);
        let mut wire = json!({
            "coin": def.coin, "px": text(px), "sz": text(sz), "side": if order.is_buy { "B" } else { "A" }, "time": time,
            "startPosition": text(start), "dir": dir, "closedPnl": text(closed), "hash": hash(tid), "oid": order.oid, "crossed": crossed,
            "fee": text(fee), "tid": tid, "feeToken": fee_token, "twapId": null,
        });
        if let Some(builder) = builder_fee {
            wire["builderFee"] = json!(text(builder));
        }
        if let Some(cloid) = &order.cloid {
            wire["cloid"] = json!(cloid);
        }
        self.fills.push(MockFill {
            coin: def.coin,
            tid,
            oid: order.oid,
            time,
            is_buy: order.is_buy,
            px,
            sz,
            crossed,
            fee,
            fee_token,
            builder_fee,
            closed_pnl: closed,
        });
        self.fills_wire.push(wire.clone());
        out.fills.push(wire);
    }

    /// A final status of an order of the account (filled, canceled, ...).
    fn finish(&mut self, m: usize, order: &Order, status: &str, out: &mut Outbox) {
        if !order.ours {
            return;
        }
        let now = self.now();
        self.history
            .insert(order.oid, (m, order.clone(), status.to_string(), now));
        let update = self.update_wire(m, order, status, now);
        out.updates.push(update);
    }

    fn update_wire(&self, m: usize, order: &Order, status: &str, now: u64) -> Value {
        let mut basic = json!({
            "coin": self.markets[m].def.coin, "side": if order.is_buy { "B" } else { "A" }, "limitPx": text(order.px), "sz": text(order.sz),
            "oid": order.oid, "timestamp": order.timestamp, "origSz": text(order.orig_sz), "reduceOnly": order.reduce_only,
        });
        if let Some(cloid) = &order.cloid {
            basic["cloid"] = json!(cloid);
        }
        json!({ "order": basic, "status": status, "statusTimestamp": now })
    }

    fn connect(&mut self, tx: mpsc::UnboundedSender<(u64, String)>) -> u64 {
        let id = self.next_conn;
        self.next_conn += 1;
        self.conns.push(Conn {
            id,
            tx,
            subs: HashSet::new(),
            silent: false,
        });
        id
    }

    fn disconnect(&mut self, id: u64) {
        self.conns.retain(|c| c.id != id);
    }

    /// The beacon's frames (the `bbo` of [`BEACON_COIN`]) go out at the shortest latency and draw
    /// nothing from the random generator: the delays of every other frame, and so the order in
    /// which a test's books, fills and answers arrive, are the same whether a desk follows the
    /// beacon or not.
    fn send_beacon(&mut self, id: Option<u64>, frame: &Value) {
        if self.stalled {
            return;
        }
        let beacon = Sub::Bbo(BEACON_COIN.to_string());
        let (due, text) = (now_ms() + LATENCY_MS.0, frame.to_string());
        for conn in self.conns.iter().filter(|c| !c.silent) {
            let wanted = match id {
                Some(id) => conn.id == id,
                None => conn.subs.contains(&beacon),
            };
            if wanted {
                let _ = conn.tx.send((due, text.clone()));
            }
        }
    }

    fn send_to(&mut self, id: u64, frame: &Value) {
        let due = now_ms() + self.latency();
        if let Some(conn) = self.conns.iter().find(|c| c.id == id && !c.silent) {
            let _ = conn.tx.send((due, frame.to_string()));
        }
    }

    fn broadcast(&mut self, wanted: &Sub, frame: &Value) {
        // the beacon stream has its own path: a quiet market still has it (BTC trades on), a
        // stalled fan-out has nothing at all
        if is_beacon(wanted) {
            return self.send_beacon(None, frame);
        }
        if self.stalled || self.quiet {
            return;
        }
        let text = frame.to_string();
        let now = now_ms();
        for i in 0..self.conns.len() {
            if self.conns[i].subs.contains(wanted) && !self.conns[i].silent {
                let due = now + self.latency();
                let _ = self.conns[i].tx.send((due, text.clone()));
            }
        }
    }

    fn parse_sub(&self, sub: &Value) -> Option<Sub> {
        let coin = || sub["coin"].as_str().map(String::from);
        let user = sub["user"].as_str().map(str::to_ascii_lowercase);
        Some(match sub["type"].as_str()? {
            "l2" => Sub::L2(sub["c"].as_str()?.to_string()),
            "bbo" => Sub::Bbo(coin()?),
            "l2Book" => Sub::L2Book(coin()?),
            "activeAssetCtx" => Sub::Ctx(coin()?),
            "assetCtxs" => Sub::DexCtxs(sub["dex"].as_str().unwrap_or_default().to_string()),
            "pac" => Sub::Pac,
            "fastAssetCtxs" => Sub::Fast,
            "allMids" => Sub::AllMids,
            "trades" => Sub::Trades(coin()?),
            "orderUpdates" if user.as_deref() == Some(self.user.as_str()) => Sub::OrderUpdates,
            "userFills" if user.as_deref() == Some(self.user.as_str()) => Sub::UserFills,
            "userFundings" if user.as_deref() == Some(self.user.as_str()) => Sub::UserFundings,
            "userFills" if user.is_some() => Sub::Watch(user.unwrap_or_default()),
            "orderUpdates" | "userFills" | "userFundings" => Sub::Quiet(sub.to_string()),
            "candle" => Sub::Quiet(sub.to_string()),
            _ => return None,
        })
    }

    fn on_text(&mut self, id: u64, message: &str) {
        let Ok(message) = serde_json::from_str::<Value>(message) else {
            return;
        };
        match message["method"].as_str() {
            Some("ping") => self.send_to(id, &json!({ "channel": "pong" })),
            Some(method @ ("subscribe" | "unsubscribe")) => {
                let subscription = message["subscription"].clone();
                // a stream the exchange has taken away answers as an unknown one does, and is
                // not an unknown one of the mock's (its coverage stays clean)
                if self.asset_ctxs == AssetCtxsMode::Refuse
                    && method == "subscribe"
                    && subscription["type"] == "assetCtxs"
                {
                    self.asset_ctxs_refused += 1;
                    self.send_to(id, &json!({ "channel": "error", "data": format!("Invalid subscription {subscription}") }));
                    return;
                }
                let Some(sub) = self.parse_sub(&subscription) else {
                    self.coverage
                        .unknown
                        .push(format!("{method} {subscription}"));
                    self.send_to(id, &json!({ "channel": "error", "data": format!("Invalid subscription {subscription}") }));
                    return;
                };
                if method == "subscribe" && self.watch_refuses(&sub) {
                    let reply = self.watch_refusal(&subscription);
                    self.send_to(id, &reply);
                    return;
                }
                self.watch_note(&sub, method == "subscribe");
                let response = json!({ "channel": "subscriptionResponse", "data": { "method": method, "subscription": subscription } });
                if is_beacon(&sub) {
                    self.send_beacon(Some(id), &response);
                } else {
                    self.send_to(id, &response);
                }
                let added = match self.conns.iter_mut().find(|c| c.id == id) {
                    Some(conn) if method == "unsubscribe" => {
                        conn.subs.remove(&sub);
                        false
                    }
                    Some(conn) => conn.subs.insert(sub.clone()),
                    None => false,
                };
                if added {
                    let kind = subscription["type"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string();
                    *self.coverage.subscriptions.entry(kind).or_default() += 1;
                    self.initial(id, &sub);
                }
            }
            _ => self.coverage.unknown.push(format!("ws message {message}")),
        }
    }

    /// What a new subscriber gets first.
    fn initial(&mut self, id: u64, sub: &Sub) {
        let market = |coin: &String| self.by_coin.get(coin).copied();
        let frame = match sub {
            Sub::L2(coin) => market(coin).map(|m| json!({ "channel": "l2", "data": { "s": self.book_snapshot(m) } })),
            Sub::L2Book(coin) => market(coin).map(|m| json!({ "channel": "l2Book", "data": self.book_snapshot(m) })),
            Sub::Bbo(coin) => market(coin).map(|m| self.bbo_frame(m)),
            Sub::Ctx(coin) => market(coin).map(|m| self.ctx_frame(m)),
            Sub::DexCtxs(dex)
                if self.asset_ctxs == AssetCtxsMode::Serve && (dex.is_empty() || dex == HIP3_DEX) =>
            {
                Some(self.dex_frame(dex))
            }
            Sub::Pac => Some(self.pac_snapshot()),
            Sub::Fast => Some(self.fast_frame()),
            Sub::AllMids => Some(json!({ "channel": "allMids", "data": { "mids": self.mids() } })),
            Sub::Trades(coin) => market(coin).map(|m| json!({ "channel": "trades", "data": self.markets[m].prints.iter().cloned().collect::<Vec<_>>() })),
            Sub::UserFills => {
                // the newest ones only, as the exchange lists them (30 on 25.12)
                let newest = self.fills_wire.len().saturating_sub(FILLS_SNAPSHOT);
                Some(json!({ "channel": "userFills", "data": { "isSnapshot": true, "user": self.user, "fills": self.fills_wire[newest..] } }))
            }
            Sub::UserFundings => {
                let newest = self.funding_rows.len().saturating_sub(FUNDING_SNAPSHOT);
                Some(json!({ "channel": "userFundings", "data": { "isSnapshot": true, "user": self.user, "fundings": self.funding_rows[newest..] } }))
            }
            Sub::Watch(user) => Some(self.watch_snapshot(user)),
            Sub::DexCtxs(_) | Sub::OrderUpdates | Sub::Quiet(_) => None,
        };
        if let Some(frame) = frame {
            if is_beacon(sub) {
                self.send_beacon(Some(id), &frame);
            } else {
                self.send_to(id, &frame);
            }
        }
    }

    fn level_wire(level: &Level) -> Value {
        json!({ "px": text(level.0), "sz": text(level.1), "n": level.2 })
    }

    fn book_snapshot(&self, m: usize) -> Value {
        let market = &self.markets[m];
        let side = |levels: &[Level]| levels.iter().map(Self::level_wire).collect::<Vec<_>>();
        json!({ "coin": market.def.coin, "time": market.sent_time, "levels": [side(&market.sent.0), side(&market.sent.1)] })
    }

    fn bbo_frame(&self, m: usize) -> Value {
        let market = &self.markets[m];
        let top = |levels: &[Level]| levels.first().map(Self::level_wire).unwrap_or(Value::Null);
        json!({ "channel": "bbo", "data": { "coin": market.def.coin, "time": market.sent_time, "bbo": [top(&market.sent.0), top(&market.sent.1)] } })
    }

    fn ctx_frame(&self, m: usize) -> Value {
        let coin = &self.markets[m].def.coin;
        if self.markets[m].def.spot() {
            json!({ "channel": "activeSpotAssetCtx", "data": { "coin": coin, "ctx": self.spot_ctx(m) } })
        } else {
            json!({ "channel": "activeAssetCtx", "data": { "coin": coin, "ctx": self.perp_ctx(m) } })
        }
    }

    fn dex_frame(&self, dex: &str) -> Value {
        let ctxs: Vec<Value> = self
            .perps(dex)
            .into_iter()
            .map(|m| self.perp_ctx(m))
            .collect();
        json!({ "channel": "assetCtxs", "data": { "dex": dex, "ctxs": ctxs } })
    }

    /// The state of the `pac` stream: `[dex, ctxs]` for the validator dex and the HIP-3 dex (the
    /// further dexes of [`MockExchange::list_more_dexes`] trade nothing and are left out), each
    /// market as `PerpsAssetCtx` documents it - no `premium`, no `impactPxs`.
    fn pac_state(&self) -> Vec<(String, Vec<Value>)> {
        ["", HIP3_DEX]
            .into_iter()
            .map(|dex| {
                let ctxs = self
                    .perps(dex)
                    .into_iter()
                    .map(|m| {
                        let mut ctx = self.perp_ctx(m);
                        if let Some(fields) = ctx.as_object_mut() {
                            fields.remove("premium");
                            fields.remove("impactPxs");
                        }
                        ctx
                    })
                    .collect();
                (dex.to_string(), ctxs)
            })
            .collect()
    }

    /// A `pac` frame as the wire has it: base64 of the raw DEFLATE of the JSON.
    fn pac_frame(state: &[(String, Vec<Value>)]) -> Value {
        use base64::Engine as _;
        use std::io::Write;
        let json = serde_json::to_vec(state).expect("pac state");
        let mut deflate =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        deflate.write_all(&json).expect("deflate");
        let data =
            base64::engine::general_purpose::STANDARD.encode(deflate.finish().expect("deflate"));
        json!({ "channel": "pac", "data": data })
    }

    /// What a new `pac` subscriber gets first: every field of every market.
    fn pac_snapshot(&self) -> Value {
        Self::pac_frame(&self.pac_state())
    }

    /// The next `pac` frame: per market only the fields that differ from the last frame (`{}`
    /// for none), then the state it describes becomes the baseline.
    fn pac_diff(&mut self) -> Value {
        let now = self.pac_state();
        let diff: Vec<(String, Vec<Value>)> = now
            .iter()
            .map(|(dex, ctxs)| {
                let before = self
                    .pac_sent
                    .iter()
                    .find(|(name, _)| name == dex)
                    .map(|(_, c)| c);
                let changed = ctxs
                    .iter()
                    .enumerate()
                    .map(|(i, ctx)| {
                        let held = before.and_then(|c| c.get(i));
                        let fields = ctx.as_object().cloned().unwrap_or_default();
                        let changed: serde_json::Map<String, Value> = fields
                            .into_iter()
                            .filter(|(key, value)| held.is_none_or(|h| h.get(key) != Some(value)))
                            .collect();
                        Value::Object(changed)
                    })
                    .collect();
                (dex.clone(), changed)
            })
            .collect();
        self.pac_sent = now;
        Self::pac_frame(&diff)
    }

    fn fast_frame(&self) -> Value {
        let entries: serde_json::Map<String, Value> = self
            .markets
            .iter()
            .map(|m| {
                (
                    m.def.coin.clone(),
                    json!({ "markPx": text(m.mark()), "midPx": m.mid().map(text) }),
                )
            })
            .collect();
        json!({ "channel": "fastAssetCtxs", "data": entries })
    }

    /// Pushes what a request changed, in order: fills, order updates, prints, books.
    fn flush(&mut self, out: Outbox) {
        self.watch_flush(&out.watched);
        if !out.fills.is_empty() && !self.chaos.drop_fills {
            let frame = json!({ "channel": "userFills", "data": { "user": self.user, "fills": out.fills } });
            self.broadcast(&Sub::UserFills, &frame);
            if self.chaos.duplicate_fills {
                self.broadcast(&Sub::UserFills, &frame);
            }
        }
        if !out.updates.is_empty() && !self.chaos.drop_order_updates {
            let frame = json!({ "channel": "orderUpdates", "data": out.updates });
            let late = self.chaos.late_order_updates_ms;
            // (one that comes after a late frame waits for it: the stream keeps its order)
            if late > 0 || !self.late_updates.is_empty() {
                let last = self.late_updates.back().map_or(0, |(due, _)| *due);
                self.late_updates
                    .push_back(((now_ms() + late).max(last), frame));
            } else {
                self.broadcast(&Sub::OrderUpdates, &frame);
            }
        }
        let mut markets: Vec<usize> = Vec::new();
        for (m, _) in &out.trades {
            if !markets.contains(m) {
                markets.push(*m);
            }
        }
        for m in markets {
            let prints: Vec<Value> = out
                .trades
                .iter()
                .filter(|(at, _)| *at == m)
                .map(|(_, print)| print.clone())
                .collect();
            let market = &mut self.markets[m];
            for print in &prints {
                if market.prints.len() >= RECENT_PRINTS {
                    market.prints.pop_front();
                }
                market.prints.push_back(print.clone());
            }
            let coin = market.def.coin.clone();
            self.broadcast(
                &Sub::Trades(coin),
                &json!({ "channel": "trades", "data": prints }),
            );
        }
        let mut books: Vec<usize> = Vec::new();
        for m in out.books {
            if !books.contains(&m) {
                books.push(m);
            }
        }
        for m in books {
            self.publish_book(m);
        }
    }

    /// A book that changed goes out as an `l2` diff against what subscribers hold (removed levels by
    /// their index there, then new and resized levels by price), as a full `l2Book`, and as a `bbo`
    /// when its top changed.
    fn publish_book(&mut self, m: usize) {
        let (bids, asks) = (self.markets[m].levels(true), self.markets[m].levels(false));
        let (old_bids, old_asks) = self.markets[m].sent.clone();
        let same = |a: &[Level], b: &[Level]| {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.0 == y.0 && x.1 == y.1)
        };
        if same(&bids, &old_bids) && same(&asks, &old_asks) {
            self.markets[m].sent = (bids, asks);
            return;
        }
        let diff = |old: &[Level], new: &[Level]| {
            let removed: Vec<usize> = old
                .iter()
                .enumerate()
                .filter(|(_, l)| !new.iter().any(|n| n.0 == l.0))
                .map(|(i, _)| i)
                .collect();
            let changed: Vec<Value> = new
                .iter()
                .filter(|n| !old.iter().any(|o| o.0 == n.0 && o.1 == n.1))
                .map(|n| json!({ "p": text(n.0), "s": text(n.1) }))
                .collect();
            (removed, changed)
        };
        let (removed_bids, changed_bids) = diff(&old_bids, &bids);
        let (removed_asks, changed_asks) = diff(&old_asks, &asks);
        let top = |levels: &[Level]| levels.first().map(|l| (l.0, l.1));
        let top_changed = top(&old_bids) != top(&bids) || top(&old_asks) != top(&asks);
        let time = self.now();
        let coin = self.markets[m].def.coin.clone();
        self.markets[m].sent = (bids, asks);
        self.markets[m].sent_time = time;
        let update = json!({ "c": coin, "t": time, "l": [changed_bids, changed_asks], "r": [removed_bids, removed_asks] });
        self.broadcast(
            &Sub::L2(coin.clone()),
            &json!({ "channel": "l2", "data": { "u": update } }),
        );
        let snapshot = self.book_snapshot(m);
        self.broadcast(
            &Sub::L2Book(coin.clone()),
            &json!({ "channel": "l2Book", "data": snapshot }),
        );
        if top_changed {
            let frame = self.bbo_frame(m);
            self.broadcast(&Sub::Bbo(coin), &frame);
        }
    }

    fn tick(&mut self) {
        let now = now_ms();
        while self
            .late_updates
            .front()
            .is_some_and(|(due, _)| *due <= now)
        {
            if let Some((_, frame)) = self.late_updates.pop_front() {
                self.broadcast(&Sub::OrderUpdates, &frame);
            }
        }
        if self.dms.is_some_and(|at| now >= at) {
            self.dms = None;
            self.dms_fired += 1;
            let mut out = Outbox::default();
            for m in 0..self.markets.len() {
                for bids in [true, false] {
                    while let Some(i) = self.markets[m].side(bids).iter().position(|o| o.ours) {
                        let order = self.markets[m].side_mut(bids).remove(i);
                        self.finish(m, &order, "scheduledCancel", &mut out);
                        out.books.push(m);
                    }
                }
            }
            self.settle(out);
        }
        if now.saturating_sub(self.last_ctx_ms) >= 1_000 {
            self.last_ctx_ms = now;
            for m in 0..self.markets.len() {
                let (coin, frame) = (self.markets[m].def.coin.clone(), self.ctx_frame(m));
                self.broadcast(&Sub::Ctx(coin), &frame);
            }
            let fast = self.fast_frame();
            self.broadcast(&Sub::Fast, &fast);
            // BTC's top of book changes on a live exchange whatever the test's own market does:
            // once a second here
            if let Some(m) = self.by_coin.get(BEACON_COIN).copied() {
                let beacon = self.bbo_frame(m);
                self.send_beacon(None, &beacon);
            }
        }
        if self.asset_ctxs == AssetCtxsMode::Serve && now.saturating_sub(self.last_dex_ms) >= 5_000
        {
            self.last_dex_ms = now;
            for dex in ["", HIP3_DEX] {
                let frame = self.dex_frame(dex);
                self.broadcast(&Sub::DexCtxs(dex.to_string()), &frame);
            }
        }
        if now.saturating_sub(self.last_pac_ms) >= self.pac_every_ms {
            self.last_pac_ms = now;
            let frame = self.pac_diff();
            self.broadcast(&Sub::Pac, &frame);
        }
        self.drive_market(now);
    }

    /// A resting order of another trader.
    fn quote(&mut self, m: usize, is_buy: bool, px: Decimal, sz: Decimal, out: &mut Outbox) {
        let order = self.market_order(is_buy, px, sz);
        self.markets[m].rest(order);
        out.books.push(m);
    }

    /// Auto-deleveraging: the exchange takes `sz` off the account's position on the market at the
    /// mark price - no order of the account, a fill of direction "Auto-Deleveraging".
    fn adl(&mut self, m: usize, sz: Decimal, out: &mut Outbox) {
        let coin = self.markets[m].def.coin.clone();
        let held = self.positions.get(&coin).map(|p| p.szi).unwrap_or_default();
        if held.is_zero() {
            return;
        }
        let sz = sz.min(held.abs());
        let px = self.markets[m].mark();
        let order = self.market_order(held < Decimal::ZERO, px, sz);
        self.next_tid += 1;
        let (tid, time) = (self.next_tid, self.now());
        self.fill_ours(m, &order, px, sz, true, tid, time, out);
        for wire in [out.fills.last_mut(), self.fills_wire.last_mut()]
            .into_iter()
            .flatten()
        {
            wire["dir"] = json!("Auto-Deleveraging");
        }
    }

    /// An IOC of another trader: takes up to `sz` at `px` or better.
    fn taker(&mut self, m: usize, is_buy: bool, px: Decimal, sz: Decimal, out: &mut Outbox) {
        let mut taker = self.market_order(is_buy, px, sz);
        taker.tif = "Ioc".into();
        self.take(m, &mut taker, out);
    }

    /// Replaces every order of the other traders with these levels; the account's orders stay.
    fn set_book(
        &mut self,
        m: usize,
        bids: &[(Decimal, Decimal)],
        asks: &[(Decimal, Decimal)],
        out: &mut Outbox,
    ) {
        for side in [true, false] {
            self.markets[m].side_mut(side).retain(|o| o.ours);
        }
        for (is_buy, levels) in [(true, bids), (false, asks)] {
            for (px, sz) in levels {
                self.quote(m, is_buy, *px, *sz, out);
            }
        }
        out.books.push(m);
    }

    /// The market moves `pct` percent at once (negative: a crash). The move trades through
    /// everything resting on the way, the account's orders included; the other traders then quote
    /// five levels a side around the new price, and the oracle follows.
    fn shock(&mut self, m: usize, pct: Decimal, out: &mut Outbox) {
        let def = self.markets[m].def.clone();
        let grid = def.grid();
        let down = pct < Decimal::ZERO;
        let center = px::round_px(
            self.markets[m].mark() * (Decimal::ONE + pct / Decimal::ONE_HUNDRED),
            grid,
            Round::Nearest,
        );
        let on_the_way: Decimal = self.markets[m]
            .side(down)
            .iter()
            .filter(|o| if down { o.px >= center } else { o.px <= center })
            .map(|o| o.sz)
            .sum();
        if on_the_way > Decimal::ZERO {
            self.taker(m, !down, center, on_the_way, out);
        }
        let size = px::round_sz(dec("400") / center, def.sz_decimals).max(px::lot(def.sz_decimals));
        let level = |ticks: i32| (px::step_px(center, ticks, grid), size);
        let bids: Vec<(Decimal, Decimal)> = (1..=5).map(|i| level(-(2 * i - 1))).collect();
        let asks: Vec<(Decimal, Decimal)> = (1..=5).map(|i| level(2 * i - 1)).collect();
        self.set_book(m, &bids, &asks, out);
        self.markets[m].def.oracle = center;
        // the contexts go out on the next tick
        self.last_ctx_ms = 0;
    }

    /// Funding of one hour, settled now: a long pays `size x oracle x rate`, a short receives it
    /// (the reverse when the rate is negative), each payment rounded to six decimals. Returns what
    /// the account paid.
    fn pay_funding(&mut self) -> Decimal {
        let open: Vec<(String, Decimal)> = self
            .positions
            .iter()
            .filter(|(_, p)| !p.szi.is_zero())
            .map(|(coin, p)| (coin.clone(), p.szi))
            .collect();
        let mut payments = Vec::new();
        for (coin, szi) in open {
            let Some(&m) = self.by_coin.get(&coin) else {
                continue;
            };
            let def = &self.markets[m].def;
            let received = (-(szi * def.oracle * def.funding)).round_dp(6);
            payments.push((coin, received, szi, def.funding));
        }
        self.settle_funding(payments)
    }

    /// Books the payments of one settlement - (coin, what the account receives, the position, the
    /// rate) - under one timestamp, and pushes them. Returns what the account paid.
    fn settle_funding(&mut self, payments: Vec<(String, Decimal, Decimal, Decimal)>) -> Decimal {
        // every settlement has a time of its own, however fast a test settles
        let time = self.now().max(self.last_funding_ms + 1);
        self.last_funding_ms = time;
        self.clock = self.clock.max(time);
        let (mut paid, mut rows) = (Decimal::ZERO, Vec::new());
        for (coin, received, szi, rate) in payments {
            if let Some(position) = self.positions.get_mut(&coin) {
                position.funding_since_open -= received;
                position.funding_since_change -= received;
            }
            *self.funding_paid.entry(coin.clone()).or_default() -= received;
            paid -= received;
            rows.push(json!({ "time": time, "coin": coin, "usdc": text(received), "szi": text(szi), "fundingRate": text(rate), "nSamples": null }));
        }
        self.perp_usdc -= paid;
        self.funding_rows.extend(rows.iter().cloned());
        if !self.chaos.lose_funding_pushes && !rows.is_empty() {
            let frame = json!({ "channel": "userFundings", "data": { "user": self.user, "fundings": rows } });
            let copies = if self.chaos.duplicate_funding_pushes {
                2
            } else {
                1
            };
            for _ in 0..copies {
                self.broadcast(&Sub::UserFundings, &frame);
            }
        }
        paid
    }

    /// The scripted market of the carry's spot pair (see the module doc).
    fn drive_market(&mut self, now: u64) {
        let Some(&m) = self.by_coin.get(SPOT_COIN) else {
            return;
        };
        let (grid, sz_decimals) = (self.markets[m].def.grid(), self.markets[m].def.sz_decimals);
        let mut out = Outbox::default();
        for (script, bids) in [(0, true), (1, false)] {
            let Some(at) = self.markets[m].side(bids).iter().position(|o| o.ours) else {
                continue;
            };
            let ours = self.markets[m].side(bids)[at].clone();
            let first_seen = *self.seen.entry(ours.oid).or_insert(now);
            // someone joins the level behind the order...
            if !self.joined.contains(&ours.oid) && now.saturating_sub(first_seen) >= JOIN_AFTER_MS {
                self.joined.insert(ours.oid);
                let behind = self.markets[m].side(bids)[at + 1..]
                    .iter()
                    .any(|o| !o.ours && o.px == ours.px);
                if !behind {
                    let order = self.market_order(bids, ours.px, Decimal::ONE);
                    self.markets[m].rest(order);
                    out.books.push(m);
                }
            }
            if self.scripts[script].plan.is_empty() {
                self.scripts[script].plan = PIECES
                    .iter()
                    .map(|share| px::round_sz(ours.orig_sz * dec(share), sz_decimals))
                    .collect();
            }
            // ... someone steps in front of it, once a side...
            let Some(stepped) = self.scripts[script].stepped_ms else {
                if now.saturating_sub(first_seen) >= STEP_IN_FRONT_AFTER_MS {
                    self.scripts[script].stepped_ms = Some(now);
                    self.scripts[script].last_ms = now;
                    let better = px::step_px(ours.px, if bids { 1 } else { -1 }, grid);
                    let crosses = self.markets[m].best(!bids).is_some_and(|best| {
                        if bids {
                            better >= best
                        } else {
                            better <= best
                        }
                    });
                    if !crosses {
                        let order = self.market_order(bids, better, Decimal::ONE);
                        self.markets[m].rest(order);
                        out.books.push(m);
                    }
                }
                continue;
            };
            // ... and once the order is at the best price again, a taker hits it in pieces
            let at_best = self.markets[m].side(bids)[..at]
                .iter()
                .all(|o| o.px == ours.px);
            let ready = self.joined.contains(&ours.oid)
                && (at_best || now.saturating_sub(stepped) >= FOLLOW_WAIT_MS)
                && now.saturating_sub(first_seen) >= REST_BEFORE_PIECE_MS
                && now.saturating_sub(self.scripts[script].last_ms) >= PIECE_EVERY_MS;
            if !ready {
                continue;
            }
            let state = &mut self.scripts[script];
            // the shares of the plan, then whatever is left
            let piece = match state.plan.get(state.done) {
                Some(share) if *share < ours.sz => *share,
                _ => ours.sz,
            };
            state.done += 1;
            state.last_ms = now;
            let ahead: Decimal = self.markets[m].side(bids)[..at].iter().map(|o| o.sz).sum();
            let mut taker = self.market_order(!bids, ours.px, ahead + piece);
            taker.tif = "Ioc".into();
            self.take(m, &mut taker, &mut out);
        }
        self.settle(out);
    }
}

struct NewOrder {
    m: usize,
    is_buy: bool,
    px: Decimal,
    sz: Decimal,
    reduce_only: bool,
    /// `Alo`, `Ioc`, `Gtc`, or `Trigger` for a trigger order
    tif: String,
    cloid: Option<String>,
    builder_tenths: u64,
    /// trigger orders: (trigger price, whether it is a take-profit)
    trigger: Option<(Decimal, bool)>,
}

type Shared = Arc<Mutex<Exchange>>;

fn lock(shared: &Shared) -> MutexGuard<'_, Exchange> {
    shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn delay(shared: &Shared) {
    let ms = lock(shared).latency();
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// The body of a gateway's error page: what a 502 or 503 of the exchange's front end carries.
fn fault(status: u16) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    (
        status,
        format!("<html><body><h1>{status}</h1></body></html>"),
    )
        .into_response()
}

/// How long a held `metaAndAssetCtxs` waits for its release at the most.
const META_HOLD_MAX: Duration = Duration::from_secs(60);

/// The candles of a market that trades every second, in the range asked for.
fn living_candles(req: &Value) -> Value {
    let name = req["interval"].as_str().unwrap_or("1m");
    let step = hl_core::client::ip_weight::interval_ms(name).unwrap_or(60_000);
    let now = hl_core::now_ms();
    let end = req["endTime"].as_u64().unwrap_or(now).min(now);
    let first = req["startTime"].as_u64().unwrap_or(0).div_ceil(step);
    let rows = (first..=end / step).map(|i| {
        let t = i * step;
        let px = 100.0 + (i % 17) as f64;
        json!({
            "t": t, "T": t + step - 1, "s": req["coin"], "i": name, "o": px.to_string(),
            "h": (px + 2.0).to_string(), "l": (px - 1.0).to_string(), "c": (px + 1.0).to_string(),
            "v": "5.0", "n": (now - t).min(step) / 1_000,
        })
    });
    json!(rows.collect::<Vec<_>>())
}

async fn info(State(shared): State<Shared>, body: Bytes) -> Response {
    delay(&shared).await;
    if let Ok(request) = serde_json::from_slice::<Value>(&body) {
        let mute = |exchange: &Exchange| {
            let dex = request["dex"].as_str().unwrap_or_default();
            request["type"] == "frontendOpenOrders" && exchange.chaos.mute_dexes.contains(dex)
        };
        while mute(&lock(&shared)) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    // the metadata read of a dex: counted while it is open, held while a test holds its dex
    let mut meta: Option<String> = None;
    let mut candles = false;
    let answer = match serde_json::from_slice::<Value>(&body) {
        Ok(request) => {
            candles = request["type"] == "candleSnapshot";
            let mut exchange = lock(&shared);
            let kind = request["type"].as_str().unwrap_or_default();
            let user = request["user"].as_str().map(str::to_ascii_lowercase);
            let meta_refused = if kind == "metaAndAssetCtxs" {
                let dex = request["dex"].as_str().unwrap_or_default().to_string();
                let refused = match exchange.chaos.meta_refusals.get_mut(&dex) {
                    Some(left) if *left > 0 => {
                        *left -= 1;
                        true
                    }
                    _ => false,
                };
                // the HIP-3 dexes only: the main dex is not one of those a start reads in turn
                if !dex.is_empty() {
                    exchange.chaos.meta_open += 1;
                    exchange.chaos.meta_peak =
                        exchange.chaos.meta_peak.max(exchange.chaos.meta_open);
                    meta = Some(dex);
                }
                refused
            } else {
                false
            };
            let failing =
                exchange.chaos.info_http.iter().position(|(k, u, _)| {
                    (k.is_empty() || k == kind) && (u.is_none() || *u == user)
                });
            // a dex that does not answer: the account's requests about it only (its market data
            // goes on), and none of the counted refusals is spent on it
            let dead = user.is_some()
                && request["dex"]
                    .as_str()
                    .is_some_and(|dex| exchange.chaos.dead_dexes.contains(dex));
            let refused = if dead || meta_refused {
                Some((String::new(), None, 502))
            } else {
                failing.and_then(|i| exchange.chaos.info_http.remove(i))
            };
            match refused {
                Some((_, _, status)) => {
                    exchange.info_log.push(MockInfo {
                        request: request.clone(),
                        rows: None,
                    });
                    *exchange.coverage.info.entry(kind.to_string()).or_default() += 1;
                    if let Some(user) = user {
                        *exchange.coverage.info_users.entry(user).or_default() += 1;
                    }
                    drop(exchange);
                    if meta.is_some() {
                        lock(&shared).chaos.meta_open -= 1;
                    }
                    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
                    return (status, "refused by the test").into_response();
                }
                None => {
                    let answer = exchange.info(&request);
                    let rows = answer
                        .as_ref()
                        .ok()
                        .and_then(|value| value.as_array().map(Vec::len));
                    exchange.info_log.push(MockInfo {
                        request: request.clone(),
                        rows,
                    });
                    answer
                }
            }
        }
        Err(e) => Err(format!("Failed to deserialize the JSON body: {e}")),
    };
    if let Some(dex) = meta {
        let held_until = Instant::now() + META_HOLD_MAX;
        while lock(&shared).chaos.meta_held.contains(&dex) && Instant::now() < held_until {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        lock(&shared).chaos.meta_open -= 1;
    }
    let slow = {
        let chaos = &mut lock(&shared).chaos;
        let slow = if candles { chaos.candle_delay_ms } else { 0 };
        chaos.candles_waiting += usize::from(slow > 0);
        slow
    };
    if slow > 0 {
        tokio::time::sleep(Duration::from_millis(slow)).await;
        lock(&shared).chaos.candles_waiting -= 1;
    }
    delay(&shared).await;
    match answer {
        Ok(value) => axum::Json(value).into_response(),
        Err(message) => (StatusCode::UNPROCESSABLE_ENTITY, message).into_response(),
    }
}

async fn exchange(State(shared): State<Shared>, body: Bytes) -> Response {
    delay(&shared).await;
    let arrival = lock(&shared).chaos.arrival_delay_ms;
    if arrival > 0 {
        tokio::time::sleep(Duration::from_millis(arrival)).await;
    }
    let (answer, lost, hold_ms) = match serde_json::from_slice::<Value>(&body) {
        Ok(request) => {
            let mut exchange = lock(&shared);
            let time = exchange.now();
            let failing = exchange.chaos.exchange_http.pop_front();
            let status = failing.map_or(200, |(status, _)| status);
            let first = &request["action"]["orders"][0]["a"];
            let market = first
                .as_u64()
                .and_then(|asset| exchange.by_asset.get(&(asset as u32)).copied());
            let touch = market.map_or((None, None), |m| {
                (
                    exchange.markets[m].best(true),
                    exchange.markets[m].best(false),
                )
            });
            exchange.requests.push(MockRequest {
                time,
                action: request["action"].clone(),
                status,
                expires_after: request["expiresAfter"].as_u64(),
                touch,
                answer: Value::Null,
            });
            // a request the gateway turned away never reaches the matching engine; one whose
            // answer is lost does
            let answer = match failing {
                Some((_, false)) => Value::Null,
                _ => {
                    let mut out = Outbox::default();
                    let answer = exchange.exchange(&request, &mut out);
                    exchange.settle(out);
                    if let Some(logged) = exchange.requests.last_mut() {
                        logged.answer = answer.clone();
                    }
                    answer
                }
            };
            (
                answer,
                failing.map(|(status, _)| status).filter(|s| *s != 200),
                exchange.chaos.answer_delay_ms,
            )
        }
        Err(e) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("Failed to deserialize the JSON body: {e}"),
            )
                .into_response()
        }
    };
    delay(&shared).await;
    if hold_ms > 0 {
        tokio::time::sleep(Duration::from_millis(hold_ms)).await;
    }
    match lost {
        Some(status) => fault(status),
        None => axum::Json(answer).into_response(),
    }
}

/// A frame that is never written: the writer closes the socket when it comes to it.
const KICK: &str = "\u{0}kick";

async fn socket(State(shared): State<Shared>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| connection(shared, socket))
}

async fn connection(shared: Shared, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<(u64, String)>();
    let id = lock(&shared).connect(tx);
    // in order, each frame no earlier than its due time (a late frame holds up the next, as on TCP)
    let writer = tokio::spawn(async move {
        while let Some((due, frame)) = rx.recv().await {
            let wait = due.saturating_sub(now_ms());
            if wait > 0 {
                tokio::time::sleep(Duration::from_millis(wait)).await;
            }
            if frame == KICK {
                let _ = sink.send(Message::Close(None)).await;
                break;
            }
            if sink.send(Message::Text(frame)).await.is_err() {
                break;
            }
        }
    });
    while let Some(Ok(message)) = stream.next().await {
        match message {
            Message::Text(text) => lock(&shared).on_text(id, &text),
            Message::Close(_) => break,
            _ => {}
        }
    }
    lock(&shared).disconnect(id);
    writer.abort();
}

/// A listener on a local port that no mock of this process has had.
///
/// The system hands out port 0 from a ring (16,384 ports on Windows) and the tests use ports
/// fast (measured 2026-12-09: 12,935 in one minute of a run), so a port does come back to a later
/// mock: in one run of two, 2 of the 158 mocks got a port another mock had had less than a second
/// before. What the process keeps per host is kept under `http://127.0.0.1:<port>`: the request
/// meter of the last minute (`hl_core::client::ip_weight`) and the markets one core hands the
/// next for ten. A mock on such a port started with the earlier mock's weight on its meter -
/// enough, now and then, for a read that waits for room to be refused ("Hyperliquid's request
/// budget is busy"), which is how `refresh_markets_finds_a_listing_made_after_the_start` failed
/// once in a whole run and never alone.
async fn fresh_listener() -> tokio::net::TcpListener {
    static HAD: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();
    // a listener on a port that was had is held until another is found: the system moves on
    let mut held = Vec::new();
    loop {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a free local port");
        let port = listener.local_addr().expect("a bound port").port();
        let new = HAD
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(port);
        if new {
            return listener;
        }
        held.push(listener);
    }
}

/// A running mock exchange. Dropping it stops the server.
pub(crate) struct MockExchange {
    shared: Shared,
    /// `http://127.0.0.1:<port>`
    pub api_url: String,
    /// `ws://127.0.0.1:<port>/ws`
    pub ws_url: String,
    tasks: Vec<JoinHandle<()>>,
}

impl MockExchange {
    /// Serves the exchange for `user` (the account), which approved `agent`, on a free local port.
    pub(crate) async fn start(user: &str, agent: &str) -> MockExchange {
        let shared: Shared = Arc::new(Mutex::new(Exchange::new(user, agent)));
        let router = Router::new()
            .route("/info", post(info))
            .route("/exchange", post(exchange))
            .route("/ws", get(socket))
            .with_state(shared.clone());
        let listener = fresh_listener().await;
        let port = listener.local_addr().expect("a bound port").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let clock = shared.clone();
        let ticker = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(TICK_MS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                lock(&clock).tick();
            }
        });
        MockExchange {
            shared,
            api_url: format!("http://127.0.0.1:{port}"),
            ws_url: format!("ws://127.0.0.1:{port}/ws"),
            tasks: vec![server, ticker],
        }
    }

    /// Every fill of the account, in the order they happened.
    pub(crate) fn fills(&self) -> Vec<MockFill> {
        lock(&self.shared).fills.clone()
    }

    /// Orders of the account resting on any book.
    pub(crate) fn open_orders(&self) -> usize {
        lock(&self.shared)
            .markets
            .iter()
            .map(|m| {
                m.bids
                    .iter()
                    .chain(m.asks.iter())
                    .filter(|o| o.ours)
                    .count()
            })
            .sum()
    }

    /// Open perp positions: (coin, signed size).
    pub(crate) fn perp_positions(&self) -> Vec<(String, Decimal)> {
        lock(&self.shared)
            .positions
            .iter()
            .filter(|(_, p)| !p.szi.is_zero())
            .map(|(coin, p)| (coin.clone(), p.szi))
            .collect()
    }

    /// The account's spot balance of a token (`USDC`, `HYPE`).
    pub(crate) fn spot_total(&self, name: &str) -> Decimal {
        let exchange = lock(&self.shared);
        let token = exchange.tokens.iter().find(|t| t.1 == name).map(|t| t.0);
        token
            .and_then(|t| exchange.spot.get(&t))
            .map(|b| b.total)
            .unwrap_or_default()
    }

    /// Every `scheduleCancel` accepted (`None`: disarmed), the deadline armed now, and how often
    /// the switch fired.
    pub(crate) fn dead_mans_switch(&self) -> (Vec<Option<u64>>, Option<u64>, u32) {
        let exchange = lock(&self.shared);
        (exchange.dms_log.clone(), exchange.dms, exchange.dms_fired)
    }

    pub(crate) fn coverage(&self) -> Coverage {
        lock(&self.shared).coverage.clone()
    }

    /// Whether some connection holds the subscription `kind` for `key` now (a coin; for the
    /// account's own feeds the key is ignored). What a test waits for before it makes the mock
    /// say something the desk has to hear: a print or a book sent before the desk's subscription
    /// is registered on the mock's side reaches no one, and under load that is a matter of
    /// milliseconds either way.
    pub(crate) fn is_subscribed(&self, kind: &str, key: &str) -> bool {
        let wanted = match kind {
            "trades" => Sub::Trades(key.to_string()),
            "l2Book" => Sub::L2Book(key.to_string()),
            "bbo" => Sub::Bbo(key.to_string()),
            "orderUpdates" => Sub::OrderUpdates,
            "userFills" => Sub::UserFills,
            "userFundings" => Sub::UserFundings,
            "pac" => Sub::Pac,
            "fastAssetCtxs" => Sub::Fast,
            "assetCtxs" => Sub::DexCtxs(key.to_string()),
            other => panic!("the mock does not follow subscriptions of {other}"),
        };
        lock(&self.shared)
            .conns
            .iter()
            .any(|conn| conn.subs.contains(&wanted))
    }

    /// Runs `act` on the exchange with the market of `coin`, then pushes what it changed.
    fn with_market<T>(
        &self,
        coin: &str,
        act: impl FnOnce(&mut Exchange, usize, &mut Outbox) -> T,
    ) -> T {
        let mut exchange = lock(&self.shared);
        let m = *exchange
            .by_coin
            .get(coin)
            .unwrap_or_else(|| panic!("the mock has no market {coin}"));
        let mut out = Outbox::default();
        let result = act(&mut exchange, m, &mut out);
        exchange.settle(out);
        result
    }

    /// Another trader rests `sz` at `px`.
    pub(crate) fn quote(&self, coin: &str, is_buy: bool, px: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| {
            exchange.quote(m, is_buy, dec(px), dec(sz), out)
        });
    }

    /// Another trader takes up to `sz` at `px` or better (an IOC).
    pub(crate) fn taker(&self, coin: &str, is_buy: bool, px: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| {
            exchange.taker(m, is_buy, dec(px), dec(sz), out)
        });
    }

    /// The trader at `address` takes up to `sz` at `px` or better: the prints name it, and its
    /// position (`clearinghouseState` of the address) moves with them.
    pub(crate) fn taker_as(&self, address: &str, coin: &str, is_buy: bool, px: &str, sz: &str) {
        let address = address.to_ascii_lowercase();
        self.with_market(coin, |exchange, m, out| {
            let mut taker = exchange.market_order(is_buy, dec(px), dec(sz));
            taker.tif = "Ioc".into();
            taker.owner = Some(address.clone());
            exchange.others.entry(address).or_default();
            exchange.take(m, &mut taker, out);
        });
    }

    /// The liquidation price `clearinghouseState` reports for the position of `address` on `coin`.
    pub(crate) fn set_liquidation(&self, address: &str, coin: &str, px: Option<&str>) {
        let mut exchange = lock(&self.shared);
        let held = exchange
            .others
            .entry(address.to_ascii_lowercase())
            .or_default()
            .entry(coin.to_string())
            .or_insert((Decimal::ZERO, None));
        held.1 = px.map(dec);
    }

    /// The account the mock is the exchange of (lowercase hex).
    pub(crate) fn user(&self) -> String {
        lock(&self.shared).user.clone()
    }

    /// The sub-accounts `subAccounts` lists for the master at `master`.
    pub(crate) fn set_sub_accounts(&self, master: &str, subs: Vec<MockSub>) {
        let subs = subs
            .into_iter()
            .map(|sub| MockSub {
                address: sub.address.to_ascii_lowercase(),
                ..sub
            })
            .collect();
        lock(&self.shared)
            .sub_accounts
            .insert(master.to_ascii_lowercase(), subs);
    }

    /// A fill of the account from earlier days, as `userFillsByTime` lists it (in its place by time).
    /// Nothing is pushed to the desk: it only learns of it by asking. Returns its trade id.
    pub(crate) fn add_history_fill(
        &self,
        coin: &str,
        is_buy: bool,
        px: &str,
        sz: &str,
        time: u64,
    ) -> u64 {
        let mut exchange = lock(&self.shared);
        let tid = 9_000_000 + exchange.fills_wire.len() as u64;
        let row = json!({
            "coin": coin, "px": px, "sz": sz, "side": if is_buy { "B" } else { "A" }, "time": time,
            "startPosition": "0.0", "dir": if is_buy { "Open Long" } else { "Close Long" }, "closedPnl": "0.0",
            "hash": hash(tid), "oid": tid + 1, "crossed": false, "fee": "0.0063", "tid": tid, "feeToken": "USDC", "twapId": null,
        });
        let at = exchange
            .fills_wire
            .iter()
            .position(|f| f["time"].as_u64().is_some_and(|t| t > time))
            .unwrap_or(exchange.fills_wire.len());
        exchange.fills_wire.insert(at, row);
        tid
    }

    /// What `userFillsByTime` answers about the trader at `address` (wire rows, oldest first).
    pub(crate) fn set_fills_of(&self, address: &str, fills: Vec<Value>) {
        lock(&self.shared)
            .other_fills
            .insert(address.to_ascii_lowercase(), fills);
    }

    /// The next `times` `/info` requests of type `kind` (`""`: any) about `user` (`None`: anyone)
    /// are answered with `status`.
    pub(crate) fn fail_info(&self, kind: &str, user: Option<&str>, status: u16, times: usize) {
        let mut exchange = lock(&self.shared);
        let user = user.map(str::to_ascii_lowercase);
        for _ in 0..times {
            exchange
                .chaos
                .info_http
                .push_back((kind.to_string(), user.clone(), status));
        }
    }

    /// The account's fills as the exchange lists them, oldest first.
    pub(crate) fn fills_listed(&self) -> Vec<Value> {
        lock(&self.shared).fills_wire.clone()
    }

    /// The account's newest fill again `n` times, each a millisecond after the one before, with trade ids of their own:
    /// a stretch of trades made elsewhere (the position stays as it is). Nobody is told.
    pub(crate) fn traded_elsewhere(&self, n: u64) {
        // no id of this desk on any of them: a test starts its desks in one process, and their ids carry one session
        for row in &mut lock(&self.shared).fills_wire {
            row.as_object_mut().unwrap().remove("cloid");
        }
        self.traded_after(n);
    }

    /// [`Self::traded_elsewhere`] that leaves the fills before it their ids.
    pub(crate) fn traded_after(&self, n: u64) {
        let mut exchange = lock(&self.shared);
        let last = exchange.fills_wire.last().cloned().expect("a fill");
        let (time, tid) = (
            last["time"].as_u64().unwrap(),
            last["tid"].as_u64().unwrap(),
        );
        for i in 1..=n {
            let mut row = last.clone();
            row["time"] = json!(time + i);
            row["tid"] = json!(tid + 1_000_000 + i);
            // another client sends no id of this desk
            row.as_object_mut().unwrap().remove("cloid");
            exchange.fills_wire.push(row);
        }
    }

    /// Every socket open now goes silent and stays open: the TCP connection lives, the mock keeps
    /// reading it, and writes nothing more to it (no data, no pong). A connection opened later is
    /// served as usual, so a client that drops the silent one and connects again gets its data
    /// back. Answers how many sockets were silenced.
    pub(crate) fn silence_sockets(&self) -> usize {
        let mut exchange = lock(&self.shared);
        let mut silenced = 0;
        for conn in exchange.conns.iter_mut().filter(|c| !c.silent) {
            conn.silent = true;
            silenced += 1;
        }
        silenced
    }

    /// The fan-out of the exchange stalls (`on`): no stream writes anything any more - books,
    /// trades, contexts, the account's streams, the beacon - while every socket stays open and
    /// `ping` is still answered with `pong`. A new connection gets its subscription snapshots
    /// and then the same silence.
    pub(crate) fn stall_streams(&self, on: bool) {
        lock(&self.shared).stalled = on;
    }

    /// A quiet market (`on`): the mock writes no data of the followed markets to any socket and
    /// still answers `ping` with `pong`, as the exchange does on a market where nothing happens.
    /// The beacon (BTC's `bbo`) keeps coming: the rest of the exchange goes on trading.
    pub(crate) fn quiet_market(&self, on: bool) {
        lock(&self.shared).quiet = on;
    }

    /// The sockets of the mock: (opened since the start, open now, of those silent).
    pub(crate) fn sockets(&self) -> (u64, usize, usize) {
        let exchange = lock(&self.shared);
        (
            exchange.next_conn - 1,
            exchange.conns.len(),
            exchange.conns.iter().filter(|c| c.silent).count(),
        )
    }

    /// `/info` answers normally again.
    pub(crate) fn heal_info(&self) {
        let mut exchange = lock(&self.shared);
        exchange.chaos.info_http.clear();
        exchange.chaos.dead_dexes.clear();
    }

    /// The account's `/info` requests that name `dex` (`clearinghouseState`,
    /// `frontendOpenOrders`; `""` is the validator dex) are answered with 502 while `on`: the dex
    /// trades on, and nothing can be read of the account there.
    pub(crate) fn fail_dex(&self, dex: &str, on: bool) {
        let mut exchange = lock(&self.shared);
        if on {
            exchange.chaos.dead_dexes.insert(dex.to_string());
        } else {
            exchange.chaos.dead_dexes.remove(dex);
        }
    }

    /// The `frontendOpenOrders` of `dex` is held while `on`: the request is taken and stays open,
    /// as with a node that hangs. Its client gives up at its own timeout.
    pub(crate) fn mute_dex(&self, dex: &str, on: bool) {
        let mut exchange = lock(&self.shared);
        if on {
            exchange.chaos.mute_dexes.insert(dex.to_string());
        } else {
            exchange.chaos.mute_dexes.remove(dex);
        }
    }

    /// The `metaAndAssetCtxs` of the HIP-3 dex `dex` is held while `on`: the request is taken
    /// and stays open, the answer goes out when the dex is released.
    pub(crate) fn hold_meta(&self, dex: &str, on: bool) {
        let mut exchange = lock(&self.shared);
        if on {
            exchange.chaos.meta_held.insert(dex.to_string());
        } else {
            exchange.chaos.meta_held.remove(dex);
        }
    }

    /// The next `times` `metaAndAssetCtxs` reads of `dex` are answered with 502.
    pub(crate) fn refuse_meta(&self, dex: &str, times: usize) {
        lock(&self.shared)
            .chaos
            .meta_refusals
            .insert(dex.to_string(), times);
    }

    /// `metaAndAssetCtxs` reads of HIP-3 dexes open now, and the most that were open at once.
    pub(crate) fn meta_open(&self) -> (usize, usize) {
        let exchange = lock(&self.shared);
        (exchange.chaos.meta_open, exchange.chaos.meta_peak)
    }

    /// `/info` requests about `user` answered so far (those refused by a test included).
    pub(crate) fn info_about(&self, user: &str) -> u64 {
        lock(&self.shared)
            .coverage
            .info_users
            .get(&user.to_ascii_lowercase())
            .copied()
            .unwrap_or(0)
    }

    /// The other traders' orders on `coin` become exactly these (price, size) levels.
    pub(crate) fn set_book(&self, coin: &str, bids: &[(&str, &str)], asks: &[(&str, &str)]) {
        let levels = |side: &[(&str, &str)]| {
            side.iter()
                .map(|(px, sz)| (dec(px), dec(sz)))
                .collect::<Vec<_>>()
        };
        self.with_market(coin, |exchange, m, out| {
            exchange.set_book(m, &levels(bids), &levels(asks), out)
        });
    }

    /// Auto-deleveraging takes `sz` off the account's position on `coin` at the mark price.
    pub(crate) fn adl(&self, coin: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| exchange.adl(m, dec(sz), out));
    }

    /// The market moves `pct` percent at once, through every order on the way (see `Exchange::shock`).
    pub(crate) fn shock(&self, coin: &str, pct: &str) {
        self.with_market(coin, |exchange, m, out| exchange.shock(m, dec(pct), out));
    }

    /// (best bid, best ask) of a market.
    pub(crate) fn bbo(&self, coin: &str) -> (Option<Decimal>, Option<Decimal>) {
        let exchange = lock(&self.shared);
        let market = &exchange.markets[exchange.by_coin[coin]];
        (market.best(true), market.best(false))
    }

    /// The account's resting orders and triggers, every market.
    pub(crate) fn orders(&self) -> Vec<MockOrder> {
        let exchange = lock(&self.shared);
        let view = |m: usize, o: &Order, trigger_px: Option<Decimal>| MockOrder {
            coin: exchange.markets[m].def.coin.clone(),
            oid: o.oid,
            is_buy: o.is_buy,
            px: o.px,
            sz: o.sz,
            reduce_only: o.reduce_only,
            builder_tenths: o.builder_tenths,
            trigger_px,
        };
        let mut out = Vec::new();
        for (m, market) in exchange.markets.iter().enumerate() {
            out.extend(
                market
                    .bids
                    .iter()
                    .chain(market.asks.iter())
                    .filter(|o| o.ours)
                    .map(|o| view(m, o, None)),
            );
        }
        out.extend(
            exchange
                .triggers
                .iter()
                .map(|t| view(t.m, &t.order, Some(t.trigger_px))),
        );
        out
    }

    /// `coin` trades once a second from now on: `n` of a candle is how many seconds of it have passed.
    pub(crate) fn trade_every_second(&self, coin: &str) {
        lock(&self.shared).living.insert(coin.to_string());
    }

    /// The candles `candleSnapshot` answers for `coin`: `(open time, o, h, l, c, volume)` of
    /// one-minute bars.
    pub(crate) fn set_candles(&self, coin: &str, bars: &[(u64, f64, f64, f64, f64, f64)]) {
        let rows = bars
            .iter()
            .map(|&(t, o, h, l, c, v)| {
                json!({
                    "t": t, "T": t + 59_999, "s": coin, "i": "1m", "o": o.to_string(),
                    "h": h.to_string(), "l": l.to_string(), "c": c.to_string(),
                    "v": v.to_string(), "n": 1,
                })
            })
            .collect();
        lock(&self.shared).candles.insert(coin.to_string(), rows);
    }

    /// The account's signed position on a perp.
    pub(crate) fn position(&self, coin: &str) -> Decimal {
        lock(&self.shared)
            .positions
            .get(coin)
            .map(|p| p.szi)
            .unwrap_or_default()
    }

    /// Every `/exchange` request so far, in the order they arrived.
    pub(crate) fn requests(&self) -> Vec<MockRequest> {
        lock(&self.shared).requests.clone()
    }

    /// Every `/info` request so far, in the order they arrived.
    pub(crate) fn info_requests(&self) -> Vec<MockInfo> {
        lock(&self.shared).info_log.clone()
    }

    /// The next `times` orders on `coin` (of that time-in-force only, if given; `Trigger` for a
    /// trigger order) are refused with `text`, elements of a `batchModify` included.
    pub(crate) fn refuse(&self, coin: &str, tif: Option<&'static str>, text: &str, times: usize) {
        let mut exchange = lock(&self.shared);
        let m = exchange.by_coin[coin];
        exchange.chaos.refusals.push(Refusal {
            m,
            tif,
            text: text.to_string(),
            left: times.max(1),
        });
    }

    /// The next `times` requests that carry more than one order (or more than one cancel) are
    /// refused whole, as Hyperliquid refuses a payload at pre-validation: ONE error in `statuses`
    /// for all of its elements, and none of them is placed or canceled.
    pub(crate) fn refuse_batch(&self, text: &str, times: usize) {
        lock(&self.shared)
            .chaos
            .batch_refusals
            .extend(std::iter::repeat_n(text.to_string(), times.max(1)));
    }

    /// Drops the refusals and the HTTP faults still queued.
    pub(crate) fn heal(&self) {
        let mut exchange = lock(&self.shared);
        exchange.chaos.batch_refusals.clear();
        exchange.chaos.refusals.clear();
        exchange.chaos.exchange_http.clear();
    }

    /// The account's trigger orders resting off the book.
    pub(crate) fn open_triggers(&self) -> usize {
        lock(&self.shared).triggers.len()
    }

    /// The next `times` `/exchange` requests are answered with HTTP `status`. `applied`: the
    /// exchange executes the action and only the answer is lost. Status 200 is a request answered as
    /// ever, before those that fail.
    pub(crate) fn fail_exchange(&self, status: u16, times: usize, applied: bool) {
        lock(&self.shared)
            .chaos
            .exchange_http
            .extend(std::iter::repeat_n((status, applied), times));
    }

    /// The account revoked the builder's approval (`on`): an order that carries a builder code is
    /// refused with Hyperliquid's words, one without is taken.
    pub(crate) fn revoke_builder(&self, on: bool) {
        lock(&self.shared).chaos.builder_revoked = on;
    }

    /// The exchange forgets the agent wallet (`on`): every signed action is refused with
    /// "User or API Wallet ... does not exist."
    pub(crate) fn forget_agent(&self, on: bool) {
        lock(&self.shared).chaos.agent_gone = on;
    }

    /// The `/exchange` requests that arrived while the agent was forgotten.
    /// `/exchange` requests take `ms` more to arrive (0: as usual).
    pub(crate) fn delay_arrival(&self, ms: u64) {
        lock(&self.shared).chaos.arrival_delay_ms = ms;
    }

    /// The exchange's clock runs `ms` ahead of this machine's (negative: behind): the `time` of
    /// its frames and the time an `expiresAfter` is judged by.
    pub(crate) fn skew_clock(&self, ms: i64) {
        lock(&self.shared).chaos.clock_offset_ms = ms;
    }

    /// (actions refused for arriving after their `expiresAfter`, what they cost of the
    /// address-based rate limit: five per action).
    pub(crate) fn expired_refusals(&self) -> (u64, u64) {
        let exchange = lock(&self.shared);
        (
            exchange.chaos.expired_refusals,
            exchange.chaos.expired_weight,
        )
    }

    pub(crate) fn agent_gone_hits(&self) -> u64 {
        lock(&self.shared).chaos.agent_gone_hits
    }

    /// Whether a `batchModify` keeps the builder fee of the order it replaces (the mock drops it
    /// unless told otherwise).
    pub(crate) fn modify_keeps_builder(&self, on: bool) {
        lock(&self.shared).chaos.modify_keeps_builder = on;
    }

    /// A taker fills `sz` of the order the next `batchModify` on `coin` replaces, before the
    /// exchange applies it. `sweep_replacement`: a second taker fills the replacement in full the
    /// moment it rests.
    pub(crate) fn race_next_modify(&self, coin: &str, sz: &str, sweep_replacement: bool) {
        let mut exchange = lock(&self.shared);
        let m = exchange.by_coin[coin];
        exchange.chaos.modify_race = Some((m, dec(sz), sweep_replacement));
    }

    /// Every `userFills` push goes out twice.
    pub(crate) fn duplicate_fills(&self, on: bool) {
        lock(&self.shared).chaos.duplicate_fills = on;
    }

    /// `userFills` pushes are lost while on.
    pub(crate) fn drop_fills(&self, on: bool) {
        lock(&self.shared).chaos.drop_fills = on;
    }

    /// `orderUpdates` pushes are lost while on.
    pub(crate) fn drop_order_updates(&self, on: bool) {
        lock(&self.shared).chaos.drop_order_updates = on;
    }

    /// `orderUpdates` pushes come `ms` later than they would (0: on time again). Nothing is lost: a frame that is
    /// late says "open" of an order that has been filled, moved or canceled meanwhile.
    pub(crate) fn late_order_updates(&self, ms: u64) {
        lock(&self.shared).chaos.late_order_updates_ms = ms;
    }

    /// The exchange's price corridor: an order priced more than `pct` percent from the oracle is
    /// refused (`None`: no corridor, as before). `numbered`: with "Order price cannot be more
    /// than N% away from the reference price"; otherwise with "Order price too far from oracle".
    pub(crate) fn price_band(&self, pct: Option<&str>, numbered: bool) {
        lock(&self.shared).chaos.price_band =
            pct.map(|pct| (dec(pct) / Decimal::ONE_HUNDRED, numbered));
    }

    /// The asset number of a market on the wire.
    pub(crate) fn asset(&self, coin: &str) -> u64 {
        let exchange = lock(&self.shared);
        u64::from(exchange.markets[exchange.by_coin[coin]].def.asset)
    }

    /// The oracle price of a market.
    pub(crate) fn oracle(&self, coin: &str) -> Decimal {
        let exchange = lock(&self.shared);
        exchange.markets[exchange.by_coin[coin]].def.oracle
    }

    /// Answers of `/exchange` are held `ms` longer than the pushes of what they did.
    /// Answers of `candleSnapshot` wait `ms` more from now on.
    pub(crate) fn delay_candles(&self, ms: u64) {
        lock(&self.shared).chaos.candle_delay_ms = ms;
    }

    /// The reads of candles that wait for their answer now.
    pub(crate) fn candles_waiting(&self) -> usize {
        lock(&self.shared).chaos.candles_waiting
    }

    pub(crate) fn delay_answers(&self, ms: u64) {
        lock(&self.shared).chaos.answer_delay_ms = ms;
    }

    /// `clearinghouseState` keeps answering the account as it is now for `ms`.
    pub(crate) fn freeze_account(&self, ms: u64) {
        let mut exchange = lock(&self.shared);
        let now = exchange.now();
        let states = ["", HIP3_DEX]
            .into_iter()
            .map(|dex| (dex.to_string(), exchange.clearinghouse(true, now, dex)))
            .collect();
        exchange.chaos.frozen_account = Some((now + ms, states));
    }

    /// `userRateLimit` reports `left` requests left of the budget (`None`: the real count again).
    pub(crate) fn requests_left(&self, left: Option<u64>) {
        lock(&self.shared).chaos.rate_used = left.map(|left| RATE_CAP.saturating_sub(left));
    }

    /// The account's 14-day volume as `userFees` lists it: `days` daily rows of `cross` and
    /// `add` each (USD, as the wire has them), oldest first.
    pub(crate) fn set_daily_volume(&self, days: usize, cross: &str, add: &str) {
        lock(&self.shared).daily_vlm = (0..days)
            .map(|day| {
                (
                    format!("2026-11-{:02}", day + 1),
                    cross.to_string(),
                    add.to_string(),
                )
            })
            .collect();
    }

    /// `perpDexs` lists `count` more HIP-3 dexes ([`MORE_DEXES`]) from now on: set before the desk
    /// starts, it discovers `2 + count` dexes (nine more make mainnet's eleven).
    pub(crate) fn list_more_dexes(&self, count: usize) {
        lock(&self.shared).more_dexes = count.min(MORE_DEXES.len());
    }

    /// The referral program's view of the account: the code it is bound to (`None`: none), and
    /// its cumulative volume.
    pub(crate) fn set_referral(&self, code: Option<&str>, cum_vlm: &str) {
        let mut exchange = lock(&self.shared);
        exchange.referral_code = code.map(str::to_string);
        exchange.cum_vlm = cum_vlm.to_string();
    }

    /// `setReferrer` is refused with `text` (`None`: as the exchange would) from now on.
    pub(crate) fn refuse_referrer(&self, text: Option<&str>) {
        lock(&self.shared).referrer_refusal = text.map(str::to_string);
    }

    /// The code the account is bound to now.
    pub(crate) fn referral_code(&self) -> Option<String> {
        lock(&self.shared).referral_code.clone()
    }

    /// The hourly funding rate of a perp from now on.
    pub(crate) fn set_funding(&self, coin: &str, rate: &str) {
        let mut exchange = lock(&self.shared);
        let m = exchange.by_coin[coin];
        exchange.markets[m].def.funding = dec(rate);
        exchange.last_ctx_ms = 0;
        exchange.last_dex_ms = 0;
        exchange.last_pac_ms = 0;
    }

    /// `assetCtxs` stops answering: a subscription to it gets its response and nothing else, no
    /// snapshot and no push. `false`: it is served again.
    pub(crate) fn silence_asset_ctxs(&self, on: bool) {
        lock(&self.shared).asset_ctxs = if on {
            AssetCtxsMode::Silent
        } else {
            AssetCtxsMode::Serve
        };
    }

    /// `assetCtxs` is refused: a subscription to it is answered with an `error` frame ("Invalid
    /// subscription"), as the exchange answers a stream it does not have. `false`: it is served again.
    pub(crate) fn refuse_asset_ctxs(&self, on: bool) {
        lock(&self.shared).asset_ctxs = if on {
            AssetCtxsMode::Refuse
        } else {
            AssetCtxsMode::Serve
        };
    }

    /// How many subscriptions to `assetCtxs` were refused.
    pub(crate) fn asset_ctxs_refusals(&self) -> u64 {
        lock(&self.shared).asset_ctxs_refused
    }

    /// How often the `pac` stream pushes (the exchange: about every five seconds).
    pub(crate) fn set_pac_every(&self, ms: u64) {
        let mut exchange = lock(&self.shared);
        exchange.pac_every_ms = ms;
        exchange.last_pac_ms = 0;
    }

    /// Settles one hour of funding on every open position; returns what the account paid in USDC
    /// (negative: it received).
    pub(crate) fn pay_funding(&self) -> Decimal {
        lock(&self.shared).pay_funding()
    }

    /// The account as a test wants it before the desk reads it: `usdc` in the perps account, and
    /// its leverage on `coin` as set on the exchange (cross). `activeAssetData` answers with it
    /// and the margin a new order needs is counted with it.
    pub(crate) fn set_perp_account(&self, usdc: &str, coin: &str, leverage: u32) {
        let mut exchange = lock(&self.shared);
        exchange.perp_usdc = dec(usdc);
        exchange.leverage.insert(coin.to_string(), (leverage, true));
    }

    /// The account's perp USDC balance.
    pub(crate) fn perp_usdc(&self) -> Decimal {
        lock(&self.shared).perp_usdc
    }

    /// The perps account value (`marginSummary.accountValue`): the cash and the unrealized PnL.
    pub(crate) fn account_value(&self) -> Decimal {
        lock(&self.shared).margin(None).0
    }

    /// What the account's spot tokens cost (`entryNtl` of every balance but USDC).
    pub(crate) fn spot_cost(&self) -> Decimal {
        lock(&self.shared)
            .spot
            .iter()
            .filter(|(token, _)| **token != USDC_TOKEN)
            .map(|(_, balance)| balance.entry_ntl)
            .sum()
    }

    /// Every funding payment so far, oldest first: (time, coin, what the account received, the
    /// position it was settled on).
    pub(crate) fn funding_payments(&self) -> Vec<(u64, String, Decimal, Decimal)> {
        lock(&self.shared)
            .funding_rows
            .iter()
            .filter_map(|row| {
                Some((
                    row["time"].as_u64()?,
                    row["coin"].as_str()?.to_string(),
                    num(&row["usdc"])?,
                    num(&row["szi"])?,
                ))
            })
            .collect()
    }

    /// `userFundings` pushes are lost while on (the payments stay in `userFunding`).
    pub(crate) fn lose_funding_pushes(&self, on: bool) {
        lock(&self.shared).chaos.lose_funding_pushes = on;
    }

    /// Every `userFundings` push goes out twice.
    pub(crate) fn duplicate_funding_pushes(&self, on: bool) {
        lock(&self.shared).chaos.duplicate_funding_pushes = on;
    }

    /// One hour of funding is settled right after the account's next `fills` perp fills: in the
    /// middle of whatever is trading then.
    pub(crate) fn pay_funding_after_perp_fills(&self, fills: usize) {
        lock(&self.shared).chaos.funding_after_perp_fills = Some(fills.max(1));
    }

    /// One settlement on `coins` markets the exchange does not list (`BULK0`, `BULK1`, ...), the
    /// account receiving `usdc` on each: an account with hundreds of positions, for the paging of
    /// `userFunding`. Returns what the account paid.
    pub(crate) fn pay_funding_in_bulk(&self, coins: usize, usdc: &str) -> Decimal {
        let payments = (0..coins)
            .map(|i| (format!("BULK{i}"), dec(usdc), dec("-1"), dec(FUNDING)))
            .collect();
        lock(&self.shared).settle_funding(payments)
    }

    /// A resting limit order of the account sent from another client (no client id).
    pub(crate) fn resting_from_elsewhere(&self, coin: &str, is_buy: bool, px: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| {
            let new = NewOrder {
                m,
                is_buy,
                px: dec(px),
                sz: dec(sz),
                reduce_only: false,
                tif: "Gtc".into(),
                cloid: None,
                builder_tenths: 0,
                trigger: None,
            };
            exchange.place(new, dec(sz), None, out);
        });
    }

    /// A stop-loss of the account set on the exchange's own site (no client id): reduce-only.
    pub(crate) fn stop_from_elsewhere(&self, coin: &str, is_buy: bool, trigger_px: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| {
            let new = NewOrder {
                m,
                is_buy,
                px: dec(trigger_px),
                sz: dec(sz),
                reduce_only: true,
                tif: "Gtc".into(),
                cloid: None,
                builder_tenths: 0,
                trigger: Some((dec(trigger_px), false)),
            };
            exchange.rest_trigger(new, out);
        });
    }

    /// An order of the account sent from another client (no client id): an IOC for up to `sz` at
    /// `px` or better.
    pub(crate) fn order_from_elsewhere(&self, coin: &str, is_buy: bool, px: &str, sz: &str) {
        self.with_market(coin, |exchange, m, out| {
            let new = NewOrder {
                m,
                is_buy,
                px: dec(px),
                sz: dec(sz),
                reduce_only: false,
                tif: "Ioc".into(),
                cloid: None,
                builder_tenths: 0,
                trigger: None,
            };
            exchange.place(new, dec(sz), None, out);
        });
    }
}

impl Drop for MockExchange {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// The prints of one taker order carry one time however long the matching takes: on the `trades`
/// stream the time is what tells one order from the next (X-Ray groups the prints by it).
#[test]
fn the_prints_of_one_taker_order_carry_one_time() {
    let mut exchange = Exchange::new(
        "0x00000000000000000000000000000000000000aa",
        "0x00000000000000000000000000000000000000bb",
    );
    let m = exchange.by_coin[PERP_COIN];
    // two thousand levels: matching them all takes more than a millisecond
    let levels: i64 = 2_000;
    let asks: Vec<Order> = (0..levels)
        .map(|i| exchange.market_order(false, dec("40.030") + Decimal::new(i, 3), dec("1")))
        .collect();
    *exchange.markets[m].side_mut(false) = asks;
    let mut taker = exchange.market_order(true, dec("50"), Decimal::from(levels));
    let mut out = Outbox::default();
    let (filled, _) = exchange.take(m, &mut taker, &mut out);
    assert_eq!(filled, Decimal::from(levels));
    let times: Vec<u64> = out
        .trades
        .iter()
        .map(|(_, print)| print["time"].as_u64().unwrap())
        .collect();
    assert_eq!(times.len(), levels as usize);
    assert!(
        times.iter().all(|t| *t == times[0]),
        "one order, prints at {} different times",
        times
            .iter()
            .collect::<std::collections::BTreeSet<_>>()
            .len()
    );
}

#[path = "mock_exchange_watch.rs"]
mod watch;
pub(crate) use watch::watched_row;
use watch::WatchState;
