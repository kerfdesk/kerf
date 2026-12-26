// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Command-line tools that do not need the web UI: market scan, signing self-test, benchmarks
//! and the onboarding steps (agent wallet, approvals).

use crate::config::Config;
use anyhow::{anyhow, bail, Result};
use hl_core::actions::{
    Action, CancelByCloidWire, CancelWire, Grouping, ModifyWire, OidOrCloid, OrderWire, Tif, Tpsl,
};
use hl_core::book::L2Book;
use hl_core::builder::{BuilderConfig, FeeTier};
use hl_core::client::{sign_action, HlClient};
use hl_core::hip3::{self, DiscoverOptions};
use hl_core::signing::{
    Address, ApproveAgent, ApproveBuilderFee, Wallet, DEFAULT_SIGNATURE_CHAIN_ID,
};
use hl_core::ws::{Subscription, WsClient, WsEvent};
use hl_core::{now_ms, Network};
use hl_engines::maker_chase::{ChaseConfig, MakerChase};
use hl_engines::{ExecCmd, ExecResult, MarketSpec, Timing};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::str::FromStr;
use std::time::{Duration, Instant};

/// Master private key for the `approve-*` commands
pub const MAIN_KEY_ENV: &str = "HL_MAIN_KEY";

fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let index = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[index.min(sorted.len() - 1)]
}

/// A request to Hyperliquid that failed, with what to do next. The transport's own text ("http
/// error: error sending request for url ...") does not tell a person whether to check the line,
/// to wait or to look for a newer build.
pub(crate) fn api_failure(network: Network, what: &str, error: &hl_core::Error) -> anyhow::Error {
    let advice = match error {
        hl_core::Error::Http(_) => format!("Check the internet connection (a VPN, a firewall, a proxy) and that {} can be reached, then run the command again.", network.api_url()),
        hl_core::Error::RateLimited => "Wait a minute, then run the command again.".to_string(),
        hl_core::Error::Exchange(_) => "Nothing was changed: the exchange's own reason is quoted here.".to_string(),
        hl_core::Error::Decode(_) => "Hyperliquid answered in a form this version does not read. Run the command again; if it repeats, look for a newer KERF.".to_string(),
        hl_core::Error::Invalid(_) | hl_core::Error::Signing(_) => "Nothing was sent.".to_string(),
    };
    anyhow!("{what} failed on {network}: {error}. {advice}")
}

pub(crate) fn client_for(network: Network) -> Result<HlClient> {
    HlClient::new(network)
        .map_err(|error| api_failure(network, "setting up the connection", &error))
}

