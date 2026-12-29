// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Conditional breakout entry: an order that goes out when the price crosses a level.
//!
//! Nothing rests on the exchange before the cross. The entry watches a trigger price the host
//! feeds it ([`BreakoutEntry::on_price`]: the exchange mark of a perp, the book mid of a spot
//! pair) and sends one order when the cross is confirmed: an IOC limit, or a GTC limit whose
//! remainder is canceled after a set time. Either way the limit price is the level plus or minus
//! a slippage cap, never the price of the moment, so a gap through the level cannot be chased.
//!
//! One bad tick does not fire it: the cross must be seen on [`CONFIRM_READINGS`] readings in a
//! row, the last at least [`CONFIRM_MS`] after the first. A reading back on the starting side,
//! a gap of more than [`MAX_READING_GAP_MS`] between two readings, or a reading stamped before the
//! previous one (the clock was set back) starts the count again. While the host holds the entry
//! (stale market data, a desk that has just woken up) no reading counts.
//!
//! The entry sends its order once. Whatever the answer - filled, partly filled, refused, lost on
//! the network - it never sends a second one.
//!
//! With [`TriggerMode::Exchange`] the level is watched by Hyperliquid instead: a market trigger
//! order that is not reduce-only (a stop-entry) rests on the exchange from the moment the entry is
//! armed, fires on the exchange's mark, and is bounded by the same capped limit. It fires whether
//! the desk runs or not; the exchange stop the host arms on the fills is placed only while the
//! desk runs. The confirmation readings do not apply: the exchange fires on its first mark beyond
//! the level.

use crate::bracket::BracketConfig;
use crate::position_protector::ProtectConfig;
use crate::{
    make_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind,
    Tif, Timing, Tpsl, MIN_ORDER_NOTIONAL,
};
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// Client-order-id tag of the entry order (the engine id is the entry's).
pub const LEG_ORDER: u8 = 0;
/// How far beyond the level the order may fill when no cap is given, in bps.
pub const DEFAULT_CAP_BPS: f64 = 20.0;
pub const MIN_CAP_BPS: f64 = 1.0;
pub const MAX_CAP_BPS: f64 = 500.0;
/// A resting limit's remainder is canceled this long after the cross when no time is given.
pub const DEFAULT_REST_MS: u64 = 60_000;
pub const MIN_REST_MS: u64 = 1_000;
pub const MAX_REST_MS: u64 = 86_400_000;
/// Readings beyond the level, in a row, that confirm a cross.
pub const CONFIRM_READINGS: u32 = 2;
/// The confirming reading comes at least this long after the first one beyond the level: two
/// frames of the same burst are one observation.
pub const CONFIRM_MS: u64 = 300;
/// Two readings further apart than this are not "in a row": nobody saw the price in between.
pub const MAX_READING_GAP_MS: u64 = 5_000;
/// An order whose request got no answer at all counts as lost on the network after this long.
const ANSWER_WAIT_MS: u64 = 30_000;
/// The exchange said how much filled; the fills themselves get this long to arrive.
const FILLS_WAIT_MS: u64 = 5_000;
/// An order that its cancel did not find may have filled: its fills, or the exchange's word on it,
/// get this long to show up.
const DOUBT_WAIT_MS: u64 = 10_000;
/// A refused cancel is sent again after this long, twice as long after each further refusal, up to
/// the second value: a rate limit that lasts must not use up all the tries at once.
const CANCEL_RETRY_MS: u64 = 1_000;
const CANCEL_RETRY_MAX_MS: u64 = 8_000;
/// Cancels of a resting remainder that were refused in a row before the entry says so and stops.
const MAX_CANCEL_TRIES: u32 = 10;
const MAX_EVENTS: usize = 50;
const SEEN_TIDS: usize = 512;
/// Prices outside this range are bad data, and far enough out they would overflow the decimals.
const PX_RANGE: std::ops::RangeInclusive<f64> = 1e-9..=1e12;

/// Which way the price has to go through the level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cross {
    Up,
    Down,
}

impl Cross {
    /// The breakout direction of a side: a buy enters on a cross up, a sell on a cross down.
    pub fn natural(is_buy: bool) -> Cross {
        if is_buy {
            Cross::Up
        } else {
            Cross::Down
        }
    }

    fn word(self) -> &'static str {
        match self {
            Cross::Up => "up",
            Cross::Down => "down",
        }
    }
}

/// The order sent at the cross.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryStyle {
    /// Takes what the book offers within the cap; the rest is dropped.
    #[default]
    Ioc,
    /// Takes what the book offers within the cap; the rest rests at the capped price until the
    /// resting time is over.
    Limit,
}

/// Who watches the level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerMode {
    /// The desk: nothing rests on the exchange before the cross, and nothing fires while the desk
    /// is not running.
    #[default]
    Local,
    /// Hyperliquid: a stop-entry trigger rests on the exchange and fires there, with or without the
    /// desk.
    Exchange,
}

fn default_cap() -> f64 {
    DEFAULT_CAP_BPS
}

fn default_rest() -> u64 {
    DEFAULT_REST_MS
}

fn default_readings() -> u32 {
    CONFIRM_READINGS
}

