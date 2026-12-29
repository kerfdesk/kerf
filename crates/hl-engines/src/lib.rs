// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Execution engines of the terminal. Each one is a plain state machine: it takes events (book
//! updates, fills, order acknowledgements, clock ticks) and returns commands ([`ExecCmd`],
//! [`hip3_guard::GuardCmd`]). No I/O, no clock, no keys, so the same code runs against the live
//! exchange or the paper simulator and is easy to unit test.
//!
//! * [`maker_chase`] - post-only chase with iceberg slicing and adaptive requote throttling
//! * [`pairs_engine`] - two-leg spread trader: maker entry on leg A, instant hedge on leg B; also
//!   Spot-Perp Cash & Carry (spot bought passively, the same base quantity shorted on the perp)
//! * [`carry`] - Cash & Carry arithmetic: basis, funding, the cost of getting in and out
//! * [`funding`] - the funding ledger: each payment booked once and split between the pairs that
//!   held the position
//! * [`ladder`] - scaled post-only grid sent as one batch, with auto take-profit
//! * [`breakout`] - conditional entry: one capped order when the price crosses a level
//! * [`hip3_guard`] - oracle divergence / depth / spread watchdog for HIP-3 markets
//! * [`smart_router`] - one passive order split across deployers of the same contract, under one
//!   budget
//! * [`passive_twap`] - a size worked over time in passive slices, against a taker benchmark
//! * [`venue`] - which deployer is the cheaper venue for an order, and how to split it
//! * [`radar`] - scanner of every market: cross-deployer gaps, oracle dislocation, funding
//!   carry, thin books
//! * [`risk`] - position size from a dollar risk and a stop distance
//! * [`rules`] - no-code rules: triggers over a market's facts, actions within limits (cooldown,
//!   fires and dollars an hour, armed for live)
//! * [`savings`] - "saved vs. market taker" accounting and the session scorecard
//! * [`markout`] - post-fill markout at +5 s / +30 s
//! * [`microstructure`] - weighted book imbalance, VPIN and absorption at the touch, without
//!   allocating per update
//! * [`position_protector`] - auto-breakeven and step trailing of a position's exchange stop
//! * [`tilt`] - Tilt Guard: the day's loss limit, the losing streak's cooldown and the size
//!   limit after a loss, which lock new entries and never a close
//! * [`tp_ladder`] - take-profit ladder of an exchange stop: rung levels and sizes on the lot grid
//! * [`xray`] - the accounts behind large prints: their intent, their positions and where those
//!   would be liquidated, read under a request budget of its own

// `!(x > 0.0)` and `!(a >= b)` are deliberate throughout the engines: unlike `x <= 0.0` they are
// also true for NaN, so a NaN price or size is refused instead of slipping through.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

pub mod bracket;
pub mod breakout;
pub mod carry;
pub mod dom;
pub mod edge;
pub mod estimate;
pub mod funding;
pub mod hip3_card;
pub mod hip3_guard;
pub mod iceberg;
pub mod impact;
pub mod l2lab;
pub mod l2sim;
pub mod ladder;
pub mod maker_chase;
pub mod markout;
pub mod microstructure;
pub mod pair_stats;
pub mod pairs_engine;
pub mod passive_twap;
pub mod position_protector;
pub mod queue_fit;
pub mod queue_model;
pub mod radar;
pub mod ref_move;
pub mod reverse;
pub mod risk;
pub mod rules;
pub mod savings;
pub mod shield;
pub mod smart_router;
pub mod stress;
pub mod tilt;
pub mod toptraders;
pub mod tp_ladder;
pub mod urgency;
pub mod venue;
pub mod xray;

#[cfg(test)]
mod fuzz_tests;
#[cfg(test)]
mod laws_fuzz;
#[cfg(test)]
mod protect_fuzz;
#[cfg(test)]
mod routed_chaos;
#[cfg(test)]
mod routed_fuzz;
#[cfg(test)]
mod sim_desk;
#[cfg(test)]
mod toxicity_sim;

pub use hl_core::actions::{Cloid, Tif, Tpsl};
pub use hl_core::builder::{FeeStamp, FeeTier};
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::hash::Hash;

/// Hyperliquid rejects orders worth less than this (USD notional).
pub const MIN_ORDER_NOTIONAL: f64 = 10.0;

/// The order size for `usd` of notional at `px`, on the lot grid. Rounded down - except that a
/// request of at least $10 does not drop below the exchange's $10 minimum by rounding: it gets one
/// lot more, as long as that keeps the order within 110 % of the request (`$10` at 128.00 is
/// 0.079 ~ $10.11, not 0.078 ~ $9.98, which the exchange refuses). Where a lot is coarser than
/// that, the size stays rounded down and the caller refuses it as below $10: never an order much
/// larger than asked. Zero for an unusable price or request.
pub fn size_for_usd(usd: f64, px: f64, sz_decimals: u32) -> Decimal {
    if !(usd > 0.0) || !(px > 0.0) || !usd.is_finite() || !px.is_finite() {
        return Decimal::ZERO;
    }
    let sz = hl_core::px::round_sz(hl_core::px::from_f64(usd / px), sz_decimals);
    if usd >= MIN_ORDER_NOTIONAL && hl_core::px::to_f64(sz) * px < MIN_ORDER_NOTIONAL {
        let bumped = sz + hl_core::px::lot(sz_decimals);
        if hl_core::px::to_f64(bumped) * px <= usd * MAX_ROUND_UP {
            return bumped;
        }
    }
    sz
}