pub async fn scan(
    cfg: &Config,
    network: Network,
    dex: &str,
    limit: usize,
    probe: Option<String>,
) -> Result<()> {
    let client = client_for(network)?;
    let mut featured = cfg.featured_dexs.clone();
    if !dex.is_empty() && !featured.iter().any(|d| d == dex) {
        featured.push(dex.to_string());
    }
    let started = Instant::now();
    let universe = hip3::discover(
        &client,
        &DiscoverOptions {
            featured_dexs: featured,
            load_all_up_to: 16,
            user: None,
        },
    )
    .await
    .map_err(|error| api_failure(network, "reading the list of markets", &error))?;
    let hip3_count = universe.markets.iter().filter(|m| m.is_hip3).count();
    println!(
        "{network}: {} dexs known, {} loaded; {} markets ({} HIP-3) in {:.0} ms",
        universe.dexs.len(),
        universe.loaded_dexs().len(),
        universe.markets.len(),
        hip3_count,
        started.elapsed().as_secs_f64() * 1000.0
    );
    for info in universe.dexs.iter().filter(|d| d.loaded) {
        let markets: Vec<_> = universe
            .markets
            .iter()
            .filter(|m| m.dex == info.name)
            .collect();
        let growth = markets.iter().filter(|m| m.growth_mode).count();
        let name = if info.name.is_empty() {
            "(validator)"
        } else {
            &info.name
        };
        println!(
            "  dex #{:<3} {:<12} {:>4} markets, {:>3} in growth mode",
            info.index,
            name,
            markets.len(),
            growth
        );
    }

    let mut rows: Vec<_> = universe
        .markets
        .iter()
        .filter(|m| m.dex == dex && !m.is_delisted)
        .collect();
    if rows.is_empty() {
        let known: Vec<&str> = universe
            .dexs
            .iter()
            .map(|d| {
                if d.name.is_empty() {
                    "\"\" (validator perps)"
                } else {
                    d.name.as_str()
                }
            })
            .take(40)
            .collect();
        bail!(
            "dex '{dex}' lists no markets on {network}. Pass one of these with --dex: {}.",
            known.join(", ")
        );
    }
    rows.sort_by(|a, b| {
        let volume = |m: &&hip3::Market| m.ctx.map(|c| c.day_ntl_vlm).unwrap_or(0.0);
        volume(b).total_cmp(&volume(a))
    });
    println!();
    println!(
        "{:<16} {:>8} {:>5} {:>4} {:>7} {:>7} {:>7} {:>12} {:>12} {:>8} {:>14}  margin",
        "coin",
        "asset_id",
        "szDec",
        "lev",
        "growth",
        "taker",
        "maker",
        "mark",
        "oracle",
        "div %",
        "24h volume $"
    );
    for market in rows.iter().take(limit) {
        let ctx = market.ctx.unwrap_or_default();
        println!(
            "{:<16} {:>8} {:>5} {:>4} {:>7} {:>6.2}b {:>6.2}b {:>12} {:>12} {:>+8.3} {:>14.0}  {}",
            market.coin,
            market.asset_id,
            market.sz_decimals,
            market.max_leverage,
            if market.growth_mode { "yes" } else { "-" },
            market.fees.taker * 10_000.0,
            market.fees.maker * 10_000.0,
            ctx.mark_px,
            ctx.oracle_px,
            ctx.oracle_divergence_pct(),
            ctx.day_ntl_vlm,
            market
                .margin_mode
                .clone()
                .unwrap_or_else(|| if market.only_isolated {
                    "isolated".into()
                } else {
                    "cross".into()
                }),
        );
    }
    if rows.len() > limit {
        println!("... {} more (use --limit)", rows.len() - limit);
    }

    let probe = probe.unwrap_or_else(|| rows[0].coin.clone());
    let market = universe
        .get(&probe)
        .ok_or_else(|| anyhow!("--book {probe}: no such market on {network}. Use a name from the coin column above, exactly as printed (HIP-3 markets carry their dex, like xyz:NVDA)."))?;
    println!();
    println!(
        "--- live probe: {probe} (asset id {}, szDecimals {}) ---",
        market.asset_id, market.sz_decimals
    );
    let raw: Value = client
        .info(json!({ "type": "l2Book", "coin": probe }))
        .await
        .map_err(|error| api_failure(network, &format!("reading the book of {probe}"), &error))?;
    let book = L2Book::from_wire(raw)
        .ok_or_else(|| anyhow!("Hyperliquid answered the book of {probe} in a form this version does not read. Run the command again; if it repeats, look for a newer KERF."))?;
    print_book("REST l2Book", &book);

    // WebSocket: full-precision book, asset context, and a price-aggregated book for the guard.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let fine_tx = tx.clone();
    let fine = WsClient::spawn(network.ws_url(), move |m| {
        let _ = fine_tx.send((false, m));
    })
    .map_err(|error| api_failure(network, "opening the market data stream", &error))?;
    let coarse = WsClient::spawn(network.ws_url(), move |m| {
        let _ = tx.send((true, m));
    })
    .map_err(|error| api_failure(network, "opening the market data stream", &error))?;
    let n_sig_figs = crate::core::depth_sig_figs(book.mid().unwrap_or(0.0), 0.5);
    fine.subscribe(Subscription::L2 {
        coin: probe.clone(),
        n_sig_figs: None,
    });
    fine.subscribe(Subscription::Bbo {
        coin: probe.clone(),
    });
    fine.subscribe(Subscription::ActiveAssetCtx {
        coin: probe.clone(),
    });
    coarse.subscribe(Subscription::L2 {
        coin: probe.clone(),
        n_sig_figs: Some(n_sig_figs),
    });

    let (mut books, mut ctxs, mut coarse_books) = (0u32, 0u32, 0u32);
    let (mut last_ctx, mut last_coarse, mut connect_ms) = (None, None, None);
    let opened = Instant::now();
    let deadline = tokio::time::sleep(Duration::from_secs(6));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            message = rx.recv() => match message {
                Some((false, m)) => match m.event {
                    WsEvent::Connected => connect_ms = Some(opened.elapsed().as_secs_f64() * 1000.0),
                    WsEvent::Book(_) => books += 1,
                    WsEvent::AssetCtx { ctx, .. } => { ctxs += 1; last_ctx = Some(ctx); }
                    _ => {}
                },
                Some((true, m)) => if let WsEvent::Book(b) = m.event { coarse_books += 1; last_coarse = Some(b); },
                None => break,
            }
        }
    }
    println!(
        "WS: {}; 6 s window: {books} book updates (l2 diffs + bbo), {ctxs} activeAssetCtx, {coarse_books} aggregated (nSigFigs={n_sig_figs}) updates",
        connect_ms.map_or("not connected".to_string(), |ms| format!("connected in {ms:.0} ms"))
    );
    if let Some(ctx) = last_ctx {
        println!(
            "WS ctx: mark {} oracle {} -> divergence {:+.3}%, funding {:+.6}, OI {:.0}",
            ctx.mark_px,
            ctx.oracle_px,
            ctx.oracle_divergence_pct(),
            ctx.funding,
            ctx.open_interest
        );
    }
    if let Some(coarse_book) = last_coarse {
        print_book(&format!("WS l2 nSigFigs={n_sig_figs}"), &coarse_book);
    }
    if books == 0 || ctxs == 0 {
        bail!(
            "no live data for {probe} came over the WebSocket in 6 s ({books} book updates, {ctxs} contexts). Check that {} is not blocked (a firewall, a proxy that cuts WebSockets), then run the command again.",
            network.ws_url()
        );
    }
    println!("OK: HIP-3 discovery, asset ids, fees and live streams are consistent.");
    Ok(())
}

fn print_book(label: &str, book: &L2Book) {
    let Some((bid, ask)) = book.best_bid().zip(book.best_ask()) else {
        println!(
            "{label}: one-sided or empty book ({} bids / {} asks)",
            book.bids.len(),
            book.asks.len()
        );
        return;
    };
    let span = |levels: &[hl_core::book::Level]| -> f64 {
        match (levels.first(), levels.last(), book.mid()) {
            (Some(first), Some(last), Some(mid)) if mid > 0.0 => {
                (hl_core::px::to_f64(first.px) - hl_core::px::to_f64(last.px)).abs() / mid * 100.0
            }
            _ => 0.0,
        }
    };
    let (bid_depth, ask_depth) = book.depth_usd_within(0.5).unwrap_or((0.0, 0.0));
    println!(
        "{label}: {} x {} | {} x {}  spread {:.2} bps; {} + {} levels spanning {:.2}% / {:.2}%; depth +-0.5%: ${:.0} / ${:.0}",
        bid.sz,
        bid.px,
        ask.px,
        ask.sz,
        book.spread_bps().unwrap_or(0.0),
        book.bids.len(),
        book.asks.len(),
        span(&book.bids),
        span(&book.asks),
        bid_depth,
        ask_depth
    );
}

