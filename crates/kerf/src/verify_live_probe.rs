// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A probe of the order path against the real exchange that cannot trade: one post-only buy 28 %
//! below the best bid (it cannot fill and costs nothing), re-priced once with `batchModify`,
//! then canceled. It measures what the address budget (`userRateLimit`) is charged for each step
//! and checks the price and size the exchange reports against what was sent.
//!
//! Never part of a normal run: ignored, and it refuses to start unless
//! `KERF_LIVE_PROBE=post-only-far`, `KERF_LIVE_PROBE_ACCOUNT=<the account's address>` and
//! `KERF_LIVE_PROBE_CREDS=<file>` are set. The agent key is read from that file (its line of 64
//! hex digits) straight into this process's memory: it is written nowhere and never printed, and
//! no error text carries the file's contents; addresses are shown masked.
//!
//! ```text
//! KERF_LIVE_PROBE=post-only-far KERF_LIVE_PROBE_ACCOUNT=0x... KERF_LIVE_PROBE_CREDS=<file>
//!   cargo test -p kerf --lib live_probe -- --ignored --nocapture --test-threads 1
//! ```
//!
//! The second probe (`core_live_probe.rs`) starts a real LIVE core on the same identity and
//! presses its CANCEL ALL over two such orders.

use super::*;
use std::str::FromStr;

/// The order rests this far below the best bid.
const FAR: &str = "0.72";
/// The order is worth at most this at its own price.
const MAX_NOTIONAL_USD: f64 = 15.0;

/// The account and the agent of a probe, or why it may not start. Nothing of the credentials
/// file is ever part of an error or a line of output.
pub(crate) fn identity() -> Result<(hl_core::signing::Address, hl_core::signing::Wallet)> {
    identity_for("post-only-far")
}

/// The same for a probe that needs another word in `KERF_LIVE_PROBE` (the probe with real
/// fills): a run that names one kind of probe can never start the other.
pub(crate) fn identity_for(
    word: &str,
) -> Result<(hl_core::signing::Address, hl_core::signing::Wallet)> {
    if std::env::var("KERF_LIVE_PROBE").as_deref() != Ok(word) {
        bail!("set KERF_LIVE_PROBE={word} to run this probe");
    }
    let account = std::env::var("KERF_LIVE_PROBE_ACCOUNT").context("KERF_LIVE_PROBE_ACCOUNT")?;
    let account = hl_core::signing::Address::from_hex(&account)
        .map_err(|_| anyhow!("KERF_LIVE_PROBE_ACCOUNT is not an address"))?;
    let path = std::env::var("KERF_LIVE_PROBE_CREDS").context("KERF_LIVE_PROBE_CREDS")?;
    let text = std::fs::read_to_string(&path)
        .map_err(|error| anyhow!("the credentials file cannot be read ({})", error.kind()))?;
    let key = text
        .lines()
        .map(|line| line.trim().trim_start_matches("0x"))
        .find(|line| line.len() == 64 && line.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| anyhow!("the credentials file has no line of 64 hex digits"))?;
    let agent = hl_core::signing::Wallet::from_hex(key)
        .map_err(|_| anyhow!("the key of the credentials file is not a valid private key"))?;
    Ok((account, agent))
}

pub(crate) fn masked(address: &str) -> String {
    if address.len() < 12 {
        return "0x...".into();
    }
    format!("{}...{}", &address[..6], &address[address.len() - 4..])
}

pub(crate) async fn rate(client: &HlClient, user: &str) -> Result<(u64, u64)> {
    let answer: Value = client
        .info(json!({ "type": "userRateLimit", "user": user }))
        .await?;
    Ok((
        answer["nRequestsUsed"].as_u64().context("nRequestsUsed")?,
        answer["nRequestsCap"].as_u64().context("nRequestsCap")?,
    ))
}

/// The used count after it has moved past `before` (the exchange counts within about a second),
/// or the last value read.
async fn rate_after(client: &HlClient, user: &str, before: u64) -> Result<u64> {
    let mut used = before;
    for _ in 0..8 {
        tokio::time::sleep(Duration::from_millis(700)).await;
        used = rate(client, user).await?.0;
        if used > before {
            break;
        }
    }
    Ok(used)
}

pub(crate) async fn open_orders(client: &HlClient, user: &str) -> Result<Vec<Value>> {
    let answer: Value = client
        .info(json!({ "type": "frontendOpenOrders", "user": user }))
        .await?;
    Ok(answer.as_array().cloned().unwrap_or_default())
}

