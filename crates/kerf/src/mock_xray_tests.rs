// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! X-Ray against the mock exchange over real sockets: the prints name their accounts, the desk
//! reads the taker of a large order through `clearinghouseState`, labels what it did, maps where
//! its position would be liquidated, and stops reading when Hyperliquid answers 429.

use super::mock_chaos_tests::{desk_on, stop};
use super::mock_exchange_tests::{subscribed, wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

const WHALE: &str = "0x00000000000000000000000000000000000a11ce";

async fn view(desk: &LiveDesk) -> Value {
    desk.handle
        .request(ApiRequest::XrayView)
        .await
        .expect("the X-Ray view")
}

fn reads(mock: &MockExchange) -> u64 {
    mock.coverage()
        .info
        .get("clearinghouseState")
        .copied()
        .unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_taker_of_a_large_order_is_read_and_labelled() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    desk.handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    // a print the mock makes before it holds the desk's subscription reaches no one (the first
    // snapshot is history), so the whale would never be seen: wait until it is registered
    subscribed(&mock, "trades", PERP_COIN).await;
    let mut config = view(&desk).await["config"].clone();
    config["min_print_usd"] = json!(1_000.0);
    config["min_position_usd"] = json!(10_000.0);
    let config: hl_engines::xray::XrayConfig = serde_json::from_value(config).unwrap();
    desk.handle
        .request(ApiRequest::XrayConfig(config))
        .await
        .unwrap();
    // the whale lifts the asks: 300 HYPE, about $12,000
    mock.quote(PERP_COIN, false, "40.05", "400");
    mock.taker_as(WHALE, PERP_COIN, true, "40.05", "300");
    let row = wait_for("the whale's order read and labelled", || async {
        let view = view(&desk).await;
        let row = view["rows"].as_array()?.first()?.clone();
        (row["confirmed"] == true).then_some(row)
    })
    .await;
    assert_eq!(row["taker"], WHALE);
    assert_eq!(row["intent"], "open_long");
    assert_eq!(row["intent_label"], "OPEN LONG");
    assert_eq!(row["after_szi"], json!(300.0));
    assert!(reads(&mock) >= 1);

    // the exchange now reports where the position would be liquidated; the next order adds to it
    mock.set_liquidation(WHALE, PERP_COIN, Some("34.5"));
    mock.quote(PERP_COIN, false, "40.06", "300");
    mock.taker_as(WHALE, PERP_COIN, true, "40.06", "200");
    let magnets = wait_for("the liquidation zone of the whale", || async {
        let view = view(&desk).await;
        let first = view["rows"][0].clone();
        let magnets = view["magnets"].as_array()?.clone();
        (first["confirmed"] == true && !magnets.is_empty()).then_some((first, magnets))
    })
    .await;
    let (added, zones) = magnets;
    assert_eq!(added["intent"], "add_long");
    assert_eq!(added["before_szi"], json!(300.0));
    assert_eq!(zones[0]["side"], "long");
    assert_eq!(zones[0]["px"], json!(34.5));
    assert_eq!(zones[0]["wallets"], json!(1));
    let whales = view(&desk).await["whales"].clone();
    assert_eq!(whales[0]["address"], WHALE);
    assert_eq!(whales[0]["position"]["szi"], json!(500.0));

    // Hyperliquid answers 429: the scanner pauses and reads nothing more meanwhile
    mock.fail_info("clearinghouseState", Some(WHALE), 429, 1);
    // the whale sells into a bid
    mock.quote(PERP_COIN, true, "39.95", "100");
    mock.taker_as(WHALE, PERP_COIN, false, "39.95", "60");
    let status = wait_for("the 429 seen", || async {
        let status = view(&desk).await["status"].clone();
        (status["stats"]["rate_limited"] == 1).then_some(status)
    })
    .await;
    assert!(status["paused_until"].as_u64().is_some(), "{status}");
    let after = mock.info_about(WHALE);
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(mock.info_about(WHALE), after, "no read during the pause");
    stop(desk).await;
}

/// A 429 on one of the desk's own requests (here its account refresh) makes the scanner yield:
/// no read of another account for a minute, though a large order waits to be looked into.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_scanner_yields_to_the_desks_own_requests() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    desk.handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    // a print the mock makes before it holds the desk's subscription reaches no one (the first
    // snapshot is history), so the whale would never be seen: wait until it is registered
    subscribed(&mock, "trades", PERP_COIN).await;
    let mut config = view(&desk).await["config"].clone();
    config["min_print_usd"] = json!(1_000.0);
    let config: hl_engines::xray::XrayConfig = serde_json::from_value(config).unwrap();
    desk.handle
        .request(ApiRequest::XrayConfig(config))
        .await
        .unwrap();
    // every info request answers 429 for a while: the account refresh meets it first
    mock.fail_info("", None, 429, 40);
    wait_for("a 429 on the desk's own requests", || async {
        let status = view(&desk).await["status"].clone();
        status["paused_until"].as_u64().map(|_| ())
    })
    .await;
    mock.heal_info();
    mock.quote(PERP_COIN, false, "40.05", "400");
    let before = reads(&mock);
    mock.taker_as(WHALE, PERP_COIN, true, "40.05", "300");
    wait_for("the order on the X-Ray tape", || async {
        let view = view(&desk).await;
        view["rows"].as_array()?.first().map(|_| ())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(4_000)).await;
    assert_eq!(
        mock.info_about(WHALE),
        0,
        "the scanner waits ({before} account reads before)"
    );
    let status = view(&desk).await["status"].clone();
    assert_eq!(status["stats"]["rate_limited"], 0, "{status}");
    stop(desk).await;
}

fn info_reads(mock: &MockExchange, kind: &str) -> u64 {
    mock.coverage().info.get(kind).copied().unwrap_or(0)
}

fn dossier_of(address: &str, refresh: bool) -> ApiRequest {
    ApiRequest::XrayDossier(DossierParams {
        address: address.into(),
        refresh,
    })
}

/// A click on an account in X-Ray: every open position with where it would be liquidated and
/// how far that is, the day's fills, the weight it cost, and a second click answered from memory.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_click_on_a_wallet_reads_its_dossier_within_the_budget() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    desk.handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    // a print the mock makes before it holds the desk's subscription reaches no one (the first
    // snapshot is history), so the whale would never be seen: wait until it is registered
    subscribed(&mock, "trades", PERP_COIN).await;
    // the whale holds 300 HYPE long, liquidated at 34.5
    mock.quote(PERP_COIN, false, "40.05", "400");
    mock.taker_as(WHALE, PERP_COIN, true, "40.05", "300");
    mock.set_liquidation(WHALE, PERP_COIN, Some("34.5"));
    let now = now_ms();
    mock.set_fills_of(
        WHALE,
        vec![
            // older than a day: not asked for
            json!({ "coin": PERP_COIN, "px": "35.0", "sz": "50", "side": "A", "time": now - 2 * 86_400_000,
                    "dir": "Close Long", "closedPnl": "-12.5", "fee": "0.7", "crossed": false }),
            json!({ "coin": PERP_COIN, "px": "39.9", "sz": "120", "side": "B", "time": now - 7_200_000,
                    "dir": "Open Long", "closedPnl": "0.0", "fee": "1.9152", "crossed": true }),
            json!({ "coin": PERP_COIN, "px": "40.05", "sz": "180", "side": "B", "time": now - 60_000,
                    "dir": "Open Long", "closedPnl": "0.0", "fee": "2.8836", "crossed": true }),
        ],
    );
    let before_states = info_reads(&mock, "clearinghouseState");
    let before_whale = mock.info_about(WHALE);
    let asked = desk.handle.request(dossier_of(WHALE, false)).await.unwrap();
    assert_eq!(asked["address"], WHALE);
    assert!(
        asked["state"] == "loading" || asked["state"] == "waiting",
        "{asked}"
    );
    let ready = wait_for("the dossier with its fills", || async {
        let answer = desk.handle.request(dossier_of(WHALE, false)).await.unwrap();
        (answer["state"] == "ready" && answer["dossier"]["fills"]["state"] == "ready")
            .then_some(answer)
    })
    .await;
    let dossier = &ready["dossier"];
    assert_eq!(dossier["kind"], "wallet");
    assert_eq!(dossier["watched"], false);
    let position = &dossier["positions"][0];
    assert_eq!(position["coin"], PERP_COIN);
    assert_eq!(position["side"], "long");
    assert_eq!(position["szi"], json!(300.0));
    assert_eq!(position["liquidation_px"], json!(34.5));
    let distance = position["liq_distance_pct"].as_f64().unwrap();
    let mark = position["mark_px"].as_f64().unwrap();
    assert!(
        (distance - (34.5 - mark) / mark * 100.0).abs() < 1e-9,
        "{position}"
    );
    assert!((-16.0..=-12.0).contains(&distance), "{distance}");
    assert_eq!(dossier["nearest_liq"]["coin"], PERP_COIN);
    assert_eq!(dossier["totals"]["positions"], 1);
    assert!(dossier["totals"]["long_usd"].as_f64().unwrap() > 11_000.0);
    assert_eq!(dossier["totals"]["short_usd"], json!(0.0));
    // the fills of the last day, newest first
    let fills = dossier["fills"]["rows"].as_array().unwrap();
    assert_eq!(fills.len(), 2, "{fills:?}");
    assert_eq!(fills[0]["sz"], json!(180.0));
    assert_eq!(fills[0]["side"], "buy");
    assert_eq!(fills[0]["dir"], "Open Long");
    assert_eq!(fills[1]["sz"], json!(120.0));
    assert_eq!(dossier["fills"]["window_h"], 24);
    // one read of every dex and one of the fills about this account (the desk's own account is
    // read too, by the desk itself); the weight: 2 a dex, 20 + 1 for the fills
    let dexs = dossier["dexs"].as_array().unwrap().len() as u64;
    assert!(dexs >= 1);
    assert!(info_reads(&mock, "clearinghouseState") - before_states >= dexs);
    assert_eq!(mock.info_about(WHALE) - before_whale, dexs + 1);
    assert_eq!(dossier["weight"], json!(2 * dexs + 21));
    let status = view(&desk).await["status"].clone();
    let used = status["used_last_min"].as_u64().unwrap();
    assert!(
        used >= 2 * dexs + 21 && used <= hl_engines::xray::MAX_BUDGET_PER_MIN as u64,
        "{status}"
    );
    // a second click within the minute costs nothing
    let whale_reads = mock.info_about(WHALE);
    assert!(whale_reads > before_whale);
    let again = desk.handle.request(dossier_of(WHALE, false)).await.unwrap();
    assert_eq!(again["state"], "ready");
    assert_eq!(mock.info_about(WHALE), whale_reads, "answered from memory");
    // ... a refresh reads again, and what was read stays on screen meanwhile
    let refreshed = desk.handle.request(dossier_of(WHALE, true)).await.unwrap();
    assert_eq!(refreshed["dossier"]["positions"][0]["szi"], json!(300.0));
    wait_for("the refresh read", || {
        let reads = mock.info_about(WHALE);
        async move { (reads > whale_reads).then_some(()) }
    })
    .await;
    // an address that is none is refused in words
    let refused = desk
        .handle
        .request(dossier_of("0x123", false))
        .await
        .unwrap_err();
    assert!(!refused.is_empty());
    stop(desk).await;
}