/// Sends well-formed requests signed by a new, unfunded key. The exchange cannot execute them (the
/// account does not exist), but its error names the address it recovered from our signature. If
/// that equals the key's own address, the MessagePack encoding, the action hash and the EIP-712
/// signature match what the exchange expects, with no funds and no real account involved.
pub async fn doctor(cfg: &Config, network: Network) -> Result<()> {
    if network.is_mainnet() {
        // The same check in the mainnet signing domain (testnet proves the request formats, not
        // that domain). Nothing can trade: the key is made here, holds nothing and is known to no
        // account, so the exchange refuses every request - and in refusing it names the signer
        // it recovered, which is the whole check.
        println!("mainnet: every request below is signed by a throw-away key no account knows; the exchange refuses each one and nothing is placed");
    }
    let client = client_for(network)?;
    let rtt = client
        .ping()
        .await
        .map_err(|error| api_failure(network, "reaching the API", &error))?;
    println!("API round trip: {rtt:.0} ms ({})", network.api_url());

    let universe = hip3::discover(
        &client,
        &DiscoverOptions {
            featured_dexs: cfg.featured_dexs.clone(),
            load_all_up_to: 16,
            user: None,
        },
    )
    .await
    .map_err(|error| api_failure(network, "reading the list of markets", &error))?;
    let perp = universe
        .markets
        .iter()
        .find(|m| m.coin == "BTC")
        .or(universe.markets.first())
        .ok_or_else(|| anyhow!("Hyperliquid listed no market on {network}, so there is nothing to sign an order for. Run the command again in a minute."))?;
    let hip3_market = universe
        .markets
        .iter()
        .find(|m| m.is_hip3 && !m.is_delisted);

    let wallet = Wallet::random();
    let me = wallet.address().to_hex();
    println!("throw-away signer: {me}");
    let builder = BuilderConfig::new(
        Address::from_hex("0x00000000000000000000000000000000000000b1").expect("valid"),
    );
    let order = |asset: u32| {
        OrderWire::limit(
            asset,
            true,
            Decimal::from(1),
            Decimal::from(11),
            Tif::Alo,
            false,
            None,
        )
    };

    let mut cases: Vec<(String, Action)> = vec![
        (
            format!("order {} (asset {})", perp.coin, perp.asset_id),
            // the plain signature format, without a builder field
            Action::Order {
                orders: vec![order(perp.asset_id)],
                grouping: Grouping::Na,
                builder: None,
            },
        ),
        (
            format!("order {} + builder {{b, f: 5}} (0.5 bps)", perp.coin),
            builder.order_action(vec![order(perp.asset_id)], FeeTier::Standard)?,
        ),
        (
            "scheduleCancel {time: now + 60 s} (dead man's switch)".to_string(),
            Action::ScheduleCancel {
                time: Some(now_ms() + 60_000),
            },
        ),
        (
            "scheduleCancel {} (disarm)".to_string(),
            Action::ScheduleCancel { time: None },
        ),
        (
            "batchModify".to_string(),
            Action::BatchModify {
                modifies: vec![ModifyWire {
                    oid: OidOrCloid::Oid(1),
                    order: order(perp.asset_id),
                }],
            },
        ),
        (
            "batchModify {a: true} (always_place, used by verify-builder)".to_string(),
            Action::BatchModifyAlwaysPlace {
                modifies: vec![ModifyWire {
                    oid: OidOrCloid::Oid(1),
                    order: OrderWire::limit(
                        perp.asset_id,
                        true,
                        Decimal::from(1),
                        Decimal::from(11),
                        Tif::Ioc,
                        false,
                        None,
                    ),
                }],
                a: true,
            },
        ),
        (
            "cancel".to_string(),
            Action::Cancel {
                cancels: vec![CancelWire {
                    a: perp.asset_id,
                    o: 1,
                }],
                fast: false,
            },
        ),
        (
            "order x3 Alo + cloids + builder (Scaled Ladder batch)".to_string(),
            builder.order_action(
                (1..=3u64)
                    .map(|i| {
                        let px = Decimal::from(10) - Decimal::from(i);
                        OrderWire::limit(
                            perp.asset_id,
                            true,
                            px,
                            Decimal::from(2),
                            Tif::Alo,
                            false,
                            Some(hl_engines::make_cloid(7, 0, i)),
                        )
                    })
                    .collect(),
                FeeTier::Standard,
            )?,
        ),
        (
            "order reduce-only Alo + cloid (ladder take-profit)".to_string(),
            builder.order_action(
                vec![OrderWire::limit(
                    perp.asset_id,
                    false,
                    Decimal::from(99_999),
                    Decimal::from(1),
                    Tif::Alo,
                    true,
                    Some(hl_engines::make_cloid(7, 1, 4)),
                )],
                FeeTier::Standard,
            )?,
        ),
        (
            "cancel x3 (PULL LADDER)".to_string(),
            Action::Cancel {
                cancels: (1..=3)
                    .map(|o| CancelWire {
                        a: perp.asset_id,
                        o,
                    })
                    .collect(),
                fast: false,
            },
        ),
        (
            "trigger tpsl:\"sl\" market reduce-only (Exchange Stop)".to_string(),
            builder.order_action(
                vec![OrderWire::trigger(
                    perp.asset_id,
                    false,
                    Decimal::from(9),
                    Decimal::from(2),
                    true,
                    Decimal::from(10),
                    true,
                    Tpsl::Sl,
                    Some(hl_engines::make_cloid(7, hl_engines::bracket::LEG_SL, 1)),
                )],
                FeeTier::Standard,
            )?,
        ),
        (
            "trigger tpsl:\"tp\" market reduce-only (Exchange TP)".to_string(),
            builder.order_action(
                vec![OrderWire::trigger(
                    perp.asset_id,
                    false,
                    Decimal::from(99_000),
                    Decimal::from(2),
                    true,
                    Decimal::from(99_999),
                    true,
                    Tpsl::Tp,
                    Some(hl_engines::make_cloid(7, hl_engines::bracket::LEG_TP, 2)),
                )],
                FeeTier::Standard,
            )?,
        ),
        (
            "cancelByCloid (exchange stop resize)".to_string(),
            Action::CancelByCloid {
                cancels: vec![CancelByCloidWire {
                    asset: perp.asset_id,
                    cloid: hl_engines::make_cloid(7, hl_engines::bracket::LEG_SL, 1).to_hex(),
                }],
                fast: false,
            },
        ),
        (
            format!("updateLeverage {} 5x cross (asset header)", perp.coin),
            Action::UpdateLeverage {
                asset: perp.asset_id,
                is_cross: true,
                leverage: 5.min(perp.max_leverage.max(1)),
            },
        ),
        (
            format!("updateLeverage {} 3x isolated", perp.coin),
            Action::UpdateLeverage {
                asset: perp.asset_id,
                is_cross: false,
                leverage: 3.min(perp.max_leverage.max(1)),
            },
        ),
        (
            // the one action the desk sends that is not about an order: a plain two-entry map
            "setReferrer {code: \"KERF\"} (referral code, on a click)".to_string(),
            Action::SetReferrer {
                code: "KERF".into(),
            },
        ),
    ];
    if let Some(market) = hip3_market {
        let tier = FeeTier::of(market.growth_mode);
        cases.push((
            format!(
                "order HIP-3 {} (asset {}) + builder {{f: {}}}",
                market.coin,
                market.asset_id,
                builder.tenths_bps_for(tier)
            ),
            builder.order_action(vec![order(market.asset_id)], tier)?,
        ));
        cases.push((
            format!("updateLeverage HIP-3 {} 2x isolated", market.coin),
            Action::UpdateLeverage {
                asset: market.asset_id,
                is_cross: false,
                leverage: 2.min(market.max_leverage.max(1)),
            },
        ));
    } else {
        println!("note: no HIP-3 market loaded on {network}; skipping the HIP-3 case");
    }
    // a spot pair: the same order action, on asset 10000 + the pair's index
    match hl_core::spot::discover_spot(&client, &universe.user_fees).await {
        Ok(spot) => match spot.iter().find(|m| m.base == "HYPE").or(spot.first()) {
            Some(market) => cases.push((
                format!(
                    "order spot {} {} (asset {}) + builder",
                    market.name, market.coin, market.asset_id
                ),
                builder.order_action(vec![order(market.asset_id)], FeeTier::Standard)?,
            )),
            None => println!("note: no USDC spot pair on {network}; skipping the spot case"),
        },
        Err(error) => {
            println!("note: the spot pairs could not be read ({error}); skipping the spot case")
        }
    }

    let mut verdicts = Vec::new();
    for (label, action) in cases {
        let verdict = match client.exchange(&wallet, &action).await {
            Err(hl_core::Error::Exchange(message)) => verdict_for(&message, &me),
            Ok((response, _)) => format!("UNEXPECTED success: {}", response.raw),
            Err(other) => format!("FAIL transport: {other}"),
        };
        println!("  L1  {label:<52} {verdict}");
        verdicts.push(verdict);
    }

    // A sub-account is traded by its master's agent with the sub-account as the vault address,
    // which is part of the signed hash.
    let vault = Address::from_hex("0x00000000000000000000000000000000000000c5").expect("valid");
    let action = builder.order_action(vec![order(perp.asset_id)], FeeTier::Standard)?;
    let verdict = match client.exchange_for(&wallet, &action, Some(&vault)).await {
        Err(hl_core::Error::Exchange(message)) => verdict_for(&message, &me),
        Ok((response, _)) => format!("UNEXPECTED success: {}", response.raw),
        Err(other) => format!("FAIL transport: {other}"),
    };
    println!(
        "  L1  {:<52} {verdict}",
        "order for a sub-account (vaultAddress)"
    );
    verdicts.push(verdict);

    let nonce = now_ms();
    let user_signed = [
        (
            "approveBuilderFee 0.005%",
            ApproveBuilderFee {
                max_fee_rate: builder.max_fee_rate_string(),
                builder: builder.address.expect("set"),
                nonce,
            }
            .payload(network, DEFAULT_SIGNATURE_CHAIN_ID),
        ),
        (
            "approveAgent",
            ApproveAgent {
                agent_address: Wallet::random().address(),
                agent_name: Some("kerf".into()),
                nonce: nonce + 1,
            }
            .payload(network, DEFAULT_SIGNATURE_CHAIN_ID),
        ),
    ];
    for (label, payload) in user_signed {
        let signature = payload.sign(&wallet)?;
        let verdict = match client
            .post_signed(payload.action.clone(), payload.nonce, &signature)
            .await
        {
            Err(hl_core::Error::Exchange(message)) => verdict_for(&message, &me),
            Ok(raw) => format!("UNEXPECTED success: {raw}"),
            Err(other) => format!("FAIL transport: {other}"),
        };
        println!("  EIP {label:<52} {verdict}");
        verdicts.push(verdict);
    }

    if let Some(problem) = doctor_problem(&verdicts, network) {
        bail!(problem);
    }
    println!("OK: the exchange recovered our address from every signature.");
    Ok(())
}

