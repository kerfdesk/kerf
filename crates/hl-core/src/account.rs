// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Account abstraction modes, and how much collateral each one leaves available.
//!
//! `{"type": "userAbstraction", "user": "0x..."}` answers with a bare string: `"disabled"`
//! (standard, shown as Manual), `"unifiedAccount"`, `"portfolioMargin"`, `"default"` (never set)
//! or `"dexAbstraction"` (discontinued).
//!
//! - Manual: every perp dex has its own margin. `clearinghouseState` (one request per dex) holds
//!   each dex's account value and withdrawable amount; spot is separate.
//! - Unified / Portfolio Margin: one balance per collateral token, shared by spot and every perp
//!   dex quoted in that token. The docs: "For API users, unified account and portfolio margin
//!   show all balances and holds in the spot clearinghouse state. Individual perp dex user states
//!   are not meaningful." Positions are still listed per dex.
//! - `"default"` says nothing by itself (accounts created since early 2026 behave as unified,
//!   older ones as standard), so the balances decide.
//! - A mode not read (yet) is no guess: the balances are read the conservative, standard way
//!   (spot USDC pays for spot, each perp dex's collateral margins its perps), and the mode stays
//!   `Unknown` where it is shown. One figure is the exception: when the perps wallet reads zero
//!   and the USDC sits in spot - exactly how a unified account reads - `collateral_usd` and
//!   `available_usd` are that spot balance, not `$0`. The desk sizes orders from them, and an
//!   equity of zero for the seconds the mode takes to arrive (or for as long as that one read
//!   fails) would size every order to nothing. Nothing is pooled on it: a carry still waits for
//!   the mode.
//! - A builder address accrues builder fees only in standard mode, with at least 100 USDC of
//!   perps account value.
//! - `spotClearinghouseState` lists `balances[]` of `{coin, token, total, hold, entryNtl}`; what
//!   is free to trade or to sell is `total - hold`.
//! - A Cash & Carry needs USDC on both sides: to buy the token on spot and as margin for the
//!   perp short. Manual keeps the two apart (the docs: "separate perp and spot balances"), so
//!   each side must be funded; Unified / Portfolio Margin pay for both from one balance.

use serde::Serialize;
use serde_json::Value;

/// Spot token index of USDC.
pub const USDC_TOKEN: u64 = 0;
/// A builder needs this much perps account value to accrue builder fees.
pub const BUILDER_MIN_PERPS_USD: f64 = 100.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountMode {
    /// standard (`"disabled"`): margin per perp dex
    Manual,
    Unified,
    PortfolioMargin,
    /// never set (`"default"`)
    Default,
    /// discontinued (`"dexAbstraction"`)
    DexAbstraction,
    #[default]
    Unknown,
}

impl AccountMode {
    /// From the `userAbstraction` answer (a bare JSON string).
    pub fn from_wire(value: &Value) -> AccountMode {
        match value.as_str().unwrap_or_default() {
            "disabled" => AccountMode::Manual,
            "unifiedAccount" => AccountMode::Unified,
            "portfolioMargin" => AccountMode::PortfolioMargin,
            "default" => AccountMode::Default,
            "dexAbstraction" => AccountMode::DexAbstraction,
            _ => AccountMode::Unknown,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            AccountMode::Manual => "Manual",
            AccountMode::Unified => "Unified",
            AccountMode::PortfolioMargin => "Portfolio Margin",
            AccountMode::Default => "Default (not set)",
            AccountMode::DexAbstraction => "DEX abstraction (discontinued)",
            AccountMode::Unknown => "unknown",
        }
    }

