// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.3 tests of the start's discovery of the markets in the core alone: the first screen is
//! made of the main dex, the HIP-3 dexes join as they arrive and in their place, a dex that does
//! not answer is named and asked for again, and what needs every market waits for the last part.

use super::*;
use hl_core::discovery::DexPlan;
use hl_core::hip3::{DexInfo, UserFeeRates};

fn perps(name: &str, index: u32, coins: &[&str]) -> Vec<hip3::Market> {
    let universe: Vec<Value> = coins
        .iter()
        .map(|coin| json!({ "szDecimals": 2, "name": coin, "maxLeverage": 10 }))
        .collect();
    hip3::parse_dex_markets(
        name,
        index,
        &json!([{ "universe": universe }, []]),
        &UserFeeRates::default(),
    )
    .unwrap()
}

fn plan(name: &str, index: u32) -> DexPlan {
    DexPlan {
        info: DexInfo {
            name: name.into(),
            full_name: name.to_uppercase(),
            deployer: None,
            index,
            loaded: false,
        },
        caps: Arc::default(),
    }
}

fn main_part() -> DiscoveryPart {
    let mut main = Universe::from_markets(perps("", 0, &["BTC", "ETH", "SOL"]));
    main.dexs = vec![DexInfo {
        name: String::new(),
        full_name: "Hyperliquid".into(),
        deployer: None,
        index: 0,
        loaded: true,
    }];
    DiscoveryPart::Main(main)
}

fn dexes_part(names: &[(&str, u32)]) -> DiscoveryPart {
    DiscoveryPart::Dexes {
        listed: names.iter().map(|(n, i)| plan(n, *i).info).collect(),
        reading: names.iter().map(|(n, _)| n.to_string()).collect(),
    }
}

fn dex_part(name: &str, index: u32, coins: &[&str]) -> DiscoveryPart {
    DiscoveryPart::Dex {
        plan: plan(name, index),
        markets: perps(name, index, coins),
    }
}

/// A core of a desk that has just started: no market known, nothing selected.
fn core_waiting() -> (Core, broadcast::Receiver<Arc<str>>) {
    let (mut core, _rx, ui) = offline_core(4);
    core.universe = Universe::default();
    core.selected.clear();
    core.radar = Radar::new(Vec::new());
    core.started_ms = now_ms();
    (core, ui)
}

/// What the page was sent, in order.
fn sent(ui: &mut broadcast::Receiver<Arc<str>>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(text) = ui.try_recv() {
        if let Ok(value) = serde_json::from_str::<Value>(&text) {
            out.push(value);
        }
    }
    out
}

fn last_of<'a>(sent: &'a [Value], kind: &str) -> Option<&'a Value> {
    sent.iter().rev().find(|message| message["t"] == kind)
}