/// How far `size_for_usd` may round a request up to reach the $10 minimum (+10 %).
pub const MAX_ROUND_UP: f64 = 1.1;

/// What the engines need to know about a market to build valid orders and estimate fees.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MarketSpec {
    pub coin: String,
    pub asset_id: u32,
    pub sz_decimals: u32,
    /// all-in exchange taker fee as a fraction of notional
    pub taker_fee: f64,
    /// all-in exchange maker fee (negative = rebate)
    pub maker_fee: f64,
    /// A spot pair: prices on the spot grid, no reduce-only orders, nothing to short, and a buy
    /// pays its fee in the base token.
    pub spot: bool,
}

impl MarketSpec {
    /// The price grid of the market (a spot pair may carry two more decimals than a perp).
    pub fn grid(&self) -> hl_core::px::Grid {
        if self.spot {
            hl_core::px::Grid::spot(self.sz_decimals)
        } else {
            hl_core::px::Grid::perp(self.sz_decimals)
        }
    }

    /// The builder fee rate the exchange charges on a fill of this market: none on a spot buy.
    pub fn builder_rate(&self, stamp: FeeStamp, is_buy: bool) -> f64 {
        stamp.rate_on(self.spot, is_buy)
    }
}

/// Spot has no exchange stops, no ladders and no reduce-only orders: the engines built on them
/// refuse a spot market instead of mispricing or shorting it. `what` names the feature.
pub fn refuse_spot(spec: &MarketSpec, what: &str) -> Result<(), String> {
    if spec.spot {
        return Err(format!(
            "{what} is not available on a spot market ({})",
            spec.coin
        ));
    }
    Ok(())
}

const CLOID_MAGIC: [u8; 2] = [0xED, 0x6E];