/// "Alert on next trade": armed on an account, the desk says so once when that account prints on
/// a followed market, and the alert is spent (on file too).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_armed_account_is_announced_on_its_next_print_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    desk.handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    // a print the mock makes before it holds the desk's subscription reaches no one (the first
    // snapshot is history), so the whale would never be seen: wait until it is registered
    subscribed(&mock, "trades", PERP_COIN).await;
    let armed = desk
        .handle
        .request(ApiRequest::XrayAlertNext(AlertNextParams {
            address: WHALE.into(),
            on: true,
            label: "Big fish".into(),
        }))
        .await
        .unwrap();
    assert_eq!(armed["alert_next"], true);
    let watch = view(&desk).await["config"]["watch"].clone();
    assert_eq!(watch[0]["address"], WHALE);
    assert_eq!(watch[0]["alert_next"], true);
    assert_eq!(watch[0]["label"], "Big fish");
    let said = |desk: &LiveDesk| {
        desk.state()["alerts"]
            .as_array()
            .map(|alerts| {
                alerts
                    .iter()
                    .filter(|a| {
                        a["message"]
                            .as_str()
                            .is_some_and(|m| m.contains("just traded"))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    mock.quote(PERP_COIN, false, "40.05", "400");
    mock.taker_as(WHALE, PERP_COIN, true, "40.05", "25");
    let alerts = wait_for("the alert", || {
        let alerts = said(&desk);
        async move { (!alerts.is_empty()).then_some(alerts) }
    })
    .await;
    // the first print of its order is announced (an order may come in several prints)
    let message = alerts[0]["message"].as_str().unwrap();
    assert!(
        message.contains("(Big fish) just traded: BUY ") && message.contains(" HYPE @ "),
        "{message}"
    );
    assert!(message.ends_with("as taker"), "{message}");
    // spent: the flag is off, the account stays watched, a second print says nothing
    let watch = view(&desk).await["config"]["watch"].clone();
    assert_eq!(watch[0]["alert_next"], false);
    mock.taker_as(WHALE, PERP_COIN, true, "40.05", "25");
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(said(&desk).len(), 1);
    // disarming an account that is not watched is refused
    let refused = desk
        .handle
        .request(ApiRequest::XrayAlertNext(AlertNextParams {
            address: "0x00000000000000000000000000000000000000ee".into(),
            on: false,
            label: String::new(),
        }))
        .await
        .unwrap_err();
    assert!(refused.contains("not on the watch list"), "{refused}");
    stop(desk).await;
}