fn listed(markets: &Value) -> Vec<&str> {
    markets["markets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["coin"].as_str())
        .collect()
}

/// The main dex alone is the first screen: the desk has its start market (BTC), follows its radar,
/// and tells the page, while nothing of what needs every market has run - and nothing of the
/// partial universe is kept for the next core of the process.
#[test]
fn the_main_dex_alone_gives_the_first_screen() {
    let (mut core, mut ui) = core_waiting();
    core.on_universe_part(main_part());
    assert_eq!(core.selected, "BTC", "the default start market");
    assert_eq!(core.radar.len(), 3);
    let pushed = sent(&mut ui);
    let markets = last_of(&pushed, "markets").expect("the page was sent the markets");
    assert_eq!(listed(markets), ["BTC", "ETH", "SOL"]);
    let hello = last_of(&pushed, "hello").expect("and a hello");
    assert_eq!(hello["dexs_missing"], json!([]));
    assert!(
        hello["markets_note"].is_null(),
        "nothing is said to be missing yet"
    );
    // what needs every market waits for the last part
    assert!(!core.discovery.finished);
    assert_eq!(
        core.markets_read_ms, 0,
        "a partial universe is not handed on"
    );
    assert!(!core.alerts_restored);
}

/// A dex the discovery is reading is named in the hello until its markets are in; the dexes join
/// in the order of the dex list whatever order they come in, the page is sent the longer list
/// within a fraction of a second, and the last part does what the single read used to do.
#[test]
fn the_hip3_dexes_join_in_their_place_and_the_last_part_runs_the_rest() {
    let (mut core, mut ui) = core_waiting();
    core.on_universe_part(main_part());
    core.on_universe_part(dexes_part(&[("aaa", 1), ("bbb", 2)]));
    let pushed = sent(&mut ui);
    let hello = last_of(&pushed, "hello").unwrap();
    assert_eq!(hello["dexs_missing"], json!(["aaa", "bbb"]));
    assert_eq!(hello["markets_note"], "Still reading the aaa, bbb dexes");

    // the later dex comes first
    core.on_universe_part(dex_part("bbb", 2, &["bbb:M"]));
    core.on_universe_part(dex_part("aaa", 1, &["aaa:A", "aaa:B"]));
    let coins: Vec<&str> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.as_str())
        .collect();
    assert_eq!(coins, ["BTC", "ETH", "SOL", "aaa:A", "aaa:B", "bbb:M"]);
    assert_eq!(core.selected, "BTC", "the start market does not move");
    assert!(core.discovery.reading.is_empty());
    assert!(!core.discovery.finished, "the last part has not come");

    // the radar is made again for them at the next tick, the page is sent them soon
    assert_eq!(core.radar.len(), 3);
    let now = now_ms();
    assert!(core.markets_dirty && core.discovery.push_soon);
    core.last_markets_ms = now - PUSH_GAP_MS_FOR_TESTS - 1;
    assert!(core.markets_push_due(now));
    core.discovery_tick(now);
    assert_eq!(
        core.radar.len(),
        3,
        "not built again within the gap of the last build"
    );
    core.discovery_tick(now + discovery_desk::RADAR_REBUILD_GAP_MS);
    assert_eq!(core.radar.len(), 6);

    core.on_universe_done();
    assert!(core.discovery.finished);
    assert!(core.markets_read_ms > 0, "the markets are handed on now");
    assert!(
        core.alerts_restored,
        "the saved alerts are read back once every market is known"
    );
    let pushed = sent(&mut ui);
    let hello = last_of(&pushed, "hello").unwrap();
    assert_eq!(hello["dexs_missing"], json!([]));
    assert!(hello["markets_note"].is_null());
    assert_eq!(listed(last_of(&pushed, "markets").unwrap()).len(), 6);
    // a second last part changes nothing
    let read = core.markets_read_ms;
    core.on_universe_done();
    assert_eq!(core.markets_read_ms, read);
}

/// The page is sent dexes that joined the list soon, but not the whole list at every part.
#[test]
fn the_page_is_sent_the_list_soon_after_a_dex_joined_and_not_more_often() {
    let (mut core, _ui) = core_waiting();
    core.on_universe_part(main_part());
    let now = now_ms();
    core.last_markets_ms = now;
    assert!(!core.markets_push_due(now), "nothing changed");
    core.on_universe_part(dexes_part(&[("aaa", 1)]));
    core.on_universe_part(dex_part("aaa", 1, &["aaa:A"]));
    assert!(core.markets_dirty);
    assert!(
        !core.markets_push_due(now + PUSH_GAP_MS_FOR_TESTS / 2),
        "a push a moment ago"
    );
    assert!(core.markets_push_due(now + PUSH_GAP_MS_FOR_TESTS));
    // a list that changes for any other reason waits for its own two-second turn
    core.push_markets();
    core.markets_dirty = true;
    let then = core.last_markets_ms;
    assert!(!core.markets_push_due(then + PUSH_GAP_MS_FOR_TESTS));
    assert!(core.markets_push_due(then + MARKETS_EVERY_MS));
}

const PUSH_GAP_MS_FOR_TESTS: u64 = discovery_desk::PUSH_GAP_MS;