thread_local! {
    /// Session tag written into every client order id created on this thread (byte 3). Engine
    /// ids and sequence numbers restart with every session; the tag keeps an order left by an
    /// earlier session (an exchange stop, say) from ever being mistaken for one of this
    /// session's. It is per thread, not per process, because one process can run several desks
    /// at once (one per account), each a session of its own: a desk sets its tag before it
    /// handles each message, and handles it to the end on that thread.
    static CLOID_SESSION: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

/// Tags every client order id created from now on, on this thread, with `tag` (a desk calls this
/// before each message it handles, with its random non-zero tag; unit tests keep the default 0).
pub fn set_cloid_session(tag: u8) {
    CLOID_SESSION.with(|session| session.set(tag));
}

pub fn current_cloid_session() -> u8 {
    CLOID_SESSION.with(|session| session.get())
}

/// Builds a client order id that encodes which engine (and which leg of it) owns the order, so
/// fills can be routed without waiting for the exchange to tell us the order id.
///
/// Layout: `magic(2) | leg(1) | session(1) | engine_id(4, BE) | seq(8, BE)`.
pub fn make_cloid(engine_id: u32, leg: u8, seq: u64) -> Cloid {
    make_cloid_tagged(engine_id, leg, seq, current_cloid_session())
}

/// [`make_cloid`] with an explicit session tag.
pub fn make_cloid_tagged(engine_id: u32, leg: u8, seq: u64, session: u8) -> Cloid {
    let mut bytes = [0u8; 16];
    bytes[..2].copy_from_slice(&CLOID_MAGIC);
    bytes[2] = leg;
    bytes[3] = session;
    bytes[4..8].copy_from_slice(&engine_id.to_be_bytes());
    bytes[8..].copy_from_slice(&seq.to_be_bytes());
    Cloid(bytes)
}

/// The session tag of one of our client order ids (`None` for foreign ids).
pub fn cloid_session(cloid: &Cloid) -> Option<u8> {
    (cloid.0[..2] == CLOID_MAGIC).then_some(cloid.0[3])
}

/// Inverse of [`make_cloid`]: `(engine_id, leg, seq)`, or `None` for foreign client order ids.
pub fn parse_cloid(cloid: &Cloid) -> Option<(u32, u8, u64)> {
    if cloid.0[..2] != CLOID_MAGIC {
        return None;
    }
    let engine_id = u32::from_be_bytes(cloid.0[4..8].try_into().ok()?);
    let seq = u64::from_be_bytes(cloid.0[8..].try_into().ok()?);
    Some((engine_id, cloid.0[2], seq))
}

/// What an engine asks the execution layer to do. `req_id` is echoed back in the result.
#[derive(Debug, Clone, PartialEq)]
pub enum ExecCmd {
    Place {
        req_id: u64,
        coin: String,
        asset: u32,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        tif: Tif,
        reduce_only: bool,
        cloid: Cloid,
    },
    /// Atomic cancel-and-replace of a resting order (`batchModify`). The replacement is always
    /// post-only. `cloid` is the id of the *new* order.
    Modify {
        req_id: u64,
        coin: String,
        asset: u32,
        oid: u64,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        reduce_only: bool,
        /// `Alo` for the desk's own repricing; a bot may keep the order's `Gtc` or `Ioc`.
        tif: Tif,
        cloid: Cloid,
    },
    Cancel {
        req_id: u64,
        coin: String,
        asset: u32,
        oid: u64,
    },
    /// Several orders on one market in a single `order` action (one request, one signature).
    /// The result is an [`ExecResult::Batch`] with one entry per order, in the same order.
    PlaceBatch {
        req_id: u64,
        coin: String,
        asset: u32,
        orders: Vec<BatchOrder>,
    },
    /// Several cancels in a single `cancel` action: `(asset, oid)` pairs, possibly on different
    /// markets (`coin` is then only a label). Answered with an [`ExecResult::Batch`].
    CancelBatch {
        req_id: u64,
        coin: String,
        cancels: Vec<(u32, u64)>,
    },
    /// A trigger order that rests on the exchange until the mark price crosses `trigger_px`, then
    /// executes as a market order bounded by `limit_px`. Reduce-only: a stop-loss or a
    /// take-profit. Not reduce-only: a stop-entry, which opens a position when it fires.
    PlaceTrigger {
        req_id: u64,
        coin: String,
        asset: u32,
        is_buy: bool,
        trigger_px: Decimal,
        limit_px: Decimal,
        sz: Decimal,
        tpsl: Tpsl,
        reduce_only: bool,
        cloid: Cloid,
    },
    /// Atomic replace of a resting trigger order (`batchModify`): the same trigger, with another size or price. No
    /// engine sends it: the desk makes a bot's stop no larger than what the bot holds. `cloid` is the id of the
    /// *new* order.
    ModifyTrigger {
        req_id: u64,
        coin: String,
        asset: u32,
        oid: u64,
        is_buy: bool,
        trigger_px: Decimal,
        limit_px: Decimal,
        sz: Decimal,
        tpsl: Tpsl,
        reduce_only: bool,
        cloid: Cloid,
    },
    /// Cancel by client order id (no need to know the exchange's order id).
    CancelByCloid {
        req_id: u64,
        coin: String,
        asset: u32,
        cloid: Cloid,
    },
    /// Several cancels by client order id on one market in a single action. Answered with an
    /// [`ExecResult::Batch`].
    CancelByCloidBatch {
        req_id: u64,
        coin: String,
        asset: u32,
        cloids: Vec<Cloid>,
    },
    /// An entry with its take-profit and stop-loss in a single `order` action of the exchange
    /// (`grouping: normalTpsl`): the exchange itself holds the children until the entry fills, so
    /// no stop or target is ever live before the entry. Answered with an [`ExecResult::Batch`]:
    /// the entry first, then the children in their order.
    PlaceTpsl {
        req_id: u64,
        coin: String,
        asset: u32,
        entry: BatchOrder,
        children: Vec<TpslChild>,
    },
}

/// A take-profit or stop-loss of an [`ExecCmd::PlaceTpsl`]: a reduce-only trigger.
#[derive(Debug, Clone, PartialEq)]
pub struct TpslChild {
    pub is_buy: bool,
    pub trigger_px: Decimal,
    pub limit_px: Decimal,
    pub sz: Decimal,
    pub tpsl: Tpsl,
    pub cloid: Cloid,
}

/// One order of an [`ExecCmd::PlaceBatch`].
#[derive(Debug, Clone, PartialEq)]
pub struct BatchOrder {
    pub is_buy: bool,
    pub px: Decimal,
    pub sz: Decimal,
    pub tif: Tif,
    pub reduce_only: bool,
    pub cloid: Cloid,
}

impl ExecCmd {
    pub fn req_id(&self) -> u64 {
        match self {
            ExecCmd::Place { req_id, .. }
            | ExecCmd::Modify { req_id, .. }
            | ExecCmd::Cancel { req_id, .. }
            | ExecCmd::PlaceBatch { req_id, .. }
            | ExecCmd::CancelBatch { req_id, .. }
            | ExecCmd::PlaceTrigger { req_id, .. }
            | ExecCmd::ModifyTrigger { req_id, .. }
            | ExecCmd::CancelByCloid { req_id, .. }
            | ExecCmd::CancelByCloidBatch { req_id, .. }
            | ExecCmd::PlaceTpsl { req_id, .. } => *req_id,
        }
    }

    pub fn coin(&self) -> &str {
        match self {
            ExecCmd::Place { coin, .. }
            | ExecCmd::Modify { coin, .. }
            | ExecCmd::Cancel { coin, .. }
            | ExecCmd::PlaceBatch { coin, .. }
            | ExecCmd::CancelBatch { coin, .. }
            | ExecCmd::PlaceTrigger { coin, .. }
            | ExecCmd::ModifyTrigger { coin, .. }
            | ExecCmd::CancelByCloid { coin, .. }
            | ExecCmd::CancelByCloidBatch { coin, .. }
            | ExecCmd::PlaceTpsl { coin, .. } => coin,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            ExecCmd::Place { tif: Tif::Ioc, .. } => "ioc",
            ExecCmd::Place { .. } => "place",
            ExecCmd::Modify { .. } | ExecCmd::ModifyTrigger { .. } => "modify",
            ExecCmd::Cancel { .. } | ExecCmd::CancelByCloid { .. } => "cancel",
            ExecCmd::PlaceBatch { .. } => "batch",
            ExecCmd::CancelBatch { .. } | ExecCmd::CancelByCloidBatch { .. } => "cancels",
            ExecCmd::PlaceTrigger { .. } => "trigger",
            ExecCmd::PlaceTpsl { .. } => "tpsl",
        }
    }

    /// How many actions the address budget is charged for this command: Hyperliquid counts every
    /// order and cancel of a batch, not the HTTP request that carries them.
    pub fn weight(&self) -> u64 {
        match self {
            ExecCmd::PlaceBatch { orders, .. } => orders.len().max(1) as u64,
            ExecCmd::CancelBatch { cancels, .. } => cancels.len().max(1) as u64,
            ExecCmd::CancelByCloidBatch { cloids, .. } => cloids.len().max(1) as u64,
            ExecCmd::PlaceTpsl { children, .. } => 1 + children.len() as u64,
            _ => 1,
        }
    }

    /// Whether the command can add exposure (the HIP-3 guard blocks those on reduce-only markets).
    pub fn can_add_exposure(&self) -> bool {
        match self {
            ExecCmd::Place { reduce_only, .. }
            | ExecCmd::Modify { reduce_only, .. }
            | ExecCmd::PlaceTrigger { reduce_only, .. }
            | ExecCmd::ModifyTrigger { reduce_only, .. } => !reduce_only,
            ExecCmd::PlaceBatch { orders, .. } => orders.iter().any(|o| !o.reduce_only),
            ExecCmd::PlaceTpsl { entry, .. } => !entry.reduce_only,
            ExecCmd::Cancel { .. }
            | ExecCmd::CancelBatch { .. }
            | ExecCmd::CancelByCloid { .. }
            | ExecCmd::CancelByCloidBatch { .. } => false,
        }
    }

    pub fn is_cancel(&self) -> bool {
        matches!(
            self,
            ExecCmd::Cancel { .. }
                | ExecCmd::CancelBatch { .. }
                | ExecCmd::CancelByCloid { .. }
                | ExecCmd::CancelByCloidBatch { .. }
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectKind {
    /// Post-only order would have matched immediately.
    WouldCross,
    /// Below the $10 minimum order value.
    MinNotional,
    Margin,
    /// The order to modify / cancel no longer exists (filled or already canceled).
    MissingOrder,
    /// IOC order found nothing to match within its limit.
    NoLiquidity,
    RateLimited,
    /// The request never got a definite answer (network error, timeout): the order may or may
    /// not be on the book. Engines clear the doubt (cancel by client id, or wait for fills)
    /// before sending anything that could duplicate it.
    Transport,
    /// Refused locally before sending (HIP-3 Guard, account not verified yet): definitely not
    /// on the book; retry later.
    Blocked,
    Other,
}

/// Maps an exchange error string onto the handful of cases the engines react to.
pub fn classify_reject(message: &str) -> RejectKind {
    let m = message.to_ascii_lowercase();
    if m.contains("post only") || m.contains("would have immediately matched") {
        RejectKind::WouldCross
    } else if m.contains("minimum value") {
        RejectKind::MinNotional
    } else if m.contains("insufficient margin")
        || m.contains("margin") && m.contains("insufficient")
    {
        RejectKind::Margin
    } else if m.contains("never placed")
        || m.contains("already canceled")
        || m.contains("canceled or filled")
    {
        RejectKind::MissingOrder
    } else if m.contains("could not immediately match") || m.contains("no liquidity") {
        RejectKind::NoLiquidity
    } else if is_rate_limit_message(&m) {
        RejectKind::RateLimited
    } else {
        RejectKind::Other
    }
}

/// "Reduce only order would increase position": at that moment the account holds nothing on the side the order would
/// have closed.
pub fn is_nothing_to_reduce(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("reduce only order would increase position")
}

/// Rate-limit phrasings (`m` in lower case): Hyperliquid's "Too many cumulative requests sent
/// (...)", "rate limit(ed)", and an HTTP 429 status. A bare "429" counts only as a status code -
/// a whole number next to "http", "status" or "code" - never as digits of a price, a size, an
/// order id or an asset number (which would turn a hard refusal into endless retries).
fn is_rate_limit_message(m: &str) -> bool {
    if m.contains("rate limit") || m.contains("too many") {
        return true;
    }
    m.match_indices("429").any(|(at, _)| {
        let joined =
            |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '.' || c == ',');
        if joined(m[..at].chars().next_back()) || joined(m[at + 3..].chars().next()) {
            return false;
        }
        // the dozen characters before it, e.g. "http " / "status: " / "error code "
        let start = m[..at].char_indices().rev().nth(11).map_or(0, |(i, _)| i);
        ["http", "status", "code"]
            .iter()
            .any(|word| m[start..at].contains(word))
    })
}

/// The definite outcome of one [`ExecCmd`].
#[derive(Debug, Clone, PartialEq)]
pub enum ExecResult {
    Resting {
        oid: u64,
    },
    /// Filled immediately (IOC). `total_sz` may be less than requested.
    Filled {
        oid: u64,
        total_sz: Decimal,
        avg_px: Decimal,
    },
    Canceled,
    Rejected {
        kind: RejectKind,
        message: String,
    },
    /// Per-element outcomes of a [`ExecCmd::PlaceBatch`] / [`ExecCmd::CancelBatch`].
    Batch(Vec<ExecResult>),
}

impl ExecResult {
    pub fn rejected(message: impl Into<String>) -> Self {
        let message = message.into();
        ExecResult::Rejected {
            kind: classify_reject(&message),
            message,
        }
    }

    pub fn transport(message: impl Into<String>) -> Self {
        ExecResult::Rejected {
            kind: RejectKind::Transport,
            message: message.into(),
        }
    }

    /// A local refusal: nothing was sent.
    pub fn blocked(message: impl Into<String>) -> Self {
        ExecResult::Rejected {
            kind: RejectKind::Blocked,
            message: message.into(),
        }
    }

    /// A definite "not sent / not accepted, try again later" (rate limits, local refusals).
    pub fn is_retry_later(&self) -> bool {
        matches!(
            self,
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                ..
            }
        )
    }

    pub fn is_transport(&self) -> bool {
        matches!(
            self,
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            }
        )
    }

    /// The outcome of element `index` of a batch. A non-batch result (the whole request failed,
    /// e.g. a transport error or a guard block) applies to every element.
    pub fn element(&self, index: usize) -> ExecResult {
        match self {
            ExecResult::Batch(items) => items
                .get(index)
                .cloned()
                .unwrap_or_else(|| ExecResult::rejected("no status returned for this order")),
            other => other.clone(),
        }
    }
}

/// Latency breakdown of one command, measured by the execution layer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Timing {
    /// microseconds from reading the triggering market-data frame to handing the order to the signer
    pub decide_us: Option<u64>,
    /// microseconds spent hashing and signing
    pub sign_us: Option<u64>,
    /// milliseconds until the exchange acknowledged the request
    pub ack_ms: Option<f64>,
    /// microseconds from handing the order to the signer to the request leaving for the exchange
    #[serde(skip_serializing_if = "Option::is_none")]
    pub send_us: Option<u64>,
    /// the nonce the action was signed with
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    /// the client order id of the (first) order of the action
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "cloid_hex")]
    pub cloid: Option<hl_core::actions::Cloid>,
    /// the builder code the order went with
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builder: Option<BuilderMark>,
}

