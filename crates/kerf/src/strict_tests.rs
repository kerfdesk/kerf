// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The lists of names written by hand are the types' own.

use super::*;
use hl_engines::position_protector::ProtectConfig;

#[test]
fn a_struct_hands_its_own_names() {
    assert_eq!(
        fields_of::<BracketConfig>(),
        ["stop_pct", "stop_px", "tp_pct", "tp_px", "tp_ladder"]
    );
    assert!(fields_of::<crate::bot_wall::Limits>().contains(&"max_day_loss_usd"));
}

#[test]
fn a_protection_is_known_with_every_name_of_both_modes() {
    let whole = [
        json!({ "mode": "auto_be", "trigger_pct": 1.0, "trigger_bps": 10.0, "offset_bps": 1.0, "after_tp1": true, "cooldown_ms": 3000 }),
        json!({ "mode": "trail", "activate_pct": 1.0, "trail_pct": 1.0, "min_step_bps": 5.0, "trail_bps": 10.0, "trail_usd": 2.0,
            "activate_px": 70.0, "cooldown_ms": 3000 }),
    ];
    let mut seen = Vec::new();
    for sent in whole {
        assert_eq!(check::<ProtectConfig>(&sent), Ok(()), "{sent}");
        let read: ProtectConfig = serde_json::from_value(sent.clone()).unwrap();
        // what the type writes back is what was sent: no name in the list is one it drops
        let back = serde_json::to_value(read).unwrap();
        for (name, value) in sent.as_object().unwrap() {
            assert_eq!(&back[name], value, "{name}");
            seen.push(name.clone());
        }
    }
    for key in ProtectConfig::keys() {
        assert!(seen.iter().any(|s| s == key), "{key} is of no mode");
    }
    let typo = check::<ProtectConfig>(&json!({ "mode": "trail", "trail_pc": 1.0 }));
    assert!(typo.unwrap_err().contains("unknown field `trail_pc`"));
}