fn default_confirm() -> u64 {
    CONFIRM_MS
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EntryConfig {
    pub coin: String,
    pub is_buy: bool,
    pub cross: Cross,
    pub level: Decimal,
    pub total_sz: Decimal,
    #[serde(default)]
    pub style: EntryStyle,
    #[serde(default)]
    pub trigger: TriggerMode,
    /// The order's limit is this far beyond the level (above for a buy, below for a sell).
    #[serde(default = "default_cap")]
    pub cap_bps: f64,
    /// [`EntryStyle::Limit`]: how long the remainder rests after the cross.
    #[serde(default = "default_rest")]
    pub rest_ms: u64,
    /// Wall-clock time after which a waiting entry is dropped.
    #[serde(default)]
    pub expires_ms: Option<u64>,
    /// The exchange stop the host arms on the fills. Read here only for its stop level.
    #[serde(default)]
    pub bracket: Option<BracketConfig>,
    /// Auto-BE or a trailing stop the host attaches to the position once the stop rests. Not
    /// read here.
    #[serde(default)]
    pub protect: Option<ProtectConfig>,
    /// Max Risk: the loss at the stop, fees included, this entry may open at most.
    #[serde(default)]
    pub risk_usd: Option<f64>,
    /// Fee fractions of the way in and of the stop's way out, for the Max Risk arithmetic.
    #[serde(default)]
    pub fee_entry: f64,
    #[serde(default)]
    pub fee_exit: f64,
    #[serde(default = "default_readings")]
    pub confirm_readings: u32,
    #[serde(default = "default_confirm")]
    pub confirm_ms: u64,
}

fn shown(value: f64) -> String {
    format!("{}", (value * 1e8).round() / 1e8)
}

impl EntryConfig {
    pub fn new(
        coin: impl Into<String>,
        is_buy: bool,
        cross: Cross,
        level: Decimal,
        total_sz: Decimal,
    ) -> Self {
        EntryConfig {
            coin: coin.into(),
            is_buy,
            cross,
            level,
            total_sz,
            style: EntryStyle::Ioc,
            trigger: TriggerMode::Local,
            cap_bps: DEFAULT_CAP_BPS,
            rest_ms: DEFAULT_REST_MS,
            expires_ms: None,
            bracket: None,
            protect: None,
            risk_usd: None,
            fee_entry: 0.0,
            fee_exit: 0.0,
            confirm_readings: CONFIRM_READINGS,
            confirm_ms: CONFIRM_MS,
        }
    }

    /// The exchange trigger's kind. Hyperliquid fires a buy "sl" and a sell "tp" when the mark
    /// rises to the trigger, a buy "tp" and a sell "sl" when it falls to it.
    pub fn tpsl(&self) -> Tpsl {
        if (self.cross == Cross::Up) == self.is_buy {
            Tpsl::Sl
        } else {
            Tpsl::Tp
        }
    }

    /// Whether `price` is at or through the level in the direction of the cross.
    pub fn crossed_by(&self, price: f64) -> bool {
        let level = to_f64(self.level);
        match self.cross {
            Cross::Up => price >= level,
            Cross::Down => price <= level,
        }
    }

    /// The order's limit: the level moved by the cap against the order, on the price grid and
    /// never beyond the cap (a buy's limit is rounded down, a sell's up).
    pub fn limit_px(&self, spec: &MarketSpec) -> Decimal {
        let cap = px::from_f64(self.cap_bps / 10_000.0);
        if self.is_buy {
            px::round_px(self.level * (Decimal::ONE + cap), spec.grid(), Round::Down)
        } else {
            px::round_px(self.level * (Decimal::ONE - cap), spec.grid(), Round::Up)
        }
    }

    /// The loss per unit of size if the position is entered at `entry` and stopped out, fees
    /// included. `None` without a stop, or with a stop that is no loss at that entry.
    fn unit_loss(&self, entry: f64) -> Option<f64> {
        let stop = self.bracket.as_ref()?.stop_for(self.is_buy, entry)?;
        let adverse = if self.is_buy {
            entry - stop
        } else {
            stop - entry
        };
        (adverse > 0.0)
            .then(|| adverse + entry * self.fee_entry.max(0.0) + stop * self.fee_exit.max(0.0))
    }

    /// The largest loss per unit of size over the prices the order can fill at: its limit (the
    /// worst fill of a buy, and of a sell against a fixed stop) and, for a sell, the market when
    /// it is above the limit (a percentage stop loses more dollars from a higher entry).
    pub fn worst_unit_loss(&self, spec: &MarketSpec, market: Option<f64>) -> Option<f64> {
        let limit = to_f64(self.limit_px(spec));
        let mut worst = self.unit_loss(limit);
        let mut consider = |entry: f64| {
            if let Some(loss) = self.unit_loss(entry) {
                worst = Some(worst.map_or(loss, |w: f64| w.max(loss)));
            }
        };
        if !self.is_buy {
            consider(to_f64(self.level).max(limit));
            if let Some(market) = market.filter(|m| PX_RANGE.contains(m) && *m > limit) {
                consider(market);
            }
        }
        worst
    }

    /// The largest size whose loss at the stop stays within `risk_usd`, on the lot grid.
    pub fn size_for_risk(
        &self,
        spec: &MarketSpec,
        risk_usd: f64,
        market: Option<f64>,
    ) -> Result<Decimal, String> {
        if !(risk_usd > 0.0) || !risk_usd.is_finite() {
            return Err("enter the dollar amount you are willing to lose".into());
        }
        let unit = self
            .worst_unit_loss(spec, market)
            .ok_or("Max Risk sizes the entry from its exchange stop: attach a stop (a distance or a price) on the losing side of the level")?;
        // nine decimals first: 12 / 1.2 must not come out as 9.99999999999998 and lose a lot
        let size = px::round_sz(px::from_f64(risk_usd / unit).round_dp(9), spec.sz_decimals);
        if size <= Decimal::ZERO {
            return Err("the risk is smaller than one lot at this stop distance".into());
        }
        Ok(size)
    }

    /// Everything that can be wrong with an entry before it is armed, in the user's words.
    /// `price` is the trigger price right now.
    pub fn validate(&self, spec: &MarketSpec, price: f64, now_ms: u64) -> Result<(), String> {
        let level = to_f64(self.level);
        if !(level > 0.0) || !PX_RANGE.contains(&level) {
            return Err("enter a trigger level above zero".into());
        }
        if !(price > 0.0) || !PX_RANGE.contains(&price) {
            return Err("no price for this market yet - select it and retry".into());
        }
        if self.crossed_by(price) {
            return Err(match self.cross {
                Cross::Up => format!(
                    "the price ({}) is already at or above the level ({}): a cross-up entry is armed from below its level",
                    shown(price),
                    shown(level)
                ),
                Cross::Down => format!(
                    "the price ({}) is already at or below the level ({}): a cross-down entry is armed from above its level",
                    shown(price),
                    shown(level)
                ),
            });
        }
        if !(self.cap_bps >= MIN_CAP_BPS && self.cap_bps <= MAX_CAP_BPS) {
            return Err(format!(
                "the slippage cap must be between {MIN_CAP_BPS:.0} and {MAX_CAP_BPS:.0} bps"
            ));
        }
        if self.trigger == TriggerMode::Exchange {
            if spec.spot {
                return Err(
                    "Hyperliquid has no trigger orders on spot pairs: use the local trigger".into(),
                );
            }
            if self.style != EntryStyle::Ioc {
                return Err("an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger".into());
            }
        }
        if self.style == EntryStyle::Limit && !(MIN_REST_MS..=MAX_REST_MS).contains(&self.rest_ms) {
            return Err("the resting time must be between 1 second and 24 hours".into());
        }
        if self.expires_ms.is_some_and(|at| at <= now_ms) {
            return Err("the expiry is already in the past".into());
        }
        if self.confirm_readings == 0 {
            return Err("a cross needs at least one confirming reading".into());
        }
        if self.total_sz <= Decimal::ZERO {
            return Err("enter a size".into());
        }
        let limit = self.limit_px(spec);
        if limit <= Decimal::ZERO {
            return Err("the slippage cap leaves no price to sell at".into());
        }
        // The cheapest fill the order can get decides whether the exchange takes it at all.
        let cheapest = to_f64(limit.min(self.level));
        if to_f64(self.total_sz) * cheapest < MIN_ORDER_NOTIONAL {
            return Err("order must be worth at least $10".into());
        }
        if let Some(bracket) = &self.bracket {
            // The stop and the take-profit are on the right side of every price the order can
            // fill at between the level and its limit.
            bracket.validate(self.is_buy, level)?;
            bracket.validate(self.is_buy, to_f64(limit))?;
        }
        if let Some(risk) = self.risk_usd {
            if !(risk > 0.0) || !risk.is_finite() {
                return Err("enter the dollar amount you are willing to lose".into());
            }
            let unit = self
                .worst_unit_loss(spec, Some(price))
                .ok_or("Max Risk sizes the entry from its exchange stop: attach a stop (a distance or a price) on the losing side of the level")?;
            let loss = unit * to_f64(self.total_sz);
            if loss > risk * (1.0 + 1e-9) {
                return Err(format!(
                    "Max Risk: the loss at the stop would be ${loss:.2}, above the ${risk:.2} limit - reduce the size or tighten the stop"
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryState {
    /// Armed: watching the price, nothing on the exchange.
    Waiting,
    /// [`TriggerMode::Exchange`]: the stop-entry trigger is on its way to the exchange or rests
    /// there; the exchange fires it.
    Armed,
    /// The cross was confirmed and the order sent; its answer or its fills are on their way.
    Fired,
    /// A limit's remainder rests at the capped price.
    Resting,
    /// The remainder is being canceled.
    Closing,
    Filled,
    /// The order found nothing within the cap.
    Unfilled,
    Canceled,
    Expired,
    /// The level was crossed while the desk was not running.
    Missed,
    /// Refused at the cross (the host's reason, Max Risk, the stop already passed) or by the
    /// exchange.
    Failed,
    /// Fired before a restart: what became of the order is not known to this session.
    Interrupted,
}

impl EntryState {
    pub fn is_terminal(self) -> bool {
        !matches!(
            self,
            EntryState::Waiting
                | EntryState::Armed
                | EntryState::Fired
                | EntryState::Resting
                | EntryState::Closing
        )
    }

    pub fn name(self) -> &'static str {
        match self {
            EntryState::Waiting => "waiting",
            EntryState::Armed => "armed",
            EntryState::Fired => "fired",
            EntryState::Resting => "resting",
            EntryState::Closing => "closing",
            EntryState::Filled => "filled",
            EntryState::Unfilled => "unfilled",
            EntryState::Canceled => "canceled",
            EntryState::Expired => "expired",
            EntryState::Missed => "missed",
            EntryState::Failed => "failed",
            EntryState::Interrupted => "interrupted",
        }
    }
}

/// An entry as it is kept across a restart: its settings while it waits, and from the moment it
/// fires the fact that it did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedEntry {
    /// the id it had in the session that saved it (for the log)
    pub id: u32,
    #[serde(flatten)]
    pub cfg: EntryConfig,
    pub created_ms: u64,
    #[serde(default)]
    pub fired_ms: Option<u64>,
    /// [`TriggerMode::Exchange`]: the client order id of the trigger, from the moment it is handed
    /// to the exchange until it fires
    #[serde(default)]
    pub trigger_cloid: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EntrySnapshot {
    pub id: u32,
    pub coin: String,
    pub is_buy: bool,
    pub cross: Cross,
    pub level: String,
    pub limit_px: String,
    pub total_sz: String,
    pub style: EntryStyle,
    pub trigger_mode: TriggerMode,
    /// the exchange trigger was acknowledged and rests on Hyperliquid
    pub on_exchange: bool,
    pub cap_bps: f64,
    pub rest_ms: u64,
    pub expires_ms: Option<u64>,
    pub state: EntryState,
    pub reason: String,
    /// why the cross is not being counted right now (stale market data), if it is not
    pub held: Option<String>,
    /// why a cross would be refused right now (the HIP-3 Guard holds the market), if it would
    pub refusal: Option<String>,
    /// readings beyond the level in a row, and how many a cross needs
    pub confirm: (u32, u32),
    pub last_px: Option<f64>,
    pub filled_sz: String,
    pub avg_px: Option<String>,
    pub partial: bool,
    pub created_ms: u64,
    pub fired_ms: Option<u64>,
    pub finished_ms: Option<u64>,
    pub rest_until_ms: Option<u64>,
    pub bracket: Option<BracketConfig>,
    pub protect: Option<ProtectConfig>,
    pub risk_usd: Option<f64>,
    /// restored from the last session and not yet checked against a live price
    pub restored: bool,
    pub events: Vec<EngineEvent>,
}

#[derive(Debug, Clone, Copy)]
struct Run {
    first_ms: u64,
    last_ms: u64,
    count: u32,
}

#[derive(Debug, Clone, Copy)]
struct Order {
    req_id: u64,
    cloid: Cloid,
    sz: Decimal,
    sent_ms: u64,
    answered: bool,
    /// what the exchange's answer said filled, with its average price
    acked: Option<(Decimal, Decimal)>,
    /// until when the fills are waited for
    settle_by_ms: Option<u64>,
    /// a request of it got no answer: what became of it is the exchange's word only
    /// (`BreakoutEntry::unknown_orders`), however long that takes
    lost: bool,
}

/// Why a fired entry ends short of its size.
#[derive(Debug, Clone, PartialEq)]
enum Why {
    /// the order took what the cap allowed
    Cap,
    /// a limit's resting time ran out
    RestOver,
    /// the resting order left the book by other hands (canceled elsewhere, the dead man's switch)
    Gone,
    /// the request was lost on the network
    Lost,
    /// the user or a kill switch stopped it
    User(String),
    /// the host pulled it (stale market data, the HIP-3 Guard)
    Pulled(String),
    Refused(String),
    /// an exchange trigger's expiry came before the cross
    Expired,
}

#[derive(Debug, Clone, Copy)]
struct Cancel {
    req_id: u64,
    sent_ms: u64,
    answered: bool,
    tries: u32,
}

pub struct BreakoutEntry {
    id: u32,
    cfg: EntryConfig,
    spec: MarketSpec,
    state: EntryState,
    reason: String,
    created_ms: u64,
    fired_ms: Option<u64>,
    finished_ms: Option<u64>,
    /// Restored from a file: the first live reading decides whether it is still armed.
    unverified: bool,
    hold: Option<String>,
    refusal: Option<String>,
    run: Option<Run>,
    last_px: Option<f64>,
    order: Option<Order>,
    cancel: Option<Cancel>,
    /// why the entry is being ended short of its size
    closing_why: Option<Why>,
    /// why the fired entry ended the way it did: a fill that comes after the end corrects its words
    ended_why: Option<Why>,
    /// what the end counted on the exchange's word alone (size, average price): the fills that
    /// come later are part of it, not on top of it
    credited: Option<(Decimal, Decimal)>,
    /// the latest time this entry was called with (see [`BreakoutEntry::see`])
    seen_ms: u64,
    /// the order was seen resting (a limit past its first match)
    rested: bool,
    /// the exchange trigger fired (seen from its fills or the order stream)
    triggered: bool,
    /// the exchange trigger was placed by an earlier session and is followed again
    adopted: bool,
    rest_until_ms: Option<u64>,
    filled: Decimal,
    filled_notional: Decimal,
    seen_tids: BoundedSet<u64>,
    next_req: u64,
    events: VecDeque<EngineEvent>,
    notes: Vec<EngineEvent>,
    /// what [`BreakoutEntry::saved`] returns changed since the host last asked
    dirty: bool,
}

impl BreakoutEntry {
    /// Arms an entry. `price` is the trigger price now: the level must not be crossed yet.
    pub fn new(
        id: u32,
        cfg: EntryConfig,
        spec: MarketSpec,
        price: f64,
        now_ms: u64,
    ) -> Result<Self, String> {
        cfg.validate(&spec, price, now_ms)?;
        let mut entry = Self::build(id, cfg, spec, now_ms);
        entry.last_px = Some(price);
        let text = format!("armed: {}", entry.describe());
        entry.log(now_ms, "armed", text, true);
        Ok(entry)
    }

    /// An entry read back after a restart. One that had fired is never armed again; one whose
    /// expiry passed is dropped; any other waits for its first live price, which decides whether
    /// it is still armed or was missed (see [`BreakoutEntry::on_price`]).
    pub fn restore(id: u32, saved: SavedEntry, spec: MarketSpec, now_ms: u64) -> Self {
        let mut entry = Self::build(id, saved.cfg, spec, saved.created_ms);
        entry.dirty = true;
        if !(entry.cfg.level > Decimal::ZERO)
            || !(entry.cfg.total_sz > Decimal::ZERO)
            || !(entry.cfg.cap_bps >= MIN_CAP_BPS && entry.cfg.cap_bps <= MAX_CAP_BPS)
            || entry.cfg.confirm_readings == 0
        {
            entry.finish(
                EntryState::Failed,
                "the saved entry could not be read back: not armed".into(),
                now_ms,
            );
        } else if let Some(fired) = saved.fired_ms {
            entry.fired_ms = Some(fired);
            let stop = if entry.cfg.bracket.is_some() {
                " An exchange stop it was to attach may be missing: check the position."
            } else {
                " Check the position."
            };
            entry.finish(
                EntryState::Interrupted,
                format!(
                    "fired before the restart: its order went out and is not sent again.{stop}"
                ),
                now_ms,
            );
        } else if let Some(hex) = saved.trigger_cloid.as_deref() {
            // An exchange trigger rests on Hyperliquid (or did): followed again under its own id.
            // An expiry that passed meanwhile is handled by the first tick, which cancels it.
            match Cloid::from_hex(hex) {
                Some(cloid) => {
                    entry.order = Some(Order {
                        req_id: 0,
                        cloid,
                        sz: entry.cfg.total_sz,
                        sent_ms: saved.created_ms,
                        answered: true,
                        acked: None,
                        settle_by_ms: None,
                        lost: false,
                    });
                    entry.state = EntryState::Armed;
                    entry.adopted = true;
                    let text = format!(
                        "its exchange trigger ({hex}), placed before the restart, is followed again: {}",
                        entry.describe()
                    );
                    entry.log(now_ms, "rearmed", text, true);
                }
                None => entry.finish(
                    EntryState::Failed,
                    format!("the saved trigger id {hex} could not be read: check Hyperliquid's open orders for it"),
                    now_ms,
                ),
            }
        } else if entry.cfg.expires_ms.is_some_and(|at| at <= now_ms) {
            entry.finish(
                EntryState::Expired,
                "expired while the desk was not running".into(),
                now_ms,
            );
        } else {
            entry.unverified = true;
        }
        entry
    }

    fn build(id: u32, cfg: EntryConfig, spec: MarketSpec, created_ms: u64) -> Self {
        BreakoutEntry {
            id,
            cfg,
            spec,
            state: EntryState::Waiting,
            reason: String::new(),
            created_ms,
            fired_ms: None,
            finished_ms: None,
            unverified: false,
            hold: None,
            refusal: None,
            run: None,
            last_px: None,
            order: None,
            cancel: None,
            closing_why: None,
            ended_why: None,
            credited: None,
            seen_ms: 0,
            rested: false,
            triggered: false,
            adopted: false,
            rest_until_ms: None,
            filled: Decimal::ZERO,
            filled_notional: Decimal::ZERO,
            seen_tids: BoundedSet::new(SEEN_TIDS),
            next_req: 1,
            events: VecDeque::new(),
            notes: Vec::new(),
            dirty: true,
        }
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.cfg.coin
    }

    pub fn config(&self) -> &EntryConfig {
        &self.cfg
    }

    pub fn state(&self) -> EntryState {
        self.state
    }

    pub fn reason(&self) -> &str {
        &self.reason
    }

    pub fn is_terminal(&self) -> bool {
        self.state.is_terminal()
    }

    /// Whether the entry's order has been handed to the exchange (it may fill even after the
    /// entry itself has given up on it).
    pub fn has_sent(&self) -> bool {
        self.order.is_some()
    }

    /// Armed and watching: nothing of it is on the exchange.
    pub fn is_waiting(&self) -> bool {
        self.state == EntryState::Waiting
    }

    /// Its exchange trigger is on its way to Hyperliquid or rests there, not fired yet.
    pub fn is_armed(&self) -> bool {
        self.state == EntryState::Armed
    }

    /// The trigger price and kind of its exchange trigger, if `cloid` is that trigger.
    pub fn trigger_of(&self, cloid: Cloid) -> Option<(Tpsl, Decimal)> {
        (self.cfg.trigger == TriggerMode::Exchange
            && !self.triggered
            && self.order.is_some_and(|o| o.cloid == cloid))
        .then(|| (self.cfg.tpsl(), self.cfg.level))
    }

    /// Its order is in flight or rests: something of it may be on the exchange.
    pub fn is_working(&self) -> bool {
        matches!(
            self.state,
            EntryState::Fired | EntryState::Resting | EntryState::Closing
        )
    }

    pub fn filled(&self) -> Decimal {
        self.filled
    }

    pub fn filled_usd(&self) -> f64 {
        to_f64(self.filled_notional)
    }

    pub fn limit_px(&self) -> Decimal {
        self.cfg.limit_px(&self.spec)
    }

    /// Events for the host's execution log and alerts, drained on each call. Kinds: `armed`,
    /// `rearmed`, `moved`, `placed` (an exchange trigger sent), `fired`, `resting`, `filled`,
    /// `unfilled`, `canceled`, `expired`, `missed`, `failed`, `interrupted`.
    pub fn take_notes(&mut self) -> Vec<EngineEvent> {
        std::mem::take(&mut self.notes)
    }

    /// Whether what [`BreakoutEntry::saved`] returns changed since the last call.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// What a restart needs to know about this entry; `None` once it is finished.
    pub fn saved(&self) -> Option<SavedEntry> {
        (!self.is_terminal()).then(|| SavedEntry {
            id: self.id,
            cfg: self.cfg.clone(),
            created_ms: self.created_ms,
            fired_ms: self.fired_ms,
            trigger_cloid: self
                .order
                .filter(|_| self.cfg.trigger == TriggerMode::Exchange && self.fired_ms.is_none())
                .map(|o| o.cloid.to_hex()),
        })
    }

    /// The host holds the entry (`Some(why)`: stale market data, the account not verified yet)
    /// or lets it go on. While held no reading counts, and the count starts again afterwards.
    pub fn set_hold(&mut self, why: Option<String>) {
        if why.is_some() {
            self.run = None;
        }
        self.hold = why;
    }

    /// The host would refuse new exposure on this market right now (`Some(why)`: the HIP-3 Guard
    /// tripped or holds it reduce-only). The entry keeps watching; a cross confirmed while this
    /// is set ends it without an order.
    pub fn set_refusal(&mut self, why: Option<String>) {
        self.refusal = why;
    }

    /// The fee rates in force (the Max Risk check at the cross uses the ones of that moment).
    pub fn set_fees(&mut self, entry: f64, exit: f64) {
        if (entry, exit) != (self.cfg.fee_entry, self.cfg.fee_exit) {
            self.cfg.fee_entry = entry;
            self.cfg.fee_exit = exit;
            self.dirty |= self.state == EntryState::Waiting;
        }
    }

    fn fmt(&self, value: Decimal) -> String {
        format!(
            "{:.*}",
            px::px_decimals_at(value, self.spec.grid()) as usize,
            value
        )
    }

    fn side(&self) -> &'static str {
        if self.cfg.is_buy {
            "BUY"
        } else {
            "SELL"
        }
    }

    fn describe(&self) -> String {
        if self.cfg.trigger == TriggerMode::Exchange {
            return format!(
                "{} {} when the mark crosses {} {}: a trigger on Hyperliquid, market capped at {} ({} bps)",
                self.side(),
                px::wire(self.cfg.total_sz),
                self.cfg.cross.word(),
                px::wire(self.cfg.level.normalize()),
                self.fmt(self.limit_px()),
                shown(self.cfg.cap_bps)
            );
        }
        let order = match self.cfg.style {
            EntryStyle::Ioc => "IOC".to_string(),
            EntryStyle::Limit => format!(
                "limit resting {} s",
                (self.cfg.rest_ms as f64 / 1_000.0).round()
            ),
        };
        format!(
            "{} {} when the price crosses {} {}, {order} capped at {} ({} bps)",
            self.side(),
            px::wire(self.cfg.total_sz),
            self.cfg.cross.word(),
            px::wire(self.cfg.level.normalize()),
            self.fmt(self.limit_px()),
            shown(self.cfg.cap_bps)
        )
    }

    fn log(&mut self, t_ms: u64, kind: &'static str, text: String, note: bool) {
        let event = EngineEvent {
            t_ms,
            kind,
            text,
            timing: Timing::default(),
        };
        if note {
            self.notes.push(event.clone());
        }
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_back();
        }
        self.events.push_front(event);
    }

    fn finish(&mut self, state: EntryState, reason: String, now_ms: u64) {
        debug_assert!(state.is_terminal());
        self.state = state;
        self.reason = reason.clone();
        self.finished_ms = Some(now_ms);
        self.run = None;
        self.rest_until_ms = None;
        self.cancel = None;
        self.dirty = true;
        self.log(now_ms, state.name(), reason, true);
    }

    /// Ends a fired entry on what it filled. `why`: the reason it stops short of its size, when
    /// the caller knows a better one than the one recorded.
    fn finish_fired(&mut self, why: Option<Why>, now_ms: u64) {
        // The fills may still be on their way: the size the exchange's answer gave counts too.
        if let Some((sz, avg)) = self.order.and_then(|o| o.acked) {
            if sz > self.filled {
                self.credited = Some((sz - self.filled, avg));
                self.filled_notional += (sz - self.filled) * avg;
                self.filled = sz;
            }
        }
        let why = why
            .or_else(|| self.closing_why.take())
            .unwrap_or(if self.rested { Why::Gone } else { Why::Cap });
        self.ended_why = Some(why.clone());
        let limit = self.fmt(self.limit_px());
        let secs = (self.cfg.rest_ms as f64 / 1_000.0).round();
        if self.filled.is_zero() && self.cfg.trigger == TriggerMode::Exchange && !self.triggered {
            // the exchange trigger is gone without having fired
            let (state, text) = match why {
                Why::User(text) | Why::Pulled(text) => (EntryState::Canceled, text),
                Why::Expired => (
                    EntryState::Expired,
                    "expired: the level was not crossed in time - its trigger was canceled"
                        .to_string(),
                ),
                Why::Lost => (
                    EntryState::Failed,
                    "the trigger's request got no answer (network): it was canceled by its client id to be sure - nothing was opened, arm it again".to_string(),
                ),
                Why::Refused(text) => (EntryState::Failed, text),
                Why::Cap | Why::RestOver | Why::Gone => (
                    EntryState::Canceled,
                    "its trigger left Hyperliquid's book without firing (canceled from another app or by the exchange)".to_string(),
                ),
            };
            self.finish(state, text, now_ms);
            return;
        }
        if self.filled.is_zero() {
            let (state, text) = match why {
                Why::Cap => (
                    EntryState::Unfilled,
                    format!("nothing to take within the cap ({limit}): not chased"),
                ),
                Why::RestOver => (
                    EntryState::Unfilled,
                    format!("nothing filled at {limit} within {secs} s: the order was canceled"),
                ),
                Why::Gone => (
                    EntryState::Unfilled,
                    "its resting order left the book without a fill".to_string(),
                ),
                Why::Lost => (
                    EntryState::Unfilled,
                    "the order got no answer (network), and Hyperliquid says it filled nothing: nothing was opened"
                        .to_string(),
                ),
                Why::User(text) => (EntryState::Canceled, text),
                Why::Pulled(text) => (EntryState::Unfilled, text),
                Why::Refused(text) => (EntryState::Failed, text),
                Why::Expired => (
                    EntryState::Expired,
                    "expired: the level was not crossed in time".to_string(),
                ),
            };
            self.finish(state, text, now_ms);
            return;
        }
        let text = self.filled_text(why);
        self.finish(EntryState::Filled, text, now_ms);
    }

    /// What an entry that filled says about itself. `why`: the reason it stopped short of its size.
    fn filled_text(&self, why: Why) -> String {
        let asked = self.order.map_or(self.cfg.total_sz, |o| o.sz);
        let secs = (self.cfg.rest_ms as f64 / 1_000.0).round();
        let avg = self.avg_px().map(|p| self.fmt(p)).unwrap_or_default();
        if self.filled >= asked {
            return format!("filled {} @ {avg}", px::wire(self.filled));
        }
        let rest = match why {
            Why::Cap => "the rest found nothing within the cap and is not chased".to_string(),
            Why::RestOver => format!("the rest was canceled after {secs} s"),
            Why::Gone => "the rest left the book".to_string(),
            Why::Lost => "the order's answer was lost on the network".to_string(),
            Why::Expired => "the entry expired".to_string(),
            Why::User(text) | Why::Pulled(text) | Why::Refused(text) => text,
        };
        format!(
            "filled {} of {} @ {avg}: {rest}",
            px::wire(self.filled),
            px::wire(asked)
        )
    }

    /// A fill came after the entry had ended: its last word ("canceled", "nothing filled", a
    /// smaller size) is not true any more.
    fn correct_the_end(&mut self, now_ms: u64) {
        let Some(why) = self.ended_why.clone() else {
            return;
        };
        if self.cfg.trigger == TriggerMode::Exchange && !self.triggered {
            // it fired after all
            self.triggered = true;
            self.fired_ms = Some(now_ms);
        }
        let text = self.filled_text(why);
        if self.state == EntryState::Filled {
            self.reason = text;
        } else {
            self.finish(EntryState::Filled, text, now_ms);
        }
    }

    /// Notes the time of a call. A clock set back moves every wait back with it: an order must not
    /// rest past its time, or a request go unrepeated, by as long as the clock went back.
    /// `expires_ms` is a time of day the person named and stays.
    fn see(&mut self, now_ms: u64) {
        let back = self.seen_ms.saturating_sub(now_ms);
        self.seen_ms = now_ms;
        if back == 0 {
            return;
        }
        let shift = |at: &mut u64| *at = at.saturating_sub(back);
        self.rest_until_ms.iter_mut().for_each(shift);
        if let Some(cancel) = self.cancel.as_mut() {
            shift(&mut cancel.sent_ms);
        }
        if let Some(order) = self.order.as_mut() {
            shift(&mut order.sent_ms);
            order.settle_by_ms.iter_mut().for_each(shift);
        }
    }

    fn avg_px(&self) -> Option<Decimal> {
        (!self.filled.is_zero()).then(|| {
            px::round_px(
                self.filled_notional / self.filled,
                self.spec.grid(),
                Round::Nearest,
            )
        })
    }

    /// A fresh reading of the trigger price.
    pub fn on_price(&mut self, price: f64, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if self.state != EntryState::Waiting || !PX_RANGE.contains(&price) {
            return Vec::new();
        }
        if self.cfg.expires_ms.is_some_and(|at| now_ms >= at) {
            return self.on_tick(now_ms);
        }
        if self.hold.is_some() {
            return Vec::new();
        }
        self.last_px = Some(price);
        let beyond = self.cfg.crossed_by(price);
        if self.unverified {
            // The first live price after a restart. Still on the starting side: armed again.
            // Through the level: it was crossed while nobody watched, and an entry is never
            // fired late.
            self.unverified = false;
            if beyond {
                self.finish(
                    EntryState::Missed,
                    format!(
                        "missed while offline: the price ({}) crossed {} while the desk was not running - not fired late",
                        shown(price),
                        px::wire(self.cfg.level.normalize())
                    ),
                    now_ms,
                );
                return Vec::new();
            }
            let text = format!(
                "armed again after the restart (price {}): {}",
                shown(price),
                self.describe()
            );
            self.log(now_ms, "rearmed", text, true);
        }
        if self.cfg.trigger == TriggerMode::Exchange {
            if beyond {
                self.finish(
                    EntryState::Missed,
                    format!(
                        "the price ({}) crossed {} before the trigger could be placed on Hyperliquid: not fired late",
                        shown(price),
                        px::wire(self.cfg.level.normalize())
                    ),
                    now_ms,
                );
                return Vec::new();
            }
            // the HIP-3 Guard holds the market: nothing that adds exposure goes there yet
            if self.refusal.is_some() {
                return Vec::new();
            }
            return self.place_trigger(now_ms);
        }
        if !beyond {
            self.run = None;
            return Vec::new();
        }
        // A clock set back would stretch "300 ms apart" into however far it went back, and one set
        // forward is a gap nobody watched: either way the count starts again from this reading.
        let run = match self.run {
            Some(run)
                if now_ms >= run.last_ms
                    && now_ms.saturating_sub(run.last_ms) <= MAX_READING_GAP_MS =>
            {
                Run {
                    last_ms: now_ms,
                    count: run.count.saturating_add(1),
                    ..run
                }
            }
            _ => Run {
                first_ms: now_ms,
                last_ms: now_ms,
                count: 1,
            },
        };
        self.run = Some(run);
        let confirmed = run.count >= self.cfg.confirm_readings
            && (run.count == 1 && self.cfg.confirm_ms == 0
                || run.count > 1 && now_ms.saturating_sub(run.first_ms) >= self.cfg.confirm_ms);
        if !confirmed {
            return Vec::new();
        }
        self.fire(price, now_ms)
    }

    /// The cross is confirmed: the checks of this moment, then the one order.
    fn fire(&mut self, price: f64, now_ms: u64) -> Vec<ExecCmd> {
        let level = px::wire(self.cfg.level.normalize());
        if let Some(why) = self.refusal.clone() {
            self.finish(
                EntryState::Failed,
                format!("the price crossed {level} but the entry was not sent: {why}"),
                now_ms,
            );
            return Vec::new();
        }
        if let Some(stop) = self
            .cfg
            .bracket
            .as_ref()
            .and_then(|b| b.stop_px.filter(|p| *p > 0.0))
        {
            let passed = if self.cfg.is_buy {
                price <= stop
            } else {
                price >= stop
            };
            if passed {
                self.finish(
                    EntryState::Failed,
                    format!(
                        "the price crossed {level} and is already at its stop ({} against a stop at {}): the entry was not sent",
                        shown(price),
                        shown(stop)
                    ),
                    now_ms,
                );
                return Vec::new();
            }
        }
        if let Some(risk) = self.cfg.risk_usd {
            let loss = self
                .cfg
                .worst_unit_loss(&self.spec, Some(price))
                .map(|unit| unit * to_f64(self.cfg.total_sz));
            match loss {
                Some(loss) if loss <= risk * (1.0 + 1e-9) => {}
                Some(loss) => {
                    self.finish(
                        EntryState::Failed,
                        format!(
                            "the price crossed {level} but the entry was not sent: Max Risk - the loss at the stop would now be ${loss:.2}, above the ${risk:.2} limit"
                        ),
                        now_ms,
                    );
                    return Vec::new();
                }
                None => {
                    self.finish(
                        EntryState::Failed,
                        format!(
                            "the price crossed {level} but the entry was not sent: Max Risk has no stop to measure the loss against"
                        ),
                        now_ms,
                    );
                    return Vec::new();
                }
            }
        }
        let limit = self.limit_px();
        let cloid = make_cloid(self.id, LEG_ORDER, 1);
        let req_id = self.next_req;
        self.next_req += 1;
        self.order = Some(Order {
            req_id,
            cloid,
            sz: self.cfg.total_sz,
            sent_ms: now_ms,
            answered: false,
            acked: None,
            settle_by_ms: None,
            lost: false,
        });
        self.state = EntryState::Fired;
        self.fired_ms = Some(now_ms);
        self.run = None;
        self.dirty = true;
        let text = format!(
            "the price crossed {level} {} ({}): {} {} @ {} {}",
            self.cfg.cross.word(),
            shown(price),
            self.side(),
            px::wire(self.cfg.total_sz),
            self.fmt(limit),
            match self.cfg.style {
                EntryStyle::Ioc => "IOC",
                EntryStyle::Limit => "GTC",
            }
        );
        self.log(now_ms, "fired", text, true);
        vec![ExecCmd::Place {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: self.cfg.is_buy,
            px: limit,
            sz: self.cfg.total_sz,
            tif: match self.cfg.style {
                EntryStyle::Ioc => Tif::Ioc,
                EntryStyle::Limit => Tif::Gtc,
            },
            reduce_only: false,
            cloid,
        }]
    }

    /// Hands the stop-entry trigger to the exchange. Its client id is saved before it goes out
    /// (see [`BreakoutEntry::saved`]): a restart follows the trigger instead of placing another.
    fn place_trigger(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let limit = self.limit_px();
        let cloid = make_cloid(self.id, LEG_ORDER, 1);
        let req_id = self.next_req;
        self.next_req += 1;
        self.order = Some(Order {
            req_id,
            cloid,
            sz: self.cfg.total_sz,
            sent_ms: now_ms,
            answered: false,
            acked: None,
            settle_by_ms: None,
            lost: false,
        });
        self.state = EntryState::Armed;
        self.run = None;
        self.dirty = true;
        let text = format!("trigger sent to Hyperliquid: {}", self.describe());
        self.log(now_ms, "placed", text, true);
        vec![ExecCmd::PlaceTrigger {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: self.cfg.is_buy,
            trigger_px: self.cfg.level,
            limit_px: limit,
            sz: self.cfg.total_sz,
            tpsl: self.cfg.tpsl(),
            reduce_only: false,
            cloid,
        }]
    }

    /// The exchange trigger fired: from here on it is a market order whose fills are on their way.
    fn mark_triggered(&mut self, now_ms: u64) {
        if self.triggered {
            return;
        }
        self.triggered = true;
        self.state = EntryState::Fired;
        self.fired_ms = Some(now_ms);
        self.cancel = None;
        // a cancel that was on its way lost the race: the rest is the cap's, not the user's
        self.closing_why = None;
        self.dirty = true;
        if let Some(open) = self.order.as_mut() {
            open.answered = true;
            open.settle_by_ms.get_or_insert(now_ms + FILLS_WAIT_MS);
        }
        let text = format!(
            "the trigger fired on Hyperliquid (the mark crossed {} {}): {} {} at market, capped at {}",
            px::wire(self.cfg.level.normalize()),
            self.cfg.cross.word(),
            self.side(),
            px::wire(self.cfg.total_sz),
            self.fmt(self.limit_px())
        );
        self.log(now_ms, "fired", text, true);
    }

    /// A trigger followed from an earlier session that cannot be there (the paper exchange starts
    /// empty): the entry ends with `why`.
    pub fn forget_trigger(&mut self, why: &str, now_ms: u64) {
        if self.state == EntryState::Armed && self.adopted {
            self.finish(EntryState::Canceled, why.to_string(), now_ms);
        }
    }

    /// The order stream says the exchange trigger with this client id fired.
    pub fn on_trigger_fired(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if self.cfg.trigger == TriggerMode::Exchange
            && !self.is_terminal()
            && self.order.is_some_and(|o| o.cloid == *cloid)
        {
            self.mark_triggered(now_ms);
        }
        Vec::new()
    }

    /// The answer to the trigger's placement.
    fn on_trigger_answer(&mut self, req_id: u64, result: ExecResult, now_ms: u64) -> Vec<ExecCmd> {
        let Some(order) = self.order.filter(|o| o.req_id == req_id && !o.answered) else {
            return Vec::new();
        };
        if let Some(open) = self.order.as_mut() {
            open.answered = true;
        }
        match result {
            ExecResult::Resting { .. } => {
                if self.state == EntryState::Armed {
                    let text = format!(
                        "the trigger rests on Hyperliquid ({}): it fires there when the mark crosses {} {}, also while KERF is closed",
                        order.cloid.to_hex(),
                        px::wire(self.cfg.level.normalize()),
                        self.cfg.cross.word()
                    );
                    self.log(now_ms, "resting", text, true);
                }
                Vec::new()
            }
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                // it fired the moment it got there
                self.mark_triggered(now_ms);
                if let Some(open) = self.order.as_mut() {
                    open.acked = Some((total_sz, avg_px));
                }
                if self.filled >= total_sz {
                    self.finish_fired(None, now_ms);
                }
                Vec::new()
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } if self.state == EntryState::Armed => self.close(Why::Lost, now_ms),
            // a cancel is on its way already: its answer settles it
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => Vec::new(),
            ExecResult::Rejected { message, .. } => {
                if self.triggered {
                    return Vec::new();
                }
                let why = match self.closing_why.take() {
                    Some(Why::User(text)) => Why::User(text),
                    _ => Why::Refused(format!(
                        "Hyperliquid refused the trigger: {message} - nothing was placed"
                    )),
                };
                self.cancel = None;
                self.finish_fired(Some(why), now_ms);
                Vec::new()
            }
            ExecResult::Canceled | ExecResult::Batch(_) => Vec::new(),
        }
    }

    /// The host could not save that this entry fired (or, for an exchange trigger, the id of the
    /// trigger it is about to place): its order must not go out, or a restart could arm the entry
    /// again and fire it a second time.
    pub fn abort_unsent(&mut self, why: &str, now_ms: u64) {
        if !matches!(self.state, EntryState::Fired | EntryState::Armed)
            || self.triggered
            || self.order.is_some_and(|o| o.answered)
        {
            return;
        }
        self.order = None;
        let what = if self.state == EntryState::Armed {
            "the trigger was not placed"
        } else {
            "the entry was not sent"
        };
        self.finish(
            EntryState::Failed,
            format!("{what}: its state could not be saved ({why})"),
            now_ms,
        );
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        match self.state {
            EntryState::Waiting => {
                if self.cfg.expires_ms.is_some_and(|at| now_ms >= at) {
                    self.finish(
                        EntryState::Expired,
                        "expired: the level was not crossed in time".into(),
                        now_ms,
                    );
                }
                Vec::new()
            }
            EntryState::Armed => {
                if self.cfg.expires_ms.is_some_and(|at| now_ms >= at) {
                    return self.close(Why::Expired, now_ms);
                }
                if let Some(why) = self.refusal.clone() {
                    return self.close(
                        Why::Pulled(format!("{why}: its trigger was canceled")),
                        now_ms,
                    );
                }
                match self.order {
                    Some(order)
                        if !order.answered
                            && now_ms.saturating_sub(order.sent_ms) >= ANSWER_WAIT_MS =>
                    {
                        self.on_lost(now_ms)
                    }
                    _ => Vec::new(),
                }
            }
            EntryState::Fired => {
                let Some(order) = self.order else {
                    return Vec::new();
                };
                if let Some(by) = order.settle_by_ms {
                    if now_ms >= by {
                        self.finish_fired(None, now_ms);
                    }
                } else if !order.answered && now_ms.saturating_sub(order.sent_ms) >= ANSWER_WAIT_MS
                {
                    return self.on_lost(now_ms);
                }
                Vec::new()
            }
            EntryState::Resting => {
                if self.rest_until_ms.is_some_and(|until| now_ms >= until) {
                    return self.close(Why::RestOver, now_ms);
                }
                Vec::new()
            }
            EntryState::Closing => {
                let Some(cancel) = self.cancel else {
                    // an order the cancel did not find: its fills had their time
                    if self
                        .order
                        .and_then(|o| o.settle_by_ms)
                        .is_some_and(|by| now_ms >= by)
                    {
                        self.finish_fired(None, now_ms);
                    }
                    return Vec::new();
                };
                let pause = (CANCEL_RETRY_MS << (cancel.tries - 1).min(3)).min(CANCEL_RETRY_MAX_MS);
                if now_ms.saturating_sub(cancel.sent_ms) < pause {
                    return Vec::new();
                }
                if cancel.tries >= MAX_CANCEL_TRIES {
                    let cloid = self.order.map(|o| o.cloid.to_hex()).unwrap_or_default();
                    self.closing_why = None;
                    self.finish(
                        EntryState::Failed,
                        format!(
                            "its resting order could not be canceled ({cloid}): cancel it from the orders table"
                        ),
                        now_ms,
                    );
                    return Vec::new();
                }
                self.send_cancel(cancel.tries + 1, now_ms)
            }
            _ => Vec::new(),
        }
    }

    /// The order's request was lost on the network: it may or may not have reached the book. An
    /// IOC cannot rest: the exchange is asked what it filled (`unknown_orders`); a limit is
    /// canceled by client id first. Nothing is sent again, and no timer ends the wait: an entry
    /// that filled while its fills were late too would be left without its stop.
    fn on_lost(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if let Some(order) = self.order.as_mut() {
            order.answered = true;
            order.lost = true;
        }
        // an exchange trigger that may rest: canceled by client id, whatever became of it
        if self.state == EntryState::Armed {
            return self.close(Why::Lost, now_ms);
        }
        match self.cfg.style {
            EntryStyle::Ioc => Vec::new(),
            EntryStyle::Limit => self.close(Why::Lost, now_ms),
        }
    }

    /// Orders whose fate only the exchange can tell: the host asks for their status by client id
    /// and answers with [`Self::on_order_final`] (what it filled; zero when it was never placed)
    /// or [`Self::on_order_open`].
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        let open = |o: &Order| o.acked.is_none() && self.filled < o.sz;
        let Some(order) = self.order.filter(open) else {
            return Vec::new();
        };
        let waits = match self.state {
            EntryState::Fired => order.lost,
            // its cancel did not find it: never placed, or over
            EntryState::Closing => self.cancel.is_none(),
            _ => false,
        };
        waits.then_some(order.cloid).into_iter().collect()
    }

    /// An order of [`Self::unknown_orders`] rests on the book after all (it arrived after its
    /// cancel): it is canceled again. An IOC never rests: its word is still to come.
    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if self.state != EntryState::Closing || !self.unknown_orders().contains(cloid) {
            return Vec::new();
        }
        let why = self.closing_why.take().unwrap_or(Why::Lost);
        self.close(why, now_ms)
    }

    /// Cancels the resting remainder (by client id, so it works with or without an order id).
    fn close(&mut self, why: Why, now_ms: u64) -> Vec<ExecCmd> {
        self.closing_why = Some(why);
        self.state = EntryState::Closing;
        self.rest_until_ms = None;
        self.send_cancel(1, now_ms)
    }

    fn send_cancel(&mut self, tries: u32, now_ms: u64) -> Vec<ExecCmd> {
        let Some(order) = self.order else {
            self.finish_fired(None, now_ms);
            return Vec::new();
        };
        let req_id = self.next_req;
        self.next_req += 1;
        self.cancel = Some(Cancel {
            req_id,
            sent_ms: now_ms,
            answered: false,
            tries,
        });
        vec![ExecCmd::CancelByCloid {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            cloid: order.cloid,
        }]
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        _timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        self.see(now_ms);
        if self.is_terminal() {
            return Vec::new();
        }
        if self.cancel.is_some_and(|c| c.req_id == req_id) {
            return self.on_cancel_result(result, now_ms);
        }
        if self.cfg.trigger == TriggerMode::Exchange {
            return self.on_trigger_answer(req_id, result, now_ms);
        }
        let Some(order) = self.order.filter(|o| o.req_id == req_id && !o.answered) else {
            return Vec::new();
        };
        if let Some(open) = self.order.as_mut() {
            open.answered = true;
        }
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                if let Some(open) = self.order.as_mut() {
                    open.acked = Some((total_sz, avg_px));
                }
                if self.filled >= total_sz {
                    self.finish_fired(None, now_ms);
                } else if let Some(open) = self.order.as_mut() {
                    // The answer came before the fills: they finish the entry (see `on_fill`).
                    open.settle_by_ms = Some(now_ms + FILLS_WAIT_MS);
                }
                Vec::new()
            }
            ExecResult::Resting { .. } => {
                // A canceled entry whose order had not been answered yet: it rests now, so it
                // can be pulled.
                self.rested = true;
                if let Some(why) = self.closing_why.take() {
                    return self.close(why, now_ms);
                }
                if self.cfg.style == EntryStyle::Ioc {
                    // never seen, but an IOC must not rest whatever the answer says
                    return self.close(Why::Cap, now_ms);
                }
                if self.filled >= order.sz {
                    self.finish_fired(None, now_ms);
                    return Vec::new();
                }
                self.state = EntryState::Resting;
                self.rest_until_ms = Some(now_ms + self.cfg.rest_ms);
                let text = format!(
                    "{} of {} rests at {} for {} s",
                    px::wire(order.sz - self.filled),
                    px::wire(order.sz),
                    self.fmt(self.limit_px()),
                    (self.cfg.rest_ms as f64 / 1_000.0).round()
                );
                self.log(now_ms, "resting", text, true);
                Vec::new()
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => self.on_lost(now_ms),
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            } => {
                self.finish_fired(None, now_ms);
                Vec::new()
            }
            ExecResult::Rejected { message, .. } => {
                // Refused for good (margin, the $10 minimum, the rate guard, the HIP-3 Guard, the
                // account): a breakout that is tried again later is a different trade.
                if self.filled.is_zero() {
                    self.closing_why = None;
                    self.finish(
                        EntryState::Failed,
                        format!("the entry order was refused: {message} - not sent again"),
                        now_ms,
                    );
                } else {
                    let why = Why::Refused(format!("the order was refused: {message}"));
                    self.finish_fired(Some(why), now_ms);
                }
                Vec::new()
            }
            ExecResult::Canceled | ExecResult::Batch(_) => {
                self.finish_fired(None, now_ms);
                Vec::new()
            }
        }
    }

    fn on_cancel_result(&mut self, result: ExecResult, now_ms: u64) -> Vec<ExecCmd> {
        match result {
            // Not there to cancel: filled a moment ago, or never placed. Its fills, or the
            // exchange's word (`unknown_orders`), tell which; a lost order waits for the word
            // however long it takes.
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            } => {
                self.cancel = None;
                if let Some(open) = self.order.as_mut().filter(|o| !o.lost) {
                    open.settle_by_ms = Some(now_ms + DOUBT_WAIT_MS);
                }
            }
            ExecResult::Canceled => self.finish_fired(None, now_ms),
            _ => {
                // refused (a rate limit, the network): sent again from `on_tick`
                if let Some(cancel) = self.cancel.as_mut() {
                    cancel.answered = true;
                }
            }
        }
        Vec::new()
    }

    /// A fill of the entry's order. Fills are counted in every state, so a late one still shows.
    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let Some(order) = self.order else {
            return Vec::new();
        };
        if fill.cloid != Some(order.cloid) || !self.seen_tids.insert(fill.tid) {
            return Vec::new();
        }
        // a fill of the exchange trigger: it fired
        if self.cfg.trigger == TriggerMode::Exchange && !self.is_terminal() {
            self.mark_triggered(now_ms);
        }
        if let Some((left, avg)) = self.credited.as_mut() {
            let known = fill.sz.min(*left);
            *left -= known;
            self.filled -= known;
            self.filled_notional -= known * *avg;
        }
        self.filled += fill.sz;
        self.filled_notional += fill.sz * fill.px;
        if self.is_terminal() {
            self.correct_the_end(now_ms);
            return Vec::new();
        }
        let done = self.filled >= order.sz
            || order
                .acked
                .is_some_and(|(acked, _)| self.filled >= acked && self.state == EntryState::Fired);
        if done {
            self.finish_fired(None, now_ms);
        }
        Vec::new()
    }

    /// A re-sync found the order gone from the book.
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if !self.order.is_some_and(|o| o.cloid == cloid) {
            return Vec::new();
        }
        match self.state {
            // An earlier session's trigger that is not there any more: it fired or was canceled
            // while nobody watched, and its fills (if any) came before this session.
            EntryState::Armed if self.adopted => self.finish(
                EntryState::Interrupted,
                "its exchange trigger is no longer on Hyperliquid's book: it fired or was canceled while the desk was not running - check the position, KERF attached no stop to it".into(),
                now_ms,
            ),
            EntryState::Armed | EntryState::Resting | EntryState::Closing => {
                self.finish_fired(None, now_ms)
            }
            _ => {}
        }
        Vec::new()
    }

    /// It follows a trigger an earlier run left on the exchange.
    pub fn is_adopted(&self) -> bool {
        self.adopted && self.state == EntryState::Armed
    }

    /// When the person made it, in whatever run.
    pub fn created_ms(&self) -> u64 {
        self.created_ms
    }

    /// The order stream's last word on the order: how much of it filled.
    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let Some(order) = self.order.filter(|o| o.cloid == *cloid) else {
            return Vec::new();
        };
        if self.is_terminal() {
            return Vec::new();
        }
        if self.cfg.trigger == TriggerMode::Exchange && !self.triggered {
            if filled.is_zero() {
                // off the book without firing: by the cancel on its way, or by other hands
                if let Some(open) = self.order.as_mut() {
                    open.answered = true;
                }
                self.finish_fired(None, now_ms);
                return Vec::new();
            }
            self.mark_triggered(now_ms);
        }
        let avg = order.acked.map_or(self.limit_px(), |(_, avg)| avg);
        if order.lost {
            self.closing_why.get_or_insert(Why::Lost);
        }
        if self.filled >= filled {
            self.finish_fired(None, now_ms);
        } else if let Some(open) = self.order.as_mut() {
            // Its fills are still on their way: they, or the wait for them, end the entry.
            open.answered = true;
            open.acked = Some((filled, avg));
            open.settle_by_ms.get_or_insert(now_ms + FILLS_WAIT_MS);
            if self.state != EntryState::Fired {
                self.state = EntryState::Fired;
                self.rest_until_ms = None;
                self.cancel = None;
            }
        }
        Vec::new()
    }

    /// Stops the entry: a waiting one is dropped, a resting remainder is canceled. `user`: the
    /// user or a kill switch asked (an entry that filled nothing then ends as canceled); otherwise
    /// the host pulls it (stale market data, the HIP-3 Guard).
    pub fn cancel(&mut self, why: &str, user: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let reason = if user {
            Why::User(why.to_string())
        } else {
            Why::Pulled(why.to_string())
        };
        match self.state {
            EntryState::Waiting => {
                self.finish(EntryState::Canceled, why.to_string(), now_ms);
                Vec::new()
            }
            // In flight: nothing can be pulled before the exchange has answered. An IOC ends by
            // itself; a limit is canceled the moment it is known to rest (see `on_exec_result`).
            EntryState::Fired => {
                self.closing_why.get_or_insert(reason);
                Vec::new()
            }
            // A trigger is canceled by client id whether its placement was answered or not.
            EntryState::Resting | EntryState::Armed => self.close(reason, now_ms),
            // The user asks again while a refused cancel waits out its pause: it goes now. The
            // press does not count as one of the tries.
            EntryState::Closing if user => match self.cancel {
                Some(cancel) if cancel.answered => self.send_cancel(cancel.tries, now_ms),
                _ => Vec::new(),
            },
            _ => Vec::new(),
        }
    }

    /// Moves a waiting entry's level (a line dragged on the chart), with the size that goes with
    /// it. The new level must not be crossed already.
    pub fn relevel(
        &mut self,
        level: Decimal,
        total_sz: Decimal,
        price: f64,
        now_ms: u64,
    ) -> Result<(), String> {
        if self.state == EntryState::Armed {
            return Err(
                "this trigger rests on Hyperliquid: cancel it and arm a new one at the new level"
                    .into(),
            );
        }
        if self.state != EntryState::Waiting {
            return Err("only a waiting entry can be moved".into());
        }
        if self.unverified {
            return Err(
                "this entry is still being checked against a live price after the restart".into(),
            );
        }
        let moved = EntryConfig {
            level,
            total_sz,
            ..self.cfg.clone()
        };
        moved.validate(&self.spec, price, now_ms)?;
        let from = px::wire(self.cfg.level.normalize());
        self.cfg = moved;
        self.run = None;
        self.dirty = true;
        let text = format!("level moved {from} -> {}", px::wire(level.normalize()));
        self.log(now_ms, "moved", text, true);
        Ok(())
    }

    /// The order while this entry may still have it on the exchange.
    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        match self.order {
            Some(order) if !self.is_terminal() => vec![order.cloid],
            _ => Vec::new(),
        }
    }

    /// The order while it is known to rest (a limit's remainder, an exchange trigger).
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        match self.order {
            Some(order)
                if self.state == EntryState::Resting
                    || (self.state == EntryState::Armed && order.answered) =>
            {
                vec![order.cloid]
            }
            _ => Vec::new(),
        }
    }

    pub fn snapshot(&self) -> EntrySnapshot {
        let asked = self.order.map_or(self.cfg.total_sz, |o| o.sz);
        EntrySnapshot {
            id: self.id,
            coin: self.cfg.coin.clone(),
            is_buy: self.cfg.is_buy,
            cross: self.cfg.cross,
            level: px::wire(self.cfg.level.normalize()),
            limit_px: self.fmt(self.limit_px()),
            total_sz: px::wire(self.cfg.total_sz),
            style: self.cfg.style,
            trigger_mode: self.cfg.trigger,
            on_exchange: self.state == EntryState::Armed && self.order.is_some_and(|o| o.answered),
            cap_bps: self.cfg.cap_bps,
            rest_ms: self.cfg.rest_ms,
            expires_ms: self.cfg.expires_ms,
            state: self.state,
            reason: self.reason.clone(),
            held: self
                .hold
                .clone()
                .filter(|_| self.state == EntryState::Waiting),
            refusal: self
                .refusal
                .clone()
                .filter(|_| self.state == EntryState::Waiting),
            confirm: (
                self.run.map_or(0, |run| run.count),
                self.cfg.confirm_readings,
            ),
            last_px: self.last_px,
            filled_sz: px::wire(self.filled),
            avg_px: self.avg_px().map(|p| self.fmt(p)),
            partial: self.state == EntryState::Filled && self.filled < asked,
            created_ms: self.created_ms,
            fired_ms: self.fired_ms,
            finished_ms: self.finished_ms,
            rest_until_ms: self.rest_until_ms,
            bracket: self.cfg.bracket.clone(),
            // `cloned`, not a copy: the protector's settings may grow fields that are not `Copy`
            protect: self.cfg.protect.as_ref().cloned(),
            risk_usd: self.cfg.risk_usd,
            restored: self.unverified || (self.adopted && self.state == EntryState::Armed),
            events: self.events.iter().cloned().collect(),
        }
    }
}

#[cfg(test)]
#[path = "breakout_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "breakout_exchange_tests.rs"]
mod exchange_tests;

#[cfg(test)]
#[path = "breakout_exchange_fuzz.rs"]
mod exchange_fuzz;

#[cfg(test)]
#[path = "breakout_fuzz.rs"]
mod fuzz;
