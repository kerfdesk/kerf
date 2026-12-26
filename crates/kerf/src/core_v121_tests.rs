// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.1 tests of the core alone (no exchange): FLATTEN ALL and a dex it has not read, the
//! residual strip after a run, and what the onboarding check answers when nothing can be asked.

use super::regression_tests::{account_update, critical, ioc_filled, iocs_out, position_view};
use super::v121::{dex_words, dexs_unread_since, FLATTEN_READ_WAIT_MS};
use super::*;

/// The validator dex and one HIP-3 dex, both listed by the exchange.
fn two_dexs() -> Vec<hip3::DexInfo> {
    [("", "Hyperliquid", 0), ("xyz", "XYZ", 1)]
        .into_iter()
        .map(|(name, full_name, index)| hip3::DexInfo {
            name: name.into(),
            full_name: full_name.into(),
            deployer: None,
            index,
            loaded: true,
        })
        .collect()
}

/// A live desk of an account, flat on the validator dex as last read. The HIP-3 dex `xyz` has
/// never answered: whatever the account holds there is unknown. FLATTEN ALL is pressed. The core,
/// its channel, a market of `xyz` and when the press was.
fn pressed_with_xyz_unread() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String, u64) {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.universe.dexs = two_dexs();
    let hip = core
        .universe
        .markets
        .iter()
        .find(|m| m.dex == "xyz")
        .map(|m| m.coin.clone())
        .unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(&hip, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    core.user = Some(Address([7; 20]));
    core.handle(CoreMsg::Account(account_update(
        now_ms() - 2_000,
        Vec::new(),
        &[""],
        false,
    )));
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    let t0 = core.flatten.as_ref().unwrap().started_ms;
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    (core, rx, hip, t0)
}

fn log_holds(core: &Core, needle: &str) -> bool {
    core.exec_log.iter().any(|row| row.detail.contains(needle))
}

#[test]
fn a_dex_counts_as_read_from_the_press_on() {
    let all: Vec<String> = ["", "xyz", "abc"].map(String::from).to_vec();
    let read: HashMap<String, u64> = [("".to_string(), 1_000), ("xyz".to_string(), 999)].into();
    assert_eq!(
        dexs_unread_since(&all, &read, 1_000),
        ["xyz", "abc"],
        "asked before the press, and never asked"
    );
    assert!(dexs_unread_since(&all[..1], &read, 1_000).is_empty());
    assert_eq!(dex_words(""), "Hyperliquid's own perps");
    assert_eq!(dex_words("xyz"), "the xyz dex");
}

/// The fault of v1.2.0: the run found nothing to close on what it knew and ended "flat" five
/// seconds after the press, while the account's HIP-3 dex had never been read. Now it stays open
/// until that dex answers, closes the position the answer shows, and only then says flat.
#[test]
fn a_run_waits_for_a_dex_it_has_not_read_and_closes_what_it_finds_there() {
    let (mut core, mut rx, hip, t0) = pressed_with_xyz_unread();
    for at in [t0 + 1, t0 + 1_200, t0 + 5_000] {
        core.flatten_tick(at);
        assert!(iocs_out(&mut core, &mut rx).is_empty(), "nothing is known");
    }
    assert!(
        core.flatten.is_some(),
        "no dex has been read since the press: the run is not over"
    );
    assert!(core.flat.last.is_none() && !log_holds(&core, "no position is left"));
    assert!(log_holds(&core, "has not been read since the press"));

    // the validator dex answers: flat. `xyz` still has not
    core.handle(CoreMsg::Account(account_update(
        t0 + 5_500,
        Vec::new(),
        &[""],
        false,
    )));
    core.flatten_tick(t0 + 6_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    assert!(core.flatten.is_some(), "xyz is still unread");
    assert_eq!(core.flatten_unread_dexs(), ["xyz"]);

    // `xyz` answers at last: a long of 20 was there all along
    core.handle(CoreMsg::Account(account_update(
        t0 + 6_500,
        vec![position_view(&hip, "20")],
        &["xyz"],
        true,
    )));
    core.flatten_tick(t0 + 7_000);
    let mut closes = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(closes.as_slice(), [done] if done.coin == hip && done.detail.starts_with("SELL 20 ") && done.detail.ends_with("reduce-only")),
        "{:?}",
        closes.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
    ioc_filled(&mut core, closes.remove(0), "20", "9.99");
    core.handle(CoreMsg::Account(account_update(
        t0 + 7_600,
        Vec::new(),
        &["", "xyz"],
        true,
    )));
    core.flatten_tick(t0 + 8_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty(), "closed once");
    assert!(core.flatten.is_none(), "every dex is read and flat");
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1);
    assert_eq!(last["unread_dexs"], json!([]));
    assert!(log_holds(&core, "no position is left"));
    assert!(critical(&core, "UNVERIFIED").is_empty());
}

/// The dex never answers: twenty seconds after the press the run ends and says so. Not "flat":
/// UNVERIFIED, the dex by its name, in the log, as a critical alert and in `state.flatten`. When
/// the dex is read later, the desk says what it holds.
#[test]
fn a_dex_that_never_answers_ends_the_run_as_unverified() {
    let (mut core, mut rx, hip, t0) = pressed_with_xyz_unread();
    core.flatten_tick(t0 + 1);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        Vec::new(),
        &[""],
        false,
    )));
    let mut at = t0 + 1_000;
    while at < t0 + FLATTEN_READ_WAIT_MS {
        core.flatten_tick(at);
        assert!(iocs_out(&mut core, &mut rx).is_empty());
        assert!(
            core.flatten.is_some(),
            "ended {} ms in with xyz unread",
            at - t0
        );
        at += 1_000;
    }
    core.flatten_tick(t0 + FLATTEN_READ_WAIT_MS);
    assert!(core.flatten.is_none(), "the wait is bounded");
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["state"], "unverified", "{last}");
    assert_eq!(last["unread_dexs"], json!(["xyz"]));
    assert_eq!(core.flatten_view(at)["unread_dexs"], json!(["xyz"]));
    assert!(!log_holds(&core, "no position is left"));
    let said = critical(&core, "FLATTEN ALL UNVERIFIED");
    assert!(
        matches!(said.as_slice(), [text] if text.contains("the xyz dex") && text.contains("UNKNOWN, not closed")),
        "{said:?}"
    );

    // nothing new while it stays unread
    core.flatten_unread_watch();
    assert_eq!(core.flat.unread_dexs, ["xyz"]);
    // read at last, and it holds a position that FLATTEN ALL never reached
    core.handle(CoreMsg::Account(account_update(
        now_ms().max(at) + 60_000,
        vec![position_view(&hip, "-3")],
        &["xyz"],
        true,
    )));
    core.flatten_unread_watch();
    assert!(core.flat.unread_dexs.is_empty() && core.flat.unread_ms.is_none());
    let found = critical(&core, "POSITION FOUND after FLATTEN ALL");
    assert!(
        matches!(found.as_slice(), [text] if text.contains(&format!("{hip} -3")) && text.contains("press FLATTEN ALL again")),
        "{found:?}"
    );
    assert_eq!(core.flatten_view(at)["unread_dexs"], json!([]));
}

