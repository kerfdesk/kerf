// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Exchange-side stop: a reduce-only stop-loss trigger order (and optionally a take-profit) that
//! rests on Hyperliquid's servers, so it keeps protecting the position when this program is
//! closed or the connection drops. When the mark crosses the trigger the exchange closes the
//! position with a market order.
//!
//! The bracket follows the position its task builds. The first fill arms the stop, sized to what
//! has filled. Further fills (a burst of partials) resize it after a second of quiet: the new stop
//! is placed first and the old one canceled only once the new one is acknowledged, so there is
//! never a gap. When the position closes (take-profit, the stop itself, a manual flatten) every
//! resting leg is canceled. Legs are tracked by client order id, so cancels do not have to wait
//! for the exchange's order id.

use crate::tp_ladder::{self, TpRung};
use crate::{
    make_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind,
    Timing, Tpsl,
};
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

/// Client-order-id tags of the bracket legs (the engine id is the task's).
pub const LEG_SL: u8 = 7;
pub const LEG_TP: u8 = 8;
/// Fills that arrive in a burst are protected together, after this much quiet.
pub const RESIZE_AFTER_MS: u64 = 1_000;
/// When triggered, the market order may fill up to this far beyond the trigger price.
pub const MARKET_SLIPPAGE: f64 = 0.10;
const RETRY_MS: u64 = 1_500;
/// Legs of one kind (stop-loss / take-profit) still being canceled beyond which no new one is
/// placed until one of those cancels is answered (see `reconcile`).
const MAX_CLEARING: usize = 2;
/// A leg the exchange removed itself (see `Bracket::on_leg_removed`): how long the account has to
/// say whether the position is gone before the stop looks again and, with the position still
/// there, places the leg again.
const REMOVED_RECHECK_MS: u64 = 5_000;
/// A leg the exchange ended with the position still open (see `Bracket::on_leg_ended`) is placed
/// again this much later.
pub const ENDED_RETRY_MS: u64 = 10_000;
const MAX_EVENTS: usize = 100;
/// Legs kept for the record; older finished ones are dropped (a stop resized for weeks must not
/// grow without bound).
const MAX_LEGS: usize = 16;
/// The same for the orders the exchange denied, which may still land (`Leg::may_land`): a trigger carries no time
/// after which the exchange refuses it, so nothing but their number ends the record of them. One of more than these
/// that lands is nobody's, and the host's next read of the open orders takes it off.
const MAX_LATE: usize = 256;
/// Trade ids of the trigger fills already counted, for duplicates after a reconnect.
const COUNTED_FILLS: usize = 256;
/// Fills counted into a followed position that no snapshot holds yet (see `pending_fills`).
const MAX_PENDING_FILLS: usize = 64;

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct BracketConfig {
    /// Stop distance from the average entry, in percent.
    #[serde(default)]
    pub stop_pct: Option<f64>,
    /// Or a fixed stop price.
    #[serde(default)]
    pub stop_px: Option<f64>,
    /// Optional take-profit distance from the average entry, in percent.
    #[serde(default)]
    pub tp_pct: Option<f64>,
    /// Or a fixed take-profit price (a line dragged on the chart).
    #[serde(default)]
    pub tp_px: Option<f64>,
    /// Or a take-profit ladder: up to four rungs, each closing a share of the position at its
    /// own level (see [`crate::tp_ladder`]). Empty: the single take-profit above, which closes
    /// the whole position.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tp_ladder: Vec<TpRung>,
}

impl BracketConfig {
    /// Refuses a stop that would trigger immediately or could never make sense.
    pub fn validate(&self, is_long: bool, price: f64) -> Result<(), String> {
        match (
            self.stop_px.filter(|p| *p > 0.0),
            self.stop_pct.filter(|p| *p > 0.0),
        ) {
            (Some(px), _) if is_long && px >= price => {
                return Err(format!(
                    "a long's stop must be below the price (stop {px} >= {price})"
                ));
            }
            (Some(px), _) if !is_long && px <= price => {
                return Err(format!(
                    "a short's stop must be above the price (stop {px} <= {price})"
                ));
            }
            (Some(_), _) => {}
            (None, Some(pct)) if pct >= 50.0 => {
                return Err("the stop distance must be below 50%".into())
            }
            (None, Some(_)) => {}
            (None, None) => return Err("set a stop distance (%) or a stop price".into()),
        }
        self.validate_take_profit(is_long, price)
    }

    /// The take-profit part of [`BracketConfig::validate`], also for a take-profit that rests
    /// without a stop (one adopted from an earlier session).
    pub fn validate_take_profit(&self, is_long: bool, price: f64) -> Result<(), String> {
        if !self.tp_ladder.is_empty() {
            if self.tp_pct.is_some() || self.tp_px.is_some() {
                return Err("set one take-profit or a ladder of rungs, not both".into());
            }
            return tp_ladder::validate(&self.tp_ladder, is_long, price);
        }
        if let Some(tp) = self.tp_pct {
            if !(tp > 0.0 && tp < 500.0) {
                return Err("the take-profit distance must be between 0 and 500%".into());
            }
            // A short's take-profit is below the entry: 100 % or more would be a price of zero.
            if !is_long && tp >= 100.0 {
                return Err("a short's take-profit distance must be below 100%".into());
            }
        }
        if let Some(tp) = self.tp_px {
            if !(tp > 0.0 && tp.is_finite()) {
                return Err("the take-profit must be a price above zero".into());
            }
            // on the wrong side of the price it would close the position at once
            if is_long && tp <= price {
                return Err(format!(
                    "a long's take-profit must be above the price (take-profit {tp} <= {price})"
                ));
            }
            if !is_long && tp >= price {
                return Err(format!(
                    "a short's take-profit must be below the price (take-profit {tp} >= {price})"
                ));
            }
        }
        Ok(())
    }

    pub fn stop_for(&self, is_long: bool, entry: f64) -> Option<f64> {
        match self.stop_px.filter(|p| *p > 0.0) {
            Some(px) => Some(px),
            None => {
                let pct = self.stop_pct.filter(|p| *p > 0.0)?;
                Some(if is_long {
                    entry * (1.0 - pct / 100.0)
                } else {
                    entry * (1.0 + pct / 100.0)
                })
            }
        }
    }

    /// For a position held already (Set SL in the positions table): the stop must still be on
    /// the safe side of the price, or it would close the position at once.
    pub fn validate_for_position(
        &self,
        is_long: bool,
        entry: f64,
        price: f64,
    ) -> Result<(), String> {
        self.validate(is_long, price)?;
        let stop = self
            .stop_for(is_long, entry)
            .ok_or("set a stop distance (%) or a stop price")?;
        let shown = |v: f64| format!("{}", (v * 1e6).round() / 1e6);
        if is_long && stop >= price {
            return Err(format!(
                "a stop at {} is not below the price ({}): it would close the long at once - widen it or close the position",
                shown(stop),
                shown(price)
            ));
        }
        if !is_long && stop <= price {
            return Err(format!(
                "a stop at {} is not above the price ({}): it would close the short at once - widen it or close the position",
                shown(stop),
                shown(price)
            ));
        }
        Ok(())
    }
}

/// Where a breakeven stop goes ("BE" in the positions table).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Breakeven {
    /// the stop price, on the tick grid
    pub stop_px: f64,
    /// how far beyond the entry it sits (the round-trip fee buffer), in bps of the entry
    pub buffer_bps: f64,
}

/// The stop price at which closing the position loses nothing: the entry moved by the round-trip
/// fees, so a fill at the trigger pays both the fee already paid on the way in (`entry_fee`) and
/// the taker fee of the stop's market order on the way out (`exit_fee`, builder fee included):
///
/// ```text
/// long:  (stop - entry)*sz = entry*sz*entry_fee + stop*sz*exit_fee  ->  stop = entry*(1 + entry_fee) / (1 - exit_fee)
/// short: (entry - stop)*sz = entry*sz*entry_fee + stop*sz*exit_fee  ->  stop = entry*(1 - entry_fee) / (1 + exit_fee)
/// ```
///
/// Rounded to the tick grid toward profit (a long's stop up, a short's down), and refused unless
/// the mark is beyond it: a stop on the wrong side of the price would close the position at once.
/// `grid` is the market's (a bare szDecimals is a perp's).
pub fn breakeven_stop(
    is_long: bool,
    entry: f64,
    mark: f64,
    entry_fee: f64,
    exit_fee: f64,
    grid: impl Into<px::Grid>,
) -> Result<Breakeven, String> {
    if !(entry > 0.0 && entry.is_finite()) {
        return Err("no entry price for this position yet".into());
    }
    if !(mark > 0.0 && mark.is_finite()) {
        return Err("no price for this market yet".into());
    }
    let be = breakeven_level(is_long, entry, entry_fee, exit_fee, grid)?;
    let stop_px = be.stop_px;
    let shown = |v: f64| format!("{}", (v * 1e6).round() / 1e6);
    if is_long && mark <= stop_px {
        return Err(format!(
            "the long is not far enough in profit for a breakeven stop: breakeven after fees is {}, the mark is {} - a stop there would close it at once",
            shown(stop_px),
            shown(mark)
        ));
    }
    if !is_long && mark >= stop_px {
        return Err(format!(
            "the short is not far enough in profit for a breakeven stop: breakeven after fees is {}, the mark is {} - a stop there would close it at once",
            shown(stop_px),
            shown(mark)
        ));
    }
    Ok(be)
}

/// The breakeven price on its own, whatever the mark is: [`breakeven_stop`] without the check that the
/// position is far enough in profit for a stop there. The preview shows this level even for a position
/// that is not there yet.
pub fn breakeven_level(
    is_long: bool,
    entry: f64,
    entry_fee: f64,
    exit_fee: f64,
    grid: impl Into<px::Grid>,
) -> Result<Breakeven, String> {
    if !(entry > 0.0 && entry.is_finite()) {
        return Err("no entry price for this position yet".into());
    }
    let (fee_in, fee_out) = (entry_fee.clamp(0.0, 0.05), exit_fee.clamp(0.0, 0.05));
    let raw = if is_long {
        entry * (1.0 + fee_in) / (1.0 - fee_out)
    } else {
        entry * (1.0 - fee_in) / (1.0 + fee_out)
    };
    let mode = if is_long { Round::Up } else { Round::Down };
    let stop_px = to_f64(px::round_px(px::from_f64(raw).round_dp(9), grid, mode));
    Ok(Breakeven {
        stop_px,
        buffer_bps: (stop_px / entry - 1.0).abs() * 10_000.0,
    })
}

#[cfg(test)]
mod breakeven_tests {
    use super::*;

    #[test]
    fn breakeven_sl_covers_round_trip_fees() {
        // Long BTC from 100,000: 0.45 bps maker in + 4.5 + 0.5 bps taker and builder out.
        let (fee_in, fee_out) = (0.000_045, 0.000_5);
        let be = breakeven_stop(true, 100_000.0, 100_400.0, fee_in, fee_out, 5).unwrap();
        let exact = 100_000.0 * (1.0 + fee_in) / (1.0 - fee_out);
        assert!(
            be.stop_px >= exact && be.stop_px - exact <= 1.0,
            "on the tick grid, rounded up: {} vs {exact}",
            be.stop_px
        );
        // Closing the whole position at the stop loses nothing.
        let sz = 0.5;
        let pnl =
            (be.stop_px - 100_000.0) * sz - 100_000.0 * sz * fee_in - be.stop_px * sz * fee_out;
        assert!(
            (0.0..1.0).contains(&pnl),
            "breakeven, not a profit target: {pnl}"
        );
        assert!((be.buffer_bps - 5.45).abs() < 0.2, "{}", be.buffer_bps);

        // Short xyz:NVDA from 130.65: the stop goes below the entry, rounded down.
        let be = breakeven_stop(false, 130.65, 129.0, 0.000_09, 0.000_14, 2).unwrap();
        let exact = 130.65 * (1.0 - 0.000_09) / (1.0 + 0.000_14);
        assert!(
            be.stop_px <= exact && exact - be.stop_px < 0.011,
            "{} vs {exact}",
            be.stop_px
        );
        let pnl =
            (130.65 - be.stop_px) * 10.0 - 130.65 * 10.0 * 0.000_09 - be.stop_px * 10.0 * 0.000_14;
        assert!(pnl >= 0.0, "{pnl}");

        // Not in profit beyond the fees: refused (the stop would fire at once).
        let err = breakeven_stop(true, 100_000.0, 100_020.0, fee_in, fee_out, 5).unwrap_err();
        assert!(err.contains("not far enough in profit"), "{err}");
        assert!(
            breakeven_stop(true, 100_000.0, 99_000.0, fee_in, fee_out, 5).is_err(),
            "a losing long"
        );
        assert!(
            breakeven_stop(false, 130.65, 131.0, 0.000_09, 0.000_14, 2).is_err(),
            "a losing short"
        );
        assert!(
            breakeven_stop(true, 0.0, 1.0, 0.0, 0.0, 2).is_err(),
            "no entry yet"
        );
        // A stop at exactly breakeven still passes the bracket's own check.
        let be = breakeven_stop(true, 100_000.0, 100_400.0, fee_in, fee_out, 5).unwrap();
        let cfg = BracketConfig {
            stop_px: Some(be.stop_px),
            ..BracketConfig::default()
        };
        assert!(cfg
            .validate_for_position(true, 100_000.0, 100_400.0)
            .is_ok());
    }