/// What `doctor` concludes from its lines, if not all of them are fine. A check that could not
/// be sent proves nothing about the signatures; one the exchange answered differently does.
fn doctor_problem(verdicts: &[String], network: Network) -> Option<String> {
    let total = verdicts.len();
    let unsent = verdicts
        .iter()
        .filter(|v| v.starts_with("FAIL transport"))
        .count();
    let wrong = verdicts.iter().filter(|v| !v.starts_with("ok")).count() - unsent;
    if wrong > 0 {
        let also = if unsent > 0 {
            format!(" {unsent} more could not be sent.")
        } else {
            String::new()
        };
        return Some(format!(
            "{wrong} of {total} signing checks failed on {network} (the lines marked FAIL or UNEXPECTED above): this build's requests are not what Hyperliquid expects.{also} Do not trade live with it. Look for a newer KERF, or report those lines together with the output of `kerf build-info`."
        ));
    }
    (unsent > 0).then(|| {
        format!(
            "{unsent} of {total} signing checks could not be sent on {network} (the lines marked FAIL transport above), so they prove nothing either way. Check the connection and run `kerf doctor` again."
        )
    })
}

fn verdict_for(message: &str, me: &str) -> String {
    if message.to_ascii_lowercase().contains(me) {
        format!(
            "ok - exchange recovered our address (\"{}\")",
            message.chars().take(70).collect::<String>()
        )
    } else {
        format!("FAIL - exchange saw a different signer: {message}")
    }
}

