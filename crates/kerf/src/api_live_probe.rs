// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's own HTTP endpoints over a real LIVE core on mainnet, in a way that cannot trade.
//!
//! `live_probe_http_desk`: a real core in LIVE mode (real REST client, three real WebSockets, the
//! agent handed over in memory) behind the real router on a loopback port, asked over TCP as the
//! page asks it:
//! * the read endpoints the page lives on: `/api/health`, the session gate, the state's rate guard
//!   (wallet quota and IP 429 apart), `/api/fills/history`, `/api/analytics/tca`, `/api/fee-tier`,
//!   `/api/accounts/discover`;
//! * the chart drag: a 1-click post-only buy 28 % below the bid (`/api/oneclick/order`), moved to
//!   29 % below with `/api/orders/move`, read back from the exchange, canceled alone
//!   (`/api/orders/cancel`);
//! * the dead man's switch on an account under the exchange's volume threshold (`/api/dms`): one
//!   `scheduleCancel`, a plain "unavailable", nothing sent again;
//! * a Scaled Ladder of three post-only buys 26-30 % below the bid (`/api/ladder/start`), then
//!   `/api/cancel-all` with the automation API on: the panic epoch, PAUSE BOTS, the REST check.
//!
//! `live_probe_reference_feeds`: a PAPER core without any key; the reference feeds are switched
//! on over `/api/reference-feeds` for 15 s, the quotes of the other venues and their basis to
//! Hyperliquid's mid are checked, and the feeds are switched off again.
//!
//! Never part of a normal run: ignored, and both need the variables of `verify_live_probe.rs`
//! (the second one only `KERF_LIVE_PROBE=post-only-far`). Every order is checked before it is
//! sent: a post-only buy, 25-30.5 % below the best bid, worth at most $15. The session cookie,
//! the key and whole addresses are never printed.

use super::*;
use crate::config::AccountSection;
use crate::core::live_probe::{live_core, state_where, watch};
use crate::verify::live_probe::{balances, identity, masked, open_orders, rate};
use anyhow::{anyhow, bail, Context};
use hl_core::actions::{Action, CancelWire};
use hl_core::book::L2Book;
use hl_core::hip3::{self, DiscoverOptions};
use hl_core::px;
use rust_decimal::Decimal;
use std::str::FromStr;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// An order of the probe is worth at most this at its own price.
const MAX_NOTIONAL_USD: f64 = 15.0;
/// ... and rests this far below the best bid (the deepest ladder level rounds just past 30 %).
const FAR: std::ops::RangeInclusive<f64> = 0.25..=0.305;

/// The desk as its page reaches it: a loopback port and the session cookie.
struct Desk {
    addr: SocketAddr,
    cookie: String,
}

impl Desk {
    /// One request over a new TCP connection: the status and the JSON body.
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        signed: bool,
    ) -> anyhow::Result<(u16, Value)> {
        let mut stream = tokio::net::TcpStream::connect(self.addr).await?;
        let payload = body.map(Value::to_string).unwrap_or_default();
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAccept-Encoding: identity\r\n",
            self.addr.port()
        );
        if signed {
            request.push_str(&format!("Cookie: {}\r\n", self.cookie));
        }
        if body.is_some() {
            request.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                payload.len()
            ));
        }
        request.push_str("\r\n");
        request.push_str(&payload);
        stream.write_all(request.as_bytes()).await?;
        let mut raw = Vec::new();
        tokio::time::timeout(Duration::from_secs(30), stream.read_to_end(&mut raw))
            .await
            .map_err(|_| anyhow!("{path}: no answer within 30 s"))??;
        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .context("no header end")?;
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let status: u16 = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .context("no status")?;
        let mut content = raw[split + 4..].to_vec();
        if head
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
        {
            content = dechunk(&content);
        }
        Ok((
            status,
            serde_json::from_slice(&content).unwrap_or(Value::Null),
        ))
    }

    /// The `data` of an `{ ok: true, data }` answer, or the desk's refusal as the error.
    async fn data(&self, method: &str, path: &str, body: Option<&Value>) -> anyhow::Result<Value> {
        let (status, answer) = self.call(method, path, body, true).await?;
        if status == 200 && answer["ok"] == true {
            Ok(answer["data"].clone())
        } else {
            bail!(
                "{method} {path}: HTTP {status}: {}",
                answer["error"].as_str().unwrap_or("no error text")
            )
        }
    }

    async fn get(&self, path: &str) -> anyhow::Result<Value> {
        self.data("GET", path, None).await
    }

    async fn post(&self, path: &str, body: Value) -> anyhow::Result<Value> {
        self.data("POST", path, Some(&body)).await
    }
}

fn dechunk(mut raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(end) = raw.windows(2).position(|w| w == b"\r\n") {
        let size =
            usize::from_str_radix(String::from_utf8_lossy(&raw[..end]).trim(), 16).unwrap_or(0);
        raw = &raw[end + 2..];
        if size == 0 || raw.len() < size {
            break;
        }
        out.extend_from_slice(&raw[..size]);
        raw = raw.get(size + 2..).unwrap_or_default();
    }
    out
}

