// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the protection of a position on the desk: the person takes the stop off.

use super::*;

/// The stop order of a trailing position is canceled with its x. The desk may put it back or end
/// the trail, but not show a trailing stop that is not there.
#[test]
#[ignore = "red: no stop rests and the card says TRAILING with the level of the canceled one"]
fn a_trail_whose_stop_the_person_canceled_does_not_show_it() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 25);
    let level = BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    };
    position_stop(&mut core, &coin, level).unwrap();
    settle(&mut core, &mut rx);
    protect(&mut core, &coin, Some(trail(100.0)));
    mark(&mut core, &mut rx, &coin, 10.4);
    settle(&mut core, &mut rx);
    settled_stop(&core, &coin);
    let oid = core.paper.triggers().find(|t| t.coin == coin).unwrap().oid;
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid,
    })
    .unwrap();
    settle(&mut core, &mut rx);
    cooldown();
    mark(&mut core, &mut rx, &coin, 10.4);
    settle(&mut core, &mut rx);
    let rest = triggers(&core, &coin, Tpsl::Sl);
    let card = core.protectors.get(&coin).map(|p| p.snapshot());
    assert!(
        !rest.is_empty() || card.as_ref().is_none_or(|c| c.stop_px.is_none()),
        "no stop rests, the card: {:?}",
        card.map(|c| (c.badge, c.state, c.stop_px, c.message))
    );
}