    /// The level on its own is the stop's price whatever the mark is: what the preview shows for a position
    /// that is not far enough in profit yet, and the same price `breakeven_stop` gives when it is.
    #[test]
    fn the_level_is_the_stops_price_without_the_check_of_the_mark() {
        let (fee_in, fee_out) = (0.000_045, 0.000_5);
        let level = breakeven_level(true, 100_000.0, fee_in, fee_out, 5).unwrap();
        let stop = breakeven_stop(true, 100_000.0, 100_400.0, fee_in, fee_out, 5).unwrap();
        assert_eq!(level, stop);
        // a mark below it refuses the stop, never the level
        assert!(breakeven_stop(true, 100_000.0, 99_000.0, fee_in, fee_out, 5).is_err());
        assert_eq!(
            breakeven_level(true, 100_000.0, fee_in, fee_out, 5).unwrap(),
            level
        );
        // a cheaper way out puts the stop lower for a long and higher for a short
        let cheaper = breakeven_level(true, 100_000.0, fee_in, 0.000_45, 5).unwrap();
        assert!(
            cheaper.stop_px < level.stop_px,
            "{cheaper:?} against {level:?}"
        );
        let short = breakeven_level(false, 100_000.0, fee_in, fee_out, 5).unwrap();
        let short_cheaper = breakeven_level(false, 100_000.0, fee_in, 0.000_45, 5).unwrap();
        assert!(short.stop_px < 100_000.0 && short_cheaper.stop_px > short.stop_px);
        assert!(
            breakeven_level(true, 0.0, 0.0, 0.0, 2).is_err(),
            "no entry yet"
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LegState {
    /// sent, no answer yet
    Placing,
    /// resting on the exchange
    Armed,
    Canceling,
    /// canceled, triggered or replaced
    Gone,
    Rejected,
}

impl LegState {
    fn live(self) -> bool {
        matches!(self, LegState::Placing | LegState::Armed)
    }
}

#[derive(Debug, Clone)]
struct Leg {
    tpsl: Tpsl,
    cloid: Cloid,
    trigger_px: Decimal,
    sz: Decimal,
    state: LegState,
    /// The answer to its placement was lost: it may rest. It is not taken off for that, the
    /// exchange is asked by its client id; with no word by this time another one is placed, and
    /// this one goes when that one rests.
    unsure: Option<u64>,
    /// The exchange has said that it knows this order (it rests, or it is over). One counted as
    /// gone without that may still land: see `late_orders`.
    known: bool,
    message: String,
    /// a take-profit of the ladder: which rung of `cfg.tp_ladder` it is
    rung: Option<u8>,
}

impl Leg {
    /// An order an earlier session left, as the exchange lists it.
    fn left(order: &AdoptedLeg) -> Self {
        Leg {
            tpsl: order.tpsl,
            cloid: order.cloid,
            trigger_px: order.trigger_px,
            sz: order.sz,
            state: LegState::Armed,
            unsure: None,
            known: true,
            message: String::new(),
            rung: None,
        }
    }

    /// Counted as gone, and the exchange has never said that it knew the order, only that it had none such. It can
    /// still land, and it is this stop's for as long as it can: nobody else may take it off, and its record is kept.
    fn may_land(&self) -> bool {
        self.state == LegState::Gone && !self.known
    }
}

/// What a stop knows about one rung of its take-profit ladder beyond the rung's config.
#[derive(Debug, Clone, Default)]
struct RungNote {
    /// Not placed before this time: the exchange took its order off the book or ended it, and
    /// the account must first say whether the position is still there.
    hold_until: u64,
    /// A level and size the exchange refused outright: not sent again as they are.
    refused: Option<(Decimal, Decimal)>,
    /// The size last found too small to rest (said once per size).
    small: Option<Decimal>,
    /// why nothing rests for it
    message: String,
}

#[derive(Debug, Clone, Copy)]
enum Request {
    Place(Cloid),
    Cancel(Cloid),
}

/// A trigger order an earlier session left on the exchange, as the exchange lists it (see
/// [`Bracket::adopt`]).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AdoptedLeg {
    pub tpsl: Tpsl,
    pub cloid: Cloid,
    pub trigger_px: Decimal,
    pub sz: Decimal,
}

/// What a stop was adopted by: the position the account held, the size of the take-profits next to the stop-loss, and the
/// size the stop took from them all (see [`Bracket::adopt_another`]).
#[derive(Debug, Clone, Default)]
struct AdoptedSizes {
    held: Decimal,
    /// The sizes the position had before the fills of this session that `held` counts.
    before: Vec<Decimal>,
    rungs: Decimal,
    stop: Decimal,
}

/// The stop a stop-loss order belongs to, over every move and every restart: the high half of its
/// client id's number is the same for all the orders that took each other's place (`stop_mark`),
/// and the first of them, which has none, is what that mark is made of.
fn stop_lineage(cloid: &Cloid) -> u32 {
    match stop_mark(cloid) {
        0 => {
            // FNV-1a: the same in every build, unlike the hash of the standard library
            let hash = cloid.0.iter().fold(0x811C_9DC5_u32, |hash, byte| {
                (hash ^ u32::from(*byte)).wrapping_mul(0x0100_0193)
            });
            hash.max(1)
        }
        mark => mark,
    }
}

/// See [`stop_lineage`]; 0 for the first order of a stop, and for those of versions before 1.3.1.
fn stop_mark(cloid: &Cloid) -> u32 {
    crate::parse_cloid(cloid).map_or(0, |(_, _, number)| (number >> 32) as u32)
}

/// The stop-losses among these (client id, the exchange's time of the order; all of one market and
/// one side) that are one and the same stop: an earlier session moved or resized it, and ended
/// before the old order was off the exchange. Each as (the newest, those it took the place of).
/// Two stops nothing proves to be one, or one of which it cannot be told which is newer, are not
/// named: neither may be taken off.
pub fn unfinished_moves(stops: &[(Cloid, u64)]) -> Vec<(Cloid, Vec<Cloid>)> {
    let by = |cloid: &Cloid| {
        let (engine, _, number) = crate::parse_cloid(cloid)?;
        Some((crate::cloid_session(cloid)?, engine, number as u32))
    };
    let one_stop = |a: &Cloid, b: &Cloid| {
        // before 1.3.1 only the orders of one stop of one session could be told to be one stop
        let unmarked = stop_mark(a) == 0 && stop_mark(b) == 0;
        let same_place = by(a)
            .zip(by(b))
            .is_some_and(|(a, b)| (a.0, a.1) == (b.0, b.1));
        stop_lineage(a) == stop_lineage(b) || (unmarked && same_place)
    };
    let newer = |a: &(Cloid, u64), b: &(Cloid, u64)| {
        let (Some(first), Some(second)) = (by(&a.0), by(&b.0)) else {
            return false;
        };
        if (first.0, first.1) == (second.0, second.1) {
            return first.2 > second.2;
        }
        // the first order of a stop is the oldest of them all
        match (stop_mark(&a.0), stop_mark(&b.0)) {
            (0, _) => false,
            (_, 0) => true,
            _ => a.1 > b.1,
        }
    };
    let mut left = stops.to_vec();
    let mut moves = Vec::new();
    while let Some(first) = left.pop() {
        let mut family = vec![first];
        while let Some(at) = left
            .iter()
            .position(|l| family.iter().any(|f| one_stop(&l.0, &f.0)))
        {
            family.push(left.remove(at));
        }
        let newest = family
            .iter()
            .find(|a| family.iter().all(|b| a.0 == b.0 || newer(a, b)));
        if let (Some(newest), true) = (newest.map(|n| n.0), family.len() > 1) {
            let replaced = family.iter().map(|f| f.0).filter(|f| *f != newest);
            moves.push((newest, replaced.collect()));
        }
    }
    moves
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LegView {
    pub trigger_px: String,
    pub sz: String,
    pub state: LegState,
    pub message: String,
}

/// One rung of the take-profit ladder, as shown.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RungView {
    /// share of the position, in percent, as set
    pub share_pct: f64,
    /// the rung's distance from the average entry, in percent, when it was set that way
    pub pct: Option<f64>,
    /// on the tick grid; empty while a rung set in percent has no entry price to count from
    pub trigger_px: String,
    /// what rests for it, or what it will be placed with
    pub sz: String,
    /// "waiting" (nothing to place yet), "placing", "armed", "moving" (being replaced), "done"
    /// (fired), "small" (under the minimum order value), "rejected"
    pub state: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BracketSnapshot {
    pub engine_id: u32,
    pub coin: String,
    pub is_long: bool,
    /// size of the protected position
    pub position: String,
    pub avg_entry: Option<f64>,
    /// "waiting" (no fill yet), "arming", "armed", "resizing", "rejected", "flat"
    pub status: &'static str,
    pub sl: Option<LegView>,
    pub tp: Option<LegView>,
    pub stop_pct: Option<f64>,
    pub stop_px: Option<f64>,
    pub tp_pct: Option<f64>,
    pub tp_px: Option<f64>,
    /// the take-profit ladder, rung by rung (empty with a single take-profit)
    pub tp_ladder: Vec<RungView>,
    /// set on a position from the positions table (not attached to a task)
    pub position_stop: bool,
    /// taken over from an earlier session (see [`Bracket::adopt`])
    pub adopted: bool,
    pub events: Vec<EngineEvent>,
}

pub struct Bracket {
    engine_id: u32,
    spec: MarketSpec,
    cfg: BracketConfig,
    is_long: bool,
    /// size of the protected position (never negative)
    position: Decimal,
    /// price x size of the protected position, for the average entry
    cost: f64,
    ever_filled: bool,
    last_fill_ms: u64,
    /// the user removed the stop: nothing is placed any more
    disarmed: bool,
    /// protects a position the account already held and follows its size (Set SL)
    follows_account: bool,
    /// took over the trigger orders an earlier session left on the exchange (see `adopt`)
    adopted: bool,
    /// a task's stop: the account's position on this market at the last trusted snapshot. The
    /// stop protects min(task position, this), so closing part by hand shrinks it, and a
    /// take-profit seen first in the snapshot and then as a fill is not counted twice.
    account_cap: Option<Decimal>,
    legs: Vec<Leg>,
    resize_at: Option<u64>,
    requests: HashMap<u64, Request>,
    next_req: u64,
    seq: u64,
    /// What every stop-loss order of this stop after the first carries in its client id, so that a
    /// later session can tell an unfinished move from two stops (`stop_lineage`). 0: none placed yet.
    lineage: u32,
    /// The stop-loss order of an earlier session that says what this stop is, and the exchange's time of it, once the
    /// host has told it (see `Bracket::adopt_another`).
    adopted_from: Option<(AdoptedLeg, u64)>,
    /// The sizes it was adopted by.
    adopted_by: AdoptedSizes,
    /// The levels were set in this session: no order of an earlier one says where this stop is any more.
    levels_set: bool,
    events: VecDeque<EngineEvent>,
    /// legs whose cancel was refused or unanswered: canceled again on the next retry tick
    retry_cancels: Vec<Cloid>,
    /// Why nothing can be placed (a spot market has no exchange stops), until it is logged.
    refusal: Option<String>,
    /// The exchange removed a leg itself and the account has not said yet whether the position
    /// is gone (see `on_leg_removed`): shown as closed meanwhile, not as a stop that failed.
    exchange_removed: bool,
    /// one note per rung of `cfg.tp_ladder`
    rungs: Vec<RungNote>,
    /// When the ladder is looked at again on its own (a burst of fills settling, a rung held
    /// back). Apart from `resize_at`, which also times the stop-loss.
    rung_at: Option<u64>,
    /// when a rung last filled: the other rungs are resized after `RESIZE_AFTER_MS` of quiet
    rung_fill_ms: u64,
    /// Exchange time of the account snapshot the size was last taken from (`position` of a stop
    /// that follows the account, `account_cap` of a task's stop). A fill the exchange stamped at
    /// or before it is already in that size; an older snapshot changes nothing.
    snapshot_ms: Option<u64>,
    /// The exchange's time of the read of the account whose position this stop was set on
    /// ([`Bracket::set_by_read`]).
    read_ms: Option<u64>,
    /// trade ids of the trigger fills already counted (a fill delivered twice counts once)
    counted_fills: BoundedSet<u64>,
    /// Trigger fills counted into a followed position after its snapshot, as (exchange time,
    /// change of the position's size): a snapshot taken before them does not hold them yet.
    pending_fills: VecDeque<(u64, Decimal)>,
    /// nobody looks after this stop (a strategy's): refused with the price past it, the host
    /// closes the position
    unattended: bool,
    /// since when every placement of the stop-loss has been refused
    refused_since: Option<u64>,
    /// the host closes the position because this stop was refused, in its words
    closing: Option<String>,
}

impl Bracket {
    /// A bracket for the position a task builds (`is_long`: the task buys). On a spot market it
    /// never places anything and says so in its log: spot has no exchange stops.
    pub fn new(engine_id: u32, spec: MarketSpec, is_long: bool, cfg: BracketConfig) -> Self {
        let refusal = crate::refuse_spot(&spec, "an exchange stop").err();
        Bracket {
            engine_id,
            spec,
            cfg,
            is_long,
            position: Decimal::ZERO,
            cost: 0.0,
            ever_filled: false,
            last_fill_ms: 0,
            disarmed: false,
            follows_account: false,
            adopted: false,
            account_cap: None,
            legs: Vec::new(),
            resize_at: None,
            requests: HashMap::new(),
            next_req: 1,
            seq: 0,
            lineage: 0,
            adopted_from: None,
            adopted_by: AdoptedSizes::default(),
            levels_set: false,
            events: VecDeque::new(),
            retry_cancels: Vec::new(),
            refusal,
            exchange_removed: false,
            rungs: Vec::new(),
            rung_at: None,
            rung_fill_ms: 0,
            snapshot_ms: None,
            read_ms: None,
            counted_fills: BoundedSet::new(COUNTED_FILLS),
            pending_fills: VecDeque::new(),
            unattended: false,
            refused_since: None,
            closing: None,
        }
    }

    /// A stop for a position the account already holds (Set SL in the positions table): placed
    /// right away, then it follows the account's position on this market (see
    /// [`Bracket::on_account_position`]).
    pub fn for_position(
        engine_id: u32,
        spec: MarketSpec,
        is_long: bool,
        cfg: BracketConfig,
        size: Decimal,
        entry_px: f64,
        now_ms: u64,
    ) -> (Self, Vec<ExecCmd>) {
        let mut bracket = Bracket::new(engine_id, spec, is_long, cfg);
        bracket.follows_account = true;
        bracket.position = size.abs();
        bracket.cost = to_f64(size.abs()) * entry_px;
        bracket.ever_filled = true;
        bracket.last_fill_ms = now_ms;
        let text = format!(
            "exchange stop for the {} {} {}",
            if is_long { "long" } else { "short" },
            px::wire(size.abs()),
            bracket.spec.coin
        );
        bracket.log(now_ms, "start", text, Timing::default());
        let commands = bracket.reconcile(now_ms);
        (bracket, commands)
    }

    /// The stop was set on the position a read of the account showed, which the exchange stamped
    /// `read_ms`. The fills that made that position may be told only after it.
    pub fn set_by_read(&mut self, read_ms: Option<u64>) {
        self.read_ms = read_ms;
    }

    /// Takes over the trigger orders (a stop-loss, a take-profit, or one of each) an earlier
    /// session left on the exchange for a position the account holds (`position`, `entry_px`).
    /// They become this stop's armed legs at their own levels, so nothing is sent while they fit
    /// the position. One that closes all of the position follows it from then on, as a stop set on
    /// the position does. One that closes a part works like a task's stop: it keeps the size it had
    /// and never grows beyond it. Both shrink with the account's position, move with the new leg
    /// placed first, and cancel themselves once the position is gone.
    pub fn adopt(
        engine_id: u32,
        spec: MarketSpec,
        is_long: bool,
        legs: &[AdoptedLeg],
        position: Decimal,
        entry_px: f64,
        now_ms: u64,
    ) -> (Self, Vec<ExecCmd>) {
        let level = |tpsl: Tpsl| {
            legs.iter()
                .find(|l| l.tpsl == tpsl)
                .map(|l| to_f64(l.trigger_px))
        };
        // Several take-profits, or one smaller than the stop next to it, are the rungs of a
        // ladder: each keeps its level and gets the share of the position its size is. Nearest
        // rung first.
        let mut rungs: Vec<AdoptedLeg> = legs
            .iter()
            .filter(|l| l.tpsl == Tpsl::Tp)
            .copied()
            .collect();
        rungs.sort_by(|a, b| {
            if is_long {
                a.trigger_px.cmp(&b.trigger_px)
            } else {
                b.trigger_px.cmp(&a.trigger_px)
            }
        });
        rungs.truncate(tp_ladder::MAX_RUNGS);
        let rungs_sz: Decimal = rungs.iter().map(|l| l.sz).sum();
        let size = legs
            .iter()
            .map(|l| l.sz)
            .max()
            .unwrap_or_default()
            .max(rungs_sz);
        let laddered =
            size > Decimal::ZERO && (rungs.len() > 1 || rungs.iter().any(|l| l.sz < size));
        let cfg = BracketConfig {
            stop_px: level(Tpsl::Sl),
            tp_px: level(Tpsl::Tp).filter(|_| !laddered),
            tp_ladder: if laddered {
                let share = |l: &AdoptedLeg| to_f64(l.sz / size * Decimal::ONE_HUNDRED);
                rungs
                    .iter()
                    .map(|l| TpRung::at_px(to_f64(l.trigger_px), share(l)))
                    .collect()
            } else {
                Vec::new()
            },
            ..BracketConfig::default()
        };
        let mut bracket = Bracket::new(engine_id, spec, is_long, cfg);
        bracket.rungs = vec![RungNote::default(); bracket.cfg.tp_ladder.len()];
        bracket.adopted = true;
        // The size is all an earlier session left to tell what the stop was for: a stop-loss that
        // closes all of the position goes on covering all of it, one that closes a part keeps to
        // it.
        let held = position.abs();
        bracket.follows_account =
            size >= held && !held.is_zero() && legs.iter().any(|l| l.tpsl == Tpsl::Sl);
        bracket.account_cap = (!bracket.follows_account).then_some(held);
        bracket.position = if bracket.follows_account { held } else { size };
        bracket.cost = to_f64(bracket.position) * entry_px.max(0.0);
        bracket.adopted_by = AdoptedSizes {
            held,
            before: Vec::new(),
            rungs: rungs_sz,
            stop: size,
        };
        bracket.ever_filled = true;
        bracket.last_fill_ms = now_ms;
        bracket.number_after(legs);
        let stop = legs.iter().find(|l| l.tpsl == Tpsl::Sl);
        bracket.lineage = stop.map_or(0, |l| stop_lineage(&l.cloid));
        bracket.legs.extend(legs.iter().map(|l| {
            Leg {
                rung: rungs
                    .iter()
                    .position(|r| laddered && r.cloid == l.cloid)
                    .map(|i| i as u8),
                ..Leg::left(l)
            }
        }));
        let levels: Vec<String> = legs
            .iter()
            .map(|l| {
                format!(
                    "{} @ {}",
                    if l.tpsl == Tpsl::Sl {
                        "stop-loss"
                    } else {
                        "take-profit"
                    },
                    bracket.fmt(l.trigger_px)
                )
            })
            .collect();
        let side = if is_long { "long" } else { "short" };
        let text = format!(
            "adopted from an earlier session: {} for the {side} {} {}",
            levels.join(", "),
            px::wire(size),
            bracket.spec.coin
        );
        bracket.log(now_ms, "start", text, Timing::default());
        let commands = bracket.reconcile(now_ms);
        (bracket, commands)
    }

    /// One session in 255 draws the tag of the one before. The numbers of this stop's own orders then start after
    /// those of the orders it takes over: with the client id of an old leg on its replacement, the answer to the
    /// replacement went to the old leg, and the old order was never taken off the exchange.
    fn number_after(&mut self, legs: &[AdoptedLeg]) {
        let session = crate::current_cloid_session();
        let taken = legs
            .iter()
            .filter(|l| crate::cloid_session(&l.cloid) == Some(session))
            .filter_map(|l| crate::parse_cloid(&l.cloid))
            .filter(|(engine, _, _)| *engine == self.engine_id)
            .map(|(_, _, seq)| u64::from(seq as u32))
            .max();
        self.seq = self.seq.max(taken.unwrap_or(0));
    }

    /// The stop-loss order this stop was adopted from, and the exchange's time of it.
    pub fn set_adopted_from(&mut self, stop: AdoptedLeg, placed_ms: u64) {
        self.adopted_from = Some((stop, placed_ms));
    }

    /// The sizes the position had before the fills of this session that were in when the stop was adopted: an order of an
    /// earlier session for one of them was for all of the position. The host forgets them once the account shows the fills.
    pub fn set_sizes_before(&mut self, sizes: Vec<Decimal>) {
        self.adopted_by.before = sizes;
    }

    /// Another stop-loss order of the stop this one was adopted from, placed at `placed_ms` (the exchange's time): a
    /// read of the open orders later than that one names it, for the exchange's nodes do not all know of an order at the
    /// same time. The newer of the two says what the stop is, as if one read had named both; only the price is the
    /// person's, if the levels were set since. One of all its orders that rest stays. `was_all`: the host knows that the
    /// order was for all of the position before a fill of this session. None: it is another stop's, or nothing tells which
    /// of the two is newer.
    pub fn adopt_another(
        &mut self,
        leg: &AdoptedLeg,
        placed_ms: u64,
        position: Decimal,
        entry_px: f64,
        was_all: bool,
        now_ms: u64,
    ) -> Option<Vec<ExecCmd>> {
        let (from, from_ms) = self.adopted_from?;
        let (newest, _) =
            unfinished_moves(&[(from.cloid, from_ms), (leg.cloid, placed_ms)]).pop()?;
        let held = position.abs();
        // (one on all of the position is over with it; one on a part still takes off what is left of it)
        let over = self.follows_account && self.position.is_zero();
        if self.disarmed || over || held.is_zero() {
            return None;
        }
        self.number_after(std::slice::from_ref(leg));
        let newer = newest == leg.cloid;
        if newer {
            self.adopted_from = Some((*leg, placed_ms));
            self.lineage = stop_lineage(&leg.cloid);
            if !self.levels_set {
                self.cfg.stop_px = Some(to_f64(leg.trigger_px));
            }
            // One on all of the position goes on covering all of it. The size is judged by the position of the adoption,
            // and what was closed of a part since then stays closed.
            if !self.follows_account {
                let size = leg.sz.max(self.adopted_by.rungs);
                let left = size + self.position - self.adopted_by.stop;
                self.adopted_by.stop = size;
                self.follows_account = was_all
                    || size >= self.adopted_by.held
                    || self.adopted_by.before.contains(&leg.sz);
                self.account_cap = (!self.follows_account).then_some(held);
                self.position = if self.follows_account {
                    held
                } else {
                    left.max(Decimal::ZERO)
                };
                self.cost = to_f64(self.position) * entry_px.max(0.0);
            }
        }
        // (with the levels set since, an order of this session is newer than either)
        let place = if newer && !self.levels_set {
            self.legs.len()
        } else {
            0
        };
        self.legs.insert(place, Leg::left(leg));
        let text = format!(
            "one more order of this stop, left by an earlier session: {} @ {}, the {} one",
            px::wire(leg.sz),
            self.fmt(leg.trigger_px),
            if newer { "newer" } else { "older" }
        );
        self.log(now_ms, "sync", text, Timing::default());
        let mut out = self.one_stays(Tpsl::Sl);
        out.extend(self.reconcile(now_ms));
        Some(out)
    }

    /// Stop-losses the same earlier stop had already replaced when that session ended: taken off,
    /// or the position would keep two.
    pub fn take_off_replaced(&mut self, legs: &[AdoptedLeg]) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        for leg in legs {
            self.legs.insert(0, Leg::left(leg));
            out.extend(self.cancel_leg(leg.cloid));
        }
        out
    }

    pub fn follows_account(&self) -> bool {
        self.follows_account
    }

    /// From now on this stop protects the whole position the account holds on its market
    /// (`signed`, `entry_px`) and follows it, like a stop set on the position. A protector that
    /// moves a task's stop covering only part of the position makes it cover the rest, instead
    /// of a second stop being placed next to it.
    pub fn cover_whole_position(
        &mut self,
        signed: Decimal,
        entry_px: f64,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        if self.follows_account || self.disarmed {
            return Vec::new();
        }
        self.follows_account = true;
        self.account_cap = None;
        let text = format!(
            "now protects the whole position, {} {}",
            px::wire(signed.abs()),
            self.spec.coin
        );
        self.log(now_ms, "sync", text, Timing::default());
        self.on_account_position(signed, entry_px, now_ms)
    }

    pub fn adopted(&self) -> bool {
        self.adopted
    }

    /// A leg of this stop, in whatever state, carries this client id (its fill is this stop's).
    pub fn owns(&self, cloid: Cloid) -> bool {
        self.legs.iter().any(|l| l.cloid == cloid)
    }

    pub fn is_long(&self) -> bool {
        self.is_long
    }

    pub fn coin(&self) -> &str {
        &self.spec.coin
    }

    /// Something rests on the exchange, is in flight, or a position still needs protection.
    pub fn is_active(&self) -> bool {
        self.legs.iter().any(|l| {
            matches!(
                l.state,
                LegState::Placing | LegState::Armed | LegState::Canceling
            )
        }) || !self.requests.is_empty()
            || (self.position > Decimal::ZERO && !self.disarmed)
    }

    /// When the task last filled (an account snapshot older than this cannot prove the
    /// position flat).
    pub fn last_fill_ms(&self) -> u64 {
        self.last_fill_ms
    }

    /// A read of the account has told this stop of its position.
    pub fn account_seen(&self) -> bool {
        self.snapshot_ms.is_some()
    }

    pub fn position(&self) -> Decimal {
        self.position
    }

    /// The position needs a stop, and none is known to rest beside those being canceled.
    fn awaits_a_stop(&self) -> bool {
        let target = px::round_sz(self.protected(), self.spec.sz_decimals);
        let wanted = !target.is_zero() && !self.disarmed && self.sl_trigger().is_some();
        wanted && !self.sl_armed()
    }

    /// A stop-loss whose cancel did not get through, while the position waits for another one.
    fn held_back(&self, cloid: Cloid) -> bool {
        let stop = |l: &Leg| l.cloid == cloid && l.tpsl == Tpsl::Sl;
        self.awaits_a_stop() && self.legs.iter().any(stop)
    }

    pub fn sl_armed(&self) -> bool {
        self.legs
            .iter()
            .any(|l| l.tpsl == Tpsl::Sl && l.state == LegState::Armed)
    }

    /// Client ids of the trigger orders this stop owns or may own right now.
    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        self.legs
            .iter()
            .filter(|l| {
                matches!(
                    l.state,
                    LegState::Placing | LegState::Armed | LegState::Canceling
                )
            })
            .map(|l| l.cloid)
            .collect()
    }

    /// Whether an order that rests is this stop's to keep or take off: one it counts on, or one the exchange denied
    /// and that has landed after all. Nobody else may cancel it.
    pub fn claims(&self, cloid: &Cloid) -> bool {
        self.claimed_cloids().contains(cloid) || self.late_orders().contains(cloid)
    }

    /// Client ids of the trigger orders believed to rest on the exchange.
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        self.legs
            .iter()
            .filter(|l| l.state == LegState::Armed)
            .map(|l| l.cloid)
            .collect()
    }

