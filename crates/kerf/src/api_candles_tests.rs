// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Candles that do not come (a chart's history waits for room in the minute, and a script asked for the same): they keep
//! nobody but whoever asked.

use super::*;
use std::time::Duration;

/// LIVE is turned on or off, or the account switched, while a script and the statistics of a pair wait for candles. The
/// switch waited for them, up to a minute and more, and behind it everything the desk was asked next, FLATTEN ALL too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn candles_that_do_not_come_do_not_keep_the_desk() {
    let ext = crate::ext_api::ExtRuntime::new(&Config::default());
    let core = crate::core::spawn_offline(ext.link()).silent_on_candles();
    let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
    let at = "127.0.0.1:8787".parse().unwrap();
    let state = Arc::new(AppState::new(Config::default(), core, ui, ext, at));
    let coins: Vec<String> = crate::core::synthetic_markets(3)
        .into_iter()
        .filter(|m| !m.is_spot())
        .map(|m| m.coin)
        .collect();
    let (desk, coin) = (state.clone(), coins[0].clone());
    let script = tokio::spawn(async move { candles_of(&desk, coin, Interval::M1, 100).await });
    let body: PairStatsBody = serde_json::from_value(json!({
        "leg_a": coins[0], "leg_b": coins[1], "interval": "1h", "bars": 100, "hedge": "dollar_neutral",
    }))
    .unwrap();
    let desk = state.clone();
    let pair = tokio::spawn(async move { pair_stats_of(&desk, body).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!script.is_finished() && !pair.is_finished(), "both wait");
    // the switch has the core at once, and so has what comes after it
    let switch = tokio::time::timeout(Duration::from_secs(2), state.core.write()).await;
    drop(switch.expect("the switch waits for a script"));
    let cancel = tokio::time::timeout(Duration::from_secs(2), async {
        let core = state.core.read().await;
        core.request(ApiRequest::ActiveCount).await
    });
    cancel.await.expect("the desk answers").unwrap();
    // and they are told, in time
    let waited = tokio::time::timeout(Duration::from_secs(12), async {
        tokio::join!(script, pair)
    });
    let (script, pair) = waited.await.expect("nobody waits for a minute");
    for said in [script.unwrap(), pair.unwrap()] {
        assert!(
            said.clone().unwrap_err().contains("wait for room"),
            "{said:?}"
        );
    }
}

/// The network was switched while the candles of a pair came: its statistics are not kept by the other network's core.
#[tokio::test]
async fn the_statistics_of_one_network_are_not_kept_by_the_core_of_another() {
    let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
    let on = {
        let core = state.core.read().await;
        (core.network, core.exec_mode)
    };
    let ask = || ApiRequest::ActiveCount;
    keep_stats(&state, on, ask()).await.unwrap();
    let other = match on.0 {
        Network::Mainnet => Network::Testnet,
        Network::Testnet => Network::Mainnet,
    };
    state.core.write().await.network = other;
    let said = keep_stats(&state, on, ask()).await.unwrap_err();
    assert!(said.contains("switched"), "{said}");
}