/// One dex does not answer: it is named in the hello and left out of the list, the dex after it
/// is not held back, and the last part still comes. It is asked for again after 3 s; when it
/// answers it joins in its place and the hello stops naming it. Past the third try the desk gives
/// up and says that Refresh Markets reads it again.
#[test]
fn a_dex_that_does_not_answer_is_named_asked_again_and_given_up_after_three_tries() {
    let (mut core, mut ui) = core_waiting();
    core.on_universe_part(main_part());
    core.on_universe_part(dexes_part(&[("aaa", 1), ("bbb", 2)]));
    core.on_universe_part(DiscoveryPart::DexFailed {
        plan: plan("aaa", 1),
        error: "502".into(),
    });
    core.on_universe_part(dex_part("bbb", 2, &["bbb:M"]));
    core.on_universe_done();
    assert!(
        core.discovery.finished,
        "one dex does not hold the start back"
    );
    let coins: Vec<&str> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.as_str())
        .collect();
    assert_eq!(coins, ["BTC", "ETH", "SOL", "bbb:M"]);
    let pushed = sent(&mut ui);
    let hello = last_of(&pushed, "hello").unwrap();
    assert_eq!(hello["dexs_missing"], json!(["aaa"]));
    let note = hello["markets_note"].as_str().unwrap();
    assert!(
        note.starts_with("The aaa dex did not answer") && note.contains("asking again"),
        "{note}"
    );
    let alerts: Vec<String> = core.alerts.iter().map(|a| a.message.clone()).collect();
    assert!(
        alerts
            .iter()
            .any(|a| a.starts_with("The aaa dex did not answer (502)")),
        "{alerts:?}"
    );

    // the schedule: 3 s, 10 s, 30 s after each failure, then nothing
    let waits = [3_000, 10_000, 30_000];
    for (n, wait) in waits.iter().enumerate() {
        let retry = &core.discovery.failed["aaa"];
        assert_eq!(retry.attempts, n as u32 + 1);
        let due = retry.next_ms.expect("asked again");
        assert!(
            due >= now_ms() + wait - 500 && due <= now_ms() + wait + 500,
            "{n}: {due}"
        );
        core.on_universe_part(DiscoveryPart::DexFailed {
            plan: plan("aaa", 1),
            error: "502".into(),
        });
    }
    let retry = &core.discovery.failed["aaa"];
    assert_eq!((retry.attempts, retry.next_ms), (4, None), "given up");
    let note = core.markets_note().unwrap();
    assert!(note.contains("Refresh Markets"), "{note}");
    let alerts: Vec<String> = core.alerts.iter().map(|a| a.message.clone()).collect();
    assert!(
        alerts
            .iter()
            .any(|a| a.contains("after 4 tries") && a.contains("Refresh Markets")),
        "{alerts:?}"
    );
    assert_eq!(
        alerts
            .iter()
            .filter(|a| a.starts_with("The aaa dex did not answer"))
            .count(),
        2,
        "said at the first failure and at the end, not at every try: {alerts:?}"
    );

    // a read that comes at last: the dex is in its place and nothing is missing
    core.on_universe_part(dex_part("aaa", 1, &["aaa:A"]));
    let coins: Vec<&str> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.as_str())
        .collect();
    assert_eq!(coins, ["BTC", "ETH", "SOL", "aaa:A", "bbb:M"]);
    assert!(core.discovery.failed.is_empty());
    assert_eq!(core.markets_note(), None);
    assert!(core.dexs_missing().is_empty());
}

/// The dex list itself does not answer: the main dex and the spot markets are shown, the page is
/// told the dexes are not known, and a list read again names them.
#[test]
fn a_dex_list_that_does_not_answer_is_said_and_read_again() {
    let (mut core, _ui) = core_waiting();
    core.on_universe_part(main_part());
    core.on_universe_part(DiscoveryPart::DexListFailed("timed out".into()));
    core.on_universe_done();
    assert!(core.discovery.finished);
    assert_eq!(core.universe.markets.len(), 3);
    let note = core.markets_note().unwrap();
    assert!(
        note.starts_with("The list of HIP-3 dexes did not answer"),
        "{note}"
    );
    assert_eq!(core.discovery.list.as_ref().unwrap().attempts, 1);
    core.on_universe_part(dexes_part(&[("aaa", 1)]));
    assert!(core.discovery.list.is_none(), "the list was read at last");
    assert_eq!(
        core.markets_note().as_deref(),
        Some("Still reading the aaa dex")
    );
    core.on_universe_part(dex_part("aaa", 1, &["aaa:A"]));
    assert_eq!(core.markets_note(), None);
}