pub fn bench() -> Result<()> {
    let wallet = Wallet::random();
    let builder = BuilderConfig::new(Address::from_hex(
        "0x00000000000000000000000000000000000000b1",
    )?);
    let px = Decimal::from_str("141.64")?;
    let sz = Decimal::from_str("7.065")?;

    let rounds = 3_000;
    let mut samples = Vec::with_capacity(rounds);
    for i in 0..rounds {
        let action = builder.order_action(
            vec![OrderWire::limit(
                110_002,
                true,
                px,
                sz,
                Tif::Alo,
                false,
                None,
            )],
            FeeTier::Growth,
        )?;
        let started = Instant::now();
        let signed = sign_action(
            &wallet,
            &action,
            None,
            1_700_000_000_000 + i as u64,
            Network::Testnet,
        )?;
        std::hint::black_box(&signed);
        samples.push(started.elapsed().as_micros() as u64);
    }
    samples.sort_unstable();
    println!(
        "sign order (msgpack + keccak + EIP-712 + secp256k1): p50 {} us, p99 {} us, max {} us  [{rounds} rounds]",
        percentile(&samples, 0.5),
        percentile(&samples, 0.99),
        samples[samples.len() - 1]
    );

    let spec = MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    };
    let book = |bid: f64| -> L2Book {
        let levels = |start: f64, step: f64| -> Vec<Value> {
            (0..20).map(|i| json!({ "px": format!("{:.2}", start + step * i as f64), "sz": "250.5", "n": 3 })).collect()
        };
        L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [levels(bid, -0.01), levels(bid + 0.02, 0.01)] }))
            .expect("valid book")
    };
    let mut config = ChaseConfig::new("xyz:NVDA", true, Decimal::from(500));
    config.min_requote_ms = 0;
    config.max_chase_bps = 5_000.0;
    let mut chase = MakerChase::new(1, config, spec.clone(), 0);
    let first = chase.on_book(&book(141.64), 0);
    chase.on_exec_result(
        first[0].req_id(),
        ExecResult::Resting { oid: 1 },
        Timing::default(),
        0,
    );

    let rounds = 20_000;
    let books = [book(141.65), book(141.64)];
    let (mut decide, mut full) = (Vec::with_capacity(rounds), Vec::with_capacity(rounds));
    for i in 0..rounds {
        let now = 10_000 * (i as u64 + 1); // spaced out so the adaptive throttle stays idle
        let started = Instant::now();
        let commands = chase.on_book(&books[i % 2], now);
        let decided = started.elapsed();
        let Some(ExecCmd::Modify {
            req_id,
            asset,
            oid: old,
            is_buy,
            px,
            sz,
            reduce_only,
            cloid,
            ..
        }) = commands.first()
        else {
            bail!("the benchmark's Smart Maker did not requote when its book moved (round {i}): a fault in this build, not a setting. Report it with the output of `kerf build-info`.");
        };
        let action = Action::BatchModify {
            modifies: vec![ModifyWire {
                oid: OidOrCloid::Oid(*old),
                order: OrderWire::limit(
                    *asset,
                    *is_buy,
                    *px,
                    *sz,
                    Tif::Alo,
                    *reduce_only,
                    Some(*cloid),
                ),
            }],
        };
        let signed = sign_action(&wallet, &action, None, now, Network::Testnet)?;
        std::hint::black_box(&signed);
        full.push(started.elapsed().as_micros() as u64);
        decide.push(decided.as_nanos() as u64);
        let oid = i as u64 + 2; // every requote rests under a new order id
        chase.on_exec_result(*req_id, ExecResult::Resting { oid }, Timing::default(), now);
    }
    decide.sort_unstable();
    full.sort_unstable();
    println!(
        "Maker Chase decision (book -> requote command):      p50 {:.1} us, p99 {:.1} us  [{rounds} rounds]",
        percentile(&decide, 0.5) as f64 / 1000.0,
        percentile(&decide, 0.99) as f64 / 1000.0
    );
    println!(
        "Maker Chase local cycle (book -> signed batchModify): p50 {} us, p99 {} us",
        percentile(&full, 0.5),
        percentile(&full, 0.99)
    );
    println!(
        "(network round trip to the exchange is not included; see `doctor` for the API round trip)"
    );

    // The same decision with the Toxicity Guard on: the flow signals handed over before each
    // book, as the desk does, and the requote decided on both.
    let mut guarded_config = ChaseConfig::new("xyz:NVDA", true, Decimal::from(500));
    guarded_config.min_requote_ms = 0;
    guarded_config.max_chase_bps = 5_000.0;
    guarded_config.toxicity.enabled = true;
    let mut guarded = MakerChase::new(2, guarded_config, spec, 0);
    let first = guarded.on_book(&book(141.64), 0);
    guarded.on_exec_result(
        first[0].req_id(),
        ExecResult::Resting { oid: 1 },
        Timing::default(),
        0,
    );
    let flow = hl_engines::microstructure::FlowSignals {
        obi: Some(0.1),
        vpin: Some(0.3),
        absorbing: None,
        at_ms: 0,
    };
    let mut guard_decide = Vec::with_capacity(rounds);
    for i in 0..rounds {
        let now = 10_000 * (i as u64 + 1);
        let started = Instant::now();
        guarded.on_flow(&flow, now);
        let commands = guarded.on_book(&books[i % 2], now);
        guard_decide.push(started.elapsed().as_nanos() as u64);
        let Some(command) = commands.first() else {
            bail!("the benchmark's guarded Smart Maker did not requote (round {i}): a fault in this build. Report it with the output of `kerf build-info`.");
        };
        let oid = i as u64 + 2;
        guarded.on_exec_result(
            command.req_id(),
            ExecResult::Resting { oid },
            Timing::default(),
            now,
        );
    }
    guard_decide.sort_unstable();
    println!(
        "Maker Chase decision with the Toxicity Guard on:     p50 {:.1} us, p99 {:.1} us  [{rounds} rounds]",
        percentile(&guard_decide, 0.5) as f64 / 1000.0,
        percentile(&guard_decide, 0.99) as f64 / 1000.0
    );

    // Shield: first what it costs on every book update when nothing is wrong (pure signal
    // computation, measured in batches because one update is below the Windows clock's
    // resolution), then how long it takes from a toxic book update to the retreat command.
    let spec = MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    };
    let mut base = ChaseConfig::new("xyz:NVDA", true, Decimal::from(500));
    base.min_requote_ms = 0;
    base.max_chase_bps = 5_000.0;
    let resting_chase = |shield: bool| -> MakerChase {
        let mut config = base.clone();
        config.shield.enabled = shield;
        let mut chase = MakerChase::new(1, config, spec.clone(), 0);
        let first = chase.on_book(&book(141.64), 0);
        chase.on_exec_result(
            first[0].req_id(),
            ExecResult::Resting { oid: 1 },
            Timing::default(),
            0,
        );
        chase
    };
    // Same BBO, depth wobbling by up to 10 %: realistic churn that never trips the shield.
    let calm: Vec<L2Book> = (0..8)
        .map(|k| {
            let mut b = book(141.64);
            for level in b.bids.iter_mut().chain(b.asks.iter_mut()) {
                level.sz = Decimal::from(250 + 25 * (k % 4) as i64);
            }
            b
        })
        .collect();
    let updates = 200_000usize;
    let steady = |shield: bool| -> (f64, u32) {
        let mut chase = resting_chase(shield);
        let started = Instant::now();
        for i in 0..updates {
            let now = 1_000 + 50 * i as u64;
            let commands = chase.on_book(&calm[i % calm.len()], now);
            std::hint::black_box(&commands);
            chase.on_ctx(141.65, now);
        }
        let per_update_ns = started.elapsed().as_nanos() as f64 / updates as f64;
        (per_update_ns, chase.shield_stats().retreats)
    };
    // Warm up, then alternate the runs so neither benefits from cache state.
    let _ = (steady(true), steady(false));
    let (mut on_ns, mut off_ns) = (Vec::new(), Vec::new());
    let mut false_trips = 0;
    for _ in 0..5 {
        let (ns, trips) = steady(true);
        on_ns.push(ns);
        false_trips += trips;
        off_ns.push(steady(false).0);
    }
    on_ns.sort_by(f64::total_cmp);
    off_ns.sort_by(f64::total_cmp);
    let (on, off) = (on_ns[2], off_ns[2]);
    println!(
        "Anti-toxic shield, steady state ({updates} book + oracle updates x5): {:.0} ns/update with the shield vs {:.0} ns without -> overhead {:.0} ns ({:.2} us) per update; false trips: {false_trips}",
        on,
        off,
        on - off,
        (on - off) / 1000.0
    );

    // Trip path: baseline update, toxic update (timed), ack, cooldown back to the BBO.
    let mut chase = resting_chase(true);
    let deep = book(141.64);
    let mut thin = book(141.64);
    for level in thin.bids.iter_mut().take(3) {
        level.sz = Decimal::from(5);
    }
    let mut samples = Vec::with_capacity(5_000);
    let mut oid = 1;
    // Every command is answered, and so is what the chase sends on the answer, as the desk does.
    let mut answer = |chase: &mut MakerChase, mut commands: Vec<ExecCmd>, at: u64| {
        while let Some(cmd) = commands.pop() {
            oid += 1;
            commands.extend(chase.on_exec_result(
                cmd.req_id(),
                ExecResult::Resting { oid },
                Timing::default(),
                at,
            ));
        }
    };
    for round in 0..5_000u64 {
        let t = 1_000_000 + round * 10_000;
        let commands = chase.on_book(&deep, t);
        answer(&mut chase, commands, t);
        let started = Instant::now();
        let commands = chase.on_book(&thin, t + 100);
        let elapsed = started.elapsed().as_nanos() as u64;
        if !commands.is_empty() {
            samples.push(elapsed);
        }
        answer(&mut chase, commands, t + 110);
        // cooldown over: back to the BBO
        let commands = chase.on_tick(t + 5_000);
        answer(&mut chase, commands, t + 5_010);
        let commands = chase.on_book(&deep, t + 5_100);
        answer(&mut chase, commands, t + 5_110);
    }
    samples.sort_unstable();
    println!(
        "Anti-toxic shield, toxic update -> retreat command: p50 {:.1} us, p99 {:.1} us  [{} retreats]",
        percentile(&samples, 0.5) as f64 / 1000.0,
        percentile(&samples, 0.99) as f64 / 1000.0,
        samples.len()
    );

    let started = Instant::now();
    let soak = crate::core::soak(200_000, |_| {});
    println!(
        "Core soak, 200000 market-data updates (engines, guard, radar, paper fills, UI pushes): p50 {:.1} us, p99 {:.1} us, max {:.1} ms; first 10% avg {:.1} us, last 10% avg {:.1} us; {} requotes, {} fills, buffers: log {} / alerts {} / books {} / pulse {} points  [{:.1} s]",
        soak.p50_ns as f64 / 1000.0,
        soak.p99_ns as f64 / 1000.0,
        soak.max_ns as f64 / 1_000_000.0,
        soak.first_decile_avg_ns as f64 / 1000.0,
        soak.last_decile_avg_ns as f64 / 1000.0,
        soak.requotes,
        soak.fills,
        soak.exec_log,
        soak.alerts,
        soak.books,
        soak.pulse_points,
        started.elapsed().as_secs_f64()
    );

    let started = Instant::now();
    let routed = crate::core::soak_routed(200_000, |_| {});
    println!(
        "Core soak with a Passive TWAP, a split order and a trailing stop on top: p50 {:.1} us, p99 {:.1} us, max {:.1} ms; first 10% avg {:.1} us, last 10% avg {:.1} us; {} TWAP fills, {} split fills, {} stop moves  [{:.1} s]",
        routed.p50_ns as f64 / 1000.0,
        routed.p99_ns as f64 / 1000.0,
        routed.max_ns as f64 / 1_000_000.0,
        routed.first_decile_avg_ns as f64 / 1000.0,
        routed.last_decile_avg_ns as f64 / 1000.0,
        routed.twap_fills,
        routed.split_fills,
        routed.stop_moves,
        started.elapsed().as_secs_f64()
    );
    Ok(())
}

