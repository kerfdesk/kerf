// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `kerf cost reconcile --address 0x...`: an account's fees as Hyperliquid reports them against
//! the fee formula, fill by fill (`hl_core::reconcile`, which prices with the one calculation of
//! execution cost, `hl_core::cost`).
//!
//! Public reads only: `userFees`, `userFillsByTime` and the lists of markets. No key, nothing
//! signed, nothing sent to the exchange but `info` requests; the address is any account's.
//!
//! How far back it goes is the exchange's limit, not this command's: `userFillsByTime` answers at
//! most 2000 fills a request, read here page after page from the account's oldest fill the
//! exchange still answers to its newest (`--max-fills` stops earlier: the report then says so).

use crate::cli::{api_failure, client_for};
use anyhow::{anyhow, Context, Result};
use clap::{Args, Subcommand};
use hl_core::client::HlClient;
use hl_core::hip3::{self, DiscoverOptions};
use hl_core::reconcile::{self, MarketFacts, Report, FILLS_PER_PAGE, TOKEN_FEE_DECIMALS};
use hl_core::signing::Address;
use hl_core::Network;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Args, Debug, PartialEq)]
pub struct CostArgs {
    #[command(subcommand)]
    pub command: CostCommand,
}

#[derive(Subcommand, Debug, PartialEq)]
pub enum CostCommand {
    /// Check an account's fees against the fee formula, fill by fill (public reads only)
    Reconcile(ReconcileArgs),
}

#[derive(Args, Debug, PartialEq)]
pub struct ReconcileArgs {
    /// The account's address (0x and 40 hex digits). Public data: no key, nothing signed
    #[arg(long)]
    pub address: String,
    /// testnet or mainnet
    #[arg(long, default_value = "mainnet", value_parser = crate::app::network_arg)]
    pub network: Network,
    /// Also write the report as JSON to this file (it does not hold the address)
    #[arg(long)]
    pub out: Option<PathBuf>,
    /// Read only the fills of the last N days (default: everything the exchange answers)
    #[arg(long)]
    pub days: Option<u64>,
    /// Stop after this many fills, oldest first (a page of 2000 takes a few seconds)
    #[arg(long, default_value_t = 200_000)]
    pub max_fills: usize,
}

pub async fn run(args: &CostArgs) -> Result<()> {
    match &args.command {
        CostCommand::Reconcile(args) => reconcile_account(args).await,
    }
}

/// Every fill of the account the exchange still answers from `start` on, oldest first: pages of
/// `userFillsByTime`, each starting at the last millisecond of the one before (a fill on that
/// millisecond is read twice and kept once), until a page comes back short. The second answer:
/// whether `max_fills` stopped the reading before that.
async fn read_fills(
    client: &HlClient,
    user: &Address,
    network: Network,
    mut start: u64,
    max_fills: usize,
) -> Result<(Vec<Value>, bool)> {
    let mut all: Vec<Value> = Vec::new();
    let mut seen: HashSet<(u64, u64)> = HashSet::new();
    let mut truncated = false;
    for page in 0usize.. {
        if all.len() >= max_fills {
            truncated = true;
            break;
        }
        if page > 0 {
            // A full page weighs 120 of the 1200 a minute an IP may spend on `info`: the first
            // pages go out briskly, a long history at nine pages a minute.
            let pause = if page < 8 { 1_500 } else { 6_700 };
            tokio::time::sleep(Duration::from_millis(pause)).await;
            if page % 5 == 0 {
                println!("  {} fills read ...", all.len());
            }
        }
        let got: Vec<Value> = client
            .info(json!({
                "type": "userFillsByTime",
                "user": user.to_hex(),
                "startTime": start,
                "aggregateByTime": false,
            }))
            .await
            .map_err(|error| api_failure(network, "reading the account's fills", &error))?;
        let full = got.len() >= FILLS_PER_PAGE;
        let (mut fresh, mut newest) = (0usize, start);
        for fill in got {
            let (Some(tid), Some(time)) = (fill["tid"].as_u64(), fill["time"].as_u64()) else {
                continue;
            };
            newest = newest.max(time);
            if seen.insert((tid, time)) {
                fresh += 1;
                all.push(fill);
            }
        }
        if !full || fresh == 0 {
            break;
        }
        start = newest;
    }
    all.sort_by_key(|fill| fill["time"].as_u64().unwrap_or(0));
    Ok((all, truncated))
}