fn cloid_hex<S: serde::Serializer>(
    cloid: &Option<hl_core::actions::Cloid>,
    out: S,
) -> Result<S::Ok, S::Error> {
    match cloid {
        Some(cloid) => out.serialize_str(&cloid.to_hex()),
        None => out.serialize_none(),
    }
}

/// The builder code an order left with: none, KERF's, or another's (a bot's own), with its fee
/// in tenths of a basis point. Written `none`, `kerf:5`, `other:0`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuilderMark {
    None,
    Kerf(u32),
    Other(u32),
}

impl BuilderMark {
    /// The code of an `order` action, KERF's when its address is `kerf` (lowercase hex).
    pub fn of(builder: Option<&hl_core::actions::BuilderWire>, kerf: Option<&str>) -> Self {
        match builder {
            None => BuilderMark::None,
            Some(code) if kerf.is_some_and(|k| k.eq_ignore_ascii_case(&code.b)) => {
                BuilderMark::Kerf(code.f)
            }
            Some(code) => BuilderMark::Other(code.f),
        }
    }
}

impl Serialize for BuilderMark {
    fn serialize<S: serde::Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        match self {
            BuilderMark::None => out.serialize_str("none"),
            BuilderMark::Kerf(f) => out.serialize_str(&format!("kerf:{f}")),
            BuilderMark::Other(f) => out.serialize_str(&format!("other:{f}")),
        }
    }
}