/// A preferred market of a HIP-3 dex that is not in the list yet is waited for, not passed over for the
/// main dex's: the first of the preferred markets that is listed is the desk's, as it was when the
/// list came whole. BTC, the main dex's and first in the real list, never waits.
#[test]
fn a_preferred_market_of_a_dex_still_being_read_is_waited_for() {
    let (mut core, _ui) = core_waiting();
    core.start_preferred = ["xyz:STD", "BTC"].map(String::from).to_vec();
    core.on_universe_part(main_part());
    assert_eq!(core.selected, "", "xyz:STD may still come");
    core.on_universe_part(dexes_part(&[("xyz", 1)]));
    assert_eq!(core.selected, "");
    core.on_universe_part(dex_part("xyz", 1, &["xyz:STD"]));
    assert_eq!(core.selected, "xyz:STD");
    // and when the dex does not come, the end of the discovery settles on the next preferred
    let (mut core, _ui) = core_waiting();
    core.start_preferred = ["xyz:STD", "BTC"].map(String::from).to_vec();
    core.on_universe_part(main_part());
    core.on_universe_part(dexes_part(&[("xyz", 1)]));
    core.on_universe_part(DiscoveryPart::DexFailed {
        plan: plan("xyz", 1),
        error: "502".into(),
    });
    assert_eq!(core.selected, "");
    core.on_universe_done();
    assert_eq!(core.selected, "BTC");
}

/// A whole discovery taken in at once (Refresh Markets answered before the start's own read, the
/// markets of the core before this one) ends the parts: they add nothing, run nothing twice.
#[test]
fn a_whole_universe_taken_in_ends_the_parts() {
    let (mut core, _ui) = core_waiting();
    let mut whole = Universe::from_markets(perps("", 0, &["BTC", "ETH"]));
    whole.dexs = vec![DexInfo {
        name: String::new(),
        full_name: "Hyperliquid".into(),
        deployer: None,
        index: 0,
        loaded: true,
    }];
    core.on_universe(whole);
    assert!(core.discovery.begun && core.discovery.finished);
    let read = core.markets_read_ms;
    assert!(read > 0);
    // the parts of the start's own discovery come after: the main dex is not "the first screen"
    // again, and the last part runs nothing
    core.on_universe_part(main_part());
    core.on_universe_part(dexes_part(&[("aaa", 1)]));
    core.on_universe_part(dex_part("aaa", 1, &["aaa:A"]));
    core.on_universe_done();
    assert_eq!(core.markets_read_ms, read);
    let coins: Vec<&str> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.as_str())
        .collect();
    assert_eq!(coins, ["BTC", "ETH", "SOL", "aaa:A"]);
}

/// No network at the start (a newcomer's first look at 1.3.0): what a person can check, not the
/// words of the HTTP library; an answer of the exchange is told as it is.
#[test]
fn a_list_of_markets_that_did_not_come_says_what_to_check() {
    use super::discovery_desk::no_markets_words;
    let host = "https://api.hyperliquid.xyz";
    for raw in [
        "http error: http error: error sending request for url (https://api.hyperliquid.xyz/info)",
        "operation timed out",
        "dns error: failed to lookup address information",
    ] {
        assert_eq!(
            no_markets_words(raw, host),
            "No connection to api.hyperliquid.xyz. Check the internet, VPN, firewall. Retrying."
        );
    }
    assert_eq!(
        no_markets_words("HTTP 502 Bad Gateway", host),
        "api.hyperliquid.xyz did not give its list of markets: HTTP 502 Bad Gateway. Retrying."
    );
}