/// ... and when the late read shows nothing there, that is said once, calmly.
#[test]
fn a_dex_read_late_and_flat_is_said_calmly() {
    let (mut core, _rx, _hip, t0) = pressed_with_xyz_unread();
    core.flatten_tick(t0 + 1);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        Vec::new(),
        &[""],
        false,
    )));
    core.flatten_tick(t0 + FLATTEN_READ_WAIT_MS);
    assert!(core.flatten.is_none());
    assert_eq!(core.flat.unread_dexs, ["xyz"]);
    let criticals = critical(&core, "").len();
    core.handle(CoreMsg::Account(account_update(
        now_ms() + FLATTEN_READ_WAIT_MS + 60_000,
        Vec::new(),
        &["xyz"],
        true,
    )));
    core.flatten_unread_watch();
    assert!(core.flat.unread_dexs.is_empty());
    assert_eq!(critical(&core, "").len(), criticals, "no new alarm");
    assert!(log_holds(&core, "is read now: no position there"));
}

/// A run that leaves a residual has raised its alarm: it does not wait on top of it. PAPER has no
/// dex to read at all (the simulator is the account).
#[test]
fn a_residual_and_paper_do_not_wait() {
    let (mut core, _rx, hip, t0) = pressed_with_xyz_unread();
    core.flat.residual = vec![flatten_desk::Residual {
        coin: hip.clone(),
        szi: "20".into(),
        usd: Some(200.0),
        confirmed: false,
        dust: false,
        spot: false,
    }];
    assert!(!core.flatten_awaits_dexs(t0 + 6_000));

    let (mut paper, _rx, _ui) = offline_core(8);
    paper.universe.dexs = two_dexs();
    paper.user = Some(Address([7; 20]));
    paper
        .on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    let t0 = paper.flatten.as_ref().unwrap().started_ms;
    assert!(paper.flatten_unread_dexs().is_empty());
    for at in [t0 + 1, t0 + 1_200, t0 + 5_000] {
        paper.flatten_tick(at);
    }
    assert!(paper.flatten.is_none(), "a paper run ends as it always did");
}

/// What a run left is watched after it too: a residual closed by hand leaves the strip. (It used
/// to stay until the next press: the watch ran only while a run was on.)
#[test]
fn a_residual_closed_by_hand_leaves_the_strip_after_the_run() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.exec_mode = ExecMode::Live;
    core.live_positions = vec![position_view(&coin, "20")];
    core.flat.residual = vec![flatten_desk::Residual {
        coin: coin.clone(),
        szi: "20".into(),
        usd: Some(200.0),
        confirmed: true,
        dust: false,
        spot: false,
    }];
    core.flat.residual_ms = Some(now_ms());
    core.on_tick();
    assert_eq!(core.flat.residual.len(), 1, "still open: still shown");
    core.live_positions.clear();
    core.on_tick();
    assert!(core.flat.residual.is_empty() && core.flat.residual_ms.is_none());
    assert!(log_holds(&core, "the residual position is closed"));
}