/// What the fee of each market the fills are on depends on: the perps of every dex the fills
/// name, and the spot pairs when there is a spot fill.
async fn read_markets(
    client: &HlClient,
    fills: &[Value],
    network: Network,
) -> Result<HashMap<String, MarketFacts>> {
    let coins: HashSet<&str> = fills.iter().filter_map(|f| f["coin"].as_str()).collect();
    let mut dexs: Vec<String> = coins
        .iter()
        .filter_map(|coin| coin.split_once(':').map(|(dex, _)| dex.to_string()))
        .collect();
    dexs.sort();
    dexs.dedup();
    let universe = hip3::discover(
        client,
        &DiscoverOptions {
            featured_dexs: dexs,
            load_all_up_to: 16,
            user: None,
        },
    )
    .await
    .map_err(|error| api_failure(network, "reading the list of markets", &error))?;
    let mut markets: HashMap<String, MarketFacts> = universe
        .markets
        .iter()
        .map(|m| {
            (
                m.coin.clone(),
                MarketFacts {
                    spot: false,
                    is_hip3: m.is_hip3,
                    deployer_fee_scale: m.deployer_fee_scale,
                    growth_mode: m.growth_mode,
                    token_fee_decimals: TOKEN_FEE_DECIMALS,
                },
            )
        })
        .collect();
    if coins
        .iter()
        .any(|coin| coin.starts_with('@') || coin.contains('/'))
    {
        let meta: Value = client
            .info(json!({ "type": "spotMeta" }))
            .await
            .map_err(|error| api_failure(network, "reading the list of spot pairs", &error))?;
        markets.extend(spot_markets(&meta));
    }
    Ok(markets)
}

/// The spot pairs of `spotMeta` by the name a fill gives them (`@index`, and `PURR/USDC` for the
/// first pair), each with the decimals a fee paid in its base token has: the token's wei
/// decimals.
fn spot_markets(meta: &Value) -> Vec<(String, MarketFacts)> {
    let wei: HashMap<u64, u32> = meta["tokens"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|token| {
            Some((
                token["index"].as_u64()?,
                u32::try_from(token["weiDecimals"].as_u64()?).ok()?,
            ))
        })
        .collect();
    meta["universe"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|pair| {
            let base = pair["tokens"][0].as_u64()?;
            let facts = MarketFacts {
                spot: true,
                is_hip3: false,
                deployer_fee_scale: 0.0,
                growth_mode: false,
                token_fee_decimals: wei.get(&base).copied().unwrap_or(TOKEN_FEE_DECIMALS),
            };
            let mut names = vec![format!("@{}", pair["index"].as_u64()?)];
            names.extend(pair["name"].as_str().map(str::to_string));
            Some(names.into_iter().map(move |name| (name, facts)))
        })
        .flatten()
        .collect()
}

