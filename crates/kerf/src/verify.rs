// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `verify-builder`: live check on testnet that an order re-priced with `batchModify` still carries
//! its builder code. The docs do not say, and Maker Chase depends on it.
//!
//! With the configured agent wallet on a funded testnet account it rests a tiny post-only buy far
//! below the market with the builder code, `batchModify`s it to the top of the bid queue and waits
//! `--passive-secs` for a passive fill (the exact Maker Chase situation). If nobody sells into it,
//! one more `batchModify` with `always_place` turns it into an IOC buy through the ask. That fills
//! at once and is still an order produced by `batchModify`, so it answers the same question
//! without waiting for the market. The fill is read from `userFillsByTime`: is `builderFee`
//! present? Then it sells what the test bought (never more; a position the account already had
//! stays) with a reduce-only IOC `order` action carrying the builder code. That is the control: if
//! even this fill has no builder fee, the problem is the approval or the builder account (e.g.
//! below 100 USDC), not `batchModify`.
//!
//! Whatever happens along the way (an answer, an error, an early stop), the test order is canceled
//! before its fill is read, a partial fill's remainder included. It is canceled by its last known
//! id and by every client order id it was sent with, so a lost reply (the exchange applied a
//! modify but the answer never came back) cannot leave it resting either.
//!
//! Cost on testnet: two taker fills of about $12 each (mock USDC).

use crate::config::Config;
use anyhow::{anyhow, bail, Context, Result};
use hl_core::actions::{
    Action, CancelByCloidWire, CancelWire, Cloid, ModifyWire, OidOrCloid, OrderWire, Tif,
};
use hl_core::book::L2Book;
use hl_core::builder::FeeTier;
use hl_core::client::{HlClient, OrderStatus};
use hl_core::hip3::{self, DiscoverOptions};
use hl_core::px::{self, Round};
use hl_core::{now_ms, Network};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// How far through the best price the IOC orders may reach.
const AGGRESSION: &str = "0.005";

