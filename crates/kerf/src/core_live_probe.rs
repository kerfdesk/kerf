// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The kill switch of a real LIVE core against the real exchange, in a way that cannot trade:
//! two post-only buys 28 % and 29 % below the best bid (they cannot fill and cost nothing) are
//! put on the account, a core is started on mainnet with the account's agent, and its CANCEL ALL
//! is pressed. Checked: the panic epoch goes from 0 to 1, the core's own REST check of the
//! exchange ends "clean", and the exchange lists neither order afterwards; no fill, no balance
//! moved.
//!
//! Never part of a normal run: ignored, and it refuses to start without the three variables of
//! `verify_live_probe.rs` (the agent key is read from the owner's file into memory only). It also
//! refuses to start on an account that has any open order or position: CANCEL ALL is the real
//! one, and it would cancel those too.

use super::mock_exchange_tests::watch_state;
use super::*;
use crate::config::AccountSection;
use crate::verify::live_probe::{balances, identity, masked, open_orders, rate};
use anyhow::{anyhow, bail, Context};
use std::time::Instant;

const WAIT: Duration = Duration::from_secs(40);

pub(crate) async fn state_where(
    state: &Arc<std::sync::Mutex<Value>>,
    what: &str,
    check: impl Fn(&Value) -> bool,
) -> anyhow::Result<Value> {
    let deadline = Instant::now() + WAIT;
    loop {
        let now = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if check(&now) {
            return Ok(now);
        }
        if Instant::now() >= deadline {
            bail!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A real core in LIVE mode on mainnet, built from `Links` as `spawn` builds one: the real REST
/// client, three real WebSockets, and the agent handed over in memory (no key file, no key
/// store). The journal is the desk's own file in `cfg`'s folder.
pub(crate) fn live_core(
    cfg: Config,
    user: hl_core::signing::Address,
    agent: hl_core::signing::Wallet,
    client: Arc<HlClient>,
    ext: ExtLink,
    ui: UiTx,
) -> anyhow::Result<CoreHandle> {
    let network = Network::Mainnet;
    let (tx, rx) = mpsc::unbounded_channel();
    let socket = |wrap: fn(WsMessage) -> CoreMsg| -> anyhow::Result<WsClient> {
        let tx = tx.clone();
        WsClient::spawn(network.ws_url(), move |message| {
            let _ = tx.send(wrap(message));
        })
        .map_err(|e| anyhow!("{e}"))
    };
    let links = Links {
        tx: tx.clone(),
        ui,
        client,
        ws: socket(CoreMsg::Ws)?,
        ws_coarse: socket(CoreMsg::WsCoarse)?,
        ws_radar: socket(CoreMsg::WsRadar)?,
        ext,
    };
    let accounts = cfg.accounts(network);
    let journal = journal_path(&cfg, network, ExecMode::Live, Some(user));
    let mut core = new_core(
        cfg,
        network,
        ExecMode::Live,
        ExecMode::Live,
        Vec::new(),
        Some(user),
        Some(agent),
        accounts,
        links,
    );
    core.cloid_tag = next_cloid_tag();
    core.journal = Some(crate::journal::Journal::open(
        journal,
        crate::journal::JOURNAL_LIMIT,
    ));
    let copy = core.copy_tx.clone();
    let epoch = core.panic.epoch.clone();
    let task = tokio::spawn(core.run(rx));
    Ok(CoreHandle {
        tx,
        network,
        exec_mode: ExecMode::Live,
        requested_mode: ExecMode::Live,
        live_blockers: Vec::new(),
        copy,
        epoch,
        task: Some(task),
    })
}

/// The state the core pushes to its page, kept as the latest value.
pub(crate) fn watch(ui: &UiTx) -> Arc<std::sync::Mutex<Value>> {
    watch_state(ui.subscribe())
}

fn listed(orders: &[Value], oid: u64) -> bool {
    orders.iter().any(|o| o["oid"].as_u64() == Some(oid))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "presses CANCEL ALL of a LIVE core on the real exchange over two far post-only orders"]
async fn live_probe_cancel_all_of_a_live_core() -> anyhow::Result<()> {
    let (user, agent) = identity()?;
    // the core owns its wallet: the same key, read a second time (a wallet is not copied)
    let (_, core_agent) = identity()?;
    let coin = std::env::var("KERF_LIVE_PROBE_COIN").unwrap_or_else(|_| "HYPE".into());
    let network = Network::Mainnet;
    let user_hex = user.to_hex();
    let client = Arc::new(HlClient::new(network)?);
    println!("account {}", masked(&user_hex));
    println!("agent   {}", masked(&agent.address().to_hex()));

    // before anything is sent: the agent and the builder fee are approved, and the account is
    // empty of orders and positions (the kill switch is not selective)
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
        bail!("AGENT_NOT_APPROVED: no order was sent");
    }
    let dir = std::env::temp_dir().join(format!(
        "kerf-live-probe-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir)?;
    let defaults = Config::default();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        mainnet: AccountSection {
            account_address: user_hex.clone(),
            ..defaults.mainnet.clone()
        },
        ..defaults
    };
    let builder = cfg.builder_config();
    let builder_address = builder
        .address
        .filter(|_| builder.is_active())
        .context("this build carries no builder address")?;
    let approved: Value = client
        .info(json!({ "type": "maxBuilderFee", "user": user_hex, "builder": builder_address.to_hex() }))
        .await?;
    if approved.as_u64().unwrap_or(0) < u64::from(builder.max_tenths_bps()) {
        bail!("BUILDER_NOT_APPROVED: no order was sent");
    }
    let orders_before = open_orders(&client, &user_hex).await?;
    let before = balances(&client, &user_hex).await?;
    if !orders_before.is_empty() || !before.contains("positions 0") {
        bail!("the account has open orders or positions ({before}; {} orders): CANCEL ALL would touch them - not started", orders_before.len());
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

    // the core: on the real mainnet hosts, the agent handed over in memory (`live_core`)
    let (ui, ui_rx) = broadcast::channel(4_096);
    let mut handle = live_core(
        cfg,
        user,
        core_agent,
        client.clone(),
        ExtLink::detached(),
        ui,
    )?;
    let state = watch_state(ui_rx);

    let since = now_ms().saturating_sub(5_000);
    let mut oids: Vec<u64> = Vec::new();
    let outcome: anyhow::Result<()> = async {
        let up = state_where(&state, "the core connected, in LIVE, epoch 0", |s| {
            s["ws"]["connected"] == true && s["panic"]["epoch"] == 0
        })
        .await?;
        println!(
            "core    LIVE on {network}: ws connected, panic epoch {}, feed watchdog {}",
            up["panic"]["epoch"], up["feed_watchdog"]["state"]
        );
        assert_eq!(handle.epoch.load(std::sync::atomic::Ordering::SeqCst), 0);

        let raw: Value = client
            .info(json!({ "type": "l2Book", "coin": coin }))
            .await?;
        let book = L2Book::from_wire(raw).context("the book")?;
        let (bid, ask) = (
            book.best_bid().context("empty bid side")?.px,
            book.best_ask().context("empty ask side")?.px,
        );
        let mut wires = Vec::new();
        for far in ["0.72", "0.71"] {
            let px = px::round_px(bid * Decimal::from_str(far)?, grid, Round::Down);
            let mut sz = px::round_sz(px::from_f64(11.0 / px::to_f64(px)), market.sz_decimals);
            while px::to_f64(sz * px) < 11.0 {
                sz += px::lot(market.sz_decimals);
            }
            let (notional, below) = (
                px::to_f64(sz * px),
                1.0 - px::to_f64(px) / px::to_f64(bid),
            );
            println!(
                "order   BUY {} {coin} @ {px} = ${notional:.2}, {:.1} % below the bid {bid} (ask {ask}), post-only",
                px::wire(sz),
                below * 100.0
            );
            // the probe's own safety checks: far, small, valid, never across
            assert!((0.25..=0.30).contains(&below), "not 25-30 % below the bid");
            assert!(notional <= 15.0, "above the $15 ceiling");
            assert!(px::is_valid_px(px, grid) && px < bid && px < ask);
            wires.push(OrderWire::limit(
                market.asset_id,
                true,
                px,
                sz,
                Tif::Alo,
                false,
                None,
            ));
        }
        let (used0, cap) = rate(&client, &user_hex).await?;
        // sent one by one: an order that got its id is remembered before the next goes out
        for wire in wires {
            let (response, timing) = client
                .exchange(&agent, &builder.order_action(vec![wire], tier)?)
                .await?;
            match response.statuses.first() {
                Some(hl_core::client::OrderStatus::Resting { oid }) => {
                    oids.push(*oid);
                    println!(
                        "placed  resting oid ...{}  ack {:.0} ms",
                        oid % 10_000,
                        timing.ack_ms
                    );
                }
                other => bail!("PLACE_REFUSED: {other:?}"),
            }
        }
        // the exchange lists both, and the core has them in its own list
        let open = open_orders(&client, &user_hex).await?;
        assert!(
            oids.iter().all(|oid| listed(&open, *oid)),
            "both orders are in openOrders before the press"
        );
        let seen = state_where(&state, "both orders in the core's list", |s| {
            let list = s["orders"].as_array().cloned().unwrap_or_default();
            oids.iter().all(|oid| listed(&list, *oid))
        })
        .await?;
        println!(
            "core    lists {} order(s) of the account, both of the probe among them",
            seen["orders"].as_array().map_or(0, Vec::len)
        );

        // the press
        let pressed = Instant::now();
        let answer = handle
            .request(ApiRequest::CancelAll)
            .await
            .map_err(|e| anyhow!("CANCEL ALL refused: {e}"))?;
        println!("CANCEL ALL answered in {:.0} ms: {answer}", pressed.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(answer["epoch"], 1, "the press starts epoch 1");
        assert_eq!(handle.epoch.load(std::sync::atomic::Ordering::SeqCst), 1);
        let done = state_where(&state, "the core's REST check of CANCEL ALL", |s| {
            matches!(
                s["panic"]["verify"]["state"].as_str(),
                Some("clean" | "leftovers" | "unverified")
            )
        })
        .await?;
        let panic = &done["panic"];
        println!("panic   {panic}");
        assert_eq!(panic["epoch"], 1);
        assert_eq!(panic["last"], "CANCEL ALL");
        assert_eq!(panic["verify"]["state"], "clean", "{panic}");
        assert_eq!(panic["verify"]["left"], 0, "{panic}");
        assert!(panic["verify"]["rounds"].as_u64().unwrap_or(0) >= 1, "the exchange was asked over REST");
        let lines: Vec<String> = done["exec_log"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| row["detail"].as_str().map(String::from))
            .filter(|text| text.contains("CANCEL ALL"))
            .collect();
        println!("log     {lines:?}");

        // the exchange's own list, read here and not by the core
        let open = open_orders(&client, &user_hex).await?;
        assert!(
            oids.iter().all(|oid| !listed(&open, *oid)),
            "neither order is in openOrders after CANCEL ALL"
        );
        assert!(open.is_empty(), "the account has no open order");
        println!(
            "REST    openOrders after CANCEL ALL: {} (took {:.0} ms from the press to the verified state)",
            open.len(),
            pressed.elapsed().as_secs_f64() * 1000.0
        );
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        let (used1, _) = rate(&client, &user_hex).await?;
        println!(
            "userRateLimit {used0} -> {used1} of {cap}: 2 placed + 2 canceled cost {}",
            used1 - used0
        );
        Ok(())
    }
    .await;

    // whatever happened: nothing of the probe may rest
    if !oids.is_empty() {
        let cancel = Action::Cancel {
            cancels: oids
                .iter()
                .map(|oid| CancelWire {
                    a: market.asset_id,
                    o: *oid,
                })
                .collect(),
            fast: false,
        };
        let _ = client.exchange(&agent, &cancel).await;
    }
    handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let left = open_orders(&client, &user_hex).await?.len();
    let after = balances(&client, &user_hex).await?;
    let fills: Value = client
        .info(json!({ "type": "userFillsByTime", "user": user_hex, "startTime": since }))
        .await?;
    let fills = fills.as_array().map_or(0, Vec::len);
    println!("before  {before}");
    println!("after   {after}; open orders {left}; fills since the start {fills}");
    outcome?;
    assert_eq!(left, 0, "no order of the probe is left");
    assert_eq!(fills, 0, "nothing traded");
    assert_eq!(after, before, "no balance moved");
    println!(
        "PROBE OK: epoch 0 -> 1, REST check clean, 0 open orders, 0 fills, balances unchanged"
    );
    Ok(())
}