/// `kerf mainnet-live unlock | lock | status`: the mainnet LIVE lock of kerf.toml from the command
/// line. `typed`: what was typed at the confirmation (`None` with `--yes`); an unlock goes through
/// only on the word LIVE. Answers the line to print. The desk must not be running in that folder
/// (it does the same from Setup, and would not hear of a change made behind its back).
pub fn mainnet_live(cfg: &mut Config, action: &str, typed: Option<&str>) -> Result<String> {
    let state = |open: bool| if open { "unlocked" } else { "locked" };
    match action {
        "status" => Ok(format!(
            "mainnet LIVE is {} in {} (allow_mainnet_live = {})",
            state(cfg.allow_mainnet_live),
            cfg.path.display(),
            cfg.allow_mainnet_live
        )),
        "unlock" | "lock" => {
            let open = action == "unlock";
            if open && typed.is_some_and(|word| word.trim() != "LIVE") {
                bail!("not confirmed: nothing was changed (type LIVE, in capitals, to unlock)");
            }
            if cfg.allow_mainnet_live == open && cfg.path.exists() {
                return Ok(format!(
                    "mainnet LIVE was {} already in {}",
                    state(open),
                    cfg.path.display()
                ));
            }
            cfg.allow_mainnet_live = open;
            cfg.save()?;
            Ok(format!(
                "mainnet LIVE {} in {} (allow_mainnet_live = {open}){}",
                state(open),
                cfg.path.display(),
                if open {
                    ". Start the desk and switch to LIVE in the top bar: it asks once more."
                } else {
                    ""
                }
            ))
        }
        other => bail!("unknown action {other:?}: unlock, lock or status"),
    }
}