pub async fn verify_builder(
    cfg: &Config,
    network: Network,
    coin: &str,
    usd: f64,
    passive_secs: u64,
) -> Result<()> {
    if network.is_mainnet() {
        bail!("verify-builder runs on testnet only");
    }
    let user = cfg.account_address(network).ok_or_else(|| {
        anyhow!("set the account address first (Setup, or [testnet] account_address in the config)")
    })?;
    let agent = cfg
        .load_agent(network)?
        .ok_or_else(|| anyhow!("no agent key: run `agent-new` and approve it first"))?;
    let builder = cfg.builder_config();
    let builder_address = builder
        .address
        .filter(|_| builder.is_active())
        .ok_or_else(|| anyhow!("set [builder] address in the config first"))?;
    if usd < 10.0 {
        bail!("size must be at least $10 (exchange minimum)");
    }

    let client = HlClient::new(network)?;
    // Pre-check of the builder address, before any order: Hyperliquid credits builder fees only to
    // an account in standard (Manual) mode with at least 100 USDC of perps account value.
    let builder_mode = client
        .info::<Value>(json!({ "type": "userAbstraction", "user": builder_address.to_hex() }))
        .await
        .ok();
    let builder_perps = client
        .info::<Value>(json!({ "type": "clearinghouseState", "user": builder_address.to_hex() }))
        .await
        .ok();
    let check = hl_core::account::check_builder(builder_mode.as_ref(), builder_perps.as_ref());
    println!(
        "builder account: mode {}, perps account value {}",
        check.mode.label(),
        check
            .perps_value_usd
            .map(|v| format!("${v:.2}"))
            .unwrap_or_else(|| "unknown".into())
    );
    for warning in &check.warnings {
        println!("  note: {warning}");
    }
    if !check.ok() {
        for problem in &check.problems {
            println!("  PROBLEM: {problem}");
        }
        bail!("the builder address cannot receive builder fees as it is - fix the problem(s) above, then run verify-builder again (no order was sent)");
    }

    let approved: Value = client
        .info(json!({ "type": "maxBuilderFee", "user": user.to_hex(), "builder": builder_address.to_hex() }))
        .await?;
    let approved = approved.as_u64().unwrap_or(0);
    println!("account {user}");
    println!("agent   {}", agent.address());
    println!(
        "builder {builder_address}: approved {approved} tenths of a bp, config needs {}",
        builder.max_tenths_bps()
    );
    if approved < builder.max_tenths_bps() as u64 {
        bail!("the builder fee is not approved for this account yet (Setup -> Approve, or `approve-builder-fee`)");
    }

    let universe = hip3::discover(
        &client,
        &DiscoverOptions {
            featured_dexs: cfg.featured_dexs.clone(),
            load_all_up_to: 16,
            user: Some(user),
        },
    )
    .await?;
    let market = universe
        .get(coin)
        .ok_or_else(|| anyhow!("unknown market {coin}"))?
        .clone();
    let tier = FeeTier::of(market.growth_mode);
    let f = builder.tenths_bps_for(tier);
    println!(
        "market  {coin}: asset {}, szDecimals {}, builder f = {f} ({} bps)",
        market.asset_id,
        market.sz_decimals,
        f as f64 / 10.0
    );

    let fetch_book = || async {
        let raw: Value = client
            .info(json!({ "type": "l2Book", "coin": coin }))
            .await?;
        L2Book::from_wire(raw).ok_or_else(|| anyhow!("could not parse the book"))
    };
    let book = fetch_book().await?;
    let (bid, ask) = (
        book.best_bid().context("empty bid side")?.px,
        book.best_ask().context("empty ask side")?.px,
    );
    let mid = px::to_f64(bid + ask) / 2.0;
    let mut sz = px::round_sz(px::from_f64(usd / mid), market.sz_decimals);
    while px::to_f64(sz) * mid < 10.5 {
        sz += px::lot(market.sz_decimals);
    }
    println!(
        "book    {bid} / {ask}; test size {} (~ ${:.2})",
        px::wire(sz),
        px::to_f64(sz) * mid
    );
    println!();

    let since = now_ms().saturating_sub(5_000);
    let grid = market.grid();
    let aggression: Decimal = AGGRESSION.parse().expect("valid decimal");

    // Rest far below the market, with the builder code.
    let far = px::step_px(bid, -20, grid);
    let mut test = TestOrder::new(market.asset_id);
    let order = OrderWire::limit(
        market.asset_id,
        true,
        far,
        sz,
        Tif::Alo,
        false,
        Some(test.next_cloid()),
    );
    let (response, timing) = match client
        .exchange(&agent, &builder.order_action(vec![order], tier)?)
        .await
    {
        Ok(answer) => answer,
        Err(error) => {
            // No answer: the order may rest all the same - canceled by its client order id.
            test.cancel(&client, &agent).await;
            return Err(error.into());
        }
    };
    let oid = match response.statuses.first() {
        Some(OrderStatus::Resting { oid }) => *oid,
        other => bail!("step 1: the order did not rest: {other:?}"),
    };
    println!("1. order Alo BUY {} @ {far} + builder {{f: {f}}} -> resting oid {oid}  (sign {} us, ack {:.0} ms)", px::wire(sz), timing.sign_us, timing.ack_ms);
    test.moved(oid);

    // Whatever happens in the loop and the IOC step (an answer, an error, an early stop), the test
    // order is canceled right after, a partial fill's remainder included.
    let mut path = "passive";
    let traded: Result<Option<u64>> = async {
        // Re-price with batchModify to the top of the book and wait for a passive fill.
        let mut current_px = far;
        let mut modifies = 0u32;
        let mut filled_oid: Option<u64> = None;
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(passive_secs) {
            let book = fetch_book().await?;
            if let (Some(best_bid), Some(best_ask)) = (book.best_bid(), book.best_ask()) {
                let improved = px::step_px(best_bid.px, 1, grid);
                let target = if improved < best_ask.px { improved } else { best_bid.px };
                if target != current_px {
                    // A fresh client order id for every replacement, remembered before it is sent.
                    let modify = Action::BatchModify {
                        modifies: vec![ModifyWire {
                            oid: OidOrCloid::Oid(test.oid),
                            order: OrderWire::limit(market.asset_id, true, target, sz, Tif::Alo, false, Some(test.next_cloid())),
                        }],
                    };
                    let (response, timing) = client.exchange(&agent, &modify).await?;
                    match response.statuses.first() {
                        Some(OrderStatus::Resting { oid: new_oid }) => {
                            modifies += 1;
                            if modifies == 1 {
                                println!("2. batchModify {} -> Alo @ {target}: new oid {new_oid}  (ack {:.0} ms)", test.oid, timing.ack_ms);
                            }
                            test.moved(*new_oid);
                            current_px = target;
                        }
                        Some(OrderStatus::Filled { oid: new_oid, .. }) => {
                            test.moved(*new_oid);
                            filled_oid = Some(*new_oid);
                            break;
                        }
                        Some(OrderStatus::Error(message)) => println!("   batchModify: {message}"),
                        other => println!("   batchModify answered {other:?}"),
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(1_500)).await;
            if find_fill(&client, &user.to_hex(), since, test.oid).await?.is_some() {
                filled_oid = Some(test.oid);
                break;
            }
        }
        if modifies == 0 && filled_oid.is_none() {
            bail!("step 2: the order was never re-priced (book did not move it?) - re-run");
        }

        // No passive fill: one more batchModify, with always_place, into an executable IOC.
        if filled_oid.is_none() {
            path = "taker";
            let book = fetch_book().await?;
            let best_ask = book.best_ask().context("empty ask side")?.px;
            let limit = px::round_px(best_ask * (Decimal::ONE + aggression), grid, Round::Up);
            let make = |tif: Tif, oid: u64, cloid: Cloid| Action::BatchModifyAlwaysPlace {
                modifies: vec![ModifyWire {
                    oid: OidOrCloid::Oid(oid),
                    order: OrderWire::limit(market.asset_id, true, limit, sz, tif, false, Some(cloid)),
                }],
                a: true,
            };
            println!("3. no passive fill in {passive_secs} s: batchModify {{a: true}} {} -> IOC BUY @ {limit}", test.oid);
            let (response, timing) = client.exchange(&agent, &make(Tif::Ioc, test.oid, test.next_cloid())).await?;
            let status = match response.statuses.first() {
                Some(OrderStatus::Error(message)) => {
                    println!("   IOC replacement refused ({message}); retrying as a crossing GTC");
                    client.exchange(&agent, &make(Tif::Gtc, test.oid, test.next_cloid())).await?.0.statuses.first().cloned()
                }
                other => other.cloned(),
            };
            match status {
                Some(OrderStatus::Filled { oid: new_oid, total_sz, avg_px }) => {
                    println!("   filled {} @ {} as new oid {new_oid}  (ack {:.0} ms)", px::wire(total_sz), px::wire(avg_px), timing.ack_ms);
                    test.moved(new_oid);
                    filled_oid = Some(new_oid);
                }
                Some(OrderStatus::Resting { oid: new_oid }) => {
                    println!("   replacement rested as oid {new_oid}; it is canceled below");
                    test.moved(new_oid);
                }
                other => println!("   unexpected answer: {other:?}"),
            }
        }
        Ok::<_, anyhow::Error>(filled_oid)
    }
    .await;
    test.cancel(&client, &agent).await;
    let filled_oid = traded?;

    // Read the fill of the order produced by batchModify.
    let mut verdict: Option<bool> = None;
    if let Some(fill_oid) = filled_oid {
        let fill = wait_for_fill(&client, &user.to_hex(), since, fill_oid).await?;
        match fill {
            Some(fill) => {
                let builder_fee = number(&fill["builderFee"]);
                println!(
                    "4. fill of the modified order ({path}): {} @ {}, fee {}, builderFee {}",
                    fill["sz"].as_str().unwrap_or("?"),
                    fill["px"].as_str().unwrap_or("?"),
                    fill["fee"].as_str().unwrap_or("?"),
                    builder_fee
                        .map(|b| format!("{b}"))
                        .unwrap_or_else(|| "absent".into())
                );
                verdict = Some(builder_fee.is_some_and(|b| b > 0.0));
            }
            None => println!("4. the fill did not show up in userFillsByTime within 15 s"),
        }
    }

    // Control: close what the test bought, never more (a long the account already had stays),
    // with a plain order action carrying the builder code.
    let bought = filled_size(&client, &user.to_hex(), since, &test.oids).await?;
    let position = position_of(&client, &user.to_hex(), &market.dex, coin).await?;
    let close_sz = control_close_size(position, bought);
    let mut control: Option<bool> = None;
    if close_sz > Decimal::ZERO {
        let book = fetch_book().await?;
        let best_bid = book.best_bid().context("empty bid side")?.px;
        let limit = px::round_px(best_bid * (Decimal::ONE - aggression), grid, Round::Down);
        let close = OrderWire::limit(
            market.asset_id,
            false,
            limit,
            close_sz,
            Tif::Ioc,
            true,
            None,
        );
        let (response, _) = client
            .exchange(&agent, &builder.order_action(vec![close], tier)?)
            .await?;
        match response.statuses.first() {
            Some(OrderStatus::Filled {
                oid: close_oid,
                total_sz,
                avg_px,
            }) => {
                println!(
                    "5. control: order IOC SELL {} @ {} (reduce-only, + builder)",
                    px::wire(*total_sz),
                    px::wire(*avg_px)
                );
                if let Some(fill) =
                    wait_for_fill(&client, &user.to_hex(), since, *close_oid).await?
                {
                    let builder_fee = number(&fill["builderFee"]);
                    println!(
                        "   control fill builderFee {}",
                        builder_fee
                            .map(|b| format!("{b}"))
                            .unwrap_or_else(|| "absent".into())
                    );
                    control = Some(builder_fee.is_some_and(|b| b > 0.0));
                }
            }
            other => {
                println!("5. control close answered {other:?} - close the {coin} position manually")
            }
        }
    } else {
        println!(
            "5. nothing of the test to close (bought {}, {coin} position {})",
            px::wire(bought),
            px::wire(position)
        );
    }

    println!();
    match (verdict, control) {
        (Some(true), _) => {
            println!("VERDICT: batchModify KEEPS the builder code. Maker Chase can re-price with one request (modify).");
        }
        (Some(false), Some(true)) => {
            println!("VERDICT: batchModify DROPS the builder code (the plain order kept it).");
            println!("         Re-pricing must use cancel + new order. The terminal also detects this at runtime");
            println!("         and switches by itself after the first such fill.");
        }
        (Some(false), Some(false)) => {
            println!("VERDICT: neither fill paid a builder fee: check the builder account (needs >= 100 USDC of perps");
            println!("         account value) and the approval - the batchModify question is still open.");
        }
        (Some(false), None) => println!("VERDICT: no builder fee on the modified order's fill and no control fill to compare - re-run."),
        (None, _) => println!("INCONCLUSIVE: no fill of a modified order could be read. See the steps above, then re-run."),
    }
    Ok(())
}

/// The test order: its current id (every batchModify gives a new one), every id it had, and every
/// client order id it was sent with (each one remembered before the request goes out).
struct TestOrder {
    asset: u32,
    /// 0 until the exchange has answered step 1
    oid: u64,
    oids: Vec<u64>,
    cloids: Vec<Cloid>,
}

impl TestOrder {
    fn new(asset: u32) -> Self {
        TestOrder {
            asset,
            oid: 0,
            oids: Vec::new(),
            cloids: Vec::new(),
        }
    }

    fn next_cloid(&mut self) -> Cloid {
        let cloid = Cloid::from_hex(&hl_core::random_hex(16))
            .expect("16 random bytes are a client order id");
        self.cloids.push(cloid);
        cloid
    }

    fn moved(&mut self, oid: u64) {
        self.oid = oid;
        if !self.oids.contains(&oid) {
            self.oids.push(oid);
        }
    }

    /// Cancels by the last known id and by every client order id the order was sent with (one
    /// that filled or is gone is refused, harmlessly).
    fn cancel_actions(&self) -> Vec<Action> {
        let mut actions = Vec::new();
        if self.oid != 0 {
            actions.push(Action::Cancel {
                cancels: vec![CancelWire {
                    a: self.asset,
                    o: self.oid,
                }],
                fast: false,
            });
        }
        if !self.cloids.is_empty() {
            let cancels = self
                .cloids
                .iter()
                .map(|cloid| CancelByCloidWire {
                    asset: self.asset,
                    cloid: cloid.to_hex(),
                })
                .collect();
            actions.push(Action::CancelByCloid {
                cancels,
                fast: false,
            });
        }
        actions
    }

    async fn cancel(&self, client: &HlClient, agent: &hl_core::signing::Wallet) {
        for action in self.cancel_actions() {
            match client.exchange(agent, &action).await {
                Ok((response, _)) => {
                    if response.statuses.iter().any(|s| matches!(s, OrderStatus::Success)) {
                        println!("   the test order still rested: canceled");
                    }
                }
                Err(error) => println!("   could not cancel the test order ({error}): cancel it on the testnet site if it still rests"),
            }
        }
    }
}

/// The control close sells what the test bought and never more: a long the account had before
/// stays, and with a short (the test buy only reduced it) there is nothing to sell.
fn control_close_size(position: Decimal, bought: Decimal) -> Decimal {
    if position <= Decimal::ZERO || bought <= Decimal::ZERO {
        Decimal::ZERO
    } else {
        position.min(bought)
    }
}

/// Size the test bought: the buy fills of every id the test order had
async fn filled_size(client: &HlClient, user: &str, since: u64, oids: &[u64]) -> Result<Decimal> {
    let fills: Vec<Value> = client
        .info(json!({ "type": "userFillsByTime", "user": user, "startTime": since }))
        .await?;
    Ok(fills
        .iter()
        .filter(|fill| {
            fill["oid"].as_u64().is_some_and(|oid| oids.contains(&oid)) && fill["side"] == "B"
        })
        .filter_map(|fill| fill["sz"].as_str().and_then(|s| s.parse::<Decimal>().ok()))
        .sum())
}

fn number(value: &Value) -> Option<f64> {
    value.as_str().and_then(|s| s.parse::<f64>().ok())
}

async fn find_fill(client: &HlClient, user: &str, since: u64, oid: u64) -> Result<Option<Value>> {
    let fills: Vec<Value> = client
        .info(json!({ "type": "userFillsByTime", "user": user, "startTime": since }))
        .await?;
    Ok(fills.into_iter().find(|f| f["oid"].as_u64() == Some(oid)))
}

async fn wait_for_fill(
    client: &HlClient,
    user: &str,
    since: u64,
    oid: u64,
) -> Result<Option<Value>> {
    for _ in 0..15 {
        if let Some(fill) = find_fill(client, user, since, oid).await? {
            return Ok(Some(fill));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Ok(None)
}

async fn position_of(client: &HlClient, user: &str, dex: &str, coin: &str) -> Result<Decimal> {
    let state: Value = client
        .info(json!({ "type": "clearinghouseState", "user": user, "dex": dex }))
        .await?;
    Ok(state["assetPositions"]
        .as_array()
        .and_then(|a| a.iter().find(|p| p["position"]["coin"] == coin))
        .and_then(|p| p["position"]["szi"].as_str())
        .and_then(|s| s.parse::<Decimal>().ok())
        .unwrap_or(Decimal::ZERO))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(text: &str) -> Decimal {
        text.parse().unwrap()
    }

    #[test]
    fn control_close_sells_test_size_only() {
        assert_eq!(control_close_size(d("0.0003"), d("0.0003")), d("0.0003"));
        assert_eq!(
            control_close_size(d("1.5003"), d("0.0003")),
            d("0.0003"),
            "an existing 1.5 long stays"
        );
        assert_eq!(
            control_close_size(d("0.0001"), d("0.0003")),
            d("0.0001"),
            "never more than the position"
        );
        assert_eq!(
            control_close_size(d("-0.9997"), d("0.0003")),
            Decimal::ZERO,
            "a short: nothing to sell"
        );
        assert_eq!(
            control_close_size(d("0.5"), Decimal::ZERO),
            Decimal::ZERO,
            "the test bought nothing"
        );
    }

    #[test]
    fn test_order_remembers_ids() {
        let mut order = TestOrder::new(3);
        order.moved(10);
        order.moved(11);
        order.moved(11);
        order.moved(12);
        assert_eq!((order.oid, order.oids.as_slice()), (12, &[10, 11, 12][..]));
    }

    /// A modify whose answer was lost leaves the order under an id KERF never saw, but with the
    /// client order id it was sent with, so cleanup cancels by every client order id (before any
    /// answer, by client order id alone).
    #[test]
    fn cleanup_cancels_by_every_cloid() {
        let mut order = TestOrder::new(7);
        let first = order.next_cloid();
        assert!(
            matches!(order.cancel_actions().as_slice(), [Action::CancelByCloid { cancels, .. }] if cancels.len() == 1),
            "no answer to step 1 yet"
        );
        order.moved(10);
        let lost = order.next_cloid(); // the batchModify sent with it was applied; its answer was lost
        assert_ne!(first, lost, "every request gets a fresh client order id");
        let actions = order.cancel_actions();
        assert!(
            matches!(&actions[0], Action::Cancel { cancels, .. } if cancels == &[CancelWire { a: 7, o: 10 }])
        );
        match &actions[1] {
            Action::CancelByCloid { cancels, .. } => {
                let sent: Vec<&str> = cancels.iter().map(|c| c.cloid.as_str()).collect();
                assert_eq!(sent, [first.to_hex(), lost.to_hex()]);
                assert!(cancels.iter().all(|c| c.asset == 7));
            }
            other => panic!("{other:?}"),
        }
    }
}

#[cfg(test)]
#[path = "verify_live_probe.rs"]
pub(crate) mod live_probe;