/// `POST /api/onboarding/check` with nothing to ask (no account yet): what the desk knows, at
/// once, and no claim of an approval.
#[tokio::test]
async fn an_onboarding_check_without_an_account_answers_what_is_known() {
    let (mut core, _rx, _ui) = offline_core(4);
    let (reply, answer) = oneshot::channel();
    core.handle(CoreMsg::Api(ApiRequest::OnboardingCheck, reply));
    let answer = answer.await.unwrap().unwrap();
    assert_eq!(
        answer,
        json!({ "account": null, "agent": null, "agent_approved": null, "fee_approved": null })
    );
}

/// Refresh Markets on a desk without an exchange is refused in a sentence; it is never answered
/// by the general request path.
#[tokio::test]
async fn refresh_markets_without_an_exchange_is_refused_in_words() {
    let (mut core, _rx, _ui) = offline_core(4);
    let (reply, answer) = oneshot::channel();
    core.handle(CoreMsg::Api(ApiRequest::RefreshMarkets, reply));
    let refused = answer.await.unwrap().unwrap_err();
    assert!(refused.contains("without an exchange"), "{refused}");
    assert!(!core.markets_refreshing);
    assert!(core.on_api(ApiRequest::RefreshMarkets).is_err());
}

/// The markets of a later discovery are merged: a new listing joins (and its dex), the metadata
/// of a known market is refreshed, a market the exchange dropped is kept and named, and the
/// ten-minute clocks start from this read.
#[tokio::test]
async fn a_refreshed_discovery_adds_listings_and_keeps_what_runs() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.universe.dexs = two_dexs();
    core.last_meta_ms = 1;
    let known = core.universe.markets[0].clone();
    let gone = core.universe.markets[2].coin.clone();
    assert_eq!(core.universe.markets.len(), 4);
    // the exchange now: the first market with a new maximum leverage, a new one on a new dex,
    // and the third market of the validator dex no longer listed
    let mut fresh_markets: Vec<hip3::Market> = core
        .universe
        .markets
        .iter()
        .filter(|m| m.coin != gone)
        .cloned()
        .collect();
    fresh_markets[0].max_leverage = known.max_leverage + 5;
    let mut listed = known.clone();
    listed.coin = "abc:NEW".into();
    listed.name = "abc:NEW".into();
    listed.dex = "abc".into();
    listed.dex_index = 2;
    listed.asset_id = 120_000;
    listed.is_hip3 = true;
    fresh_markets.push(listed);
    let mut fresh = Universe::from_markets(fresh_markets);
    fresh.dexs = two_dexs();
    fresh.dexs.push(hip3::DexInfo {
        name: "abc".into(),
        full_name: "ABC".into(),
        deployer: None,
        index: 2,
        loaded: true,
    });

    core.markets_refreshing = true;
    let (reply, answer) = oneshot::channel();
    core.handle(CoreMsg::MarketsRefreshed {
        result: Ok(fresh),
        reply,
    });
    let answer = answer.await.unwrap().unwrap();
    assert_eq!(answer["added"], json!(["abc:NEW"]), "{answer}");
    assert_eq!(answer["added_coins"], json!(["abc:NEW"]));
    assert_eq!(answer["removed"], json!([gone]));
    assert_eq!(answer["markets"], 5, "nothing is dropped: {answer}");
    assert!(!core.markets_refreshing);
    assert!(core.universe.get("abc:NEW").is_some());
    assert!(core.universe.get(&gone).is_some(), "kept until a restart");
    assert_eq!(
        core.universe.get(&known.coin).unwrap().max_leverage,
        known.max_leverage + 5,
        "the known market got its fresh metadata"
    );
    assert!(core.universe.loaded_dexs().contains(&"abc".to_string()));
    assert!(core.account_dexs().contains(&"abc".to_string()));
    assert!(
        core.last_meta_ms > 1 && core.markets_read_ms == core.last_meta_ms,
        "the ten-minute clocks start from this read"
    );
    assert!(log_holds(&core, "markets read again on request"));

    // a discovery that failed changes nothing and says why
    core.markets_refreshing = true;
    let (reply, answer) = oneshot::channel();
    core.handle(CoreMsg::MarketsRefreshed {
        result: Err("502 Bad Gateway".into()),
        reply,
    });
    let refused = answer.await.unwrap().unwrap_err();
    assert!(refused.contains("did not answer") && refused.contains("502"));
    assert!(!core.markets_refreshing && core.universe.markets.len() == 5);
}