/// One execution of one of our orders.
#[derive(Debug, Clone, PartialEq)]
pub struct Fill {
    pub coin: String,
    pub oid: u64,
    pub cloid: Option<Cloid>,
    /// unique trade id, used to drop duplicates after a reconnect
    pub tid: u64,
    pub px: Decimal,
    pub sz: Decimal,
    pub is_buy: bool,
    /// Total fee actually charged, in USD (builder fee included). `None` when unknown, in which
    /// case engines estimate it from the fee schedule. A spot buy pays its fee in the base token:
    /// this is then that amount valued at the fill price.
    pub fee: Option<f64>,
    /// Portion of `fee` that went to the builder.
    pub builder_fee: Option<f64>,
    /// Spot buys only: the fee in the base token, which the exchange keeps out of what was
    /// bought (a buy of 1.00 at 4 bps delivers 0.9996). `None` for perps and spot sells, and
    /// when unknown (engines then assume the schedule's rate).
    pub fee_base: Option<Decimal>,
    /// true when the order took liquidity
    pub crossed: bool,
    pub time_ms: u64,
}

/// A set that remembers only its `capacity` most recent entries: long-running engines track
/// order ids, client ids and trade ids for de-duplication without growing without bound.
#[derive(Debug, Clone)]
pub struct BoundedSet<T: Eq + Hash + Clone> {
    set: HashSet<T>,
    order: VecDeque<T>,
    capacity: usize,
}

