// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The positions table's risk numbers: the account's stress scenarios and each position's
//! auto-deleveraging index (`hl_engines::stress`).
//!
//! An isolated position's own margin is read back from the exchange's liquidation price: there its
//! equity, margin plus unrealized P&L, equals its maintenance margin, so
//! `margin = |size| x liq x mm - size x (liq - entry)`. Without a liquidation price (paper) it is
//! the notional at entry over the leverage, the margin an isolated position is opened with.

use super::*;
use hl_engines::stress::{adl_index, stress, StressPosition, SHOCKS_PCT};

/// Scenarios of one stress test.
const MAX_SHOCKS: usize = 12;

impl Core {
    /// The exchange's auto-deleveraging index on every position, ranked among those in profit.
    pub(super) fn rank_for_adl(&self, positions: &mut [PositionView]) {
        let Some(account_value) = self.account_value.filter(|v| *v > 0.0) else {
            return;
        };
        let mut in_profit: Vec<(usize, f64)> = Vec::new();
        for (i, position) in positions.iter_mut().enumerate() {
            let size = position.szi.parse::<f64>().unwrap_or(0.0);
            let spot = self
                .universe
                .get(&position.coin)
                .is_some_and(|m| m.is_spot());
            let Some(mark) = position.mark_px.filter(|_| !spot) else {
                continue;
            };
            if let Some((index, profit)) = adl_index(size, position.entry_px, mark, account_value) {
                position.adl_index = Some(index);
                if profit {
                    in_profit.push((i, index));
                }
            }
        }
        in_profit.sort_by(|a, b| b.1.total_cmp(&a.1));
        for (rank, (i, _)) in in_profit.into_iter().enumerate() {
            positions[i].adl_rank = Some(rank as u32 + 1);
        }
    }

    pub(super) fn stress_test(&self, shocks_pct: Option<&[f64]>) -> Result<Value, String> {
        let shocks = shocks_pct.unwrap_or(&SHOCKS_PCT);
        if shocks.is_empty() || shocks.len() > MAX_SHOCKS {
            return Err(format!("1 to {MAX_SHOCKS} scenarios"));
        }
        if let Some(bad) = shocks
            .iter()
            .find(|s| !(s.is_finite() && **s > -100.0 && **s <= 1_000.0))
        {
            return Err(format!(
                "{bad}%: a move of every mark between -100% and +1000%"
            ));
        }
        // the equity on the screen: a PAPER desk with no wallet is tested on its paper account
        let account_value = self.shown_money().0.ok_or(
            "the account's value is not known yet: the stress test needs the account read from Hyperliquid",
        )?;
        let mut book = Vec::new();
        let mut sources = Vec::new();
        for position in self.positions_view() {
            let size = position.szi.parse::<f64>().unwrap_or(0.0);
            let Some(market) = self.universe.get(&position.coin) else {
                continue;
            };
            if size == 0.0 || market.is_spot() {
                continue;
            }
            let mark = position
                .mark_px
                .ok_or_else(|| format!("{}: no mark yet", self.display_name(&position.coin)))?;
            let max_leverage = market.max_leverage.max(1);
            let cross = position.cross.unwrap_or(true);
            let (margin, source) = if cross {
                (None, "cross")
            } else if let Some(liq) = position.liquidation_px {
                let mm = 1.0 / (2.0 * f64::from(max_leverage));
                (
                    Some(size.abs() * liq * mm - size * (liq - position.entry_px)),
                    "the liquidation price",
                )
            } else {
                let leverage = f64::from(position.leverage.unwrap_or(1).max(1));
                (
                    Some(size.abs() * position.entry_px / leverage),
                    "the notional at entry over the leverage",
                )
            };
            sources.push(json!({
                "coin": position.coin,
                "name": self.display_name(&position.coin),
                "cross": cross,
                "margin": margin,
                "margin_from": source,
                "max_leverage": max_leverage,
            }));
            book.push(StressPosition {
                coin: position.coin.clone(),
                size,
                entry_px: position.entry_px,
                mark_px: mark,
                max_leverage,
                cross,
                margin,
            });
        }
        let report = stress(account_value, &book, shocks)?;
        let mut answer = serde_json::to_value(&report).map_err(|e| e.to_string())?;
        answer["positions"] = json!(sources);
        answer["maintenance_rule"] =
            json!("half of the initial margin at the market's maximum leverage");
        Ok(answer)
    }
}