async fn reconcile_account(args: &ReconcileArgs) -> Result<()> {
    let user = Address::from_hex(args.address.trim())
        .map_err(|_| anyhow!("--address is an account's address: 0x and 40 hex digits"))?;
    let network = args.network;
    let client = client_for(network)?;
    println!(
        "reading the account's fee tier and fills from {} (public data, nothing is signed)",
        network.api_url()
    );
    let user_fees: Value = client
        .info(json!({ "type": "userFees", "user": user.to_hex() }))
        .await
        .map_err(|error| api_failure(network, "reading the account's fee tier", &error))?;
    let start = args.days.map_or(0, |days| {
        hl_core::now_ms().saturating_sub(days.saturating_mul(86_400_000))
    });
    let (fills, truncated) = read_fills(&client, &user, network, start, args.max_fills).await?;
    if fills.is_empty() {
        println!("the exchange lists no fill for this account on {network}");
        return Ok(());
    }
    let markets = read_markets(&client, &fills, network).await?;
    let mut report = reconcile::reconcile(&fills, &user_fees, &|coin| markets.get(coin).copied());
    report.truncated = truncated;
    print!("{}", render(&report));
    if let Some(path) = &args.out {
        let text = serde_json::to_string_pretty(&report)?;
        std::fs::write(path, text).with_context(|| format!("writing {}", path.display()))?;
        println!("report written to {}", path.display());
    }
    Ok(())
}