    /// Balances live in the spot clearinghouse (one per collateral token).
    pub fn pools_collateral(self) -> bool {
        matches!(self, AccountMode::Unified | AccountMode::PortfolioMargin)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TokenBalance {
    pub coin: String,
    pub token: u64,
    pub total: f64,
    pub hold: f64,
    /// what the balance cost, USD (`entryNtl`)
    pub entry_ntl: f64,
}

impl TokenBalance {
    /// Not held by resting orders or margin: free to trade, sell or move.
    pub fn available(&self) -> f64 {
        (self.total - self.hold).max(0.0)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AccountBalance {
    /// the mode as Hyperliquid reports it
    pub mode: AccountMode,
    /// how the balances are read: Manual, Unified or Portfolio Margin (`Default` resolved), or
    /// `Unknown` while the mode is not read (read like Manual)
    pub effective: AccountMode,
    /// collateral of USDC-quoted markets, USD
    pub collateral_usd: Option<f64>,
    /// free to open new positions on USDC-quoted markets, USD
    pub available_usd: Option<f64>,
    /// Manual: the sum of every perp dex's account value
    pub perps_value_usd: Option<f64>,
    /// Manual: account value per perp dex (`""` = the validator dex)
    pub per_dex: Vec<(String, f64)>,
    /// spot balances (Unified / Portfolio Margin: the collateral itself)
    pub spot: Vec<TokenBalance>,
    /// USDC free to buy spot with: `total - hold` of the spot balance. Unified / Portfolio
    /// Margin: the one pool, the same number as `perps_available`.
    pub spot_usdc_available: Option<f64>,
    /// collateral free to margin a validator perp: Manual, the validator dex's withdrawable
    /// amount; Unified / Portfolio Margin, the one pool
    pub perps_available: Option<f64>,
    /// portfolio margin ratio, when the exchange reports one (liquidation above 0.95)
    pub portfolio_margin_ratio: Option<f64>,
    pub note: Option<String>,
}

impl AccountBalance {
    /// Whether the account can pay for a Cash & Carry: `spot_usd` of USDC to buy the token and
    /// `perp_margin_usd` of collateral behind the perp short. Unified / Portfolio Margin: one pool
    /// must cover the sum. Manual: spot USDC must cover the spot leg and the perps account the
    /// margin, since nothing moves between the two by itself. The error names the side that is
    /// short, by how much, and what to do about it.
    pub fn carry_funds(&self, spot_usd: f64, perp_margin_usd: f64) -> Result<(), String> {
        let usable = |v: f64| v.is_finite() && v >= 0.0;
        if !usable(spot_usd) || !usable(perp_margin_usd) {
            return Err("the size of the carry is not a usable number".into());
        }
        // float noise of a sum of balances is not a shortfall
        let short = |need: f64, have: f64| if need > have + 1e-9 { need - have } else { 0.0 };
        if self.effective.pools_collateral() {
            let free = self
                .available_usd
                .ok_or("the account balance has not been read yet")?;
            let need = spot_usd + perp_margin_usd;
            let missing = short(need, free);
            if missing > 0.0 {
                return Err(format!(
                    "The {} balance is short by ${missing:.2}: the carry needs ${need:.2} (${spot_usd:.2} for the spot leg and ${perp_margin_usd:.2} of perp margin) and ${free:.2} is free - add USDC or lower the size",
                    self.effective.label()
                ));
            }
            return Ok(());
        }
        let spot_free = self
            .spot_usdc_available
            .ok_or("the spot balance has not been read yet")?;
        let perps_free = self
            .perps_available
            .ok_or("the perps balance has not been read yet")?;
        let (spot_short, perps_short) = (
            short(spot_usd, spot_free),
            short(perp_margin_usd, perps_free),
        );
        match (spot_short > 0.0, perps_short > 0.0) {
            (false, false) => Ok(()),
            (true, true) => Err(format!("Spot USDC is short by ${spot_short:.2} and perps collateral by ${perps_short:.2}: add USDC or lower the size")),
            (true, false) => {
                let spare = perps_free - perp_margin_usd;
                Err(if spare + 1e-9 >= spot_short {
                    format!("Spot USDC is short by ${spot_short:.2}: move USDC from the perps account to spot, or lower the size")
                } else {
                    format!("Spot USDC is short by ${spot_short:.2} and the perps account can spare only ${spare:.2}: add USDC or lower the size")
                })
            }
            (false, true) => {
                let spare = spot_free - spot_usd;
                Err(if spare + 1e-9 >= perps_short {
                    format!("Perps collateral is short by ${perps_short:.2}: move USDC from spot to the perps account, or lower the size")
                } else {
                    format!("Perps collateral is short by ${perps_short:.2} and spot can spare only ${spare:.2}: add USDC or lower the size")
                })
            }
        }
    }
}

fn num(value: &Value) -> Option<f64> {
    match value {
        Value::String(s) => s.parse().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v: &f64| v.is_finite())
}

pub fn spot_balances(spot: &Value) -> Vec<TokenBalance> {
    spot["balances"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|b| {
                    Some(TokenBalance {
                        coin: b["coin"].as_str()?.to_string(),
                        token: b["token"].as_u64().unwrap_or(u64::MAX),
                        total: num(&b["total"])?,
                        hold: num(&b["hold"]).unwrap_or(0.0),
                        entry_ntl: num(&b["entryNtl"]).unwrap_or(0.0),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

// Unified was read on a live testnet account; Portfolio Margin has not been exercised live.
/// `perp_states` are `(dex, clearinghouseState)` pairs (`""` = the validator dex); `spot` is the
/// `spotClearinghouseState` answer, when fetched.
pub fn aggregate(
    mode: AccountMode,
    perp_states: &[(String, Value)],
    spot: Option<&Value>,
) -> AccountBalance {
    let per_dex: Vec<(String, f64)> = perp_states
        .iter()
        .filter_map(|(dex, state)| {
            num(&state["marginSummary"]["accountValue"]).map(|v| (dex.clone(), v))
        })
        .collect();
    let withdrawable: f64 = perp_states
        .iter()
        .filter_map(|(_, state)| num(&state["withdrawable"]))
        .sum();
    let perps_value = (!per_dex.is_empty()).then(|| per_dex.iter().map(|(_, v)| *v).sum::<f64>());
    let balances = spot.map(spot_balances).unwrap_or_default();
    let usdc = balances
        .iter()
        .find(|b| b.token == USDC_TOKEN || b.coin == "USDC");
    let portfolio_margin_ratio = spot.and_then(|s| num(&s["portfolioMarginRatio"]));

    let (effective, note) = match mode {
        AccountMode::Unified | AccountMode::PortfolioMargin => (mode, None),
        AccountMode::Manual => (AccountMode::Manual, None),
        // Not read, or an answer this version does not know: nothing is pooled on a guess (a
        // standard account with an empty perps wallet would lend its spot USDC to a perp margin).
        AccountMode::Unknown => (
            AccountMode::Unknown,
            Some("account mode not read yet: balances read as a standard account".to_string()),
        ),
        AccountMode::Default | AccountMode::DexAbstraction => {
            // The label does not tell: a balance in spot with nothing in the perps account means
            // the account trades unified; otherwise it trades like a standard account.
            let in_spot = usdc.map(|b| b.total).unwrap_or(0.0);
            // margin parked on a HIP-3 dex counts too (Manual mode needs collateral per dex)
            if in_spot > 0.0 && perps_value.unwrap_or(0.0) <= 0.01 {
                (
                    AccountMode::Unified,
                    Some(
                        "mode not set: the balance sits in spot, so it trades as a unified account"
                            .to_string(),
                    ),
                )
            } else {
                (
                    AccountMode::Manual,
                    Some("mode not set: read as a standard (Manual) account".to_string()),
                )
            }
        }
    };
    // free spot USDC: nothing listed in a fetched state is an empty wallet, not an unknown one
    let spot_free = usdc.map(TokenBalance::available).or(spot.map(|_| 0.0));
    // The mode is not read and the account reads the way a unified one does: an empty perps
    // wallet, the balance in spot. Its figure is that balance (see the module notes).
    let reads_unified = effective == AccountMode::Unknown
        && usdc.is_some_and(|b| b.total > 0.0)
        && perps_value.unwrap_or(0.0) <= 0.01;
    let note = if reads_unified {
        Some(
            "account mode not read yet: the perps wallet is empty and the balance sits in spot, so the spot USDC is shown as the account's balance (as on a unified account)"
                .to_string(),
        )
    } else {
        note
    };
    let (collateral_usd, available_usd) = if effective.pools_collateral() {
        match usdc {
            Some(b) => (Some(b.total), spot_free),
            None if spot.is_some() => (Some(0.0), Some(0.0)),
            None => (None, None),
        }
    } else if reads_unified {
        (usdc.map(|b| b.total), spot_free)
    } else {
        (
            perps_value,
            (!perp_states.is_empty()).then_some(withdrawable),
        )
    };
    let (spot_usdc_available, perps_available) = if effective.pools_collateral() {
        (available_usd, available_usd)
    } else {
        // a carry shorts a validator perp, and in Manual mode every dex has its own margin
        let validator = perp_states
            .iter()
            .find(|(dex, _)| dex.is_empty())
            .and_then(|(_, state)| num(&state["withdrawable"]));
        (spot_free, validator.map(|free| free.max(0.0)))
    };
    AccountBalance {
        mode,
        effective,
        collateral_usd,
        available_usd,
        perps_value_usd: perps_value,
        per_dex,
        spot: balances,
        spot_usdc_available,
        perps_available,
        portfolio_margin_ratio,
        note,
    }
}

/// Pre-check behind `verify-builder`: can this builder address accrue fees at all?
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BuilderCheck {
    pub mode: AccountMode,
    pub perps_value_usd: Option<f64>,
    /// blocking: builder fees would not reach the builder
    pub problems: Vec<String>,
    /// worth knowing, not blocking
    pub warnings: Vec<String>,
}

impl BuilderCheck {
    pub fn ok(&self) -> bool {
        self.problems.is_empty()
    }
}

/// Needs standard (Manual) mode and at least 100 USDC of perps account value. `mode` is the
/// `userAbstraction` answer, `perps_state` the validator dex's `clearinghouseState` (`None` when
/// a request failed).
pub fn check_builder(mode: Option<&Value>, perps_state: Option<&Value>) -> BuilderCheck {
    let mode = mode
        .map(AccountMode::from_wire)
        .unwrap_or(AccountMode::Unknown);
    let perps_value_usd = perps_state.and_then(|s| num(&s["marginSummary"]["accountValue"]));
    let mut problems = Vec::new();
    let mut warnings = Vec::new();
    match mode {
        AccountMode::Manual => {}
        AccountMode::Unified | AccountMode::PortfolioMargin | AccountMode::DexAbstraction => problems.push(format!(
            "the builder account is in {} mode: Hyperliquid pays builder fees only to accounts in standard (Manual) mode - switch the builder account to Manual (standard) in its account settings",
            mode.label()
        )),
        AccountMode::Default => warnings.push(
            "the builder account never set its abstraction mode: Hyperliquid requires standard mode for builder fees - set it to Manual (standard) explicitly to be sure".to_string(),
        ),
        AccountMode::Unknown => warnings.push("could not read the builder account's abstraction mode".to_string()),
    }
    match perps_value_usd {
        Some(value) if value < BUILDER_MIN_PERPS_USD => problems.push(format!(
            "the builder account has ${value:.2} of perps account value: builder fees need at least {BUILDER_MIN_PERPS_USD:.0} USDC in the builder's perps account (spot balances do not count)"
        )),
        Some(_) => {}
        None => warnings.push("could not read the builder account's perps balance".to_string()),
    }
    BuilderCheck {
        mode,
        perps_value_usd,
        problems,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn perps(value: &str, withdrawable: &str) -> Value {
        json!({ "marginSummary": { "accountValue": value, "totalNtlPos": "0.0" }, "withdrawable": withdrawable, "assetPositions": [] })
    }

    fn spot(total: &str, hold: &str) -> Value {
        json!({ "balances": [
            { "coin": "USDC", "token": 0, "total": total, "hold": hold, "entryNtl": "0.0" },
            { "coin": "USDT0", "token": 268, "total": "25.0", "hold": "0.0", "entryNtl": "25.0" }
        ] })
    }

    #[test]
    fn modes_parse_bare_string() {
        assert_eq!(
            AccountMode::from_wire(&json!("disabled")),
            AccountMode::Manual
        );
        assert_eq!(
            AccountMode::from_wire(&json!("unifiedAccount")),
            AccountMode::Unified
        );
        assert_eq!(
            AccountMode::from_wire(&json!("portfolioMargin")),
            AccountMode::PortfolioMargin
        );
        assert_eq!(
            AccountMode::from_wire(&json!("default")),
            AccountMode::Default
        );
        assert_eq!(
            AccountMode::from_wire(&json!("dexAbstraction")),
            AccountMode::DexAbstraction
        );
        assert_eq!(AccountMode::from_wire(&json!(null)), AccountMode::Unknown);
        assert_eq!(
            AccountMode::from_wire(&json!("somethingNew")),
            AccountMode::Unknown
        );
    }

    #[test]
    fn collateral_source_per_mode() {
        // Manual: the perps accounts of each dex hold the collateral; spot does not count.
        let states = vec![
            (String::new(), perps("1500.0", "1200.0")),
            ("xyz".to_string(), perps("300.0", "250.0")),
        ];
        let manual = aggregate(AccountMode::Manual, &states, Some(&spot("999.0", "0.0")));
        assert_eq!(manual.effective, AccountMode::Manual);
        assert_eq!(
            manual.collateral_usd,
            Some(1800.0),
            "every perp dex's account value"
        );
        assert_eq!(
            manual.available_usd,
            Some(1450.0),
            "every perp dex's withdrawable amount"
        );
        assert_eq!(
            manual.per_dex,
            vec![(String::new(), 1500.0), ("xyz".to_string(), 300.0)]
        );

        // Unified: the per-dex perp states read zero; USDC in spot is the collateral.
        let empty = vec![
            (String::new(), perps("0.0", "0.0")),
            ("xyz".to_string(), perps("0.0", "0.0")),
        ];
        let unified = aggregate(AccountMode::Unified, &empty, Some(&spot("2400.0", "350.0")));
        assert_eq!(unified.effective, AccountMode::Unified);
        assert_eq!(unified.collateral_usd, Some(2400.0));
        assert_eq!(
            unified.available_usd,
            Some(2050.0),
            "total minus the margin held"
        );
        assert_eq!(
            unified.spot.len(),
            2,
            "other collateral tokens are listed too"
        );

        // Portfolio margin: the same source, plus the ratio when it is reported.
        let mut pm_spot = spot("5000.0", "4000.0");
        pm_spot["portfolioMarginRatio"] = json!("0.42");
        let pm = aggregate(AccountMode::PortfolioMargin, &empty, Some(&pm_spot));
        assert_eq!(
            (pm.collateral_usd, pm.available_usd),
            (Some(5000.0), Some(1000.0))
        );
        assert_eq!(pm.portfolio_margin_ratio, Some(0.42));
        // A hold larger than the total never shows a negative availability.
        assert_eq!(
            aggregate(AccountMode::Unified, &empty, Some(&spot("10.0", "12.0"))).available_usd,
            Some(0.0)
        );
    }

    #[test]
    fn spot_balances_keep_entry_and_free_amount() {
        let state = json!({ "balances": [
            { "coin": "USDC", "token": 0, "total": "1500.25", "hold": "300.0", "entryNtl": "0.0" },
            { "coin": "HYPE", "token": 150, "total": "12.4975", "hold": "12.49", "entryNtl": "756.61" },
            { "coin": "UBTC", "token": 197, "total": "0.01", "hold": "0.02" },
            { "coin": "BROKEN", "token": 7 }
        ] });
        let balances = spot_balances(&state);
        assert_eq!(balances.len(), 3, "an entry without a total is skipped");
        assert_eq!(
            (balances[0].available(), balances[0].entry_ntl),
            (1200.25, 0.0)
        );
        assert_eq!(
            (
                balances[1].coin.as_str(),
                balances[1].token,
                balances[1].entry_ntl
            ),
            ("HYPE", 150, 756.61)
        );
        assert!(
            (balances[1].available() - 0.0075).abs() < 1e-12,
            "what resting sell orders do not hold"
        );
        assert_eq!(
            (balances[2].available(), balances[2].entry_ntl),
            (0.0, 0.0),
            "never negative; a missing entryNtl reads 0"
        );
    }

    #[test]
    fn carry_funds_in_a_standard_account() {
        // Manual: the spot wallet buys the token, the validator dex margins the short. Margin
        // parked on a HIP-3 dex does not count for either.
        let states = vec![
            (String::new(), perps("1500.0", "1200.0")),
            ("xyz".to_string(), perps("300.0", "250.0")),
        ];
        let manual = aggregate(AccountMode::Manual, &states, Some(&spot("2000.0", "500.0")));
        assert_eq!(
            (manual.spot_usdc_available, manual.perps_available),
            (Some(1500.0), Some(1200.0))
        );
        assert_eq!(
            manual.available_usd,
            Some(1450.0),
            "unchanged: every perp dex's withdrawable amount"
        );
        assert_eq!(
            manual.carry_funds(1500.0, 1200.0),
            Ok(()),
            "exactly enough on both sides"
        );
        assert_eq!(manual.carry_funds(0.0, 0.0), Ok(()));

        let err = |spot_usd: f64, margin: f64| manual.carry_funds(spot_usd, margin).unwrap_err();
        assert_eq!(err(1912.5, 300.0), "Spot USDC is short by $412.50: move USDC from the perps account to spot, or lower the size");
        assert_eq!(err(1000.0, 1250.0), "Perps collateral is short by $50.00: move USDC from spot to the perps account, or lower the size");
        // The other side cannot cover the gap: a transfer would not help.
        assert_eq!(err(2500.0, 1000.0), "Spot USDC is short by $1000.00 and the perps account can spare only $200.00: add USDC or lower the size");
        assert_eq!(err(1400.0, 1500.0), "Perps collateral is short by $300.00 and spot can spare only $100.00: add USDC or lower the size");
        assert_eq!(err(1600.0, 1300.0), "Spot USDC is short by $100.00 and perps collateral by $100.00: add USDC or lower the size");

        // No USDC listed in a fetched spot state is an empty wallet.
        let no_usdc = aggregate(
            AccountMode::Manual,
            &states,
            Some(&json!({ "balances": [] })),
        );
        assert_eq!(no_usdc.spot_usdc_available, Some(0.0));
        assert!(no_usdc
            .carry_funds(100.0, 20.0)
            .unwrap_err()
            .starts_with("Spot USDC is short by $100.00: move USDC from the perps account"));
        // Balances that were never read are not taken for zero, and not for enough either.
        let unread = aggregate(AccountMode::Manual, &states, None);
        assert_eq!(
            unread.carry_funds(100.0, 20.0).unwrap_err(),
            "the spot balance has not been read yet"
        );
        let no_perps = aggregate(
            AccountMode::Manual,
            &[("xyz".to_string(), perps("300.0", "250.0"))],
            Some(&spot("2000.0", "0.0")),
        );
        assert_eq!(
            no_perps.carry_funds(100.0, 20.0).unwrap_err(),
            "the perps balance has not been read yet"
        );
        assert!(AccountBalance::default().carry_funds(100.0, 20.0).is_err());
    }

    #[test]
    fn carry_funds_in_a_unified_account() {
        // One pool pays for the token and margins the short.
        let empty = vec![(String::new(), perps("0.0", "0.0"))];
        let unified = aggregate(AccountMode::Unified, &empty, Some(&spot("2400.0", "350.0")));
        assert_eq!(
            (unified.spot_usdc_available, unified.perps_available),
            (Some(2050.0), Some(2050.0)),
            "the same pool"
        );
        assert_eq!(unified.carry_funds(1800.0, 250.0), Ok(()));
        assert_eq!(
            unified.carry_funds(1800.0, 662.5).unwrap_err(),
            "The Unified balance is short by $412.50: the carry needs $2462.50 ($1800.00 for the spot leg and $662.50 of perp margin) and $2050.00 is free - add USDC or lower the size"
        );
        // What Manual would refuse (spot alone is short) is fine here, and the other way round.
        assert_eq!(unified.carry_funds(2000.0, 50.0), Ok(()));
        let pm = aggregate(
            AccountMode::PortfolioMargin,
            &empty,
            Some(&spot("5000.0", "4000.0")),
        );
        assert!(pm
            .carry_funds(900.0, 150.0)
            .unwrap_err()
            .starts_with("The Portfolio Margin balance is short by $50.00"));
        assert_eq!(
            aggregate(AccountMode::Unified, &[], None)
                .carry_funds(10.0, 2.0)
                .unwrap_err(),
            "the account balance has not been read yet"
        );
        for (spot_usd, margin) in [
            (f64::NAN, 1.0),
            (10.0, f64::INFINITY),
            (-10.0, 1.0),
            (10.0, -1.0),
        ] {
            assert!(
                unified.carry_funds(spot_usd, margin).is_err(),
                "{spot_usd} {margin}"
            );
        }
    }

    #[test]
    fn unset_mode_follows_the_balance() {
        let empty = vec![(String::new(), perps("0.0", "0.0"))];
        let in_spot = aggregate(AccountMode::Default, &empty, Some(&spot("800.0", "0.0")));
        assert_eq!(in_spot.effective, AccountMode::Unified);
        assert_eq!(in_spot.available_usd, Some(800.0));
        assert!(in_spot
            .note
            .as_deref()
            .unwrap_or_default()
            .contains("unified"));
        // The HLP-like case: money in the perps account, nothing in spot -> standard.
        let funded = vec![(String::new(), perps("8596870.0", "1000.0"))];
        let standard = aggregate(
            AccountMode::Default,
            &funded,
            Some(&json!({ "balances": [] })),
        );
        assert_eq!(standard.effective, AccountMode::Manual);
        assert_eq!(standard.collateral_usd, Some(8_596_870.0));
        // Nothing fetched yet: nothing claimed.
        let nothing = aggregate(AccountMode::Unified, &[], None);
        assert_eq!(
            (nothing.collateral_usd, nothing.available_usd),
            (None, None)
        );
    }

    /// A mode not read yet (or not understood) pools nothing: a standard account with its USDC in
    /// spot and an empty perps wallet must not pass a carry on its spot USDC as perp margin. The
    /// balances read the standard way and the mode stays unknown for the header. The one figure
    /// that follows the balance is the account's own (v1.1.4): with an empty perps wallet and
    /// the USDC in spot it is that USDC, never `$0`.
    #[test]
    fn unknown_mode_reads_balances_as_standard() {
        let empty_perps = vec![(String::new(), perps("0.0", "0.0"))];
        let balance = aggregate(
            AccountMode::Unknown,
            &empty_perps,
            Some(&spot("1000.0", "0.0")),
        );
        assert_eq!(balance.effective, AccountMode::Unknown);
        assert!(!balance.effective.pools_collateral());
        assert_eq!(
            (balance.spot_usdc_available, balance.perps_available),
            (Some(1000.0), Some(0.0))
        );
        assert_eq!(
            (balance.collateral_usd, balance.available_usd),
            (Some(1000.0), Some(1000.0)),
            "the balance sits in spot: that is the account's figure, not $0"
        );
        assert!(balance
            .carry_funds(100.0, 10.0)
            .unwrap_err()
            .starts_with("Perps collateral is short by $10.00"));
        assert!(
            balance
                .note
                .as_deref()
                .is_some_and(|n| n.contains("not read")),
            "{balance:?}"
        );
        // money in both wallets: the standard rule pays a carry from each
        let funded = aggregate(
            AccountMode::Unknown,
            &[(String::new(), perps("500.0", "500.0"))],
            Some(&spot("1000.0", "0.0")),
        );
        assert_eq!(funded.carry_funds(100.0, 10.0), Ok(()));
        // "default" (never set) is an answer: the balances still decide, as documented
        assert_eq!(
            aggregate(
                AccountMode::Default,
                &empty_perps,
                Some(&spot("1000.0", "0.0"))
            )
            .effective,
            AccountMode::Unified
        );
    }

    #[test]
    fn builder_precheck_messages() {
        let ok = check_builder(Some(&json!("disabled")), Some(&perps("150.0", "150.0")));
        assert!(ok.ok() && ok.warnings.is_empty(), "{ok:?}");
        let poor = check_builder(Some(&json!("disabled")), Some(&perps("42.5", "42.5")));
        assert!(
            !poor.ok()
                && poor.problems[0].contains("$42.50")
                && poor.problems[0].contains("100 USDC"),
            "{poor:?}"
        );
        let unified = check_builder(Some(&json!("unifiedAccount")), Some(&perps("0.0", "0.0")));
        assert_eq!(
            unified.problems.len(),
            2,
            "wrong mode and no perps balance: {unified:?}"
        );
        assert!(unified.problems[0].contains("Unified") && unified.problems[0].contains("Manual"));
        let unset = check_builder(Some(&json!("default")), Some(&perps("500.0", "500.0")));
        assert!(
            unset.ok() && unset.warnings[0].contains("standard"),
            "{unset:?}"
        );
        let blind = check_builder(None, None);
        assert!(blind.ok() && blind.warnings.len() == 2, "{blind:?}");
    }
}
