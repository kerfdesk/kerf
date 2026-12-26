// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Portfolio stress test and the auto-deleveraging index of a perp account.
//!
//! A scenario moves every mark by the same percent. A position's P&L changes by
//! `size x mark x shock`. Hyperliquid's maintenance margin is half of the initial margin at the
//! market's maximum leverage, `notional / (2 x max leverage)`, and an account (or an isolated
//! position) is liquidated once its value falls below the maintenance margin of what it holds.
//! Cross positions share the account's equity outside the isolated positions; an isolated
//! position has its own margin. Both sides of "equity >= maintenance" move linearly with the
//! shock, so the shock at which the cross part would be liquidated is solved exactly.
//!
//! The exchange ranks the users in profit on the other side of a bankrupt position by
//! `(mark_price / entry_price) x (notional_position / account_value)` and deleverages the highest
//! first (Hyperliquid docs, Auto-deleveraging). The docs give the index in that form; a short's
//! price ratio is taken the other way round here (`entry / mark`), so that it too grows with the
//! profit. The queue itself is not published: the rank is among the account's own positions.

use serde::Serialize;

/// The scenarios of the positions table, in percent.
pub const SHOCKS_PCT: [f64; 5] = [-5.0, -10.0, -15.0, -25.0, 15.0];

#[derive(Debug, Clone, PartialEq)]
pub struct StressPosition {
    pub coin: String,
    /// signed: positive long
    pub size: f64,
    pub entry_px: f64,
    pub mark_px: f64,
    pub max_leverage: u32,
    pub cross: bool,
    /// isolated: the margin the position holds (its unrealized P&L comes on top)
    pub margin: Option<f64>,
}

impl StressPosition {
    fn notional(&self, shock: f64) -> f64 {
        self.size.abs() * self.mark_px * (1.0 + shock)
    }

    /// The maintenance margin rate: half of the initial margin at the maximum leverage.
    fn maintenance_rate(&self) -> f64 {
        1.0 / (2.0 * f64::from(self.max_leverage.max(1)))
    }