impl<T: Eq + Hash + Clone> BoundedSet<T> {
    pub fn new(capacity: usize) -> Self {
        BoundedSet {
            set: HashSet::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    /// Inserts `value`; returns false if it was already present.
    pub fn insert(&mut self, value: T) -> bool {
        if !self.set.insert(value.clone()) {
            return false;
        }
        self.order.push_back(value);
        while self.order.len() > self.capacity {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
        true
    }

    pub fn contains(&self, value: &T) -> bool {
        self.set.contains(value)
    }

    pub fn len(&self) -> usize {
        self.set.len()
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty()
    }
}

/// What the host needs from an engine that works passive orders on one or more markets (the
/// Smart Router and the Passive TWAP): the same events a Smart Maker takes, per market.
pub trait RoutedTask {
    /// (engine id, market) of every venue. Orders and fills carry the venue's engine id.
    fn venues(&self) -> Vec<(u32, &str)>;
    fn is_terminal(&self) -> bool;
    fn on_book(&mut self, book: &hl_core::book::L2Book, now_ms: u64) -> Vec<ExecCmd>;
    fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd>;
    fn on_ctx(&mut self, coin: &str, oracle_px: f64, now_ms: u64) -> Vec<ExecCmd>;
    fn on_trade(&mut self, trade: &hl_core::ws::Trade, now_ms: u64);
    fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd>;
    fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd>;
    fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd>;
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd>;
    /// Orders whose answer was lost: the host asks the exchange what became of them and answers with
    /// `on_order_final` or `on_order_open`.
    fn unknown_orders(&self) -> Vec<Cloid>;
    /// An order of `unknown_orders` rests on the book.
    fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd>;
    /// The host pauses or resumes one market (stale data, the HIP-3 guard).
    fn set_paused(&mut self, coin: &str, paused: bool, now_ms: u64) -> Vec<ExecCmd>;
    fn cancel(&mut self, now_ms: u64) -> Vec<ExecCmd>;
    fn claimed_cloids(&self) -> Vec<Cloid>;
    fn resting_cloids(&self) -> Vec<Cloid>;
    /// (market, event) pairs for the host's execution log, drained on each call.
    fn take_notes(&mut self) -> Vec<(String, EngineEvent)>;
    fn builder_lost_on_modify(&self) -> bool;
}

/// Implements [`RoutedTask`] by forwarding to the engine's own methods of the same names.
macro_rules! routed_task {
    ($engine:ty) => {
        impl $crate::RoutedTask for $engine {
            fn venues(&self) -> Vec<(u32, &str)> {
                <$engine>::venues(self)
            }
            fn is_terminal(&self) -> bool {
                <$engine>::is_terminal(self)
            }
            fn on_book(
                &mut self,
                book: &hl_core::book::L2Book,
                now_ms: u64,
            ) -> Vec<$crate::ExecCmd> {
                <$engine>::on_book(self, book, now_ms)
            }
            fn on_tick(&mut self, now_ms: u64) -> Vec<$crate::ExecCmd> {
                <$engine>::on_tick(self, now_ms)
            }
            fn on_ctx(&mut self, coin: &str, oracle_px: f64, now_ms: u64) -> Vec<$crate::ExecCmd> {
                <$engine>::on_ctx(self, coin, oracle_px, now_ms)
            }
            fn on_trade(&mut self, trade: &hl_core::ws::Trade, now_ms: u64) {
                <$engine>::on_trade(self, trade, now_ms)
            }
            fn on_exec_result(
                &mut self,
                req_id: u64,
                result: $crate::ExecResult,
                timing: $crate::Timing,
                now_ms: u64,
            ) -> Vec<$crate::ExecCmd> {
                <$engine>::on_exec_result(self, req_id, result, timing, now_ms)
            }
            fn on_fill(&mut self, fill: &$crate::Fill, now_ms: u64) -> Vec<$crate::ExecCmd> {
                <$engine>::on_fill(self, fill, now_ms)
            }
            fn on_order_gone(&mut self, cloid: $crate::Cloid, now_ms: u64) -> Vec<$crate::ExecCmd> {
                <$engine>::on_order_gone(self, cloid, now_ms)
            }
            fn on_order_final(
                &mut self,
                cloid: &$crate::Cloid,
                filled: rust_decimal::Decimal,
                now_ms: u64,
            ) -> Vec<$crate::ExecCmd> {
                <$engine>::on_order_final(self, cloid, filled, now_ms)
            }
            fn unknown_orders(&self) -> Vec<$crate::Cloid> {
                <$engine>::unknown_orders(self)
            }
            fn on_order_open(
                &mut self,
                cloid: &$crate::Cloid,
                now_ms: u64,
            ) -> Vec<$crate::ExecCmd> {
                <$engine>::on_order_open(self, cloid, now_ms)
            }
            fn set_paused(
                &mut self,
                coin: &str,
                paused: bool,
                now_ms: u64,
            ) -> Vec<$crate::ExecCmd> {
                <$engine>::set_paused(self, coin, paused, now_ms)
            }
            fn cancel(&mut self, now_ms: u64) -> Vec<$crate::ExecCmd> {
                <$engine>::cancel(self, now_ms)
            }
            fn claimed_cloids(&self) -> Vec<$crate::Cloid> {
                <$engine>::claimed_cloids(self)
            }
            fn resting_cloids(&self) -> Vec<$crate::Cloid> {
                <$engine>::resting_cloids(self)
            }
            fn take_notes(&mut self) -> Vec<(String, $crate::EngineEvent)> {
                <$engine>::take_notes(self)
            }
            fn builder_lost_on_modify(&self) -> bool {
                <$engine>::builder_lost_on_modify(self)
            }
        }
    };
}
pub(crate) use routed_task;

/// A line in an engine's event log, shown in the UI.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineEvent {
    pub t_ms: u64,
    pub kind: &'static str,
    pub text: String,
    #[serde(flatten)]
    pub timing: Timing,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    /// A $10 request rounded down to the lot falls below the exchange minimum (1-click, Smart
    /// Maker, pairs, ladder rungs), so it gets one lot more, but never beyond 110 % of the request.
    #[test]
    fn ten_dollar_request_clears_the_minimum() {
        let d = |s: &str| Decimal::from_str(s).unwrap();
        // xyz:NVDA-like (lot 0.001) at 128.00: 0.078 would be $9.984.
        assert_eq!(size_for_usd(10.0, 128.0, 3), d("0.079"));
        // Right below a power of ten (lot 0.01): 1.00 at 9.9999 is $9.9999.
        assert_eq!(size_for_usd(10.0, 9.9999, 2), d("1.01"));
        // Exactly $10 stays exactly $10; larger requests are only rounded down.
        assert_eq!(size_for_usd(10.0, 10.0, 2), d("1"));
        assert_eq!(size_for_usd(250.0, 128.0, 3), d("1.953"));
        // Below $10 nothing is bumped (the caller refuses it), garbage gives zero.
        assert_eq!(size_for_usd(5.0, 128.0, 3), d("0.039"));
        for bad in [
            (0.0, 128.0),
            (10.0, 0.0),
            (f64::NAN, 1.0),
            (10.0, f64::INFINITY),
            (-10.0, 1.0),
        ] {
            assert_eq!(size_for_usd(bad.0, bad.1, 3), Decimal::ZERO, "{bad:?}");
        }
        // A coarse lot is never bumped: $10 of a 25,000 index with a 0.1 lot ($2,500) stays 0
        // (refused as below $10) instead of becoming a $2,500 order.
        assert_eq!(size_for_usd(10.0, 25_000.0, 1), Decimal::ZERO);
        assert_eq!(
            size_for_usd(10.0, 7.0, 0),
            d("1"),
            "$7 lot: refused by the caller, not bumped to $14"
        );
        // $10.001 for a $10 request at 100.01 with a $1 lot is fine (0.09 would be $9.00).
        assert_eq!(size_for_usd(10.0, 100.01, 2), d("0.1"));
        // Across prices and lot sizes: never more than 10 % above the request, and below $10 only
        // when one more lot would have broken that bound.
        for szd in 0..=5u32 {
            for px in [
                0.0123, 0.99999, 9.9999, 10.0, 10.001, 99.999, 100.0, 100.01, 999.99, 1000.0,
                1000.1, 128.0, 61_709.0, 99_999.0,
            ] {
                for usd in [10.0, 10.01, 12.5, 99.99, 1000.0] {
                    let sz = size_for_usd(usd, px, szd);
                    let notional = hl_core::px::to_f64(sz) * px;
                    assert!(
                        notional <= usd * MAX_ROUND_UP + 1e-9,
                        "szd {szd} px {px} usd {usd}: {sz} = ${notional}"
                    );
                    let one_more = hl_core::px::to_f64(sz + hl_core::px::lot(szd)) * px;
                    assert!(
                        notional >= MIN_ORDER_NOTIONAL - 1e-9 || one_more > usd * MAX_ROUND_UP,
                        "szd {szd} px {px} usd {usd}: {sz} = ${notional}"
                    );
                }
            }
        }
    }

    #[test]
    fn spot_spec_grid_and_builder_rule() {
        let perp = MarketSpec {
            coin: "HYPE".into(),
            asset_id: 159,
            sz_decimals: 2,
            taker_fee: 0.00045,
            maker_fee: 0.00015,
            spot: false,
        };
        let spot = MarketSpec {
            coin: "@107".into(),
            asset_id: 10_107,
            spot: true,
            ..perp.clone()
        };
        assert_eq!(
            (perp.grid(), spot.grid()),
            (hl_core::px::Grid::perp(2), hl_core::px::Grid::spot(2))
        );
        let stamp = FeeStamp::published(FeeTier::Standard);
        assert_eq!(
            (
                spot.builder_rate(stamp, true),
                spot.builder_rate(stamp, false)
            ),
            (0.0, 0.00005),
            "no builder fee on a spot buy"
        );
        assert_eq!(
            (
                perp.builder_rate(stamp, true),
                perp.builder_rate(stamp, false)
            ),
            (0.00005, 0.00005)
        );
        assert_eq!(
            refuse_spot(&spot, "a ladder").unwrap_err(),
            "a ladder is not available on a spot market (@107)"
        );
        assert!(refuse_spot(&perp, "a ladder").is_ok());
    }

    #[test]
    fn cloid_roundtrip() {
        let cloid = make_cloid(0xDEADBEEF, 3, 42);
        assert_eq!(parse_cloid(&cloid), Some((0xDEADBEEF, 3, 42)));
        assert_eq!(cloid.to_hex().len(), 34);
        assert_eq!(parse_cloid(&Cloid([0u8; 16])), None);
    }

    #[test]
    fn session_tags_keep_sessions_apart() {
        let earlier = make_cloid_tagged(7, 7, 1, 0x3c);
        let now = make_cloid_tagged(7, 7, 1, 0x91);
        assert_ne!(
            earlier, now,
            "same engine, leg and sequence in two sessions: different ids"
        );
        assert_eq!(
            parse_cloid(&earlier),
            parse_cloid(&now),
            "routing ignores the tag"
        );
        assert_eq!(
            (cloid_session(&earlier), cloid_session(&now)),
            (Some(0x3c), Some(0x91))
        );
        assert_eq!(cloid_session(&Cloid([0u8; 16])), None);
        assert_eq!(
            make_cloid_tagged(7, 7, 1, 0).to_hex(),
            "0xed6e0700000000070000000000000001",
            "tag 0 = the documented layout"
        );
    }

    #[test]
    fn bounded_sets_forget_the_oldest_entries() {
        let mut set = BoundedSet::new(3);
        for v in 1..=5 {
            assert!(set.insert(v));
        }
        assert!(!set.insert(5), "a duplicate is not inserted twice");
        assert_eq!(set.len(), 3);
        assert!(!set.contains(&1) && !set.contains(&2) && set.contains(&3) && set.contains(&5));
    }

    #[test]
    fn classifies_documented_error_strings() {
        use RejectKind::*;
        let cases = [
            (
                "Post only order would have immediately matched, bbo was 141.64@141.65.",
                WouldCross,
            ),
            ("Order must have minimum value of $10.", MinNotional),
            ("Insufficient margin to place order.", Margin),
            (
                "Order was never placed, already canceled, or filled.",
                MissingOrder,
            ),
            ("Cannot modify canceled or filled order", MissingOrder),
            (
                "Order could not immediately match against any resting orders.",
                NoLiquidity,
            ),
            ("Too many cumulative requests sent", RateLimited),
            ("Price must be divisible by tick size.", Other),
        ];
        for (message, expected) in cases {
            assert_eq!(classify_reject(message), expected, "{message}");
        }
    }

    /// Every rate-limit phrasing is still a rate limit, but a "429" inside a number is not: a
    /// hard refusal misread as a rate limit would be retried forever instead of failing.
    #[test]
    fn rate_limit_429_only_as_status_code() {
        for message in [
            "Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $4290.00.",
            "HTTP 429: rate limited",
            "rate limited by Hyperliquid (HTTP 429)",
            "HTTP 429",
            "429 Too Many Requests",
            "status: 429",
            "error code 429",
            "Rate limit exceeded",
        ] {
            assert_eq!(classify_reject(message), RejectKind::RateLimited, "{message}");
        }
        for message in [
            "Order has invalid price 1429.5",
            "Order has invalid size. asset=110429",
            "Order price 0.0429 is too far from the reference price",
            "Order 0xed6e0429ab was not found",
            "oid 429 failed",
        ] {
            assert_eq!(classify_reject(message), RejectKind::Other, "{message}");
        }
    }
}
