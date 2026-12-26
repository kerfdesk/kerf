// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The HIP-3 line on the desk core: a still oracle and a wide spread are said, a moving oracle
//! and the usual spread are not, and the hours of spreads outlive a restart.

use super::*;

fn feed(core: &mut Core, coin: &str, oracle: f64, mark: f64) {
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: mark,
            oracle_px: oracle,
            mid_px: Some(mark),
            ..AssetCtx::default()
        },
    });
}

#[test]
fn the_line_warns_of_a_closed_base_market_and_of_a_wide_spread() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.universe.markets[1].is_hip3 = false;
    {
        let market = core.universe.get_mut(&coin).unwrap();
        market.is_hip3 = true;
        market.oi_cap_usd = Some(5e6);
    }
    core.selected = coin.clone();
    core.fine_subs.insert(coin.clone());
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 3)));
    // the hour before this one: the book is never older than the desk takes, whatever the minute
    let t0 = (now_ms() / 3_600_000 - 1) * 3_600_000;
    for i in 0..70 {
        feed(&mut core, &coin, 100.0 + i as f64 * 0.01, 100.5);
        core.last_ws_rx_ms = t0 + i * 5_000;
        core.hip3_tick(t0 + i * 5_000);
    }
    let now = t0 + 70 * 5_000;
    let view = core.hip3_view(&coin, now);
    assert_eq!(view["oracle"]["base"], "open", "{view}");
    assert_eq!(view["usual_spread"]["hours"], 1, "{view}");
    assert_eq!(view["warnings"], json!([]), "{view}");
    for i in 70..140 {
        feed(&mut core, &coin, 100.0, 100.5);
        core.last_ws_rx_ms = t0 + i * 5_000;
        core.hip3_tick(t0 + i * 5_000);
    }
    let view = core.hip3_view(&coin, t0 + 140 * 5_000);
    assert_eq!(view["oracle"]["base"], "closed", "{view}");
    assert!(
        view["warnings"][0]
            .as_str()
            .unwrap()
            .contains("looks closed"),
        "{view}"
    );
    assert!(core
        .hip3_view(&core.universe.markets[1].coin.clone(), now)
        .is_null());
}