    fn upnl(&self, shock: f64) -> f64 {
        self.size * (self.mark_px * (1.0 + shock) - self.entry_px)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PositionOutcome {
    pub coin: String,
    pub pnl_change_usd: f64,
    pub notional_after_usd: f64,
    /// isolated: its equity after the move and whether it is below its maintenance margin
    pub isolated_equity_after_usd: Option<f64>,
    pub liquidated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Scenario {
    pub shock_pct: f64,
    pub pnl_change_usd: f64,
    pub account_value_after_usd: f64,
    /// the equity the cross positions share, and their maintenance margin, after the move
    pub cross_equity_after_usd: f64,
    pub cross_maintenance_after_usd: f64,
    /// maintenance over equity: 1 or more is liquidation
    pub cross_margin_ratio: Option<f64>,
    pub cross_liquidated: bool,
    pub positions: Vec<PositionOutcome>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StressReport {
    pub account_value_usd: f64,
    pub scenarios: Vec<Scenario>,
    /// the move of every mark, in percent, at which the cross positions would be liquidated
    pub cross_liquidation_shock_pct: Option<f64>,
}

/// The stress scenarios of an account. `account_value`: everything, isolated margins included.
pub fn stress(
    account_value: f64,
    positions: &[StressPosition],
    shocks_pct: &[f64],
) -> Result<StressReport, String> {
    if !account_value.is_finite() {
        return Err("the account's value is not known yet".into());
    }
    if let Some(bad) = positions.iter().find(|p| {
        !(p.mark_px > 0.0 && p.entry_px > 0.0 && p.size.is_finite())
            || (!p.cross && p.margin.is_none_or(|m| !m.is_finite()))
    }) {
        return Err(format!(
            "{}: no price or margin to stress it with",
            bad.coin
        ));
    }
    let isolated_now: f64 = positions
        .iter()
        .filter(|p| !p.cross)
        .map(|p| p.margin.unwrap_or(0.0) + p.upnl(0.0))
        .sum();
    let cross_now = account_value - isolated_now;
    let scenario = |shock_pct: f64| -> Scenario {
        let shock = shock_pct / 100.0;
        let mut outcomes = Vec::with_capacity(positions.len());
        let (mut change, mut cross_change, mut cross_maint, mut isolated_after) =
            (0.0, 0.0, 0.0, 0.0);
        for p in positions {
            let delta = p.upnl(shock) - p.upnl(0.0);
            let notional = p.notional(shock);
            let maint = notional * p.maintenance_rate();
            change += delta;
            let (equity, liquidated) = if p.cross {
                cross_change += delta;
                cross_maint += maint;
                (None, false)
            } else {
                let equity = p.margin.unwrap_or(0.0) + p.upnl(shock);
                // an isolated position cannot lose more than its own equity
                isolated_after += equity.max(0.0);
                (Some(equity), equity < maint)
            };
            outcomes.push(PositionOutcome {
                coin: p.coin.clone(),
                pnl_change_usd: delta,
                notional_after_usd: notional,
                isolated_equity_after_usd: equity,
                liquidated,
            });
        }
        let cross_equity = cross_now + cross_change;
        let has_cross = positions.iter().any(|p| p.cross);
        Scenario {
            shock_pct,
            pnl_change_usd: change,
            account_value_after_usd: cross_equity + isolated_after,
            cross_equity_after_usd: cross_equity,
            cross_maintenance_after_usd: cross_maint,
            cross_margin_ratio: (has_cross && cross_equity > 0.0)
                .then(|| cross_maint / cross_equity),
            cross_liquidated: has_cross && cross_equity < cross_maint,
            positions: outcomes,
        }
    };
    let scenarios = shocks_pct.iter().map(|s| scenario(*s)).collect();
    // equity(s) - maintenance(s) = (E0 - M0) + (A - M0) s, with A the signed notional
    let cross: Vec<&StressPosition> = positions.iter().filter(|p| p.cross).collect();
    let signed: f64 = cross.iter().map(|p| p.size * p.mark_px).sum();
    let maint: f64 = cross
        .iter()
        .map(|p| p.notional(0.0) * p.maintenance_rate())
        .sum();
    let slope = signed - maint;
    let cross_liquidation_shock_pct = (!cross.is_empty() && cross_now > maint && slope != 0.0)
        .then(|| -(cross_now - maint) / slope)
        .filter(|s| *s > -1.0)
        .map(|s| s * 100.0);
    Ok(StressReport {
        account_value_usd: account_value,
        scenarios,
        cross_liquidation_shock_pct,
    })
}

/// The exchange's auto-deleveraging index of a position (see the module documentation), and
/// whether the position is in profit (only those are deleveraged).
pub fn adl_index(
    size: f64,
    entry_px: f64,
    mark_px: f64,
    account_value: f64,
) -> Option<(f64, bool)> {
    if !(entry_px > 0.0 && mark_px > 0.0 && account_value > 0.0) || size == 0.0 {
        return None;
    }
    let ratio = if size > 0.0 {
        mark_px / entry_px
    } else {
        entry_px / mark_px
    };
    let notional = size.abs() * mark_px;
    Some((ratio * notional / account_value, ratio > 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn long(coin: &str, size: f64, entry: f64, mark: f64, max_leverage: u32) -> StressPosition {
        StressPosition {
            coin: coin.into(),
            size,
            entry_px: entry,
            mark_px: mark,
            max_leverage,
            cross: true,
            margin: None,
        }
    }

    #[test]
    fn a_cross_long_by_hand() {
        // 10 at 100, 20x max: notional 1000, maintenance 2.5%; $100 of equity
        let book = [long("BTC", 10.0, 100.0, 100.0, 20)];
        let report = stress(100.0, &book, &SHOCKS_PCT).unwrap();
        let down5 = &report.scenarios[0];
        assert_eq!(down5.shock_pct, -5.0);
        assert!((down5.pnl_change_usd + 50.0).abs() < 1e-9);
        assert!((down5.cross_equity_after_usd - 50.0).abs() < 1e-9);
        assert!((down5.cross_maintenance_after_usd - 23.75).abs() < 1e-9);
        assert!(!down5.cross_liquidated);
        let down10 = &report.scenarios[1];
        assert!(down10.cross_liquidated, "{down10:?}");
        // 100 + 1000 s = 25 (1 + s): s = -75 / 975
        let s = report.cross_liquidation_shock_pct.unwrap();
        assert!((s - (-75.0 / 975.0 * 100.0)).abs() < 1e-9, "{s}");
        let up = &report.scenarios[4];
        assert!((up.pnl_change_usd - 150.0).abs() < 1e-9 && !up.cross_liquidated);
    }

    #[test]
    fn a_hedged_book_barely_moves() {
        let book = [
            long("A", 10.0, 100.0, 100.0, 10),
            long("B", -10.0, 100.0, 100.0, 10),
        ];
        let report = stress(500.0, &book, &[-25.0]).unwrap();
        let scenario = &report.scenarios[0];
        assert!(scenario.pnl_change_usd.abs() < 1e-9);
        assert!(!scenario.cross_liquidated);
        // the P&L does not move, the maintenance margin grows with the notional: 500 = 100 (1 + s)
        let s = report.cross_liquidation_shock_pct.unwrap();
        assert!((s - 400.0).abs() < 1e-9, "{s}");
    }

    #[test]
    fn an_isolated_position_carries_its_own_margin() {
        let isolated = StressPosition {
            cross: false,
            margin: Some(50.0),
            ..long("ETH", 5.0, 100.0, 100.0, 10)
        };
        let book = [isolated, long("BTC", -1.0, 100.0, 100.0, 50)];
        let report = stress(1_000.0, &book, &[-10.0, -15.0]).unwrap();
        // -10%: the isolated long loses 50, its equity 0 < maintenance 450 x 5%
        let first = &report.scenarios[0];
        let eth = &first.positions[0];
        assert!((eth.isolated_equity_after_usd.unwrap()).abs() < 1e-9);
        assert!(eth.liquidated);
        // the cross part (1000 - 50 of isolated equity) gains on the short
        assert!((first.cross_equity_after_usd - 960.0).abs() < 1e-9);
        assert!(!first.cross_liquidated);
        // the isolated loss stops at its own equity
        let second = &report.scenarios[1];
        assert!((second.account_value_after_usd - second.cross_equity_after_usd).abs() < 1e-9);
        let missing = StressPosition {
            margin: None,
            ..book[0].clone()
        };
        assert!(stress(1_000.0, &[missing], &[-5.0]).is_err());
    }

    #[test]
    fn adl_index_grows_with_profit_and_size() {
        let (long_index, in_profit) = adl_index(2.0, 100.0, 110.0, 1_000.0).unwrap();
        assert!((long_index - 1.1 * 220.0 / 1_000.0).abs() < 1e-12 && in_profit);
        let (short_index, in_profit) = adl_index(-2.0, 110.0, 100.0, 1_000.0).unwrap();
        assert!((short_index - 1.1 * 200.0 / 1_000.0).abs() < 1e-12 && in_profit);
        let (_, losing) = adl_index(2.0, 110.0, 100.0, 1_000.0).unwrap();
        assert!(!losing);
        assert_eq!(adl_index(1.0, 100.0, 100.0, 0.0), None);
    }
}