/// The report in lines: the window, the totals, the days, the fills that disagree most.
pub fn render(report: &Report) -> String {
    let when = |ms: u64| crate::core::utc_iso(ms);
    let mut out = String::new();
    out.push_str(&format!(
        "fills {}  days {}  window {} .. {}\n",
        report.fills,
        report.days,
        when(report.from_ms),
        when(report.to_ms)
    ));
    if report.truncated {
        out.push_str("stopped at --max-fills: the account has newer fills that were not read\n");
    }
    out.push_str(&format!(
        "volume ${:.2}  exchange fees reported ${:.6}  by the formula ${:.6}  builder fees ${:.6}\n",
        report.notional_usd, report.reported_usd, report.expected_usd, report.builder_usd
    ));
    out.push_str(&format!(
        "difference {:+.6} USDC (sum of sizes {:.6}; the largest of one fill {:.6}; fills off by more than one unit of the fee: {})\n",
        report.diff_usd, report.abs_diff_usd, report.max_fill_diff_usd, report.fills_off
    ));
    if report.fills_off_a_unit > 0 {
        out.push_str(&format!(
            "{} fills differ by one smallest unit of the fee (the exchange's own rounding at an exact boundary)\n",
            report.fills_off_a_unit
        ));
    }
    if report.fills_no_fee > 0 {
        out.push_str(&format!(
            "{} fills settled by the protocol itself (a backstop liquidation, spot dust converted): no fee is charged on them\n",
            report.fills_no_fee
        ));
    }
    if report.fitted_days > 0 {
        out.push_str(&format!(
            "{} days ({} fills) follow no tier of today's fee schedule (an older schedule): priced at the flat rates the fills themselves show\n",
            report.fitted_days, report.fitted_fills
        ));
    }
    if report.fills_in_kind > 0 {
        out.push_str(&format!(
            "{} spot buys paid their fee in the token bought: compared at the fill's price\n",
            report.fills_in_kind
        ));
    }
    if report.skipped > 0 {
        out.push_str(&format!(
            "{} fills not priced (markets not listed now: {})\n",
            report.skipped,
            if report.unknown_markets.is_empty() {
                "-".to_string()
            } else {
                report.unknown_markets.join(", ")
            }
        ));
    }
    out.push_str(
        "\nday         fills       volume $    reported $   by formula $        diff $  tier\n",
    );
    for day in &report.by_day {
        out.push_str(&format!(
            "{}  {:>5}  {:>13.2}  {:>12.6}  {:>12.6}  {:>+12.6}  {}\n",
            day.date,
            day.fills,
            day.notional_usd,
            day.reported_usd,
            day.expected_usd,
            day.diff_usd,
            day.tier
        ));
    }
    if !report.worst.is_empty() {
        out.push_str("\nthe fills that disagree most\ntime (UTC)                trade id          market        notional $   reported $  by formula $       diff $  rate bps\n");
        for fill in &report.worst {
            out.push_str(&format!(
                "{}  {:<16}  {:<12}  {:>10.2}  {:>11.6}  {:>11.6}  {:>+11.6}  {:>8.4}{}\n",
                when(fill.time_ms),
                fill.tid,
                fill.coin,
                fill.notional_usd,
                fill.reported_usd,
                fill.expected_usd,
                fill.diff_usd,
                fill.rate_bps,
                if fill.maker { " maker" } else { " taker" }
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::{Cli, Command};
    use clap::Parser;

    #[test]
    fn the_command_takes_an_address_and_a_network() {
        let parsed = Cli::try_parse_from([
            "kerf",
            "cost",
            "reconcile",
            "--address",
            "0x00000000000000000000000000000000000000b1",
        ])
        .unwrap();
        let Some(Command::Cost(CostArgs {
            command: CostCommand::Reconcile(args),
        })) = parsed.command
        else {
            panic!("not the reconcile command");
        };
        assert_eq!(args.network, Network::Mainnet);
        assert_eq!((args.out, args.days, args.max_fills), (None, None, 200_000));
        assert!(Address::from_hex(&args.address).is_ok());
        // an address is required; a network is testnet or mainnet
        assert!(Cli::try_parse_from(["kerf", "cost", "reconcile"]).is_err());
        assert!(Cli::try_parse_from([
            "kerf",
            "cost",
            "reconcile",
            "--address",
            "0x00",
            "--network",
            "moon"
        ])
        .is_err());
    }

    /// The printed report names the window, the totals and the days, and says when the window is
    /// all the exchange keeps.
    #[test]
    fn the_report_prints_its_window_totals_and_days() {
        let fees = json!({ "userCrossRate": "0.00045", "userAddRate": "0.00015" });
        let fill = |tid: u64, fee: &str| {
            json!({
                "coin": "BTC", "px": "100", "sz": "1", "time": 1_797_000_000_000u64 + tid,
                "crossed": true, "fee": fee, "tid": tid, "feeToken": "USDC",
            })
        };
        let perp = MarketFacts {
            spot: false,
            is_hip3: false,
            deployer_fee_scale: 0.0,
            growth_mode: false,
            token_fee_decimals: TOKEN_FEE_DECIMALS,
        };
        let report = reconcile::reconcile(&[fill(1, "0.045"), fill(2, "0.05")], &fees, &|coin| {
            (coin == "BTC").then_some(perp)
        });
        let text = render(&report);
        assert!(
            text.starts_with("fills 2  days 1  window 2026-12-"),
            "{text}"
        );
        assert!(text.contains("difference +0.005000 USDC"), "{text}");
        assert!(text.contains("the account's rates now"), "{text}");
        assert!(text.contains("the fills that disagree most"), "{text}");
        assert!(text.contains(" 4.5000 taker"), "{text}");
        assert!(!text.contains("--max-fills"));
    }

    /// A spot pair is known by the name a fill gives it, with the decimals of its base token.
    #[test]
    fn spot_pairs_carry_their_tokens_decimals() {
        let meta = json!({
            "tokens": [
                { "name": "USDC", "index": 0, "weiDecimals": 8 },
                { "name": "PURR", "index": 1, "weiDecimals": 5 },
                { "name": "HYPE", "index": 150, "weiDecimals": 8 }
            ],
            "universe": [
                { "name": "PURR/USDC", "tokens": [1, 0], "index": 0 },
                { "name": "@107", "tokens": [150, 0], "index": 107 },
                { "name": "@9", "tokens": [77, 0], "index": 9 }
            ]
        });
        let markets: HashMap<String, MarketFacts> = spot_markets(&meta).into_iter().collect();
        assert_eq!(markets["PURR/USDC"].token_fee_decimals, 5);
        assert_eq!(markets["@0"].token_fee_decimals, 5);
        assert_eq!(markets["@107"].token_fee_decimals, 8);
        assert_eq!(
            markets["@9"].token_fee_decimals, TOKEN_FEE_DECIMALS,
            "a token not listed"
        );
        assert!(markets.values().all(|m| m.spot && !m.is_hip3));
    }
}
