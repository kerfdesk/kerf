// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Position size from a dollar risk: "I accept losing $200 if the price moves 2% against me".
//! Fees in and out are part of the loss, so the loss at the stop (price move plus fees) stays
//! within the stated risk:
//!
//! ```text
//! loss per $ of notional = stop% + entry fee + exit fee        (exit at a stop = taker)
//! notional               = risk / loss per $                   (then rounded down to the lot)
//! margin                 = notional / leverage
//! ```
//!
//! A pair's stop loss is measured on the combined PnL after the entry fees, so only the exit
//! fees of both legs are added on top of the stop distance.

use crate::MIN_ORDER_NOTIONAL;
use hl_core::px;
use rust_decimal::Decimal;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RiskInput {
    pub is_buy: bool,
    pub risk_usd: f64,
    /// distance from entry to the stop, in percent of the price
    pub stop_pct: f64,
    pub price: f64,
    pub sz_decimals: u32,
    pub leverage: f64,
    /// entry fee as a fraction of notional (maker or taker, builder fee included)
    pub entry_fee: f64,
    /// exit fee at the stop as a fraction of notional (taker + builder)
    pub exit_fee: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RiskSize {
    /// position size in contracts / shares, on the lot grid
    pub size: String,
    pub notional_usd: f64,
    pub margin_usd: f64,
    pub leverage: f64,
    /// price move to the stop plus entry and exit fees, at the rounded size
    pub loss_at_stop_usd: f64,
    pub fees_usd: f64,
    pub stop_px: f64,
}

fn validate(risk_usd: f64, stop_pct: f64) -> Result<(), String> {
    if !(risk_usd > 0.0) || !risk_usd.is_finite() {
        return Err("enter the dollar amount you are willing to lose".into());
    }
    if !(stop_pct > 0.0 && stop_pct < 100.0) {
        return Err("stop distance must be between 0 and 100%".into());
    }
    Ok(())
}

/// Largest position whose loss at the stop, fees included, stays within `risk_usd`.
pub fn size_from_risk(input: &RiskInput) -> Result<RiskSize, String> {
    validate(input.risk_usd, input.stop_pct)?;
    if !(input.price > 0.0) {
        return Err("no price for this market yet".into());
    }
    if !(input.leverage > 0.0) {
        return Err("leverage must be positive".into());
    }
    let fee_frac = input.entry_fee.max(0.0) + input.exit_fee.max(0.0);
    let loss_frac = input.stop_pct / 100.0 + fee_frac;
    let size = px::round_sz(
        px::from_f64(input.risk_usd / loss_frac / input.price),
        input.sz_decimals,
    );
    if size <= Decimal::ZERO {
        return Err("the risk is smaller than one lot at this stop distance".into());
    }
    let notional = px::to_f64(size) * input.price;
    if notional < MIN_ORDER_NOTIONAL {
        return Err(format!(
            "that is a ${notional:.2} position - below the $10 minimum; raise the risk or tighten the stop"
        ));
    }
    let move_frac = input.stop_pct / 100.0;
    let stop_px = if input.is_buy {
        input.price * (1.0 - move_frac)
    } else {
        input.price * (1.0 + move_frac)
    };
    Ok(RiskSize {
        size: px::wire(size),
        notional_usd: notional,
        margin_usd: notional / input.leverage,
        leverage: input.leverage,
        loss_at_stop_usd: notional * loss_frac,
        fees_usd: notional * fee_frac,
        stop_px,
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PairRiskInput {
    pub risk_usd: f64,
    /// the pair's stop loss, in percent of the leg-A notional (net of entry fees)
    pub stop_pct: f64,
    /// leg B notional = beta x leg A notional
    pub beta: f64,
    /// taker + builder fee of each leg when the stop flattens it
    pub exit_fee_a: f64,
    pub exit_fee_b: f64,
    pub leverage_a: f64,
    pub leverage_b: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PairRiskSize {
    pub usd_per_leg: f64,
    pub notional_b_usd: f64,
    pub margin_usd: f64,
    pub loss_at_stop_usd: f64,
    pub exit_fees_usd: f64,
}

/// Leg size of a pair whose stop loss, plus the fees of flattening both legs, costs `risk_usd`.
pub fn pair_size_from_risk(input: &PairRiskInput) -> Result<PairRiskSize, String> {
    validate(input.risk_usd, input.stop_pct)?;
    if !(input.beta > 0.0) {
        return Err("beta must be positive".into());
    }
    if !(input.leverage_a > 0.0 && input.leverage_b > 0.0) {
        return Err("leverage must be positive".into());
    }
    let exit_frac = input.exit_fee_a.max(0.0) + input.beta * input.exit_fee_b.max(0.0);
    let usd_per_leg = input.risk_usd / (input.stop_pct / 100.0 + exit_frac);
    let notional_b = usd_per_leg * input.beta;
    if usd_per_leg < MIN_ORDER_NOTIONAL || notional_b < MIN_ORDER_NOTIONAL {
        return Err(
            "each leg would be below the $10 minimum; raise the risk or tighten the stop".into(),
        );
    }
    Ok(PairRiskSize {
        usd_per_leg,
        notional_b_usd: notional_b,
        margin_usd: usd_per_leg / input.leverage_a + notional_b / input.leverage_b,
        loss_at_stop_usd: input.risk_usd,
        exit_fees_usd: usd_per_leg * exit_frac,
    })
}

/// How the size of an order is given.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize, Serialize)]
#[serde(tag = "mode", content = "value", rename_all = "snake_case")]
pub enum SizeBy {
    /// dollars of notional
    NotionalUsd(f64),
    /// coins (contracts, shares)
    Size(f64),
    /// dollars lost if the stop is hit, fees and the slippage buffer included
    RiskUsd(f64),
    /// that loss as a percent of the account's equity
    RiskPctEquity(f64),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlanInput {
    pub is_buy: bool,
    pub size_by: SizeBy,
    pub entry_px: f64,
    /// the stop-loss level (the line on the chart or the form's field)
    pub stop_px: Option<f64>,
    pub tp_px: Option<f64>,
    /// the account's equity, for `RiskPctEquity`
    pub equity_usd: Option<f64>,
    /// margin free for a new position
    pub available_usd: Option<f64>,
    pub sz_decimals: u32,
    pub leverage: f64,
    pub max_leverage: f64,
    /// entry fee, fraction of notional (maker or taker of this account, builder fee included)
    pub entry_fee: f64,
    /// exit fee at the stop or the take-profit, fraction of notional (taker + builder)
    pub exit_fee: f64,
    /// how far beyond the stop the exit may fill, in bps (a stop exits as a market order)
    pub slippage_bps: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OrderPlan {
    pub size: String,
    pub notional_usd: f64,
    pub required_margin_usd: f64,
    pub leverage: f64,
    /// loss if the stop is hit: the move, both fees and the slippage buffer
    pub est_max_loss_usd: Option<f64>,
    /// gain at the take-profit after both fees
    pub reward_usd: Option<f64>,
    /// reward over risk
    pub rr: Option<f64>,
    pub fees_usd: f64,
    /// the margin is there (unknown when the account's free margin is not known)
    pub margin_ok: Option<bool>,
    pub warnings: Vec<String>,
}

/// Size, cost and risk of an order before it is sent. In the risk modes the size is the largest
/// whose loss at the stop stays within the risk:
///
/// ```text
/// loss per coin = |entry - stop| + entry x entry fee + stop x (exit fee + slippage buffer)
/// size          = risk / loss per coin                        (then rounded down to the lot)
/// ```
pub fn plan_order(input: &PlanInput) -> Result<OrderPlan, String> {
    let entry = input.entry_px;
    if !(entry.is_finite() && entry > 0.0) {
        return Err("no entry price".into());
    }
    if !(input.leverage.is_finite() && input.leverage >= 1.0) {
        return Err("leverage must be at least 1x".into());
    }
    if input.max_leverage > 0.0 && input.leverage > input.max_leverage {
        return Err(format!(
            "{}x is above this market's maximum of {}x",
            input.leverage, input.max_leverage
        ));
    }
    if !(input.slippage_bps.is_finite() && (0.0..=1_000.0).contains(&input.slippage_bps)) {
        return Err("the slippage buffer must be between 0 and 1000 bps".into());
    }
    let (entry_fee, exit_fee) = (input.entry_fee.max(0.0), input.exit_fee.max(0.0));
    let slip = input.slippage_bps / 10_000.0;
    let stop = match input.stop_px {
        Some(stop) if !(stop.is_finite() && stop > 0.0) => {
            return Err("the stop must be a price".into())
        }
        Some(stop) if (input.is_buy && stop >= entry) || (!input.is_buy && stop <= entry) => {
            return Err(format!(
                "a {} stop must be {} the entry",
                if input.is_buy { "long's" } else { "short's" },
                if input.is_buy { "below" } else { "above" }
            ))
        }
        other => other,
    };
    let loss_per_coin =
        stop.map(|stop| (entry - stop).abs() + entry * entry_fee + stop * (exit_fee + slip));
    let risk = match input.size_by {
        SizeBy::RiskUsd(usd) => Some(usd),
        SizeBy::RiskPctEquity(pct) => {
            if !(pct.is_finite() && pct > 0.0 && pct <= 100.0) {
                return Err("the risk must be between 0 and 100% of the equity".into());
            }
            let equity = input
                .equity_usd
                .filter(|e| e.is_finite() && *e > 0.0)
                .ok_or("the account's equity is not known yet")?;
            Some(equity * pct / 100.0)
        }
        _ => None,
    };
    let raw_size = match (input.size_by, risk) {
        (SizeBy::NotionalUsd(usd), _) => {
            if !(usd.is_finite() && usd > 0.0) {
                return Err("enter the notional".into());
            }
            usd / entry
        }
        (SizeBy::Size(size), _) => {
            if !(size.is_finite() && size > 0.0) {
                return Err("enter the size".into());
            }
            size
        }
        (_, Some(risk)) => {
            if !(risk.is_finite() && risk > 0.0) {
                return Err("enter the dollar amount you are willing to lose".into());
            }
            let per_coin = loss_per_coin.ok_or("set the stop-loss: the risk is measured to it")?;
            risk / per_coin
        }
        (_, None) => return Err("enter the size".into()),
    };
    let size = px::round_sz(px::from_f64(raw_size), input.sz_decimals);
    if size <= Decimal::ZERO {
        return Err("that is less than one lot".into());
    }
    let coins = px::to_f64(size);
    let notional = coins * entry;
    let mut warnings = Vec::new();
    if notional < MIN_ORDER_NOTIONAL {
        warnings.push(format!(
            "${notional:.2} is below the $10 minimum order: the exchange refuses it"
        ));
    }
    let required_margin = notional / input.leverage;
    let margin_ok = input
        .available_usd
        .filter(|a| a.is_finite())
        .map(|available| required_margin <= available + 1e-9);
    if margin_ok == Some(false) {
        warnings.push(format!(
            "needs ${required_margin:.2} of margin at {}x, ${:.2} is free",
            input.leverage,
            input.available_usd.unwrap_or(0.0)
        ));
    }
    let est_max_loss = loss_per_coin.map(|per_coin| per_coin * coins);
    let reward = match input.tp_px {
        Some(tp) if tp.is_finite() && tp > 0.0 => {
            let right_side = if input.is_buy { tp > entry } else { tp < entry };
            if !right_side {
                warnings.push("the take-profit is on the losing side of the entry".into());
                None
            } else {
                Some(((tp - entry).abs() - entry * entry_fee - tp * exit_fee) * coins)
            }
        }
        _ => None,
    };
    let rr = match (reward, est_max_loss) {
        (Some(reward), Some(loss)) if loss > 0.0 => Some(reward / loss),
        _ => None,
    };
    if let Some(stop) = stop {
        // the stop about where an isolated position at this leverage would be liquidated
        if (entry - stop).abs() >= entry / input.leverage * 0.9 {
            warnings.push(format!(
                "the stop is about as far as the liquidation at {}x: lower the leverage",
                input.leverage
            ));
        }
    }
    Ok(OrderPlan {
        size: px::wire(size),
        notional_usd: notional,
        required_margin_usd: required_margin,
        leverage: input.leverage,
        est_max_loss_usd: est_max_loss,
        reward_usd: reward,
        rr,
        fees_usd: notional * (entry_fee + exit_fee),
        margin_ok,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(risk: f64, stop: f64, price: f64, szd: u32) -> RiskInput {
        RiskInput {
            is_buy: true,
            risk_usd: risk,
            stop_pct: stop,
            price,
            sz_decimals: szd,
            leverage: 10.0,
            entry_fee: 0.0,
            exit_fee: 0.0,
        }
    }

    #[test]
    fn size_is_risk_over_stop_distance() {
        // $100 risk, 2% stop -> $5,000 of notional; at $125 that is 40 shares.
        let r = size_from_risk(&input(100.0, 2.0, 125.0, 3)).unwrap();
        assert_eq!(r.size, "40");
        assert!((r.notional_usd - 5_000.0).abs() < 1e-9);
        assert!((r.margin_usd - 500.0).abs() < 1e-9, "10x leverage");
        assert!((r.loss_at_stop_usd - 100.0).abs() < 1e-9);
        assert!((r.stop_px - 122.5).abs() < 1e-9);
        let short = size_from_risk(&RiskInput {
            is_buy: false,
            ..input(100.0, 2.0, 125.0, 3)
        })
        .unwrap();
        assert!(
            (short.stop_px - 127.5).abs() < 1e-9,
            "a short's stop is above the entry"
        );
    }

    #[test]
    fn fees_shrink_the_position() {
        // BTC at 56,000, 0.5% stop, maker entry 1.5 + 0.5 builder, taker exit 4.5 + 0.5 builder.
        let r = size_from_risk(&RiskInput {
            entry_fee: 0.0002,
            exit_fee: 0.0005,
            ..input(250.0, 0.5, 56_000.0, 5)
        })
        .unwrap();
        // 250 / (0.005 + 0.0007) = 43,859.6 -> 0.78320 BTC (lot 0.00001).
        assert_eq!(r.size, "0.7832");
        assert!(r.loss_at_stop_usd <= 250.0 + 1e-9, "{}", r.loss_at_stop_usd);
        assert!(r.loss_at_stop_usd > 249.9);
        assert!((r.fees_usd - r.notional_usd * 0.0007).abs() < 1e-9);
    }

    #[test]
    fn sizes_round_down_to_the_lot() {
        // 33.33 shares at 3 decimals, never rounded up past the risk.
        let r = size_from_risk(&input(100.0, 3.0, 100.0, 3)).unwrap();
        assert_eq!(r.size, "33.333");
        assert!(r.loss_at_stop_usd <= 100.0);
        // Whole contracts only (szDecimals 0).
        let r = size_from_risk(&input(100.0, 3.0, 100.0, 0)).unwrap();
        assert_eq!(r.size, "33");
    }

    #[test]
    fn refuses_inputs_that_cannot_be_traded() {
        assert!(size_from_risk(&input(0.0, 2.0, 100.0, 3)).is_err());
        assert!(size_from_risk(&input(100.0, 0.0, 100.0, 3)).is_err());
        assert!(size_from_risk(&input(100.0, 120.0, 100.0, 3)).is_err());
        assert!(size_from_risk(&input(100.0, 2.0, 0.0, 3)).is_err());
        assert!(size_from_risk(&RiskInput {
            leverage: 0.0,
            ..input(100.0, 2.0, 100.0, 3)
        })
        .is_err());
        // $0.10 risk on a 5% stop is a $2 position: below the exchange minimum.
        let error = size_from_risk(&input(0.1, 5.0, 100.0, 3)).unwrap_err();
        assert!(error.contains("$10 minimum"), "{error}");
        // Less than one whole contract.
        assert!(size_from_risk(&input(1.0, 50.0, 1_000.0, 0)).is_err());
    }

    #[test]
    fn pair_size_adds_only_exit_fees() {
        let r = pair_size_from_risk(&PairRiskInput {
            risk_usd: 50.0,
            stop_pct: 0.5,
            beta: 1.0,
            exit_fee_a: 0.00011, // growth-mode taker 0.9 + builder 0.2 bps
            exit_fee_b: 0.00011,
            leverage_a: 10.0,
            leverage_b: 20.0,
        })
        .unwrap();
        // 50 / (0.005 + 0.00022) = 9,578.5 per leg.
        assert!(
            (r.usd_per_leg - 9_578.544).abs() < 0.01,
            "{}",
            r.usd_per_leg
        );
        assert!((r.margin_usd - (r.usd_per_leg / 10.0 + r.usd_per_leg / 20.0)).abs() < 1e-9);
        assert!((r.exit_fees_usd - r.usd_per_leg * 0.00022).abs() < 1e-9);
        // Beta scales leg B.
        let r = pair_size_from_risk(&PairRiskInput {
            risk_usd: 50.0,
            stop_pct: 1.0,
            beta: 0.5,
            exit_fee_a: 0.0,
            exit_fee_b: 0.0,
            leverage_a: 5.0,
            leverage_b: 5.0,
        })
        .unwrap();
        assert!((r.usd_per_leg - 5_000.0).abs() < 1e-9);
        assert!((r.notional_b_usd - 2_500.0).abs() < 1e-9);
        assert!(pair_size_from_risk(&PairRiskInput {
            risk_usd: 0.01,
            ..PairRiskInput {
                risk_usd: 1.0,
                stop_pct: 1.0,
                beta: 1.0,
                exit_fee_a: 0.0,
                exit_fee_b: 0.0,
                leverage_a: 1.0,
                leverage_b: 1.0
            }
        })
        .is_err());
    }
    fn plan(size_by: SizeBy) -> PlanInput {
        PlanInput {
            is_buy: true,
            size_by,
            entry_px: 100.0,
            stop_px: Some(98.0),
            tp_px: Some(106.0),
            equity_usd: Some(10_000.0),
            available_usd: Some(1_000.0),
            sz_decimals: 2,
            leverage: 10.0,
            max_leverage: 20.0,
            entry_fee: 0.00015,
            exit_fee: 0.0005,
            slippage_bps: 10.0,
        }
    }

    /// Risk $: the size whose loss at the stop - the move, both fees, the slippage buffer - is the
    /// risk, worked out by hand.
    #[test]
    fn risk_mode_follows_the_formula() {
        let out = plan_order(&plan(SizeBy::RiskUsd(100.0))).unwrap();
        // per coin: 2 + 100 x 0.00015 + 98 x (0.0005 + 0.001) = 2.162
        let per_coin = 2.0 + 100.0 * 0.00015 + 98.0 * (0.0005 + 0.001);
        let expected = px::round_sz(px::from_f64(100.0 / per_coin), 2);
        assert_eq!(out.size, px::wire(expected));
        let loss = out.est_max_loss_usd.unwrap();
        assert!(loss <= 100.0 && loss > 99.0, "{loss}");
        assert!((out.required_margin_usd - out.notional_usd / 10.0).abs() < 1e-9);
        // reward at 106: 6 - 100 x 0.00015 - 106 x 0.0005 per coin
        let reward = (6.0 - 0.015 - 0.053) * px::to_f64(expected);
        assert!((out.reward_usd.unwrap() - reward).abs() < 1e-9);
        assert!((out.rr.unwrap() - reward / loss).abs() < 1e-9);
        assert_eq!(out.margin_ok, Some(true));
    }

    #[test]
    fn every_way_of_giving_the_size() {
        let pct = plan_order(&plan(SizeBy::RiskPctEquity(1.0))).unwrap();
        let usd = plan_order(&plan(SizeBy::RiskUsd(100.0))).unwrap();
        assert_eq!(pct.size, usd.size, "1% of $10,000 is $100");
        let notional = plan_order(&plan(SizeBy::NotionalUsd(2_500.0))).unwrap();
        assert_eq!(notional.size, "25");
        let size = plan_order(&plan(SizeBy::Size(25.0))).unwrap();
        assert_eq!(size.notional_usd, 2_500.0);
        assert!(
            size.est_max_loss_usd.is_some(),
            "the loss is shown in every mode with a stop"
        );
        let no_stop = PlanInput {
            stop_px: None,
            ..plan(SizeBy::Size(25.0))
        };
        let out = plan_order(&no_stop).unwrap();
        assert_eq!((out.est_max_loss_usd, out.rr), (None, None));
        assert!(plan_order(&PlanInput {
            stop_px: None,
            ..plan(SizeBy::RiskUsd(100.0))
        })
        .unwrap_err()
        .contains("stop-loss"));
    }

    #[test]
    fn what_cannot_be_planned_is_refused_and_doubts_are_said() {
        let wrong_side = PlanInput {
            stop_px: Some(101.0),
            ..plan(SizeBy::RiskUsd(100.0))
        };
        assert!(plan_order(&wrong_side)
            .unwrap_err()
            .contains("below the entry"));
        let too_much = PlanInput {
            leverage: 25.0,
            ..plan(SizeBy::Size(1.0))
        };
        assert!(plan_order(&too_much)
            .unwrap_err()
            .contains("maximum of 20x"));
        assert!(plan_order(&PlanInput {
            equity_usd: None,
            ..plan(SizeBy::RiskPctEquity(1.0))
        })
        .unwrap_err()
        .contains("equity"));
        let big = plan_order(&plan(SizeBy::NotionalUsd(50_000.0))).unwrap();
        assert_eq!(big.margin_ok, Some(false));
        assert!(big.warnings.iter().any(|w| w.contains("of margin at 10x")));
        let small = plan_order(&plan(SizeBy::NotionalUsd(5.0))).unwrap();
        assert!(small.warnings.iter().any(|w| w.contains("$10 minimum")));
        let far = PlanInput {
            stop_px: Some(89.0),
            ..plan(SizeBy::RiskUsd(100.0))
        };
        assert!(plan_order(&far)
            .unwrap()
            .warnings
            .iter()
            .any(|w| w.contains("liquidation")));
        let short = PlanInput {
            is_buy: false,
            stop_px: Some(102.0),
            tp_px: Some(94.0),
            ..plan(SizeBy::RiskUsd(100.0))
        };
        assert!(plan_order(&short).unwrap().rr.unwrap() > 2.5);
    }
}