    /// An armed leg is no longer on the book - found missing at a re-sync (an outage, a cancel
    /// from another app), or, in paper mode, a stop that fired and found no liquidity within its
    /// limit (the host says which): the position is unprotected, so the leg is placed again.
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let Some(leg) = self
            .legs
            .iter_mut()
            .find(|l| l.cloid == cloid && l.state == LegState::Armed)
        else {
            return Vec::new();
        };
        leg.state = LegState::Gone;
        leg.known = true;
        let label = if leg.tpsl == Tpsl::Sl {
            "stop-loss"
        } else {
            "take-profit"
        };
        // A rung found missing may have fired with its fill still on the way: placed again at
        // once it would sell a second share at a price the market has already passed.
        let rung = leg.rung;
        self.hold_rung(rung, now_ms + REMOVED_RECHECK_MS);
        self.log(
            now_ms,
            "sync",
            format!("exchange {label} is no longer on the book - placing it again"),
            Timing::default(),
        );
        self.reconcile(now_ms)
    }

    /// The exchange took a leg off the book itself because nothing was left for it to reduce
    /// (`reduceOnlyCanceled` on the order stream: the position closed under it). The leg needs no
    /// cancel of ours any more - one sent anyway is refused as "never placed, already canceled, or
    /// filled". Whether the position is really gone is the account's to say (`on_account_flat`,
    /// `on_account_position`): nothing is placed in the leg's stead before `REMOVED_RECHECK_MS`,
    /// and a position still there by then gets its leg back.
    pub fn on_leg_removed(&mut self, cloid: Cloid, now_ms: u64) {
        let Some(leg) = self
            .legs
            .iter_mut()
            .find(|l| l.cloid == cloid && matches!(l.state, LegState::Armed | LegState::Canceling))
        else {
            return;
        };
        leg.state = LegState::Gone;
        leg.known = true;
        let label = if leg.tpsl == Tpsl::Sl {
            "stop-loss"
        } else {
            "take-profit"
        };
        self.exchange_removed = true;
        let rung = leg.rung;
        self.hold_rung(rung, now_ms + REMOVED_RECHECK_MS);
        self.retry_cancels.retain(|c| *c != cloid);
        self.log(
            now_ms,
            "sync",
            format!(
                "exchange {label} taken off the book by Hyperliquid: nothing left for it to reduce"
            ),
            Timing::default(),
        );
        let recheck = now_ms + REMOVED_RECHECK_MS;
        self.resize_at = Some(self.resize_at.map_or(recheck, |at| at.max(recheck)));
    }

    /// The account was not read since the exchange took a leg off (`on_leg_removed`): the position
    /// this stop follows is the one from before the close. The leg is not placed again before
    /// `until_ms`; the host asks for the account meanwhile, and gives the wait an end.
    pub fn await_account(&mut self, until_ms: u64) {
        if !self.exchange_removed {
            return;
        }
        self.resize_at = Some(self.resize_at.map_or(until_ms, |at| at.max(until_ms)));
        for note in &mut self.rungs {
            note.hold_until = note.hold_until.max(until_ms);
        }
    }

    /// The order stream ended a leg this stop did not cancel, with size left on it: a stop that
    /// fired and found nothing within its limit (the market gapped through it), or one ended from
    /// outside (another client, a margin cancel). The position it protected is still open. Returns
    /// which leg it was, for the host to raise; `None` for a leg this stop was canceling itself or
    /// no longer counts on. The leg goes back up after `ENDED_RETRY_MS`, not at once: a stop whose
    /// trigger the market has passed fires again the moment it rests, and would be placed in a
    /// loop at the speed of the network.
    pub fn on_leg_ended(&mut self, cloid: Cloid, now_ms: u64) -> Option<Tpsl> {
        let leg = self
            .legs
            .iter_mut()
            .find(|l| l.cloid == cloid && matches!(l.state, LegState::Placing | LegState::Armed))?;
        leg.state = LegState::Gone;
        leg.known = true;
        let tpsl = leg.tpsl;
        let rung = leg.rung;
        self.hold_rung(rung, now_ms + ENDED_RETRY_MS);
        if self.position.is_zero() || self.disarmed {
            return None;
        }
        let label = if tpsl == Tpsl::Sl {
            "stop-loss"
        } else {
            "take-profit"
        };
        let secs = ENDED_RETRY_MS / 1_000;
        self.log(now_ms, "error", format!("exchange {label} ended on Hyperliquid without closing the position - placing it again in {secs} s"), Timing::default());
        let retry = now_ms + ENDED_RETRY_MS;
        self.resize_at = Some(self.resize_at.map_or(retry, |at| at.max(retry)));
        Some(tpsl)
    }

    /// The levels in force (kept by a caller that may have to put them back).
    pub fn config(&self) -> BracketConfig {
        self.cfg.clone()
    }

    /// Why the newest stop-loss placement, at `trigger_px`, did not go through, if it did not:
    /// refused by the exchange, or left unanswered and found not to rest. `None` while it is in
    /// flight or being asked about, once it is armed, and for a placement at another price.
    pub fn refused_stop(&self, trigger_px: f64) -> Option<String> {
        let leg = self.legs.iter().rev().find(|l| l.tpsl == Tpsl::Sl)?;
        let same = (to_f64(leg.trigger_px) - trigger_px).abs() <= 1e-9 * trigger_px.abs().max(1.0);
        let refused = leg.state == LegState::Rejected
            || (!leg.message.is_empty() && leg.state != LegState::Armed && leg.unsure.is_none());
        (same && refused).then(|| {
            if leg.message.is_empty() {
                "no reason given".to_string()
            } else {
                leg.message.clone()
            }
        })
    }

    /// The stop-loss the exchange refused outright, with nothing armed, on its way or due in its
    /// place: its trigger price and the exchange's words.
    pub fn refused_now(&self) -> Option<(f64, String)> {
        if self.sl_armed() || self.stop_in_flight() {
            return None;
        }
        let leg = self.legs.iter().rev().find(|l| l.tpsl == Tpsl::Sl)?;
        (leg.state == LegState::Rejected).then(|| (to_f64(leg.trigger_px), leg.message.clone()))
    }

    /// The exchange's words when it has refused the stop-loss again and again for `for_ms`, retries
    /// and all, and none is armed.
    pub fn refused_for(&self, for_ms: u64, now_ms: u64) -> Option<String> {
        let since = self.refused_since.filter(|_| !self.sl_armed())?;
        let last = self.legs.iter().rev();
        let words = last
            .filter(|l| l.tpsl == Tpsl::Sl)
            .map(|l| l.message.clone())
            .find(|m| !m.is_empty())?;
        (now_ms.saturating_sub(since) >= for_ms).then_some(words)
    }

    /// Nobody looks after this stop: when it is refused with the price past it, the position is
    /// to be closed.
    pub fn set_unattended(&mut self) {
        self.unattended = true;
    }

    pub fn unattended(&self) -> bool {
        self.unattended
    }

    /// The host closes the position because this stop was refused.
    pub fn set_closing(&mut self, words: String) {
        self.closing = Some(words);
    }

    pub fn closing(&self) -> Option<&str> {
        self.closing.as_deref()
    }

    /// A stop-loss placement is on its way to the exchange, or one is due (a retry, a resize).
    pub fn stop_in_flight(&self) -> bool {
        self.resize_at.is_some()
            || self
                .legs
                .iter()
                .any(|l| l.tpsl == Tpsl::Sl && l.state == LegState::Placing)
    }

    /// A move of the stop was refused: back to the levels in force before it, so the stop that
    /// still rests is the one this bracket manages and resizes. Nothing is sent while that stop
    /// rests at its level and size; if it is gone, it is placed again at the old level.
    pub fn restore_config(&mut self, cfg: BracketConfig, now_ms: u64) -> Vec<ExecCmd> {
        self.cfg = cfg;
        self.log(
            now_ms,
            "sync",
            "the move of the exchange stop was refused: the old level stays".into(),
            Timing::default(),
        );
        self.reconcile(now_ms)
    }

    /// Trigger price of the armed leg of this kind, if any (drawn on the order book).
    /// What the leg with this client id triggers at, while it is placed or rests: the host shows it
    /// for a stop its order stream reports without a trigger price.
    pub fn trigger_of(&self, cloid: Cloid) -> Option<(Tpsl, Decimal)> {
        self.legs
            .iter()
            .find(|l| {
                l.cloid == cloid
                    && matches!(
                        l.state,
                        LegState::Placing | LegState::Armed | LegState::Canceling
                    )
            })
            .map(|l| (l.tpsl, l.trigger_px))
    }

    pub fn armed_trigger(&self, tpsl: Tpsl) -> Option<Decimal> {
        self.legs
            .iter()
            .rev()
            .find(|l| l.tpsl == tpsl && l.state == LegState::Armed)
            .map(|l| l.trigger_px)
    }

    fn log(&mut self, t_ms: u64, kind: &'static str, text: String, timing: Timing) {
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_back();
        }
        self.events.push_front(EngineEvent {
            t_ms,
            kind,
            text,
            timing,
        });
    }

    fn fmt(&self, value: Decimal) -> String {
        format!(
            "{:.*}",
            px::px_decimals_at(value, self.spec.grid()) as usize,
            value
        )
    }

    fn avg_entry(&self) -> Option<f64> {
        (self.position > Decimal::ZERO).then(|| self.cost / to_f64(self.position))
    }

    fn round(&self, value: f64, mode: Round) -> Decimal {
        px::round_px(px::from_f64(value).round_dp(9), self.spec.grid(), mode)
    }

    fn sl_trigger(&self) -> Option<Decimal> {
        let raw = match self.cfg.stop_px.filter(|p| *p > 0.0) {
            Some(px) => px,
            None => self.cfg.stop_for(self.is_long, self.avg_entry()?)?,
        };
        Some(self.round(raw, Round::Nearest))
    }

    fn tp_trigger(&self) -> Option<Decimal> {
        // a ladder's rungs are placed one by one (`settle_rungs`), never as the single take-profit
        if !self.cfg.tp_ladder.is_empty() {
            return None;
        }
        let raw = match self.cfg.tp_px.filter(|p| *p > 0.0) {
            Some(px) => px,
            None => {
                let pct = self.cfg.tp_pct.filter(|p| *p > 0.0)?;
                let entry = self.avg_entry()?;
                if self.is_long {
                    entry * (1.0 + pct / 100.0)
                } else {
                    entry * (1.0 - pct / 100.0)
                }
            }
        };
        // Never a trigger at or below zero (`validate` refuses such a distance for a short).
        Some(self.round(raw, Round::Nearest)).filter(|px| *px > Decimal::ZERO)
    }

    /// Bound of the market order the trigger sends: the closing side may pay this much.
    fn limit_for(&self, trigger: Decimal) -> Decimal {
        let t = to_f64(trigger);
        if self.is_long {
            self.round(t * (1.0 - MARKET_SLIPPAGE), Round::Down)
        } else {
            self.round(t * (1.0 + MARKET_SLIPPAGE), Round::Up)
        }
    }

    /// A fill of the task's own orders: entries grow the position, fills on the other side
    /// (e.g. a ladder's take-profits) shrink it.
    pub fn on_task_fill(
        &mut self,
        is_buy: bool,
        sz: Decimal,
        px: Decimal,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        self.on_task_fill_at(is_buy, sz, px, None, now_ms)
    }

    /// [`Bracket::on_task_fill`] for a fill the exchange stamped `fill_ms`: once the stop follows
    /// the account, a fill its last snapshot already holds changes nothing (see
    /// [`Bracket::on_account_position_at`]).
    pub fn on_task_fill_at(
        &mut self,
        is_buy: bool,
        sz: Decimal,
        px: Decimal,
        fill_ms: Option<u64>,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        if sz <= Decimal::ZERO {
            return Vec::new();
        }
        self.last_fill_ms = now_ms;
        let grows = is_buy == self.is_long;
        let counts = match fill_ms {
            Some(at) => self.counts_into_position(at, if grows { sz } else { -sz }),
            None => true,
        };
        if counts {
            if grows {
                self.position += sz;
                self.cost += to_f64(sz) * to_f64(px);
                self.ever_filled = true;
                // The account grows too: the next snapshot sets the cap again.
                self.account_cap = None;
                self.exchange_removed = false;
            } else {
                self.reduce(sz);
            }
        }
        let has_live_sl = self
            .legs
            .iter()
            .any(|l| l.tpsl == Tpsl::Sl && l.state.live());
        if !has_live_sl || self.protected().is_zero() {
            self.reconcile(now_ms)
        } else {
            self.resize_after_burst(now_ms);
            Vec::new()
        }
    }

    /// A fill of one of the bracket's own trigger orders: the stop (or take-profit) fired.
    pub fn on_trigger_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        self.on_trigger_fill_leaving(fill, None, now_ms)
    }

    /// The same, with the account's position this very fill `left`, where the exchange tells it. A
    /// fill that closes all the stop knew of may leave a part added a moment before and not heard of
    /// yet: that part keeps the stop.
    pub fn on_trigger_fill_leaving(
        &mut self,
        fill: &Fill,
        left: Option<Decimal>,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let Some(cloid) = fill.cloid else {
            return Vec::new();
        };
        if !self.legs.iter().any(|l| l.cloid == cloid) {
            return Vec::new();
        }
        // Trade id 0 is a fill without one (simulators): it is never taken for a duplicate.
        if fill.tid != 0 && !self.counted_fills.insert(fill.tid) {
            return Vec::new();
        }
        let Some(leg) = self.legs.iter_mut().find(|l| l.cloid == cloid) else {
            return Vec::new();
        };
        leg.state = LegState::Gone;
        leg.known = true;
        let label = if leg.tpsl == Tpsl::Sl {
            "stop-loss"
        } else {
            "take-profit"
        };
        // A rung that fired is done, also when its market order filled only part of it: the
        // market is past its level, so placed again it would fire at once. What it left stays in
        // the position, under the stop.
        let rung = leg.rung.map(usize::from);
        if let Some(rung) = rung.and_then(|i| self.cfg.tp_ladder.get_mut(i)) {
            rung.done = true;
            self.rung_fill_ms = now_ms;
        }
        let entry = self.avg_entry().unwrap_or(0.0);
        if self.counts_into_position(fill.time_ms, -fill.sz) {
            self.reduce(fill.sz);
            let left = left.filter(|left| (*left > Decimal::ZERO) == self.is_long);
            if let Some(left) = left.filter(|_| self.follows_account && self.position.is_zero()) {
                self.position = left.abs();
                self.cost = to_f64(self.position) * entry;
            }
        }
        let text = match rung {
            Some(i) => format!(
                "take-profit rung {} of {} triggered: closed {} @ {}",
                i + 1,
                self.cfg.tp_ladder.len(),
                px::wire(fill.sz),
                self.fmt(fill.px)
            ),
            None => format!(
                "exchange {label} triggered: closed {} @ {}",
                px::wire(fill.sz),
                self.fmt(fill.px)
            ),
        };
        self.log(
            now_ms,
            if label == "stop-loss" { "stop" } else { "done" },
            text,
            Timing::default(),
        );
        self.reconcile(now_ms)
    }

    /// The account holds no position on this market any more (closed elsewhere, flattened):
    /// nothing is left to protect.
    pub fn on_account_flat(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.position.is_zero() {
            return Vec::new();
        }
        self.position = Decimal::ZERO;
        self.cost = 0.0;
        self.account_cap = None;
        self.adopted_from = None;
        self.exchange_removed = false;
        let resting = self.legs.iter().any(|l| l.state.live());
        let text = if resting {
            "position closed: canceling the exchange stop"
        } else {
            "position closed: the exchange stop is off the book"
        };
        self.log(now_ms, "closed", text.into(), Timing::default());
        self.reconcile(now_ms)
    }

    /// The account's position on this market (`signed`: negative = short) and its entry. A stop
    /// set on a position resizes to it; a task's stop only shrinks with it (part of the position
    /// closed by hand) and never grows with size the task did not build. Both cancel themselves
    /// once the position is gone or flipped.
    pub fn on_account_position(
        &mut self,
        signed: Decimal,
        entry_px: f64,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        self.on_account_position_at(signed, entry_px, None, now_ms)
    }

    /// [`Bracket::on_account_position`] for a snapshot the exchange stamped `snapshot_ms`
    /// (`time` of `clearinghouseState`). The snapshot and the fill stream race each other: a
    /// snapshot taken after a take-profit filled can arrive before that fill does. Its size
    /// already holds the fill, so the fill does not shrink the stop a second time when it comes;
    /// a fill that came first but is younger than the snapshot is added back to the snapshot's
    /// size; a snapshot older than the one the size comes from is ignored. Without a time (paper,
    /// whose positions are exact) the size is taken as it is.
    pub fn on_account_position_at(
        &mut self,
        signed: Decimal,
        entry_px: f64,
        snapshot_ms: Option<u64>,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        if self.disarmed {
            return Vec::new();
        }
        if let (Some(at), Some(held)) = (snapshot_ms, self.snapshot_ms) {
            if at < held {
                return Vec::new();
            }
        }
        let same_side = if self.is_long {
            signed > Decimal::ZERO
        } else {
            signed < Decimal::ZERO
        };
        if !same_side {
            return self.on_account_flat(now_ms);
        }
        self.snapshot_ms = snapshot_ms;
        let size = signed.abs();
        if !self.follows_account {
            let before = self.protected();
            self.account_cap = Some(size);
            return if self.protected() == before {
                Vec::new()
            } else {
                self.resize_soon(now_ms)
            };
        }
        let size = match snapshot_ms {
            Some(at) => {
                self.pending_fills.retain(|(fill_ms, _)| *fill_ms > at);
                let after: Decimal = self.pending_fills.iter().map(|(_, change)| *change).sum();
                (size + after).max(Decimal::ZERO)
            }
            None => {
                self.pending_fills.clear();
                size
            }
        };
        // An unknown entry keeps the average the stop already works with.
        let entry = if entry_px > 0.0 {
            entry_px
        } else {
            self.avg_entry().unwrap_or(0.0)
        };
        let cost = to_f64(size) * entry;
        if size == self.position && (cost - self.cost).abs() <= 1e-9 * cost.abs().max(1.0) {
            return Vec::new();
        }
        self.position = size;
        self.cost = cost;
        self.last_fill_ms = now_ms;
        self.resize_soon(now_ms)
    }

    /// The account's position as a fill stamped `fill_ms` at `fill_px` left it: the size is known
    /// seconds before a read of the account shows it. What was added is averaged into the entry at
    /// the price of the fill, until a read says better.
    pub fn on_position_by_fill(
        &mut self,
        signed: Decimal,
        fill_px: Decimal,
        fill_ms: u64,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        // closed already: what is opened after it is not this stop's
        if self.position.is_zero() {
            return Vec::new();
        }
        // Made before the read the stop was set by, and told after it: a step on the way to the position that
        // read showed. It takes nothing off the stop; the fills after it and the next read do.
        let its_side = !signed.is_zero() && (signed > Decimal::ZERO) == self.is_long;
        let smaller = !its_side || signed.abs() < self.position;
        if smaller && self.read_ms.is_some_and(|read| fill_ms <= read) {
            return Vec::new();
        }
        let added = signed.abs() - self.position;
        let entry = if self.follows_account && added > Decimal::ZERO {
            (self.cost + to_f64(added) * to_f64(fill_px)) / to_f64(signed.abs())
        } else {
            0.0
        };
        self.on_account_position_at(signed, entry, Some(fill_ms), now_ms)
    }

    /// Size the stop protects: the task's position, capped by the account's.
    fn protected(&self) -> Decimal {
        match self.account_cap {
            Some(cap) if !self.follows_account => self.position.min(cap),
            _ => self.position,
        }
    }

    /// Resize after a burst settles (like a task's fills) if a stop rests, else place now.
    fn resize_soon(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self
            .legs
            .iter()
            .any(|l| l.tpsl == Tpsl::Sl && l.state.live())
        {
            self.resize_after_burst(now_ms);
            Vec::new()
        } else {
            self.reconcile(now_ms)
        }
    }

    /// One resize for a burst of fills, `RESIZE_AFTER_MS` after the first of them: counted from the
    /// last one, fills that keep coming would put it off for as long as they come.
    fn resize_after_burst(&mut self, now_ms: u64) {
        let at = now_ms + RESIZE_AFTER_MS;
        self.resize_at = Some(self.resize_at.map_or(at, |due| due.min(at)));
    }

    /// New levels for the same position, set by the user (Set SL again, BE, a line dragged on the
    /// chart): the legs are replaced.
    pub fn set_config(&mut self, cfg: BracketConfig, now_ms: u64) -> Vec<ExecCmd> {
        self.move_levels(cfg, "user", now_ms)
    }

    /// New levels for the same position; `by` says who moved them (`user`, `protector: Auto-BE`),
    /// for the stop's own log.
    pub fn move_levels(&mut self, cfg: BracketConfig, by: &str, now_ms: u64) -> Vec<ExecCmd> {
        // A rung that fired stays fired when the same ladder comes back without saying so (a
        // form that sends the levels as they were): placed again it would close a second share.
        let mut cfg = cfg;
        for (new, old) in cfg.tp_ladder.iter_mut().zip(&self.cfg.tp_ladder) {
            if old.done && new.px == old.px && new.pct == old.pct && new.share_pct == old.share_pct
            {
                new.done = true;
            }
        }
        // a ladder set anew starts without the memory of the old one's refusals
        if cfg.tp_ladder != self.cfg.tp_ladder {
            self.rungs = vec![RungNote::default(); cfg.tp_ladder.len()];
            self.rung_fill_ms = 0;
        }
        self.cfg = cfg;
        self.levels_set = true;
        self.disarmed = false;
        self.log(
            now_ms,
            "requote",
            format!("exchange stop moved by {by}"),
            Timing::default(),
        );
        self.reconcile(now_ms)
    }

    /// The person removed this stop by hand. Its cancel may still be on its way to the exchange, and until the
    /// exchange's word it counts as active; it is no stop of the position any more, and nothing moves it.
    pub fn is_removed(&self) -> bool {
        self.disarmed
    }

    /// The user removed the stop by hand: cancel every leg and stop managing it.
    pub fn disarm(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if !self.disarmed {
            self.disarmed = true;
            self.log(
                now_ms,
                "cancel",
                "exchange stop removed by the user".into(),
                Timing::default(),
            );
        }
        self.reconcile(now_ms)
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        // cancels held back (`stop_tick`) go as soon as another stop rests, or none is wanted
        if self.resize_at.is_none() && !self.retry_cancels.is_empty() && !self.awaits_a_stop() {
            self.resize_at = Some(now_ms);
        }
        let mut out = self.stop_tick(now_ms);
        if self.rung_at.is_some_and(|at| at <= now_ms) {
            self.rung_at = None;
            out.extend(self.settle_rungs(now_ms));
        }
        out
    }

    fn stop_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        match self.resize_at {
            Some(at) if at <= now_ms => {
                self.resize_at = None;
                // the account had its time to show the position closed: still there, so the leg
                // the exchange removed is placed again below
                self.exchange_removed = false;
                // The stop the position needs goes out before the cancels that were refused or
                // unanswered are sent again: after an outage there can be a backlog of them, and
                // under rate limiting only the first request of a burst gets through. The cancels
                // follow at once, a replaced stop must not stay armed next to its replacement.
                let mut out = self.reconcile(now_ms);
                for cloid in std::mem::take(&mut self.retry_cancels) {
                    // The replacement fired, or is gone: the replaced stop may be the only one the
                    // rest of the position has. It goes once another one rests, not before.
                    if self.held_back(cloid) {
                        self.retry_cancels.push(cloid);
                    } else if self
                        .legs
                        .iter()
                        .any(|l| l.cloid == cloid && l.state == LegState::Canceling)
                    {
                        let req_id = self.new_request(Request::Cancel(cloid));
                        out.push(ExecCmd::CancelByCloid {
                            req_id,
                            coin: self.spec.coin.clone(),
                            asset: self.spec.asset_id,
                            cloid,
                        });
                    }
                }
                out
            }
            _ => Vec::new(),
        }
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let Some(request) = self.requests.remove(&req_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match request {
            Request::Place(cloid) => {
                let Some(index) = self.legs.iter().position(|l| l.cloid == cloid) else {
                    return out;
                };
                if self.legs[index].tpsl == Tpsl::Sl {
                    self.refused_since = matches!(result, ExecResult::Rejected { .. })
                        .then(|| self.refused_since.unwrap_or(now_ms));
                }
                match result {
                    // Canceled while its placement was in flight: cancel it again now that it exists.
                    ExecResult::Resting { .. } | ExecResult::Filled { .. }
                        if matches!(
                            self.legs[index].state,
                            LegState::Canceling | LegState::Gone
                        ) =>
                    {
                        self.legs[index].state = LegState::Armed;
                        self.legs[index].known = true;
                        out.extend(self.cancel_leg(cloid));
                    }
                    ExecResult::Resting { .. } | ExecResult::Filled { .. } => {
                        out.extend(self.leg_rests(index, timing, now_ms));
                    }
                    ExecResult::Rejected {
                        kind: RejectKind::Transport,
                        message,
                    } if self.legs[index].rung.is_none()
                        && self.legs[index].state == LegState::Placing =>
                    {
                        // It may be resting: taken off to be placed again, it left the position
                        // without a stop in between. The exchange is asked about it by its client
                        // id (`unknown_orders`), and no word means one more in its place, which
                        // takes this one off once it rests.
                        self.legs[index].message = format!("not confirmed: {message}");
                        self.legs[index].unsure = Some(now_ms + RETRY_MS);
                        self.resize_at = Some(now_ms + RETRY_MS);
                        self.log(now_ms, "sync", format!("exchange stop not confirmed ({message}) - asking Hyperliquid about it by its client id"), timing);
                    }
                    ExecResult::Rejected {
                        kind: RejectKind::Transport,
                        message,
                    } => {
                        // A rung may be resting: cancel it by client id, then place it again,
                        // never two for one share. Or a leg canceled while it was in flight.
                        self.legs[index].message = format!("not confirmed: {message}");
                        self.log(now_ms, "sync", format!("exchange stop not confirmed ({message}) - clearing it by client id"), timing);
                        let clear = self.cancel_leg(cloid);
                        // Canceled while it was in flight: that cancel may have reached the
                        // exchange before the order did - answered "no such order" before this
                        // answer came, or still on its way and about to be - and the order may
                        // have landed since, whatever this answer says. So one more cancel goes
                        // out after it (the answer of the one in flight is not believed while
                        // that is due: see `Request::Cancel`). Without it the leg would count as
                        // "being canceled" for good, or as gone while it rests.
                        if clear.is_empty()
                            && self.legs[index].state == LegState::Canceling
                            && !self.retry_cancels.contains(&cloid)
                        {
                            self.retry_cancels.push(cloid);
                        }
                        out.extend(clear);
                        self.resize_at = Some(now_ms + RETRY_MS);
                    }
                    ExecResult::Rejected {
                        kind: RejectKind::RateLimited | RejectKind::Blocked,
                        message,
                    } => {
                        self.legs[index].state = LegState::Rejected;
                        self.legs[index].message = message.clone();
                        self.resize_at = Some(now_ms + RETRY_MS);
                        self.log(
                            now_ms,
                            "retry",
                            format!("exchange stop not sent ({message}) - retrying"),
                            timing,
                        );
                    }
                    ExecResult::Rejected { message, .. } => {
                        self.legs[index].state = LegState::Rejected;
                        self.legs[index].message = message.clone();
                        let (trigger, sz) = (self.legs[index].trigger_px, self.legs[index].sz);
                        let what = match self.legs[index].rung.map(usize::from) {
                            // the same level and size would be refused again: the rung waits for
                            // a change of either (the position, a drag, a new ladder)
                            Some(rung) => {
                                if let Some(note) = self.rungs.get_mut(rung) {
                                    note.refused = Some((trigger, sz));
                                    note.message.clone_from(&message);
                                }
                                format!("take-profit rung {}", rung + 1)
                            }
                            None => "exchange stop".to_string(),
                        };
                        self.log(
                            now_ms,
                            "error",
                            format!("{what} rejected: {message}"),
                            timing,
                        );
                    }
                    other => {
                        self.legs[index].state = LegState::Rejected;
                        self.log(
                            now_ms,
                            "error",
                            format!("unexpected answer for the exchange stop: {other:?}"),
                            timing,
                        );
                    }
                }
            }
            Request::Cancel(cloid) => {
                let Some(index) = self.legs.iter().position(|l| l.cloid == cloid) else {
                    return out;
                };
                let placing = self
                    .requests
                    .values()
                    .any(|r| matches!(r, Request::Place(c) if *c == cloid));
                // A later cancel of the same leg still in flight (sent when its placement was
                // acknowledged after this cancel had overtaken it): that one decides.
                let canceling = self
                    .requests
                    .values()
                    .any(|r| matches!(r, Request::Cancel(c) if *c == cloid));
                // Another cancel of the leg is due (the answer of a later one was lost, or the
                // placement's was and this cancel may have overtaken it): that one decides.
                let recancel_due = self.retry_cancels.contains(&cloid);
                match result {
                    // Not on the exchange yet: the placement answer will trigger a new cancel.
                    // Or a cancel sent after the placement is still to say: the order landed.
                    ExecResult::Rejected {
                        kind: RejectKind::MissingOrder,
                        ..
                    } if placing || canceling || recancel_due => {}
                    ExecResult::Canceled => {
                        self.legs[index].state = LegState::Gone;
                        self.legs[index].known = true;
                        self.retry_cancels.retain(|c| *c != cloid);
                    }
                    ExecResult::Rejected {
                        kind: RejectKind::MissingOrder,
                        ..
                    } => {
                        self.legs[index].state = LegState::Gone;
                        self.retry_cancels.retain(|c| *c != cloid);
                        // Not on the book: a rung may have fired with its fill still on the way
                        // (an account snapshot can show the smaller position first). Placed again
                        // at once it would close its share a second time.
                        let rung = self.legs[index].rung;
                        self.hold_rung(rung, now_ms + REMOVED_RECHECK_MS);
                    }
                    ExecResult::Rejected { message, .. } => {
                        // Not canceled (a rate limit, a lost answer, an error): it may still rest
                        // - a replaced stop next to its replacement, or a stop whose placement was
                        // never confirmed. It stays marked for cancellation (not "armed") and the
                        // cancel is sent again shortly.
                        self.legs[index].state = LegState::Canceling;
                        if !self.retry_cancels.contains(&cloid) {
                            self.retry_cancels.push(cloid);
                        }
                        self.resize_at = Some(now_ms + RETRY_MS);
                        self.log(
                            now_ms,
                            "retry",
                            format!("could not cancel an exchange stop: {message} - retrying"),
                            timing,
                        );
                    }
                    _ => self.legs[index].state = LegState::Gone,
                }
                // A rung is replaced cancel first: what takes its place goes out now that the old
                // order is known to be off the book.
                if self.legs[index].rung.is_some() && self.legs[index].state == LegState::Gone {
                    out.extend(self.settle_rungs(now_ms));
                }
            }
        }
        out
    }

    /// The exchange has this leg: of the legs of its kind that rest, one stays.
    fn leg_rests(&mut self, index: usize, timing: Timing, now_ms: u64) -> Vec<ExecCmd> {
        self.legs[index].state = LegState::Armed;
        self.legs[index].unsure = None;
        self.legs[index].known = true;
        let (tpsl, trigger, sz, rung) = (
            self.legs[index].tpsl,
            self.legs[index].trigger_px,
            self.legs[index].sz,
            self.legs[index].rung,
        );
        // A rung is replaced cancel first: nothing is left here of the order before it.
        let mut out = match rung {
            Some(_) => Vec::new(),
            None => self.one_stays(tpsl),
        };
        let label = match rung {
            _ if self.legs[index].state != LegState::Armed => {
                "exchange order that another one makes needless, taken off".into()
            }
            Some(rung) => format!(
                "take-profit rung {} of {} armed",
                rung + 1,
                self.cfg.tp_ladder.len()
            ),
            None if tpsl == Tpsl::Sl => "EXCHANGE SL ARMED".into(),
            None => "exchange take-profit armed".into(),
        };
        let text = format!(
            "{label}: {} {} @ {} on Hyperliquid",
            px::wire(sz),
            self.spec.coin,
            self.fmt(trigger)
        );
        self.log(now_ms, "place", text, timing);
        // The position may have changed while this one was in flight.
        if self.position.is_zero() || self.resize_at.is_none() {
            out.extend(self.reconcile(now_ms));
        }
        out
    }

    /// Which one of the orders of this kind that rest stays; the others go, and with them the older ones that were
    /// never confirmed. It is the one that covers most of the position, then the one at the price asked for, else at the
    /// price the exchange took last, then the one of the right size, then the newest. Which was sent first, or heard of
    /// first, does not decide: an order may land long after the exchange denied it, for a size or a price of before.
    fn one_stays(&mut self, tpsl: Tpsl) -> Vec<ExecCmd> {
        let target = px::round_sz(self.protected(), self.spec.sz_decimals);
        let asked = match tpsl {
            Tpsl::Sl => self.sl_trigger(),
            Tpsl::Tp => self.tp_trigger(),
        };
        let of_kind = |l: &Leg| l.tpsl == tpsl && l.rung.is_none();
        let rests = |l: &Leg| of_kind(l) && l.state == LegState::Armed;
        let worth = |(at, leg): (usize, &Leg)| {
            let same_price = |l: &Leg| rests(l) && l.trigger_px == leg.trigger_px;
            (
                leg.sz.min(target),
                asked == Some(leg.trigger_px),
                self.legs.iter().rposition(same_price),
                leg.sz == target,
                at,
            )
        };
        let legs = || self.legs.iter().enumerate();
        let Some(best) = legs().filter(|(_, l)| rests(l)).map(worth).max() else {
            return Vec::new();
        };
        let unsure = |at: usize, l: &Leg| of_kind(l) && l.state.live() && at < best.4;
        let go: Vec<Cloid> = legs()
            .filter(|(at, l)| (rests(l) || unsure(*at, l)) && worth((*at, l)) < best)
            .map(|(_, l)| l.cloid)
            .collect();
        go.into_iter().flat_map(|c| self.cancel_leg(c)).collect()
    }

    /// Client ids of the legs whose placement got no answer: the host asks the exchange about them.
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        self.legs
            .iter()
            .filter(|l| l.unsure.is_some() && l.state == LegState::Placing)
            .map(|l| l.cloid)
            .collect()
    }

    /// Client ids of the legs counted as gone though the exchange never said that it had them
    /// ("no such order"): one can still land. The host looks for them among the open orders.
    pub fn late_orders(&self) -> Vec<Cloid> {
        self.legs
            .iter()
            .filter(|l| l.may_land())
            .map(|l| l.cloid)
            .collect()
    }

    /// A leg whose answer was lost rests, as the exchange says.
    pub fn on_order_open(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        if let Some(index) = self.unsure_leg(cloid) {
            self.legs[index].message.clear();
            return self.leg_rests(index, Timing::default(), now_ms);
        }
        let late = |l: &Leg| l.cloid == cloid && l.may_land();
        match self.legs.iter().position(late) {
            Some(index) => self.leg_lands_late(index, now_ms),
            None => Vec::new(),
        }
    }

    /// The exchange had no such order, and now it rests: one like the others, and one of them stays (`one_stays`). Until
    /// one more that is on its way rests this one may be the stop, and then what it was to replace goes now: the one on
    /// its way may never rest, and nothing else would take the older one off.
    fn leg_lands_late(&mut self, index: usize, now_ms: u64) -> Vec<ExecCmd> {
        let leg = &mut self.legs[index];
        leg.state = LegState::Armed;
        leg.known = true;
        leg.unsure = None;
        leg.message.clear();
        let (cloid, rung) = (leg.cloid, leg.rung);
        self.log(
            now_ms,
            "sync",
            "an exchange stop Hyperliquid did not know of has arrived after all".into(),
            Timing::default(),
        );
        // a rung is placed again only once its order is off the book
        if rung.is_some() || self.disarmed || self.protected().is_zero() {
            return self.cancel_leg(cloid);
        }
        self.leg_rests(index, Timing::default(), now_ms)
    }

    /// A leg whose answer was lost does not rest, as the exchange says: it never arrived, or it is
    /// over (`arrived`), and then its fills may still be on their way.
    pub fn on_order_final(&mut self, cloid: Cloid, arrived: bool, now_ms: u64) -> Vec<ExecCmd> {
        let Some(index) = self.unsure_leg(cloid) else {
            return Vec::new();
        };
        self.legs[index].state = LegState::Gone;
        self.legs[index].unsure = None;
        self.legs[index].known = arrived;
        if arrived {
            self.resize_at = Some(now_ms + RETRY_MS);
            return Vec::new();
        }
        self.reconcile(now_ms)
    }

    fn unsure_leg(&self, cloid: Cloid) -> Option<usize> {
        self.legs
            .iter()
            .position(|l| l.cloid == cloid && l.unsure.is_some() && l.state == LegState::Placing)
    }

    /// Whether a fill (`change`: what it does to the position's size, negative when it closes
    /// part) still changes the size this stop protects. A stop that follows the account took its
    /// size from a snapshot: a fill stamped at or before that snapshot is in it already, so the
    /// stop keeps its size (when in doubt it stays the larger one, which a reduce-only trigger
    /// makes harmless). A later fill counts and is remembered until a snapshot holds it.
    fn counts_into_position(&mut self, fill_ms: u64, change: Decimal) -> bool {
        if !self.follows_account {
            return true;
        }
        if self.snapshot_ms.is_some_and(|at| fill_ms <= at) {
            return false;
        }
        self.pending_fills.push_back((fill_ms, change));
        while self.pending_fills.len() > MAX_PENDING_FILLS {
            self.pending_fills.pop_front();
        }
        true
    }

    fn reduce(&mut self, sz: Decimal) {
        let take = sz.min(self.position);
        if self.position > Decimal::ZERO {
            self.cost *= to_f64(self.position - take) / to_f64(self.position);
        }
        self.position -= take;
        if self.position.is_zero() {
            self.cost = 0.0;
        }
    }

    fn new_request(&mut self, request: Request) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        self.requests.insert(id, request);
        id
    }

    /// Legs of this kind that may rest on the exchange without being counted on: being canceled
    /// (a replaced stop), or never confirmed. One held back until another rests does not count:
    /// that other one could never go out.
    fn clearing(&self, tpsl: Tpsl) -> usize {
        let held = |l: &Leg| self.retry_cancels.contains(&l.cloid) && self.held_back(l.cloid);
        self.legs
            .iter()
            .filter(|l| l.tpsl == tpsl)
            .filter(|l| {
                let unsure = l.state == LegState::Placing && l.unsure.is_some();
                (l.state == LegState::Canceling && !held(l)) || unsure
            })
            .count()
    }

    fn cancel_leg(&mut self, cloid: Cloid) -> Vec<ExecCmd> {
        let Some(leg) = self.legs.iter_mut().find(|l| l.cloid == cloid) else {
            return Vec::new();
        };
        if !leg.state.live() {
            return Vec::new();
        }
        leg.state = LegState::Canceling;
        let req_id = self.new_request(Request::Cancel(cloid));
        vec![ExecCmd::CancelByCloid {
            req_id,
            coin: self.spec.coin.clone(),
            asset: self.spec.asset_id,
            cloid,
        }]
    }

    fn place_leg(&mut self, tpsl: Tpsl, trigger_px: Decimal, sz: Decimal) -> Vec<ExecCmd> {
        self.seq += 1;
        let leg_tag = if tpsl == Tpsl::Sl { LEG_SL } else { LEG_TP };
        let mark = if tpsl == Tpsl::Sl { self.lineage } else { 0 };
        let number = (u64::from(mark) << 32) | self.seq;
        let cloid = make_cloid(self.engine_id, leg_tag, number);
        if tpsl == Tpsl::Sl && self.lineage == 0 {
            self.lineage = stop_lineage(&cloid);
        }
        self.legs.push(Leg {
            tpsl,
            cloid,
            trigger_px,
            sz,
            state: LegState::Placing,
            unsure: None,
            known: false,
            message: String::new(),
            rung: None,
        });
        self.forget_oldest();
        let req_id = self.new_request(Request::Place(cloid));
        vec![ExecCmd::PlaceTrigger {
            req_id,
            coin: self.spec.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: !self.is_long,
            trigger_px,
            limit_px: self.limit_for(trigger_px),
            sz,
            tpsl,
            reduce_only: true,
            cloid,
        }]
    }

    /// Keeps the record short: drops the oldest legs that are over, and of those that may still land the oldest past
    /// `MAX_LATE`.
    fn forget_oldest(&mut self) {
        let over =
            |l: &Leg| matches!(l.state, LegState::Gone | LegState::Rejected) && !l.may_land();
        let late = self.legs.iter().filter(|l| l.may_land()).count();
        while self.legs.len() > MAX_LEGS + late {
            let Some(oldest) = self.legs.iter().position(over) else {
                break;
            };
            self.legs.remove(oldest);
        }
        for _ in MAX_LATE..late {
            if let Some(oldest) = self.legs.iter().position(Leg::may_land) {
                self.legs.remove(oldest);
            }
        }
    }

    fn reconcile(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.spec.spot {
            if let Some(why) = self.refusal.take() {
                self.log(now_ms, "error", why, Timing::default());
            }
            return Vec::new();
        }
        let target = px::round_sz(self.protected(), self.spec.sz_decimals);
        let mut out = Vec::new();
        if target.is_zero() || self.disarmed {
            let live: Vec<Cloid> = self
                .legs
                .iter()
                .filter(|l| l.state.live())
                .map(|l| l.cloid)
                .collect();
            for cloid in live {
                out.extend(self.cancel_leg(cloid));
            }
            return out;
        }
        for (tpsl, desired) in [(Tpsl::Sl, self.sl_trigger()), (Tpsl::Tp, self.tp_trigger())] {
            let current = self
                .legs
                .iter()
                .rev()
                .find(|l| l.tpsl == tpsl && l.rung.is_none() && l.state.live())
                .cloned();
            match (current, desired) {
                // Every leg of this kind goes, also one a replacement still in flight was to take
                // over from: that replacement is canceled here before it rests, and its answer no
                // longer cancels the leg it replaced.
                (Some(_), None) => {
                    let live: Vec<Cloid> = self
                        .legs
                        .iter()
                        .filter(|l| l.tpsl == tpsl && l.rung.is_none() && l.state.live())
                        .map(|l| l.cloid)
                        .collect();
                    for cloid in live {
                        out.extend(self.cancel_leg(cloid));
                    }
                }
                // Stops of this kind whose fate is unknown are still being cleared (an outage:
                // every placement and every clear unanswered). Placing one more on every retry
                // stacked stops and grew the clears per retry without bound: wait for an answer.
                (None, Some(_)) if self.clearing(tpsl) >= MAX_CLEARING => {
                    self.resize_at = Some(now_ms + RETRY_MS)
                }
                (None, Some(px)) => out.extend(self.place_leg(tpsl, px, target)),
                // No answer to its placement: the exchange is asked, and one more goes out beside
                // it when its word does not come in time.
                (Some(leg), Some(px)) if leg.unsure.is_some() => {
                    let due = leg.unsure.unwrap_or(now_ms);
                    if now_ms < due {
                        self.resize_at = Some(due);
                    } else if self.clearing(tpsl) >= MAX_CLEARING {
                        self.resize_at = Some(now_ms + RETRY_MS);
                    } else {
                        out.extend(self.place_leg(tpsl, px, target));
                    }
                }
                (Some(leg), Some(px)) if leg.sz == target && leg.trigger_px == px => {}
                // Never stack placements: try again once the one in flight is answered.
                (Some(leg), Some(_)) if leg.state == LegState::Placing => {
                    self.resize_at = Some(now_ms + RESIZE_AFTER_MS)
                }
                // the new one first: it takes this one off once it rests (`leg_rests`)
                (Some(_), Some(px)) => out.extend(self.place_leg(tpsl, px, target)),
                (None, None) => {}
            }
        }
        out.extend(self.settle_rungs(now_ms));
        out
    }

    fn hold_rung(&mut self, rung: Option<u8>, until_ms: u64) {
        if let Some(note) = rung.and_then(|i| self.rungs.get_mut(usize::from(i))) {
            note.hold_until = note.hold_until.max(until_ms);
        }
    }

    fn rungs_due(&mut self, at_ms: u64) {
        self.rung_at = Some(self.rung_at.map_or(at_ms, |at| at.min(at_ms)));
    }

    fn rung_trigger(&self, rung: &TpRung) -> Option<Decimal> {
        let level = rung.level(self.is_long, self.avg_entry())?;
        Some(self.round(level, Round::Nearest)).filter(|px| *px > Decimal::ZERO)
    }

    fn rung_clearing(&self, rung: usize) -> bool {
        self.legs
            .iter()
            .any(|l| l.rung == Some(rung as u8) && l.state == LegState::Canceling)
    }

    /// Take-profit size that may be on the exchange: resting, on its way there, or being
    /// canceled without an answer yet.
    fn tp_exposure(&self) -> Decimal {
        self.legs
            .iter()
            .filter(|l| {
                l.tpsl == Tpsl::Tp
                    && matches!(
                        l.state,
                        LegState::Placing | LegState::Armed | LegState::Canceling
                    )
            })
            .map(|l| l.sz)
            .sum()
    }

    /// Brings the take-profit rungs in line with the ladder and the position. Unlike the stop, a
    /// rung is replaced cancel first: its new order goes out only once the old one is known to be
    /// off the book, so the take-profits on the exchange never add up to more than the position
    /// (two rungs resting for one share could close twice that share). The price is a moment
    /// without that rung, which costs no protection: the stop covers the whole position throughout.
    fn settle_rungs(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let count = self.cfg.tp_ladder.len();
        self.rungs.resize_with(count, RungNote::default);
        let target = px::round_sz(self.protected(), self.spec.sz_decimals);
        let mut out = Vec::new();
        if self.spec.spot || target.is_zero() || self.disarmed {
            // `reconcile` cancels every leg
            return out;
        }
        // legs of rungs the ladder no longer has
        let stray: Vec<Cloid> = self
            .legs
            .iter()
            .filter(|l| l.state.live() && l.rung.is_some_and(|r| usize::from(r) >= count))
            .map(|l| l.cloid)
            .collect();
        for cloid in stray {
            out.extend(self.cancel_leg(cloid));
        }
        // One trigger hitting several resting orders reports several fills: the rungs that are
        // left are resized once, after the burst, not once per fill.
        let quiet_at = self.rung_fill_ms.saturating_add(RESIZE_AFTER_MS);
        let settling = self.rung_fill_ms > 0 && now_ms < quiet_at;
        let sizes = tp_ladder::sizes(&self.cfg.tp_ladder, target, self.spec.sz_decimals);
        for (i, sz) in sizes.into_iter().enumerate() {
            let rung = self.cfg.tp_ladder[i];
            let want = (!rung.done && sz > Decimal::ZERO)
                .then(|| self.rung_trigger(&rung))
                .flatten()
                .filter(|px| self.rung_can_rest(i, *px, sz, target, now_ms));
            let current = self
                .legs
                .iter()
                .rev()
                .find(|l| l.rung == Some(i as u8) && l.state.live())
                .cloned();
            match (current, want) {
                (Some(leg), None) => out.extend(self.cancel_leg(leg.cloid)),
                (Some(leg), Some(px)) if leg.trigger_px == px && leg.sz == sz => {}
                (Some(_), Some(_)) | (None, Some(_)) if settling => self.rungs_due(quiet_at),
                // not canceled before the exchange has it: the answer comes first
                (Some(leg), Some(_)) if leg.state == LegState::Placing => {
                    self.rungs_due(now_ms + RESIZE_AFTER_MS)
                }
                (Some(leg), Some(_)) => out.extend(self.cancel_leg(leg.cloid)),
                (None, Some(_)) if now_ms < self.rungs[i].hold_until => {
                    let at = self.rungs[i].hold_until;
                    self.rungs_due(at)
                }
                (None, Some(px)) if self.rungs[i].refused == Some((px, sz)) => {}
                // Its old order is still being canceled: the answer to that cancel comes back
                // here. One order per rung, whatever the position has room for.
                (None, Some(_)) if self.rung_clearing(i) => {}
                (None, Some(_)) if self.tp_exposure() + sz > target => {
                    self.rungs_due(now_ms + RETRY_MS)
                }
                (None, Some(px)) => {
                    out.extend(self.place_leg(Tpsl::Tp, px, sz));
                    if let Some(leg) = self.legs.last_mut() {
                        leg.rung = Some(i as u8);
                    }
                    self.rungs[i].message.clear();
                }
                (None, None) => {}
            }
        }
        out
    }

    /// Whether a rung of this size can rest at all: the exchange refuses an order under its $10
    /// minimum unless it closes the whole position. Such a rung is not sent; its share stays in
    /// the position under the stop, and the stop's log says so once per size.
    fn rung_can_rest(
        &mut self,
        rung: usize,
        trigger: Decimal,
        sz: Decimal,
        target: Decimal,
        now_ms: u64,
    ) -> bool {
        let limit = self.limit_for(trigger);
        if tp_ladder::can_rest(trigger, limit, sz, target) {
            self.rungs[rung].small = None;
            return true;
        }
        if self.rungs[rung].small != Some(sz) {
            self.rungs[rung].small = Some(sz);
            let text = format!(
                "take-profit rung {} not placed: {} @ {} is worth ${:.2}, under the exchange's ${:.0} minimum order value - its share stays under the stop",
                rung + 1,
                px::wire(sz),
                self.fmt(trigger),
                tp_ladder::order_value(trigger, limit, sz),
                crate::MIN_ORDER_NOTIONAL
            );
            self.rungs[rung].message.clone_from(&text);
            self.log(now_ms, "sync", text, Timing::default());
        }
        false
    }

    /// Which rung of the ladder the trigger order with this client id is, while it is placed or
    /// rests.
    pub fn rung_of(&self, cloid: Cloid) -> Option<usize> {
        self.legs
            .iter()
            .find(|l| l.cloid == cloid && l.state.live())
            .and_then(|l| l.rung)
            .map(usize::from)
            .filter(|i| *i < self.cfg.tp_ladder.len())
    }

    /// The user removed one rung of the ladder: its order is canceled and its share stays in the
    /// position under the stop. The other rungs keep their shares.
    pub fn drop_rung(&mut self, rung: usize, now_ms: u64) -> Vec<ExecCmd> {
        if rung >= self.cfg.tp_ladder.len() {
            return Vec::new();
        }
        let of = self.cfg.tp_ladder.len();
        self.cfg.tp_ladder.remove(rung);
        if rung < self.rungs.len() {
            self.rungs.remove(rung);
        }
        let mut out = Vec::new();
        let mut cancel = Vec::new();
        for leg in &mut self.legs {
            match leg.rung.map(usize::from) {
                Some(i) if i == rung => {
                    // no rung any more: a fill still on its way only shrinks the position
                    leg.rung = None;
                    if leg.state.live() {
                        cancel.push(leg.cloid);
                    }
                }
                Some(i) if i > rung => leg.rung = Some((i - 1) as u8),
                _ => {}
            }
        }
        for cloid in cancel {
            out.extend(self.cancel_leg(cloid));
        }
        self.log(
            now_ms,
            "cancel",
            format!("take-profit rung {} of {of} removed by the user", rung + 1),
            Timing::default(),
        );
        out.extend(self.settle_rungs(now_ms));
        out
    }

    fn rung_views(&self) -> Vec<RungView> {
        let target = px::round_sz(self.protected(), self.spec.sz_decimals);
        let sizes = tp_ladder::sizes(&self.cfg.tp_ladder, target, self.spec.sz_decimals);
        self.cfg
            .tp_ladder
            .iter()
            .zip(sizes)
            .enumerate()
            .map(|(i, (rung, planned))| {
                let is_rung = |l: &&Leg| l.rung == Some(i as u8);
                let leg = self
                    .legs
                    .iter()
                    .rev()
                    .find(|l| is_rung(l) && l.state.live())
                    .or_else(|| {
                        self.legs
                            .iter()
                            .rev()
                            .find(|l| is_rung(l) && l.state == LegState::Canceling)
                    });
                let note = self.rungs.get(i);
                let level = self.rung_trigger(rung);
                let state = match leg.map(|l| l.state) {
                    _ if rung.done => "done",
                    Some(LegState::Armed) => "armed",
                    Some(LegState::Placing) => "placing",
                    Some(LegState::Canceling) => "moving",
                    _ if note.is_some_and(|n| n.small.is_some()) => "small",
                    _ if note.is_some_and(|n| n.refused.is_some()) => "rejected",
                    _ => "waiting",
                };
                RungView {
                    share_pct: rung.share_pct,
                    pct: rung.pct,
                    trigger_px: leg
                        .filter(|l| l.state.live())
                        .map(|l| l.trigger_px)
                        .or(level)
                        .map(|px| self.fmt(px))
                        .unwrap_or_default(),
                    sz: px::wire(leg.filter(|l| l.state.live()).map_or(planned, |l| l.sz)),
                    state,
                    message: note.map(|n| n.message.clone()).unwrap_or_default(),
                }
            })
            .collect()
    }

    pub fn snapshot(&self) -> BracketSnapshot {
        // the rungs of a ladder are shown in `tp_ladder`, not as the single take-profit
        let view = |tpsl: Tpsl| -> Option<LegView> {
            let of_kind = |l: &&Leg| l.tpsl == tpsl && l.rung.is_none();
            let leg = self
                .legs
                .iter()
                .rev()
                .find(|l| of_kind(l) && l.state.live())
                .or_else(|| self.legs.iter().rev().find(of_kind))?;
            Some(LegView {
                trigger_px: self.fmt(leg.trigger_px),
                sz: px::wire(leg.sz),
                state: leg.state,
                message: leg.message.clone(),
            })
        };
        let sl = view(Tpsl::Sl);
        // a take-profit adopted without a stop is armed on its own
        let tp_only = self.cfg.stop_px.is_none()
            && self.cfg.stop_pct.is_none()
            && self
                .legs
                .iter()
                .any(|l| l.tpsl == Tpsl::Tp && l.state == LegState::Armed);
        let status = if self.disarmed && !self.legs.iter().any(|l| l.state.live()) {
            "disarmed"
        } else if (self.position.is_zero() || self.exchange_removed)
            && !self.legs.iter().any(|l| l.state.live())
        {
            if self.ever_filled {
                "flat"
            } else {
                "waiting"
            }
        } else if self.sl_armed() || tp_only {
            if self.resize_at.is_some()
                || self
                    .legs
                    .iter()
                    .any(|l| l.tpsl == Tpsl::Sl && l.state == LegState::Placing)
            {
                "resizing"
            } else {
                "armed"
            }
        } else if self
            .legs
            .iter()
            .any(|l| l.tpsl == Tpsl::Sl && l.state == LegState::Placing)
        {
            "arming"
        } else {
            "rejected"
        };
        BracketSnapshot {
            engine_id: self.engine_id,
            coin: self.spec.coin.clone(),
            is_long: self.is_long,
            position: px::wire(self.protected()),
            avg_entry: self.avg_entry(),
            status,
            sl,
            tp: view(Tpsl::Tp).filter(|_| self.cfg.tp_ladder.is_empty()),
            stop_pct: self.cfg.stop_pct,
            stop_px: self.cfg.stop_px,
            tp_pct: self.cfg.tp_pct,
            tp_px: self.cfg.tp_px,
            tp_ladder: self.rung_views(),
            position_stop: self.follows_account,
            adopted: self.adopted,
            events: self.events.iter().cloned().collect(),
        }
    }
}

#[cfg(test)]
#[path = "bracket_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "bracket_ladder_tests.rs"]
mod ladder_tests;

#[cfg(test)]
#[path = "bracket_review_tests.rs"]
mod review_tests;

#[cfg(test)]
#[path = "bracket_review2_tests.rs"]
mod review2_tests;

#[cfg(test)]
#[path = "bracket_review3_tests.rs"]
mod review3_tests;