pub fn agent_new(cfg: &mut Config, network: Network, force: bool) -> Result<()> {
    if !cfg.path.exists() {
        cfg.save()?;
        println!("wrote {}", cfg.path.display());
    }
    let replaced = cfg.account(network).agent_key.clone();
    let wallet = cfg.create_agent(network, force)?;
    cfg.forget_agent_key(network, &replaced)?;
    println!("agent wallet for {network}: {}", wallet.address());
    match cfg.agent_key_ref(network)? {
        Some(key) => println!(
            "private key kept in the {} as {key} (kerf.toml names it, the key is not in any file)",
            key.place.describe()
        ),
        None => println!(
            "private key saved to {} (not encrypted: never share this file)",
            cfg.agent_key_path(network).display()
        ),
    }
    println!();
    println!("Next: authorize this address as an API wallet from your main account, either");
    let site = if network.is_mainnet() {
        "https://app.hyperliquid.xyz/API"
    } else {
        "https://app.hyperliquid-testnet.xyz/API"
    };
    println!("  - at {site} (paste the address, name it \"kerf\"), or");
    println!("  - in the terminal UI: Setup -> Approve agent (signs in your browser wallet).");
    Ok(())
}

fn main_wallet() -> Result<Wallet> {
    main_wallet_from(std::env::var(MAIN_KEY_ENV).ok()).map_err(anyhow::Error::msg)
}

/// The main account's wallet from the value of `HL_MAIN_KEY`. A value that is no key is never
/// repeated: it may be most of one.
fn main_wallet_from(value: Option<String>) -> Result<Wallet, String> {
    let Some(key) = value.filter(|key| !key.trim().is_empty()) else {
        return Err(format!(
            "{MAIN_KEY_ENV} is not set. This command signs with the main account's private key: set {MAIN_KEY_ENV} for this one command and remove it afterwards, or approve in the desk instead (Setup signs in your browser wallet and needs no key here)."
        ));
    };
    let digits = crate::config::private_key_digits(&key).map_err(|problem| {
        format!("the value of {MAIN_KEY_ENV} {problem}. Nothing was signed or sent.")
    })?;
    Wallet::from_hex(digits).map_err(|_| format!("the value of {MAIN_KEY_ENV} holds 64 hex digits that are not a valid private key. Nothing was signed or sent."))
}

fn guard_mainnet(network: Network, yes_mainnet: bool) -> Result<()> {
    if network.is_mainnet() && !yes_mainnet {
        bail!("this would read the MAINNET main account's private key from {MAIN_KEY_ENV}, and nothing was read. Approve in the desk instead (Setup signs in your browser wallet); to go on here all the same, add --yes-mainnet.");
    }
    Ok(())
}

pub async fn approve_agent(cfg: &Config, network: Network, yes_mainnet: bool) -> Result<()> {
    guard_mainnet(network, yes_mainnet)?;
    let main = main_wallet()?;
    let agent = cfg
        .load_agent(network)?
        .ok_or_else(|| anyhow!("there is no agent key for {network} yet ({}). Make one first: kerf agent-new --network {network}", cfg.agent_key_path(network).display()))?;
    let client = client_for(network)?;
    let payload = ApproveAgent {
        agent_address: agent.address(),
        agent_name: Some(cfg.agent_name(hl_core::now_ms())),
        nonce: client.next_nonce(&main.address()),
    }
    .payload(network, DEFAULT_SIGNATURE_CHAIN_ID);
    let signature = payload.sign(&main)?;
    client
        .post_signed(payload.action.clone(), payload.nonce, &signature)
        .await
        .map_err(|error| api_failure(network, "approving the agent", &error))?;
    println!(
        "agent {} approved for account {} on {network}",
        agent.address(),
        main.address()
    );
    println!(
        "set `account_address = \"{}\"` under [{network}] in {}",
        main.address(),
        cfg.path.display()
    );
    Ok(())
}

