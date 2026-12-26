// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Take-profit ladder of an exchange stop: up to four rungs, each closing a share of the position
//! at its own level. This module is the arithmetic - which rungs are valid, where each one
//! triggers and how large it is on the lot grid. The orders themselves are legs of
//! [`crate::bracket::Bracket`], one reduce-only take-profit trigger per rung.
//!
//! Sizes are cut cumulatively: the first `k` rungs together get their summed share of the
//! position rounded down to the lot, and a rung is the difference of two such cuts. So the rungs
//! never sum above the position, every rung is on the lot grid, and a ladder whose shares add up
//! to 100 % closes the position to the last lot. What the rungs do not cover stays under the stop,
//! which is always sized to the whole position.

use crate::bracket::MARKET_SLIPPAGE;
use crate::MIN_ORDER_NOTIONAL;
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

pub const MAX_RUNGS: usize = 4;

/// One rung: a level (a price, or a distance from the average entry) and a share of the position.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TpRung {
    /// trigger price
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub px: Option<f64>,
    /// or a distance from the average entry, in percent
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pct: Option<f64>,
    /// share of the position this rung closes, in percent
    pub share_pct: f64,
    /// Set by the stop once the rung has fired: it is not placed again, and the rungs that are
    /// left split what remains of the position in proportion to their shares.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub done: bool,
}

impl TpRung {
    pub fn at_px(px: f64, share_pct: f64) -> Self {
        TpRung {
            px: Some(px),
            pct: None,
            share_pct,
            done: false,
        }
    }

    pub fn at_pct(pct: f64, share_pct: f64) -> Self {
        TpRung {
            px: None,
            pct: Some(pct),
            share_pct,
            done: false,
        }
    }

    /// Where the rung triggers, before rounding to the tick. `entry` is the position's average
    /// entry (`None` before the first fill: a rung set in percent has no level yet).
    pub fn level(&self, is_long: bool, entry: Option<f64>) -> Option<f64> {
        match self.px.filter(|p| *p > 0.0) {
            Some(px) => Some(px),
            None => {
                let pct = self.pct.filter(|p| *p > 0.0)?;
                let entry = entry?;
                Some(if is_long {
                    entry * (1.0 + pct / 100.0)
                } else {
                    entry * (1.0 - pct / 100.0)
                })
            }
        }
    }
}

fn share(rung: &TpRung) -> Decimal {
    px::from_f64(rung.share_pct).round_dp(9)
}

/// Refuses a ladder that could not rest as asked: too many rungs, shares outside 0-100 % or
/// summing above 100 %, a rung without a level, or one on the wrong side of `price` (it would
/// fire at once). Rungs that have fired are not checked against the price.
pub fn validate(rungs: &[TpRung], is_long: bool, price: f64) -> Result<(), String> {
    if rungs.len() > MAX_RUNGS {
        return Err(format!(
            "a take-profit ladder has at most {MAX_RUNGS} rungs ({} given)",
            rungs.len()
        ));
    }
    let mut total = 0.0;
    for (i, rung) in rungs.iter().enumerate() {
        let n = i + 1;
        if !(rung.share_pct > 0.0 && rung.share_pct <= 100.0) {
            return Err(format!(
                "rung {n}: the share must be above 0 and at most 100% of the position"
            ));
        }
        total += rung.share_pct;
        if rung.done {
            continue;
        }
        match (rung.px, rung.pct) {
            (Some(_), Some(_)) => {
                return Err(format!("rung {n}: set a price or a distance (%), not both"))
            }
            (None, None) => return Err(format!("rung {n}: set a price or a distance (%)")),
            (Some(px), None) => {
                if !(px > 0.0 && px.is_finite()) {
                    return Err(format!("rung {n}: the price must be above zero"));
                }
                if is_long && px <= price {
                    return Err(format!(
                        "rung {n}: a long's take-profit must be above the price (take-profit {px} <= {price})"
                    ));
                }
                if !is_long && px >= price {
                    return Err(format!(
                        "rung {n}: a short's take-profit must be below the price (take-profit {px} >= {price})"
                    ));
                }
            }
            (None, Some(pct)) => {
                if !(pct > 0.0 && pct < 500.0) {
                    return Err(format!(
                        "rung {n}: the take-profit distance must be between 0 and 500%"
                    ));
                }
                // A short's take-profit is below the entry: 100 % or more would be a price of zero.
                if !is_long && pct >= 100.0 {
                    return Err(format!(
                        "rung {n}: a short's take-profit distance must be below 100%"
                    ));
                }
            }
        }
    }
    if total > 100.0 + 1e-6 {
        return Err(format!(
            "the rungs' shares add up to {}%: at most 100% of the position can be closed",
            (total * 1e4).round() / 1e4
        ));
    }
    Ok(())
}