fn query_escape(text: &str) -> String {
    text.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// The scalar fields of an answer on one line; whole addresses are masked.
fn brief(value: &Value) -> String {
    let Some(fields) = value.as_object() else {
        return value.to_string();
    };
    fields
        .iter()
        .filter_map(|(key, v)| match v {
            Value::String(s) if s.starts_with("0x") && s.len() >= 40 => {
                Some(format!("{key}={}", masked(s)))
            }
            Value::String(s) => Some(format!("{key}={}", s.chars().take(60).collect::<String>())),
            Value::Number(_) | Value::Bool(_) | Value::Null => Some(format!("{key}={v}")),
            Value::Array(list) => Some(format!("{key}=[{}]", list.len())),
            Value::Object(_) => None,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn touch(client: &HlClient, coin: &str) -> anyhow::Result<(Decimal, Decimal)> {
    let raw: Value = client
        .info(json!({ "type": "l2Book", "coin": coin }))
        .await?;
    let book = L2Book::from_wire(raw).context("the book")?;
    Ok((
        book.best_bid().context("empty bid side")?.px,
        book.best_ask().context("empty ask side")?.px,
    ))
}

/// The exchange's own list of open orders once `done` holds for it, asked every 400 ms.
async fn open_where(
    client: &HlClient,
    user: &str,
    what: &str,
    done: impl Fn(&[Value]) -> bool,
) -> anyhow::Result<Vec<Value>> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let open = open_orders(client, user).await?;
        if done(&open) {
            return Ok(open);
        }
        if Instant::now() >= deadline {
            bail!("timed out waiting for {what} ({} open orders)", open.len());
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

/// A resting order of the probe as the exchange lists it: a post-only buy, far and small.
fn check_far_order(order: &Value, bid: Decimal) -> anyhow::Result<(Decimal, Decimal)> {
    let limit = Decimal::from_str(order["limitPx"].as_str().unwrap_or_default())?;
    let size = Decimal::from_str(order["sz"].as_str().unwrap_or_default())?;
    let below = 1.0 - px::to_f64(limit) / px::to_f64(bid);
    let notional = px::to_f64(limit * size);
    if order["side"] != "B" || order["tif"] != "Alo" || order["reduceOnly"] != false {
        bail!(
            "not a post-only buy: {} {} {}",
            order["side"],
            order["tif"],
            order["reduceOnly"]
        );
    }
    if !FAR.contains(&below) {
        bail!("{:.2} % below the bid: outside 25-30.5 %", below * 100.0);
    }
    if notional > MAX_NOTIONAL_USD {
        bail!("${notional:.2}: above the $15 ceiling");
    }
    Ok((limit, size))
}

/// Selects the market once the desk knows its markets (a core reads them as it starts).
async fn select(desk: &Desk, coin: &str) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        match desk.post("/api/select", json!({ "coin": coin })).await {
            Ok(_) => return Ok(()),
            Err(error)
                if error.to_string().contains("unknown market") && Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => return Err(error),
        }
    }
}

fn temp_dir(tag: &str) -> anyhow::Result<std::path::PathBuf> {
    let dir = std::env::temp_dir().join(format!(
        "kerf-live-probe-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "drives the HTTP endpoints of a LIVE core on the real exchange with far post-only orders"]
async fn live_probe_http_desk() -> anyhow::Result<()> {
    let (user, agent) = identity()?;
    // the core owns its wallet: the same key, read a second time (a wallet is not copied)
    let (_, core_agent) = identity()?;
    let coin = std::env::var("KERF_LIVE_PROBE_COIN").unwrap_or_else(|_| "HYPE".into());
    let network = Network::Mainnet;
    let user_hex = user.to_hex();
    let client = Arc::new(HlClient::new(network)?);
    println!("account {}", masked(&user_hex));
    println!("agent   {}", masked(&agent.address().to_hex()));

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
    let dir = temp_dir("http")?;
    let defaults = Config::default();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        mainnet: AccountSection {
            account_address: user_hex.clone(),
            ..defaults.mainnet.clone()
        },
        ..defaults
    };
    // the automation API is on: CANCEL ALL has bots to pause
    cfg.extensions.enabled = true;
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
    let since = now_ms().saturating_sub(5_000);
    let (rate_start, _) = rate(&client, &user_hex).await?;

    // a journal of the account's own earlier LIVE sessions, when one is given: the Execution Leak
    // Audit reads the desk's journal file, so it gets real fills to work on (a copy; never the file)
    if let Ok(journal) = std::env::var("KERF_LIVE_PROBE_JOURNAL") {
        let target =
            crate::journal::journal_file(&dir, &network.to_string(), false, Some(&user_hex));
        std::fs::copy(&journal, &target).context("the journal copy")?;
    }

    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    // the switches the core shares with the automation API (the API being on, PAUSE BOTS)
    let flags = ext.link().flags;
    let (ui, _) = tokio::sync::broadcast::channel(4_096);
    let state = watch(&ui);
    let handle = live_core(
        cfg.clone(),
        user,
        core_agent,
        client.clone(),
        ext.link(),
        ui.clone(),
    )?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let app = Arc::new(AppState::new(cfg, handle, ui, ext, addr));
    let served = router(app.clone());
    let server = tokio::spawn(async move { axum::serve(listener, served).await });
    let desk = Desk {
        addr,
        cookie: app.session.cookie_header(),
    };

    let outcome: anyhow::Result<()> = async {
        // ---- 1. the read endpoints ------------------------------------------------------
        let (status, health) = desk.call("GET", "/api/health", None, false).await?;
        println!("GET /api/health -> {status} {health}");
        assert_eq!((status, health["app"].as_str()), (200, Some("kerf")));
        assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
        let (status, _) = desk.call("GET", "/api/fee-tier", None, false).await?;
        println!("GET /api/fee-tier without the session cookie -> {status}");
        assert_eq!(status, 401, "the desk's endpoints need the browser session");

        let up = state_where(&state, "the core connected, in LIVE, epoch 0", |s| {
            s["ws"]["connected"] == true && s["panic"]["epoch"] == 0
        })
        .await?;
        println!(
            "state   LIVE on {network}: ws connected, panic epoch {}, feed watchdog {}, automation API on {} paused {}",
            up["panic"]["epoch"], up["feed_watchdog"]["state"], flags.is_api_on(), flags.is_paused()
        );
        assert!(flags.is_api_on(), "the automation API is on");
        assert!(!flags.is_paused());

        let guard = state_where(&state, "the wallet quota read from userRateLimit", |s| {
            s["rate_guard"]["wallet_quota"]["cap"].as_u64().unwrap_or(0) > 0
        })
        .await?["rate_guard"]
            .clone();
        let (used, cap) = rate(&client, &user_hex).await?;
        println!(
            "rate    wallet_quota {} | ip_429 {} | exchange says used {used} of {cap}",
            guard["wallet_quota"], guard["ip_429"]
        );
        assert_eq!(guard["wallet_quota"]["cap"].as_u64(), Some(cap));
        assert!(guard["wallet_quota"]["used"].as_u64().is_some_and(|u| u.abs_diff(used) <= 5));
        assert_eq!(guard["wallet_quota"]["level"], "ok");
        assert_eq!(guard["ip_429"]["level"], "ok");
        assert_eq!(guard["ip_429"]["hits"], 0);

        select(&desk, &coin).await?;

        // the fills of the last 30 days, market by market, against the exchange's own list
        let month = now_ms().saturating_sub(30 * 86_400_000);
        let direct: Value = client
            .info(json!({ "type": "userFillsByTime", "user": user_hex, "startTime": month }))
            .await?;
        let direct = direct.as_array().cloned().unwrap_or_default();
        let mut by_coin: std::collections::BTreeMap<String, usize> = Default::default();
        for fill in &direct {
            *by_coin
                .entry(fill["coin"].as_str().unwrap_or("?").to_string())
                .or_default() += 1;
        }
        println!("fills   the exchange lists {} fills of the last 30 days on {} markets", direct.len(), by_coin.len());
        let (mut shown, mut doubles, mut unread) = (0usize, 0usize, Vec::new());
        for (name, expected) in &by_coin {
            let path = format!("/api/fills/history?coin={}", query_escape(name));
            match desk.get(&path).await {
                Ok(view) => {
                    let rows = view["fills"].as_array().cloned().unwrap_or_default();
                    let mut ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
                    let all = ids.len();
                    ids.sort_unstable();
                    ids.dedup();
                    doubles += all - ids.len();
                    shown += rows.len();
                    println!(
                        "        {name}: desk {} / exchange {expected}, source {}, from {} d ago, truncated {}",
                        rows.len(),
                        view["source"],
                        now_ms().saturating_sub(view["from_ms"].as_u64().unwrap_or(0)) / 86_400_000,
                        view["truncated"]
                    );
                    assert_eq!(rows.len(), *expected, "{name}: every fill of the exchange once");
                    assert_eq!(view["source"], "exchange");
                }
                Err(error) => {
                    println!("        {name}: {error}");
                    unread.push(name.clone());
                }
            }
        }
        println!("fills   /api/fills/history shows {shown} of {} (doubles {doubles}; markets the desk could not show: {unread:?})", direct.len());
        assert_eq!(doubles, 0, "no fill twice");

        let tca = desk.get("/api/analytics/tca?range=all").await?;
        println!("GET /api/analytics/tca?range=all -> {}", brief(&tca));
        for (key, part) in tca.as_object().into_iter().flatten() {
            if part.is_object() {
                println!("        {key}: {}", brief(part));
            }
        }

        let deadline = Instant::now() + Duration::from_secs(20);
        let tier = loop {
            let tier = desk.get("/api/fee-tier").await?;
            if !tier["vol_14d_usd"].is_null() || Instant::now() >= deadline {
                break tier;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        };
        println!("GET /api/fee-tier -> {}", brief(&tier));
        assert_eq!(tier["source"], "exchange");
        assert!(tier["vol_14d_usd"].is_number(), "the 14-day volume was read");

        let subs = desk
            .post("/api/accounts/discover", json!({ "master": user_hex }))
            .await?;
        println!("POST /api/accounts/discover -> {}", brief(&subs));

        // ---- 2. the chart drag: place, move, cancel alone --------------------------------
        desk.post("/api/oneclick/arm", json!({ "on": true })).await?;
        let (bid, ask) = touch(&client, &coin).await?;
        let first = px::to_f64(bid) * 0.72;
        assert!(FAR.contains(&(1.0 - first / px::to_f64(bid))));
        let click = json!({ "coin": coin, "is_buy": true, "px": first, "usd": 11.5 });
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            match desk.post("/api/oneclick/order", click.clone()).await {
                Ok(_) => break,
                // the desk has not seen the market's book yet: nothing was sent
                Err(error) if error.to_string().contains("no order book") || error.to_string().contains("stale") => {
                    if Instant::now() >= deadline {
                        return Err(error);
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                Err(error) => return Err(error),
            }
        }
        let open = open_where(&client, &user_hex, "the 1-click order on the exchange", |o| o.len() == 1).await?;
        let (px0, sz0) = check_far_order(&open[0], bid)?;
        let oid0 = open[0]["oid"].as_u64().context("oid")?;
        println!(
            "drag    POST /api/oneclick/order -> resting BUY {} {coin} @ {px0} = ${:.2}, {:.1} % below the bid {bid} (ask {ask}), Alo, oid ...{}",
            px::wire(sz0),
            px::to_f64(px0 * sz0),
            (1.0 - px::to_f64(px0) / px::to_f64(bid)) * 100.0,
            oid0 % 10_000
        );
        state_where(&state, "the order in the core's list", |s| {
            s["orders"].as_array().is_some_and(|l| l.iter().any(|o| o["oid"].as_u64() == Some(oid0)))
        })
        .await?;
        let (bid, _) = touch(&client, &coin).await?;
        let target = px::to_f64(bid) * 0.71;
        assert!(FAR.contains(&(1.0 - target / px::to_f64(bid))));
        let pressed = Instant::now();
        let moved = desk
            .post("/api/orders/move", json!({ "coin": coin, "kind": "limit", "px": target, "oid": oid0 }))
            .await?;
        println!("drag    POST /api/orders/move -> {moved}");
        assert_eq!(moved["moved"], 1);
        let want = Decimal::from_str(moved["px"].as_str().unwrap_or_default())?;
        let open = open_where(&client, &user_hex, "the moved order on the exchange", |o| {
            o.len() == 1 && o[0]["oid"].as_u64() != Some(oid0)
        })
        .await?;
        let (px1, sz1) = check_far_order(&open[0], bid)?;
        let oid1 = open[0]["oid"].as_u64().context("oid")?;
        println!(
            "drag    openOrders: one order, BUY {} @ {px1} ({:.1} % below the bid {bid}), Alo, new oid ...{}; the old one is gone; {:.0} ms from the press",
            px::wire(sz1),
            (1.0 - px::to_f64(px1) / px::to_f64(bid)) * 100.0,
            oid1 % 10_000,
            pressed.elapsed().as_secs_f64() * 1000.0
        );
        assert_eq!(px1, want, "the price the desk answered is the price on the exchange");
        assert_eq!(sz1, sz0, "the size is kept");
        assert!(px1 < px0);
        state_where(&state, "the moved order in the core's list", |s| {
            s["orders"].as_array().is_some_and(|l| l.iter().any(|o| o["oid"].as_u64() == Some(oid1)))
        })
        .await?;
        let canceled = desk
            .post("/api/orders/cancel", json!({ "coin": coin, "oid": oid1 }))
            .await?;
        open_where(&client, &user_hex, "the single cancel", |o| o.is_empty()).await?;
        println!("drag    POST /api/orders/cancel -> {canceled}; openOrders 0");
        desk.post("/api/oneclick/arm", json!({ "on": false })).await?;

        // ---- 3. dead man's switch + ladder of three + CANCEL ALL -------------------------
        let dms = desk.post("/api/dms", json!({ "on": true })).await?;
        println!("dms     POST /api/dms on -> {dms}");
        assert_eq!(dms["enabled"], true);
        let (bid, _) = touch(&client, &coin).await?;
        let ladder = json!({
            "coin": coin, "is_buy": true, "total_usd": 36.0, "orders": 3,
            "start_bps": 2600.0, "end_bps": 3000.0, "profile": "flat",
        });
        let preview = desk.post("/api/ladder/preview", ladder.clone()).await?;
        let levels = preview["levels"].as_array().cloned().unwrap_or_default();
        println!("ladder  POST /api/ladder/preview -> {} levels, total ${:.2}, reference {}", levels.len(), preview["total_usd"].as_f64().unwrap_or(0.0), preview["reference"]);
        assert_eq!(levels.len(), 3);
        for level in &levels {
            let (level_px, usd) = (
                level["px"].as_str().and_then(|p| p.parse::<f64>().ok()).context("level px")?,
                level["usd"].as_f64().context("level usd")?,
            );
            let below = 1.0 - level_px / px::to_f64(bid);
            println!("        {} @ {} = ${usd:.2}, {:.1} % below the bid", level["sz"], level["px"], below * 100.0);
            // nothing is sent unless every level is far and small
            assert!(FAR.contains(&below), "a level is not 25-30.5 % below the bid");
            assert!((10.0..=MAX_NOTIONAL_USD).contains(&usd), "a level is not $10-$15");
        }
        let (rate_before_ladder, _) = rate(&client, &user_hex).await?;
        let started = desk.post("/api/ladder/start", ladder).await?;
        println!("ladder  POST /api/ladder/start -> {started}");
        let open = open_where(&client, &user_hex, "the three ladder orders on the exchange", |o| o.len() == 3).await?;
        for order in &open {
            let (level_px, level_sz) = check_far_order(order, bid)?;
            println!(
                "        openOrders: BUY {} @ {level_px} = ${:.2}, {:.1} % below the bid {bid}, Alo",
                px::wire(level_sz),
                px::to_f64(level_px * level_sz),
                (1.0 - px::to_f64(level_px) / px::to_f64(bid)) * 100.0
            );
        }

        // an engine works and the switch is on: the core sends scheduleCancel; this account is
        // under the exchange's volume threshold
        let tried = state_where(&state, "the answer to scheduleCancel", |s| {
            !s["dms"]["unavailable"].is_null() || !s["dms"]["error"].is_null() || s["dms"]["armed"] == true
        })
        .await?;
        println!("dms     state.dms = {}", tried["dms"]);
        let dms_rows = |s: &Value| -> Vec<String> {
            s["exec_log"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| row["kind"] == "dms")
                .map(|row| format!("{} [{}]", row["detail"].as_str().unwrap_or(""), row["result"].as_str().unwrap_or("")))
                .collect()
        };
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        let (rate_after_try, _) = rate(&client, &user_hex).await?;
        // more than two heartbeats (10 s each): nothing may be sent again
        tokio::time::sleep(Duration::from_secs(23)).await;
        let (rate_after_wait, _) = rate(&client, &user_hex).await?;
        let later = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let rows = dms_rows(&later);
        println!("dms     log rows after 23 s more: {rows:?}");
        println!(
            "dms     userRateLimit: before the ladder {rate_before_ladder}, after the first scheduleCancel {rate_after_try}, 23 s later {rate_after_wait} (the wait cost {})",
            rate_after_wait - rate_after_try
        );
        println!("dms     state.dms 23 s later = {}", later["dms"]);
        assert!(!tried["dms"]["unavailable"].is_null(), "under $1M of volume the exchange refuses: unavailable, not an error");
        assert!(later["dms"]["error"].is_null());
        assert_eq!(later["dms"]["armed"], false);
        assert_eq!(later["dms"]["renewals"], 0);
        assert_eq!(rate_after_wait, rate_after_try, "nothing more was sent after the refusal");
        assert_eq!(later["ws"]["connected"], true);

        let (rate_before_press, _) = rate(&client, &user_hex).await?;
        let pressed = Instant::now();
        let answer = desk.post("/api/cancel-all", json!({})).await?;
        println!("panic   POST /api/cancel-all answered in {:.0} ms: {answer}", pressed.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(answer["epoch"], 1, "the press starts epoch 1");
        let done = state_where(&state, "the core's REST check of CANCEL ALL", |s| {
            matches!(s["panic"]["verify"]["state"].as_str(), Some("clean" | "leftovers" | "unverified"))
        })
        .await?;
        println!("panic   state.panic = {}", done["panic"]);
        println!("panic   automation API: on {} paused {}", flags.is_api_on(), flags.is_paused());
        assert_eq!(done["panic"]["epoch"], 1);
        assert_eq!(done["panic"]["last"], "CANCEL ALL");
        assert_eq!(done["panic"]["verify"]["state"], "clean", "{}", done["panic"]);
        assert_eq!(done["panic"]["verify"]["left"], 0);
        assert!(flags.is_paused(), "CANCEL ALL put the automation API on PAUSE BOTS");
        let lines: Vec<String> = done["exec_log"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| row["detail"].as_str().map(String::from))
            .filter(|text| text.contains("CANCEL ALL") || text.contains("PAUSE BOTS"))
            .collect();
        println!("panic   log {lines:?}");
        let open = open_orders(&client, &user_hex).await?;
        println!(
            "panic   REST openOrders after CANCEL ALL: {} ({:.0} ms from the press to the verified state)",
            open.len(),
            pressed.elapsed().as_secs_f64() * 1000.0
        );
        assert!(open.is_empty(), "all three ladder orders are gone");
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        let (rate_end, _) = rate(&client, &user_hex).await?;
        println!("rate    userRateLimit {rate_start} -> {rate_end} over the whole probe (CANCEL ALL of 3 orders cost {})", rate_end - rate_before_press);
        Ok(())
    }
    .await;

    // whatever happened: nothing of the probe may rest (the account had no order at the start)
    if let Ok(left) = open_orders(&client, &user_hex).await {
        let cancels: Vec<CancelWire> = left
            .iter()
            .filter_map(|o| o["oid"].as_u64())
            .map(|oid| CancelWire {
                a: market.asset_id,
                o: oid,
            })
            .collect();
        if !cancels.is_empty() {
            println!(
                "cleanup canceling {} order(s) left by a failed step",
                cancels.len()
            );
            let _ = client
                .exchange(
                    &agent,
                    &Action::Cancel {
                        cancels,
                        fast: false,
                    },
                )
                .await;
        }
    }
    app.core.write().await.shutdown().await;
    server.abort();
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
    println!("PROBE OK: HTTP endpoints, drag move, single cancel, DMS refusal, ladder x3, CANCEL ALL + PAUSE BOTS; 0 open orders, 0 fills, balances unchanged");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "opens the read-only reference feeds of other venues for 15 s"]
async fn live_probe_reference_feeds() -> anyhow::Result<()> {
    if std::env::var("KERF_LIVE_PROBE").as_deref() != Ok("post-only-far") {
        bail!("set KERF_LIVE_PROBE=post-only-far to run this probe");
    }
    let coin = std::env::var("KERF_LIVE_PROBE_COIN").unwrap_or_else(|_| "BTC".into());
    let network = Network::Mainnet;
    let dir = temp_dir("reference")?;
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    assert!(!cfg.reference_feeds, "off unless the person agreed");
    assert!(!hl_core::endpoints::reference_feeds_allowed());
    let client = HlClient::new(network)?;
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let (ui, _) = tokio::sync::broadcast::channel(4_096);
    let state = watch(&ui);
    // no account, no key: a PAPER core on the real market data
    let handle = crate::core::spawn(
        cfg.clone(),
        network,
        ExecMode::Paper,
        ui.clone(),
        ext.link(),
    )
    .map_err(|e| anyhow!("{e}"))?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let app = Arc::new(AppState::new(cfg, handle, ui, ext, addr));
    let served = router(app.clone());
    let server = tokio::spawn(async move { axum::serve(listener, served).await });
    let desk = Desk {
        addr,
        cookie: app.session.cookie_header(),
    };

    let outcome: anyhow::Result<()> = async {
        state_where(&state, "the core connected", |s| s["ws"]["connected"] == true).await?;
        select(&desk, &coin).await?;
        let off = desk.get("/api/reference-feeds").await?;
        println!("GET  /api/reference-feeds -> enabled {} source {} hosts {}", off["enabled"], off["source"], off["hosts"]);
        assert_eq!(off["enabled"], false);
        let quiet = state_where(&state, "the reference view while off", |s| s["reference"].is_object()).await?;
        println!("state.reference while off = {}", quiet["reference"]);
        assert_eq!(quiet["reference"]["allowed"], false);
        let (status, refused) = desk
            .call("POST", "/api/reference-feeds", Some(&json!({ "enabled": true })), true)
            .await?;
        println!("POST /api/reference-feeds on, no consent -> {status} code {}", refused["code"]);
        assert_eq!((status, refused["code"].as_str()), (400, Some("consent_required")));

        let on = desk
            .post("/api/reference-feeds", json!({ "enabled": true, "consent": true }))
            .await?;
        println!("POST /api/reference-feeds on, consent -> enabled {}", on["enabled"]);
        assert_eq!(on["enabled"], true);
        let started = Instant::now();
        let mut samples = 0u32;
        let mut seen: std::collections::BTreeMap<String, (u32, f64, f64)> = Default::default();
        let mut worst_gap = 0.0f64;
        let (mut mid_low, mut mid_high) = (f64::MAX, 0.0f64);
        while started.elapsed() < Duration::from_secs(15) {
            tokio::time::sleep(Duration::from_millis(1_000)).await;
            let now = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let view = &now["reference"];
            if view["allowed"] != true {
                continue;
            }
            // Hyperliquid's mid, read here over REST and not taken from the desk
            let (bid, ask) = touch(&client, &coin).await?;
            let mid = px::to_f64(bid + ask) / 2.0;
            samples += 1;
            (mid_low, mid_high) = (mid_low.min(mid), mid_high.max(mid));
            for quote in view["quotes"].as_array().into_iter().flatten() {
                let (Some(venue), Some(ref_mid), Some(basis)) = (
                    quote["venue"].as_str(),
                    quote["mid"].as_f64(),
                    quote["basis_bps"].as_f64(),
                ) else {
                    continue;
                };
                if quote["stale"] == true {
                    continue;
                }
                let key = format!("{venue} {}{}", quote["symbol"].as_str().unwrap_or(""), if quote["perp"] == true { " perp" } else { " spot" });
                // the same arithmetic on a mid read independently a moment later
                let own = (mid / ref_mid - 1.0) * 10_000.0;
                worst_gap = worst_gap.max((own - basis).abs());
                let entry = seen.entry(key).or_insert((0, 0.0, 0.0));
                *entry = (entry.0 + 1, ref_mid, basis);
            }
        }
        let last = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        println!("15 s on: {samples} looks at state.reference (coin {}, error {})", last["reference"]["coin"], last["reference"]["error"]);
        for quote in last["reference"]["quotes"].as_array().into_iter().flatten() {
            println!(
                "        {} {} perp={} state {} host {} bid {} ask {} basis_bps {} age_ms {}",
                quote["venue"], quote["symbol"], quote["perp"], quote["state"], quote["host"], quote["bid"], quote["ask"], quote["basis_bps"], quote["age_ms"]
            );
        }
        for (venue, (looks, ref_mid, basis)) in &seen {
            println!("        {venue}: fresh in {looks} looks, last mid {ref_mid}, last basis {basis:+.2} bps");
        }
        println!("        largest gap between the desk's basis and (own REST mid / venue mid - 1) x 1e4: {worst_gap:.4} bps (Hyperliquid mid over the looks: {mid_low} .. {mid_high})");
        let venue_seen = |name: &str| seen.keys().any(|k| k.to_ascii_lowercase().contains(name));
        assert!(venue_seen("binance"), "Binance quotes arrived");
        assert!(venue_seen("coinbase"), "Coinbase quotes arrived");
        // the two mids are read up to a second apart: a few bps of market move at most
        assert!(worst_gap < 8.0, "the basis is (Hyperliquid mid / venue mid - 1) in bps");

        let off = desk
            .post("/api/reference-feeds", json!({ "enabled": false }))
            .await?;
        println!("POST /api/reference-feeds off -> enabled {} source {}", off["enabled"], off["source"]);
        assert_eq!(off["enabled"], false);
        assert!(!hl_core::endpoints::reference_feeds_allowed(), "the gate is shut again");
        let shut = state_where(&state, "the reference view off again", |s| s["reference"]["allowed"] == false).await?;
        println!("state.reference after = {}", shut["reference"]);
        Ok(())
    }
    .await;
    hl_core::endpoints::set_reference_feeds(false);
    app.core.write().await.shutdown().await;
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
    outcome?;
    println!("PROBE OK: reference feeds off -> on (15 s, quotes and basis checked) -> off");
    Ok(())
}

/// The account's USDC that can back an order: perp account value plus the spot USDC balance.
async fn usdc_of(client: &HlClient, user: &str) -> anyhow::Result<(f64, f64)> {
    let perp: Value = client
        .info(json!({ "type": "clearinghouseState", "user": user }))
        .await?;
    let spot: Value = client
        .info(json!({ "type": "spotClearinghouseState", "user": user }))
        .await?;
    let perp_value = perp["marginSummary"]["accountValue"]
        .as_str()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0);
    let spot_usdc = spot["balances"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|b| b["coin"] == "USDC")
        .and_then(|b| b["total"].as_str())
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0);
    Ok((perp_value, spot_usdc))
}

/// The account's position on `coin` as `clearinghouseState` has it, or `None` when flat.
async fn rest_position(client: &HlClient, user: &str, coin: &str) -> anyhow::Result<Option<Value>> {
    let perp: Value = client
        .info(json!({ "type": "clearinghouseState", "user": user }))
        .await?;
    Ok(perp["assetPositions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|p| p["position"].clone())
        .find(|p| {
            p["coin"] == coin
                && p["szi"]
                    .as_str()
                    .is_some_and(|s| s.parse::<f64>().is_ok_and(|v| v != 0.0))
        }))
}

fn text_f64(value: &Value) -> Option<f64> {
    value
        .as_str()
        .and_then(|v| v.parse::<f64>().ok())
        .or_else(|| value.as_f64())
}

/// ONE controlled micro cycle with real fills on mainnet, allowed by the owner for this run only:
/// a long of $11-$14 of a liquid market is opened (Smart Maker at the best bid for 15 s, then an
/// IOC capped 0.15 % through the touch for what is left), the desk's own view of the position is
/// compared with the exchange's, FLATTEN ALL closes it, and the fills are looked up in the desk's
/// history and its Execution Leak Audit. Hard limits checked before anything is sent: balance of
/// at least $12, spread of at most 5 bps, and a worst case (both caps hit, fees paid) under $0.30.
///
/// Refuses to start unless `KERF_LIVE_PROBE=real-fill-micro` (the far post-only probes need
/// another word, so one can never start the other).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "opens and closes a REAL $11-$14 position on mainnet; needs the owner's word each time"]
async fn live_probe_real_fill_cycle() -> anyhow::Result<()> {
    const MAX_LOSS_USD: f64 = 0.30;
    const ENTRY_IOC_CAP_BPS: f64 = 15.0;
    const FLATTEN_CAP_PCT: f64 = 1.0;
    let (user, agent) = crate::verify::live_probe::identity_for("real-fill-micro")?;
    let (_, core_agent) = crate::verify::live_probe::identity_for("real-fill-micro")?;
    let coin = std::env::var("KERF_LIVE_PROBE_COIN").unwrap_or_else(|_| "HYPE".into());
    let network = Network::Mainnet;
    let user_hex = user.to_hex();
    let client = Arc::new(HlClient::new(network)?);
    println!("account {}", masked(&user_hex));
    println!("agent   {}", masked(&agent.address().to_hex()));

    // ---- before anything is sent ---------------------------------------------------------
    let agents: Value = client
        .info(json!({ "type": "extraAgents", "user": user_hex }))
        .await?;
    if !agents.as_array().is_some_and(|list| {
        list.iter().any(|a| {
            a["address"]
                .as_str()
                .is_some_and(|x| x.eq_ignore_ascii_case(&agent.address().to_hex()))
        })
    }) {
        bail!("AGENT_NOT_APPROVED: no order was sent");
    }
    let dir = temp_dir("fill")?;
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
    let before = balances(&client, &user_hex).await?;
    if !open_orders(&client, &user_hex).await?.is_empty() || !before.contains("positions 0") {
        bail!("the account has open orders or positions ({before}): FLATTEN ALL would touch them - not started");
    }
    let (perp_before, spot_before) = usdc_of(&client, &user_hex).await?;
    println!("before  {before}");
    if perp_before + spot_before < 12.0 {
        bail!(
            "ABORTED before sending: ${:.2} of USDC is under the $12 the cycle needs",
            perp_before + spot_before
        );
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
    let (bid, ask) = touch(&client, &coin).await?;
    let spread_bps = (px::to_f64(ask) / px::to_f64(bid) - 1.0) * 10_000.0;
    // the smallest size worth $11.5 at the bid
    let mut sz = px::round_sz(px::from_f64(11.5 / px::to_f64(bid)), market.sz_decimals);
    while px::to_f64(sz * bid) < 11.5 {
        sz += px::lot(market.sz_decimals);
    }
    let notional = px::to_f64(sz * ask);
    // worst case: the entry IOC at its cap, the exit at the flatten cap, taker + builder both ways
    let fee_rate = market.fees.taker + 0.000_05;
    let worst = notional
        * (spread_bps / 10_000.0
            + ENTRY_IOC_CAP_BPS / 10_000.0
            + FLATTEN_CAP_PCT / 100.0
            + 2.0 * fee_rate);
    let expected = notional * (spread_bps / 10_000.0 + 2.0 * fee_rate);
    println!(
        "plan    BUY {} {coin} = ${notional:.2} at the ask {ask} (bid {bid}, spread {spread_bps:.2} bps); expected cost ${expected:.4}, worst case ${worst:.4} (limit ${MAX_LOSS_USD})",
        px::wire(sz)
    );
    if !(11.0..=14.0).contains(&notional) {
        bail!("ABORTED before sending: ${notional:.2} is outside $11-$14");
    }
    if spread_bps > 5.0 {
        bail!("ABORTED before sending: the spread is {spread_bps:.2} bps (limit 5)");
    }
    if worst > MAX_LOSS_USD {
        bail!("ABORTED before sending: the worst case ${worst:.4} is above ${MAX_LOSS_USD}");
    }
    let since = now_ms().saturating_sub(2_000);

    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let (ui, _) = tokio::sync::broadcast::channel(4_096);
    let state = watch(&ui);
    let handle = live_core(
        cfg.clone(),
        user,
        core_agent,
        client.clone(),
        ext.link(),
        ui.clone(),
    )?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let app = Arc::new(AppState::new(cfg, handle, ui, ext, addr));
    let served = router(app.clone());
    let server = tokio::spawn(async move { axum::serve(listener, served).await });
    let desk = Desk {
        addr,
        cookie: app.session.cookie_header(),
    };
    let shown = |s: &Value| -> Option<Value> {
        s["positions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p["coin"] == coin.as_str())
            .cloned()
    };
    let problems: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    let check = |ok: bool, what: String| {
        if !ok {
            println!("CHECK FAILED: {what}");
            problems
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(what);
        }
    };
    let mut log: Vec<String> = Vec::new();
    let mut say = |line: String| {
        println!("{line}");
        log.push(line);
    };

    let outcome: anyhow::Result<()> = async {
        state_where(&state, "the core connected, in LIVE", |s| {
            s["ws"]["connected"] == true && s["panic"]["epoch"] == 0
        })
        .await?;
        select(&desk, &coin).await?;
        let policy = desk
            .post("/api/flatten/config", json!({ "mode": "capped", "slippage_cap_pct": FLATTEN_CAP_PCT }))
            .await?;
        say(format!("policy  FLATTEN ALL: mode {} cap {} % (set for this run: keeps the worst case under the limit)", policy["mode"], policy["slippage_cap_pct"]));

        // ---- 1. the entry: Smart Maker at the best bid, 15 s ------------------------------
        let size = px::to_f64(sz);
        let maker = json!({
            "coin": coin, "is_buy": true, "size": size, "offset_ticks": 0, "max_chase_bps": 30.0,
            "shield_enabled": false,
        });
        let deadline = Instant::now() + Duration::from_secs(20);
        let started = loop {
            match desk.post("/api/chase/start", maker.clone()).await {
                Ok(answer) => break answer,
                Err(error) if (error.to_string().contains("no order book") || error.to_string().contains("stale") || error.to_string().contains("no price")) && Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                }
                Err(error) => return Err(error),
            }
        };
        let id = started["id"].as_u64().context("the task's id")?;
        let entry_started = Instant::now();
        say(format!("entry   POST /api/chase/start -> Smart Maker #{id}: BUY {} {coin} post-only at the best bid, no builder code", px::wire(sz)));
        let task = |s: &Value| -> Value {
            s["chases"].as_array().and_then(|l| l.iter().find(|c| c["id"] == id)).cloned().unwrap_or(Value::Null)
        };
        let filled_of = |s: &Value| -> f64 { task(s)["filled_sz"].as_str().and_then(|v| v.parse().ok()).unwrap_or(0.0) };
        let mut entry_path = "maker";
        while entry_started.elapsed() < Duration::from_secs(15) {
            let now = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if task(&now)["outcome"] == "done" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let at_timeout = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if task(&at_timeout)["outcome"] != "done" {
            say(format!("entry   15 s: the maker filled {} of {} - canceling it", filled_of(&at_timeout), size));
            let _ = desk.post("/api/chase/cancel", json!({ "id": id })).await;
            let ended = state_where(&state, "the maker task ended", |s| !task(s)["outcome"].is_null()).await?;
            open_where(&client, &user_hex, "the maker's order off the book", |o| o.is_empty()).await?;
            // what the exchange says is held now decides what is still to buy
            tokio::time::sleep(Duration::from_millis(700)).await;
            let held = rest_position(&client, &user_hex, &coin).await?
                .and_then(|p| text_f64(&p["szi"]))
                .unwrap_or(0.0)
                .max(filled_of(&ended));
            let rest = ((size - held) * 10f64.powi(market.sz_decimals as i32)).round() / 10f64.powi(market.sz_decimals as i32);
            let (_, ask_now) = touch(&client, &coin).await?;
            if rest * px::to_f64(ask_now) >= 10.0 {
                entry_path = if held > 0.0 { "maker + IOC" } else { "IOC" };
                let answer = desk
                    .post("/api/order/market", json!({ "coin": coin, "is_buy": true, "size": rest, "slippage_bps": ENTRY_IOC_CAP_BPS }))
                    .await?;
                say(format!("entry   POST /api/order/market BUY {rest} capped {ENTRY_IOC_CAP_BPS} bps through the ask {ask_now} -> {answer}"));
            } else if held > 0.0 {
                entry_path = "maker (partial)";
                say(format!("entry   what is left ({rest}) is under the $10 minimum: the cycle goes on with the {held} filled"));
            } else {
                bail!("the entry did not fill and nothing is left to send");
            }
        }
        // ---- 2. the position: desk against the exchange -----------------------------------
        let position = {
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                if let Some(p) = rest_position(&client, &user_hex, &coin).await? {
                    break p;
                }
                if Instant::now() >= deadline {
                    bail!("no position on the exchange 15 s after the entry");
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        };
        let rest_szi = text_f64(&position["szi"]).context("szi")?;
        say(format!("entry   filled via {entry_path} in {:.1} s", entry_started.elapsed().as_secs_f64()));
        let seen = state_where(&state, "the desk showing the exchange's position", |s| {
            shown(s).is_some_and(|p| p["szi"].as_str().and_then(|v| v.parse::<f64>().ok()) == Some(rest_szi) && p["margin_used"].is_number())
        })
        .await?;
        let mine = shown(&seen).context("the desk's position")?;
        // read again beside the desk's view (the mark moves between two reads)
        let position = rest_position(&client, &user_hex, &coin).await?.context("the position")?;
        say(format!(
            "state   desk:     szi {} entry {} margin_used {} liquidation {} upnl {}",
            mine["szi"], mine["entry_px"], mine["margin_used"], mine["liquidation_px"], mine["upnl"]
        ));
        say(format!(
            "state   exchange: szi {} entryPx {} marginUsed {} liquidationPx {} unrealizedPnl {} leverage {}",
            position["szi"], position["entryPx"], position["marginUsed"], position["liquidationPx"], position["unrealizedPnl"], position["leverage"]
        ));
        let entry_px = text_f64(&position["entryPx"]).context("entryPx")?;
        check((mine["entry_px"].as_f64().unwrap_or(0.0) - entry_px).abs() < 1e-9, "entry price: desk and exchange differ".into());
        let (margin_mine, margin_rest) = (mine["margin_used"].as_f64().unwrap_or(0.0), text_f64(&position["marginUsed"]).unwrap_or(0.0));
        check((margin_mine - margin_rest).abs() <= margin_rest * 0.01 + 1e-6, format!("margin used: {margin_mine} vs {margin_rest}"));
        match (mine["liquidation_px"].as_f64(), text_f64(&position["liquidationPx"])) {
            (Some(a), Some(b)) => check((a - b).abs() <= b * 0.005, format!("liquidation price: {a} vs {b}")),
            (None, None) => {}
            other => check(false, format!("liquidation price differs in kind: {other:?}")),
        }
        let fills: Value = client
            .info(json!({ "type": "userFillsByTime", "user": user_hex, "startTime": since }))
            .await?;
        let entry_fills = fills.as_array().cloned().unwrap_or_default();
        for fill in &entry_fills {
            say(format!(
                "fill    {} {} {} @ {} fee {} {} builderFee {} crossed {} dir {}",
                fill["coin"], fill["side"], fill["sz"], fill["px"], fill["fee"], fill["feeToken"], fill["builderFee"], fill["crossed"], fill["dir"]
            ));
        }
        check(!entry_fills.is_empty(), "the exchange lists no fill of the entry".into());
        check(entry_fills.iter().all(|f| !f["builderFee"].is_null()), "a fill of the entry carries no builderFee".into());

        // ---- 3. FLATTEN ALL ---------------------------------------------------------------
        let pressed = Instant::now();
        let answer = desk.post("/api/flatten-all", json!({})).await?;
        say(format!("flatten POST /api/flatten-all answered in {:.0} ms: epoch {} orders {} engines {}", pressed.elapsed().as_secs_f64() * 1000.0, answer["epoch"], answer["orders"], answer["engines"]));
        let flat_rest = {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                if rest_position(&client, &user_hex, &coin).await?.is_none() {
                    break pressed.elapsed();
                }
                if Instant::now() >= deadline {
                    bail!("the position is still on the exchange 20 s after FLATTEN ALL");
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        };
        say(format!("flatten the exchange shows no position {:.0} ms after the press (REST, polled every 120 ms)", flat_rest.as_secs_f64() * 1000.0));
        let done = state_where(&state, "the run ended and the REST check answered", |s| {
            s["flatten"]["running"].is_null()
                && !s["flatten"]["last"].is_null()
                && matches!(s["panic"]["verify"]["state"].as_str(), Some("clean" | "leftovers" | "unverified"))
        })
        .await?;
        say(format!("flatten state.flatten.last = {}", done["flatten"]["last"]));
        say(format!("flatten state.panic.verify = {}", done["panic"]["verify"]));
        say(format!("flatten state.flatten.residual = {}", done["flatten"]["residual"]));
        check(done["flatten"]["last"]["state"] == "flat", "FLATTEN ALL did not end flat".into());
        check(done["panic"]["verify"]["state"] == "clean", "the REST check did not end clean".into());
        check(done["flatten"]["residual"].as_array().is_some_and(Vec::is_empty), "a residual is reported".into());
        check(open_orders(&client, &user_hex).await?.is_empty(), "an order is open after FLATTEN ALL".into());

        // ---- 4. the fills in the desk's history and audit ---------------------------------
        let fills: Value = client
            .info(json!({ "type": "userFillsByTime", "user": user_hex, "startTime": since }))
            .await?;
        let all = fills.as_array().cloned().unwrap_or_default();
        for fill in all.iter().skip(entry_fills.len()) {
            say(format!(
                "fill    {} {} {} @ {} fee {} {} builderFee {} crossed {} dir {} closedPnl {}",
                fill["coin"], fill["side"], fill["sz"], fill["px"], fill["fee"], fill["feeToken"], fill["builderFee"], fill["crossed"], fill["dir"], fill["closedPnl"]
            ));
        }
        let fee_sum: f64 = all.iter().filter_map(|f| text_f64(&f["fee"])).sum();
        let builder_sum: f64 = all.iter().filter_map(|f| text_f64(&f["builderFee"])).sum();
        let pnl_sum: f64 = all.iter().filter_map(|f| text_f64(&f["closedPnl"])).sum();
        say(format!("fills   exchange: {} fills, fees ${fee_sum:.6} (builder ${builder_sum:.6} of it), closedPnl ${pnl_sum:.6}, net ${:.6}", all.len(), pnl_sum - fee_sum));
        let history = {
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let view = desk.get(&format!("/api/fills/history?coin={}", query_escape(&coin))).await?;
                let fresh = view["fills"].as_array().map_or(0, |rows| rows.iter().filter(|r| r["t_ms"].as_u64().is_some_and(|t| t >= since)).count());
                if fresh >= all.len() || Instant::now() >= deadline {
                    break view;
                }
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
        };
        let rows: Vec<Value> = history["fills"].as_array().cloned().unwrap_or_default().into_iter().filter(|r| r["t_ms"].as_u64().is_some_and(|t| t >= since)).collect();
        let mut ids: Vec<String> = rows.iter().filter_map(|r| r["id"].as_str().map(String::from)).collect();
        ids.sort();
        let unique = { let mut u = ids.clone(); u.dedup(); u.len() };
        let fee_rows: f64 = rows.iter().filter_map(|r| r["fee_usd"].as_f64()).sum();
        say(format!("history /api/fills/history: {} fresh rows, {unique} distinct ids, fees ${fee_rows:.6} (source {})", rows.len(), history["source"]));
        check(rows.len() == all.len(), format!("history rows {} vs exchange fills {}", rows.len(), all.len()));
        check(unique == rows.len(), "a fill is twice in the history".into());
        check((fee_rows - fee_sum).abs() < 1e-6, format!("history fees {fee_rows} vs exchange {fee_sum}"));
        for fill in &all {
            let tid = fill["tid"].as_u64().unwrap_or(0).to_string();
            match rows.iter().find(|r| r["id"] == tid.as_str()) {
                Some(row) => check((row["fee_usd"].as_f64().unwrap_or(-1.0) - text_f64(&fill["fee"]).unwrap_or(0.0)).abs() < 1e-9, format!("fee of fill ...{}", &tid[tid.len().saturating_sub(4)..])),
                None => check(false, "a fill is missing from the history".into()),
            }
        }
        let first = desk.get("/api/analytics/tca?range=session").await?;
        say(format!("tca     at once: fills {} volume ${:.2} fees {} adverse {}", first["fills"], first["volume_usd"].as_f64().unwrap_or(0.0), brief(&first["fees"]), brief(&first["adverse"])));
        // the markouts are measured 5 s and 30 s after each fill
        tokio::time::sleep(Duration::from_secs(34)).await;
        let tca = desk.get("/api/analytics/tca?range=session").await?;
        say(format!("tca     34 s later: fills {} volume ${:.2}", tca["fills"], tca["volume_usd"].as_f64().unwrap_or(0.0)));
        say(format!("tca     fees: {}", brief(&tca["fees"])));
        say(format!("tca     adverse: {}", brief(&tca["adverse"])));
        say(format!("tca     slippage: {}", brief(&tca["slippage"])));
        say(format!("tca     main_leak: {}", brief(&tca["main_leak"])));
        check(tca["fills"].as_u64() == Some(all.len() as u64), format!("the audit counts {} fills, the exchange {}", tca["fills"], all.len()));
        check((tca["fees"]["paid_usd"].as_f64().unwrap_or(-1.0) - fee_sum).abs() < 1e-6, format!("the audit's fees {} vs the exchange's {fee_sum}", tca["fees"]["paid_usd"]));
        check((tca["fees"]["builder_paid_usd"].as_f64().unwrap_or(-1.0) - builder_sum).abs() < 1e-6, format!("the audit's builder share {} vs {builder_sum}", tca["fees"]["builder_paid_usd"]));
        check(tca["adverse"]["measured_5s"].as_u64().unwrap_or(0) + tca["slippage"]["measured"].as_u64().unwrap_or(0) >= 1, "no markout was measured".into());
        Ok(())
    }
    .await;

    // whatever happened: no order and no position may be left
    if let Ok(left) = open_orders(&client, &user_hex).await {
        let cancels: Vec<CancelWire> = left
            .iter()
            .filter_map(|o| o["oid"].as_u64())
            .map(|oid| CancelWire {
                a: market.asset_id,
                o: oid,
            })
            .collect();
        if !cancels.is_empty() {
            println!("cleanup canceling {} order(s)", cancels.len());
            let _ = client
                .exchange(
                    &agent,
                    &Action::Cancel {
                        cancels,
                        fast: false,
                    },
                )
                .await;
        }
    }
    for attempt in 0..3 {
        let Ok(Some(position)) = rest_position(&client, &user_hex, &coin).await else {
            break;
        };
        println!("cleanup attempt {}: a position of {} is still open - FLATTEN ALL again (capped {FLATTEN_CAP_PCT} %)", attempt + 1, position["szi"]);
        let _ = desk.post("/api/flatten-all", json!({})).await;
        tokio::time::sleep(Duration::from_secs(4)).await;
    }
    app.core.write().await.shutdown().await;
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let left = open_orders(&client, &user_hex).await?.len();
    let position_left = rest_position(&client, &user_hex, &coin).await?;
    let after = balances(&client, &user_hex).await?;
    let (perp_after, spot_after) = usdc_of(&client, &user_hex).await?;
    let change = (perp_after + spot_after) - (perp_before + spot_before);
    println!("before  {before}");
    println!(
        "after   {after}; open orders {left}; position {}",
        position_left
            .as_ref()
            .map_or("none".to_string(), |p| p["szi"].to_string())
    );
    println!("USDC    perp {perp_before} -> {perp_after}, spot {spot_before} -> {spot_after}: change {change:+.6}");
    outcome?;
    assert_eq!(left, 0, "no order is left");
    assert!(position_left.is_none(), "no position is left");
    let problems = problems.into_inner().unwrap_or_else(|e| e.into_inner());
    assert!(
        change > -MAX_LOSS_USD,
        "the cycle cost ${:.4}, above the ${MAX_LOSS_USD} limit",
        -change
    );
    assert!(
        problems.is_empty(),
        "the money part is done and flat; comparisons that did not hold: {problems:?}"
    );
    println!("PROBE OK: real entry, desk = exchange, FLATTEN ALL flat and verified, history and audit hold each fill once; 0 orders, 0 positions, USDC change {change:+.6}");
    Ok(())
}
