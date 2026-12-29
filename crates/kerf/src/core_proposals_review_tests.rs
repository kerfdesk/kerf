// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The second reading of the confirm of a proposal: the limits at their edge, lowered and raised again, and the
//! auto-confirm that passes the same checks twice.

use super::*;

/// The hour's sum of the cards that wait is the limit to the cent: each of them is confirmed, and one cent less of the
/// limit holds the next.
#[test]
fn cards_that_fill_the_hour_exactly_are_all_confirmed() {
    let (mut core, _rx, _ui, coins) = desk();
    set(
        &mut core,
        json!({ "max_usd_per_hour": 120.03, "double_confirm_usd": 1000 }),
    );
    let ids: Vec<String> = (0..3)
        .map(|n| id_of(&buy(&mut core, &coins[n], 40.01).unwrap()))
        .collect();
    for id in &ids[..2] {
        assert_eq!(confirm(&mut core, id, false).unwrap()["status"], "executed");
    }
    set(&mut core, json!({ "max_usd_per_hour": 120.02 }));
    let err = confirm(&mut core, &ids[2], false).expect_err("a cent over");
    assert!(err.starts_with("limit_per_hour: "), "{err}");
    set(&mut core, json!({ "max_usd_per_hour": 120.03 }));
    let done = confirm(&mut core, &ids[2], false).unwrap();
    assert_eq!(done["status"], "executed");
}

/// A card refused by a lower limit is still there when the limit is raised, and is carried out once.
#[test]
fn a_card_held_by_a_limit_goes_once_when_the_limit_is_raised() {
    let (mut core, mut rx, _ui, coins) = desk();
    set(&mut core, json!({ "double_confirm_usd": 1000 }));
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    set(&mut core, json!({ "max_usd_per_proposal": 39.99 }));
    for _ in 0..3 {
        let err = confirm(&mut core, &id, false).expect_err("above the limit");
        assert!(err.starts_with("limit_per_proposal: "), "{err}");
    }
    assert_eq!((pending(&core), core.chases.len()), (1, 0));
    set(&mut core, json!({ "max_usd_per_proposal": 40 }));
    assert_eq!(
        confirm(&mut core, &id, false).unwrap()["status"],
        "executed"
    );
    let err = confirm(&mut core, &id, false).expect_err("twice");
    assert!(err.starts_with("not_pending: "), "{err}");
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1);
}

/// A rejected card gives its dollars of the hour back to the one that waits.
#[test]
fn a_rejected_card_frees_the_hour_for_the_other() {
    let (mut core, _rx, _ui, coins) = desk();
    set(&mut core, json!({ "double_confirm_usd": 1000 }));
    let one = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let two = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    set(
        &mut core,
        json!({ "max_usd_per_proposal": 40, "max_usd_per_hour": 50 }),
    );
    let err = confirm(&mut core, &two, false).expect_err("$80 in the hour");
    assert!(err.starts_with("limit_per_hour: "), "{err}");
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: one }))
        .unwrap();
    assert_eq!(
        confirm(&mut core, &two, false).unwrap()["status"],
        "executed"
    );
}

/// The PAPER auto-confirm passes the limits when the card comes and again when it is confirmed: a card that fits is
/// carried out, though the hour's limit and the agent's one order a minute have room for one only.
#[test]
fn the_auto_confirm_counts_its_card_once() {
    let (mut core, _rx, _ui, coins) = desk();
    let mark = core.bot_mark(&coins[0]);
    core.on_ws(WsEvent::Book(synthetic_book(&coins[0], mark, 20)));
    *core.bots.watch.roster.lock().unwrap() = vec![crate::bots::BotGrant {
        id: 7,
        name: "agents".into(),
        mode: crate::bots::BotMode::Paper,
        coins: vec![],
        max_order_usd: 40.0,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd: 50.0,
            max_day_loss_usd: 100.0,
            max_orders_min: 1,
            ..Default::default()
        },
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }];
    set(
        &mut core,
        json!({ "agent_bot": 7, "auto_confirm_paper": true, "max_usd_per_proposal": 40, "max_usd_per_hour": 40 }),
    );
    let answer = buy(&mut core, &coins[0], 40.0).unwrap();
    assert_eq!(answer["status"], "executed", "{answer}");
    assert_eq!((pending(&core), core.chases.len()), (0, 1));
}