/// Size of every rung for a position of `position`, on the lot grid. A rung that has fired gets
/// nothing; the others split the position by their shares of what the fired rungs left
/// (30/30/40 with the first one done: 3/7 and 4/7 of what remains, which is the 30 % and 40 % of
/// the position the ladder was set on).
pub fn sizes(rungs: &[TpRung], position: Decimal, sz_decimals: u32) -> Vec<Decimal> {
    let lot = px::lot(sz_decimals);
    let lots = (px::round_sz(position, sz_decimals) / lot).trunc();
    let spent: Decimal = rungs.iter().filter(|r| r.done).map(share).sum();
    let left = Decimal::ONE_HUNDRED - spent;
    if lots <= Decimal::ZERO || left <= Decimal::ZERO {
        return vec![Decimal::ZERO; rungs.len()];
    }
    // Shares that come from sizes (rungs found on the exchange after a restart) are a hair off
    // the exact fraction: without this a rung of 0.3 would be cut to 0.299.
    let slack = (lots * Decimal::new(1, 9)).max(Decimal::new(1, 6));
    let (mut cum_share, mut cut) = (Decimal::ZERO, Decimal::ZERO);
    rungs
        .iter()
        .map(|rung| {
            if rung.done || !(rung.share_pct > 0.0) {
                return Decimal::ZERO;
            }
            cum_share = (cum_share + share(rung)).min(left);
            let upto = ((lots * cum_share / left) + slack).floor().min(lots);
            let size = (upto - cut).max(Decimal::ZERO) * lot;
            cut = cut.max(upto);
            size.normalize()
        })
        .collect()
}

/// The bound of the market order a take-profit sends when it fires (the same rule as the stop's).
fn limit_of(is_long: bool, trigger: Decimal, grid: px::Grid) -> Decimal {
    let t = to_f64(trigger);
    if is_long {
        px::round_px(
            px::from_f64(t * (1.0 - MARKET_SLIPPAGE)).round_dp(9),
            grid,
            Round::Down,
        )
    } else {
        px::round_px(
            px::from_f64(t * (1.0 + MARKET_SLIPPAGE)).round_dp(9),
            grid,
            Round::Up,
        )
    }
}

/// What the exchange counts as the order's value: its size at the worse of the trigger and the
/// limit of its market order (a long's take-profit sells with a limit below the trigger).
pub fn order_value(trigger: Decimal, limit: Decimal, sz: Decimal) -> f64 {
    to_f64(trigger.min(limit) * sz)
}

/// The $10 minimum does not apply to an order that closes the whole position.
pub fn can_rest(trigger: Decimal, limit: Decimal, sz: Decimal, position: Decimal) -> bool {
    sz > Decimal::ZERO && (sz >= position || order_value(trigger, limit, sz) >= MIN_ORDER_NOTIONAL)
}

/// Checks the ladder against the position it is set on: every rung must come out at least one
/// lot and at least the exchange's $10 minimum order value, or it could never rest, and a rung
/// set in percent must still lie beyond `price` (`None`: not known, not checked). `entry` is the
/// average entry, `position` the size the stop protects.
pub fn check_sizes(
    rungs: &[TpRung],
    is_long: bool,
    entry: f64,
    price: Option<f64>,
    position: Decimal,
    sz_decimals: u32,
) -> Result<(), String> {
    check_sizes_where(rungs, is_long, entry, price, position, sz_decimals, |_| {
        true
    })
}

/// [`check_sizes`] for the rungs `checked` accepts (by index) only: the others are sized with the
/// ladder as they are, but not judged. A rung left as it was must not block a change of another
/// one (it may have become too small since, or be about to fire).
pub fn check_sizes_where(
    rungs: &[TpRung],
    is_long: bool,
    entry: f64,
    price: Option<f64>,
    position: Decimal,
    sz_decimals: u32,
    checked: impl Fn(usize) -> bool,
) -> Result<(), String> {
    let grid = px::Grid::perp(sz_decimals);
    let position = px::round_sz(position.abs(), sz_decimals);
    let sized = sizes(rungs, position, sz_decimals);
    for (i, (rung, sz)) in rungs.iter().zip(sized).enumerate() {
        if rung.done || !checked(i) {
            continue;
        }
        let n = i + 1;
        let share = (rung.share_pct * 1e4).round() / 1e4;
        if sz.is_zero() {
            return Err(format!(
                "rung {n}: {share}% of {} is less than one lot ({}) on this market - raise its share or drop the rung",
                px::wire(position),
                px::wire(px::lot(sz_decimals))
            ));
        }
        let Some(level) = rung.level(is_long, Some(entry).filter(|e| *e > 0.0)) else {
            continue;
        };
        let trigger = px::round_px(px::from_f64(level).round_dp(9), grid, Round::Nearest);
        if trigger <= Decimal::ZERO {
            return Err(format!(
                "rung {n}: the price rounds to zero on this market's tick"
            ));
        }
        let level = to_f64(trigger);
        if price.is_some_and(|price| {
            if is_long {
                level <= price
            } else {
                level >= price
            }
        }) {
            return Err(format!(
                "rung {n}: its level {} is not {} the price ({}) - it would fire at once",
                px::wire(trigger),
                if is_long { "above" } else { "below" },
                price.unwrap_or_default()
            ));
        }
        let limit = limit_of(is_long, trigger, grid);
        if !can_rest(trigger, limit, sz, position) {
            return Err(format!(
                "rung {n}: {share}% is {} at {}, worth ${:.2} at the limit of its market order - Hyperliquid refuses orders under ${MIN_ORDER_NOTIONAL:.0}. Raise its share or use fewer rungs",
                px::wire(sz),
                px::wire(trigger),
                order_value(trigger, limit, sz)
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "tp_ladder_tests.rs"]
mod tests;