pub async fn approve_builder_fee(cfg: &Config, network: Network, yes_mainnet: bool) -> Result<()> {
    guard_mainnet(network, yes_mainnet)?;
    let main = main_wallet()?;
    let builder = cfg.builder_config();
    let address = builder.address.filter(|_| builder.is_active()).ok_or_else(|| {
        anyhow!("this build carries no builder address, so there is no builder fee to approve. A developer build takes one from address under [builder] in {}.", cfg.path.display())
    })?;
    let client = client_for(network)?;
    let payload = ApproveBuilderFee {
        max_fee_rate: builder.max_fee_rate_string(),
        builder: address,
        nonce: client.next_nonce(&main.address()),
    }
    .payload(network, DEFAULT_SIGNATURE_CHAIN_ID);
    let signature = payload.sign(&main)?;
    client
        .post_signed(payload.action.clone(), payload.nonce, &signature)
        .await
        .map_err(|error| api_failure(network, "approving the builder fee", &error))?;
    let approved: Value = client
        .info(json!({ "type": "maxBuilderFee", "user": main.address().to_hex(), "builder": address.to_hex() }))
        .await
        .map_err(|error| api_failure(network, "reading back the approved builder fee (the approval itself went through)", &error))?;
    println!(
        "builder {} may now charge up to {} on account {} (maxBuilderFee = {approved})",
        address,
        builder.max_fee_rate_string(),
        main.address()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `kerf mainnet-live`: the lock of kerf.toml opens only on the word LIVE (or --yes), closes
    /// without a question, and `status` writes nothing.
    #[test]
    fn the_mainnet_lock_is_set_from_the_command_line() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-cli-lock-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let status = mainnet_live(&mut cfg, "status", None).unwrap();
        assert!(
            status.contains("is locked") && status.contains("allow_mainnet_live = false"),
            "{status}"
        );
        assert!(!cfg.path.exists(), "status wrote the file");
        // a wrong word (or none) changes nothing
        for typed in [
            "", "live
", "yes", " LIVE! ",
        ] {
            let refused = mainnet_live(&mut cfg, "unlock", Some(typed)).unwrap_err();
            assert!(
                refused.to_string().starts_with("not confirmed"),
                "{typed:?}: {refused}"
            );
            assert!(!cfg.allow_mainnet_live && !cfg.path.exists());
        }
        let done = mainnet_live(
            &mut cfg,
            "unlock",
            Some(
                "LIVE
",
            ),
        )
        .unwrap();
        assert!(done.contains("mainnet LIVE unlocked"), "{done}");
        assert!(Config::load(&cfg.path).unwrap().allow_mainnet_live);
        let again = mainnet_live(&mut cfg, "unlock", None).unwrap();
        assert!(again.contains("unlocked already"), "{again}");
        let closed = mainnet_live(&mut cfg, "lock", None).unwrap();
        assert!(closed.contains("mainnet LIVE locked"), "{closed}");
        assert!(!Config::load(&cfg.path).unwrap().allow_mainnet_live);
        // --yes skips the question
        mainnet_live(&mut cfg, "unlock", None).unwrap();
        assert!(Config::load(&cfg.path).unwrap().allow_mainnet_live);
        assert!(mainnet_live(&mut cfg, "open", None).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Whatever a request to Hyperliquid died of, the message says which step it was, on which
    /// network, and what the person does next.
    #[test]
    fn api_failures_say_what_to_do() {
        let cases = [
            (
                hl_core::Error::Http(
                    "error sending request for url (https://api.hyperliquid-testnet.xyz/info)"
                        .into(),
                ),
                "Check the internet connection",
            ),
            (hl_core::Error::RateLimited, "Wait a minute"),
            (
                hl_core::Error::Exchange("Must deposit before performing actions".into()),
                "Nothing was changed",
            ),
            (
                hl_core::Error::Decode("missing field `universe`".into()),
                "look for a newer KERF",
            ),
            (
                hl_core::Error::Signing("bad digest".into()),
                "Nothing was sent",
            ),
        ];
        for (error, advice) in cases {
            let said = format!(
                "{:#}",
                api_failure(Network::Testnet, "reading the list of markets", &error)
            );
            assert!(
                said.starts_with(&format!(
                    "reading the list of markets failed on testnet: {error}. "
                )),
                "{said}"
            );
            assert!(
                said.contains(advice) && said.ends_with('.') && !said.contains('\n'),
                "{said}"
            );
        }
        let offline = format!(
            "{:#}",
            api_failure(
                Network::Mainnet,
                "reaching the API",
                &hl_core::Error::Http("dns error".into())
            )
        );
        assert!(
            offline.contains("https://api.hyperliquid.xyz"),
            "the host to check is named: {offline}"
        );
    }

    /// The approvals read the main account's key from the environment. A value that is no key
    /// is refused without a character of it in the message, and mainnet needs its own flag.
    #[test]
    fn main_key_errors_hide_the_value() {
        for unset in [None, Some(String::new()), Some("  ".to_string())] {
            let said = main_wallet_from(unset).map(|w| w.address()).unwrap_err();
            assert!(
                said.starts_with("HL_MAIN_KEY is not set.") && said.contains("Setup"),
                "{said}"
            );
        }
        let wallet = Wallet::random();
        let key = wallet.expose_private_key_hex();
        // 29 bytes is the dangerous one: the key library pads it into the key of another account
        for broken in [
            key[..60].to_string(),
            format!("{key}00"),
            key.replace("0x", "0y"),
            "my seed phrase goes here".to_string(),
            "0".repeat(64),
        ] {
            let said = main_wallet_from(Some(broken.clone()))
                .map(|w| w.address())
                .unwrap_err();
            assert!(
                said.starts_with("the value of HL_MAIN_KEY ")
                    && said.contains("private key")
                    && said.ends_with("Nothing was signed or sent."),
                "{said}"
            );
            assert!(
                !said.contains(&broken[4..20]),
                "part of the value came back: {said}"
            );
        }
        assert_eq!(
            main_wallet_from(Some(format!(" {key}\n"))).map(|w| w.address()),
            Ok(wallet.address())
        );
        let refused = guard_mainnet(Network::Mainnet, false)
            .unwrap_err()
            .to_string();
        assert!(
            refused.contains("nothing was read")
                && refused.contains("--yes-mainnet")
                && refused.contains("Setup"),
            "{refused}"
        );
        assert!(
            guard_mainnet(Network::Mainnet, true).is_ok()
                && guard_mainnet(Network::Testnet, false).is_ok()
        );
    }

    /// `doctor` ends on its lines: a check that never reached the exchange is a connection
    /// matter, a signer the exchange did not recover is a build that must not trade.
    #[test]
    fn doctor_tells_unsent_from_wrong() {
        let ok =
            "ok - exchange recovered our address (\"User or API Wallet 0xab does not exist.\")"
                .to_string();
        let unsent = "FAIL transport: http error: connection reset".to_string();
        let wrong =
            "FAIL - exchange saw a different signer: User or API Wallet 0xcd does not exist."
                .to_string();
        let placed = "UNEXPECTED success: {\"status\":\"ok\"}".to_string();
        assert_eq!(
            doctor_problem(&[ok.clone(), ok.clone()], Network::Testnet),
            None
        );
        assert_eq!(doctor_problem(&[], Network::Testnet), None);
        let said =
            doctor_problem(&[ok.clone(), unsent.clone(), ok.clone()], Network::Testnet).unwrap();
        assert!(
            said.starts_with("1 of 3 signing checks could not be sent on testnet")
                && said.ends_with("run `kerf doctor` again."),
            "{said}"
        );
        let said = doctor_problem(&[ok.clone(), wrong, placed, unsent], Network::Mainnet).unwrap();
        assert!(
            said.starts_with("2 of 4 signing checks failed on mainnet")
                && said.contains("1 more could not be sent.")
                && said.contains("Do not trade live with it"),
            "{said}"
        );
        assert!(said.contains("`kerf build-info`"), "{said}");
    }

    #[test]
    fn percentile_of_few_samples() {
        assert_eq!(percentile(&[], 0.99), 0);
        assert_eq!(percentile(&[7], 0.5), 7);
        assert_eq!(
            (
                percentile(&[1, 2, 3, 4, 5], 0.5),
                percentile(&[1, 2, 3, 4, 5], 0.99),
                percentile(&[1, 2, 3, 4, 5], 0.0)
            ),
            (3, 5, 1)
        );
    }
}