/// Everything that would move if anything traded: perp account value, withdrawable, spot balances.
pub(crate) async fn balances(client: &HlClient, user: &str) -> Result<String> {
    let perp: Value = client
        .info(json!({ "type": "clearinghouseState", "user": user }))
        .await?;
    let spot: Value = client
        .info(json!({ "type": "spotClearinghouseState", "user": user }))
        .await?;
    let mut coins: Vec<String> = spot["balances"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|b| {
            format!(
                "{}={}",
                b["coin"].as_str().unwrap_or("?"),
                b["total"].as_str().unwrap_or("?")
            )
        })
        .collect();
    coins.sort();
    Ok(format!(
        "perp {} / positions {} / spot {}",
        perp["marginSummary"]["accountValue"]
            .as_str()
            .unwrap_or("?"),
        perp["assetPositions"].as_array().map_or(0, Vec::len),
        coins.join(",")
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "sends one far post-only order to the real exchange; see the module comment"]
async fn live_probe_far_post_only_order() -> Result<()> {
    let (user, agent) = identity()?;
    let coin = std::env::var("KERF_LIVE_PROBE_COIN").unwrap_or_else(|_| "HYPE".into());
    let cfg = Config::default();
    let network = Network::Mainnet;
    let builder = cfg.builder_config();
    let builder_address = builder
        .address
        .filter(|_| builder.is_active())
        .context("this build carries no builder address")?;
    let user_hex = user.to_hex();
    let client = HlClient::new(network)?;
    println!("account {}", masked(&user_hex));
    println!("agent   {}", masked(&agent.address().to_hex()));

    // the agent must be one the account approved, and the builder fee approved, before any order
    let agents: Value = client
        .info(json!({ "type": "extraAgents", "user": user_hex }))
        .await?;
    let approved_agent = agents.as_array().is_some_and(|list| {
        list.iter().any(|a| {
            a["address"]
                .as_str()
                .is_some_and(|x| x.eq_ignore_ascii_case(&agent.address().to_hex()))
        })
    });
    if !approved_agent {
        bail!("AGENT_NOT_APPROVED: the local agent key is not among the account's approved agents - no order was sent");
    }
    let approved: Value = client
        .info(json!({ "type": "maxBuilderFee", "user": user_hex, "builder": builder_address.to_hex() }))
        .await?;
    let approved = approved.as_u64().unwrap_or(0);
    println!(
        "builder {}: approved {approved} tenths of a bp, the build needs {}",
        masked(&builder_address.to_hex()),
        builder.max_tenths_bps()
    );
    if approved < u64::from(builder.max_tenths_bps()) {
        bail!("BUILDER_NOT_APPROVED: no order was sent");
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
    let market = universe.get(&coin).context("unknown market")?.clone();
    let tier = FeeTier::of(market.growth_mode);
    let grid = market.grid();
    let raw: Value = client
        .info(json!({ "type": "l2Book", "coin": coin }))
        .await?;
    let book = L2Book::from_wire(raw).context("the book")?;
    let (bid, ask) = (
        book.best_bid().context("empty bid side")?.px,
        book.best_ask().context("empty ask side")?.px,
    );
    let far = px::round_px(bid * Decimal::from_str(FAR)?, grid, Round::Down);
    // the smallest size worth $11 at the order's own price
    let mut sz = px::round_sz(px::from_f64(11.0 / px::to_f64(far)), market.sz_decimals);
    while px::to_f64(sz * far) < 11.0 {
        sz += px::lot(market.sz_decimals);
    }
    let notional = px::to_f64(sz * far);
    let below = 1.0 - px::to_f64(far) / px::to_f64(bid);
    println!(
        "market  {coin}: bid {bid} / ask {ask}; order BUY {} @ {far} = ${notional:.2}, {:.1} % below the bid, builder f = {}",
        px::wire(sz),
        below * 100.0,
        builder.tenths_bps_for(tier)
    );
    // the safety checks of the probe itself: far, small, valid
    assert!((0.25..=0.30).contains(&below), "not 25-30 % below the bid");
    assert!(notional <= MAX_NOTIONAL_USD, "above the $15 ceiling");
    assert!(px::is_valid_px(far, grid) && far < bid && far < ask);

    let before = balances(&client, &user_hex).await?;
    let orders_before = open_orders(&client, &user_hex).await?.len();
    let since = now_ms().saturating_sub(5_000);
    let (used0, cap) = rate(&client, &user_hex).await?;
    println!("before  {before}; open orders {orders_before}; userRateLimit {used0} / {cap}");

    let mut test = TestOrder::new(market.asset_id);
    let outcome: Result<()> = async {
        // 1. place: post-only, with the builder field
        let order = OrderWire::limit(
            market.asset_id,
            true,
            far,
            sz,
            Tif::Alo,
            false,
            Some(test.next_cloid()),
        );
        let (response, timing) = client
            .exchange(&agent, &builder.order_action(vec![order], tier)?)
            .await?;
        let oid = match response.statuses.first() {
            Some(OrderStatus::Resting { oid }) => *oid,
            other => bail!("PLACE_REFUSED: {other:?}"),
        };
        test.moved(oid);
        println!(
            "1. order (Alo, builder) -> resting oid ...{}  sign {} us, ack {:.0} ms",
            oid % 10_000,
            timing.sign_us,
            timing.ack_ms
        );
        let used1 = rate_after(&client, &user_hex, used0).await?;
        println!(
            "   userRateLimit {used0} -> {used1}: place of 1 order cost {}",
            used1 - used0
        );
        let open = open_orders(&client, &user_hex).await?;
        let mine = open
            .iter()
            .find(|o| o["oid"].as_u64() == Some(oid))
            .context("the order is not in openOrders")?;
        let (open_px, open_sz) = (
            Decimal::from_str(mine["limitPx"].as_str().unwrap_or_default())?,
            Decimal::from_str(mine["sz"].as_str().unwrap_or_default())?,
        );
        println!(
            "   openOrders: {} {} @ {} tif {} reduceOnly {}",
            mine["side"], mine["sz"], mine["limitPx"], mine["tif"], mine["reduceOnly"]
        );
        assert_eq!(
            (open_px, open_sz),
            (far, sz),
            "price and size as sent, to the last digit"
        );
        assert_eq!(mine["side"], "B");
        assert_eq!(mine["tif"], "Alo");

        // 2. batchModify: two ticks lower, still post-only
        let lower = px::step_px(far, -2, grid);
        assert!(lower < far && px::is_valid_px(lower, grid));
        let modify = Action::BatchModify {
            modifies: vec![ModifyWire {
                oid: OidOrCloid::Oid(oid),
                order: OrderWire::limit(
                    market.asset_id,
                    true,
                    lower,
                    sz,
                    Tif::Alo,
                    false,
                    Some(test.next_cloid()),
                ),
            }],
        };
        let (response, timing) = client.exchange(&agent, &modify).await?;
        let new_oid = match response.statuses.first() {
            Some(OrderStatus::Resting { oid }) => *oid,
            other => bail!("MODIFY_REFUSED: {other:?}"),
        };
        test.moved(new_oid);
        println!(
            "2. batchModify -> {lower}: oid ...{} ({})  sign {} us, ack {:.0} ms",
            new_oid % 10_000,
            if new_oid == oid { "same id" } else { "new id" },
            timing.sign_us,
            timing.ack_ms
        );
        let used2 = rate_after(&client, &user_hex, used1).await?;
        println!(
            "   userRateLimit {used1} -> {used2}: batchModify of 1 order cost {}",
            used2 - used1
        );
        let open = open_orders(&client, &user_hex).await?;
        let mine = open
            .iter()
            .find(|o| o["oid"].as_u64() == Some(new_oid))
            .context("the modified order is not in openOrders")?;
        assert_eq!(
            Decimal::from_str(mine["limitPx"].as_str().unwrap_or_default())?,
            lower
        );
        assert!(
            new_oid == oid || !open.iter().any(|o| o["oid"].as_u64() == Some(oid)),
            "the old order is gone"
        );

        // 3. cancel
        let cancel = Action::Cancel {
            cancels: vec![CancelWire {
                a: market.asset_id,
                o: new_oid,
            }],
            fast: false,
        };
        let (_, timing) = client.exchange(&agent, &cancel).await?;
        println!("3. cancel  ack {:.0} ms", timing.ack_ms);
        let used3 = rate_after(&client, &user_hex, used2).await?;
        println!(
            "   userRateLimit {used2} -> {used3}: cancel of 1 order cost {}",
            used3 - used2
        );
        Ok(())
    }
    .await;
    // whatever happened: nothing of the probe may rest
    test.cancel(&client, &agent).await;
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let left = open_orders(&client, &user_hex).await?.len();
    let after = balances(&client, &user_hex).await?;
    let fills: Value = client
        .info(json!({ "type": "userFillsByTime", "user": user_hex, "startTime": since }))
        .await?;
    let fills = fills.as_array().map_or(0, Vec::len);
    println!("after   {after}; open orders {left}; fills since the start {fills}");
    outcome?;
    assert_eq!(left, orders_before, "no order of the probe is left");
    assert_eq!(fills, 0, "nothing traded");
    assert_eq!(after, before, "no balance moved");
    println!("PROBE OK: 0 fills, 0 fees, balances unchanged");
    Ok(())
}
