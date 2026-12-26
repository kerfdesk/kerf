// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A strategy's proposals on a PAPER core with no network behind it: they are the bus's own (the
//! limits, the clock, what clears the queue, the PAPER-only auto-confirm), filed under `script`
//! and the strategy's name; a strategy reads what became of its own and can take one back, and
//! cannot decide any. The queue's clock is passed in (`ProposalOp::Clock`), never slept on.

use super::*;

const NAME: &str = "ema cross";

fn desk() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    Vec<String>,
) {
    let (mut core, rx, ui) = offline_core(8);
    let coins: Vec<String> = core
        .universe
        .markets
        .iter()
        .filter(|m| !m.is_hip3)
        .map(|m| m.coin.clone())
        .collect();
    for (step, coin) in coins.iter().enumerate() {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 100.0, step as u64)));
        // the mark stands where the book does, as on the exchange: a stop is held to it (core_levels)
        core.on_ws(WsEvent::AssetCtx {
            coin: coin.clone(),
            ctx: AssetCtx {
                mark_px: 100.0,
                oracle_px: 100.0,
                mid_px: Some(100.0),
                ..AssetCtx::default()
            },
        });
    }
    (core, rx, ui, coins)
}

fn entry_of(name: &str, coin: &str, usd: f64) -> ScriptAsk {
    ScriptAsk {
        name: name.into(),
        coin: coin.into(),
        is_buy: true,
        size: ScriptSize::Usd(usd),
        method: ProposalMethod::SmartMaker,
        stop_pct: None,
        reason: "enter_long on the 1m bar that closed 2026-12-10 09:00 UTC: close 100, rsi 28.4"
            .into(),
        ttl_s: None,
        urgency: None,
    }
}

fn exit_of(name: &str, coin: &str, is_buy: bool) -> ScriptAsk {
    ScriptAsk {
        is_buy,
        size: ScriptSize::WholePosition,
        method: ProposalMethod::ChaseExit,
        ..entry_of(name, coin, 0.0)
    }
}

fn ask(core: &mut Core, ask: ScriptAsk) -> Result<Value, String> {
    core.on_api(ApiRequest::ScriptProposal(ScriptProposalOp::Propose(ask)))
}

fn status(core: &mut Core, name: &str, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::ScriptProposal(ScriptProposalOp::Status {
        name: name.into(),
        id: id.into(),
    }))
}

fn withdraw(core: &mut Core, name: &str, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::ScriptProposal(ScriptProposalOp::Withdraw {
        name: name.into(),
        id: id.into(),
        why: "the strategy was stopped".into(),
    }))
}

fn confirm(core: &mut Core, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::Confirm {
        id: id.into(),
        double: true,
    }))
}

fn settings(core: &mut Core, patch: Value) {
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(patch))))
        .unwrap();
}

fn mcp_buy(core: &mut Core, agent: &str, coin: &str, usd: f64) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
        ProposeParams {
            origin: Origin {
                source: ProposalSource::Mcp,
                name: agent.into(),
            },
            coin: coin.into(),
            is_buy: true,
            size_usd: usd,
            method: ProposalMethod::SmartMaker,
            limit_px: None,
            stop_px: None,
            reason: "test".into(),
            ttl_s: Some(45),
            urgency: None,
        },
    )))
}

fn id_of(answer: &Value) -> String {
    answer["id"].as_str().unwrap().to_string()
}

fn proposal_of<'a>(core: &'a Core, id: &str) -> &'a Proposal {
    core.proposals
        .pending
        .iter()
        .chain(core.proposals.finished.iter())
        .find(|p| p.id == id)
        .unwrap_or_else(|| panic!("no proposal {id}"))
}

/// A paper long of `units` on the first market, marked at `px`.
fn long_of(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    px: f64,
    units: i64,
) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.send_ioc(Owner::Manual, coin, true, Decimal::from(units), false)
        .unwrap();
    pump(core, rx);
    assert_eq!(core.paper.position(coin), Decimal::from(units));
}

#[test]
fn a_strategys_proposal_is_filed_as_a_script_and_places_nothing() {
    let (mut core, mut rx, _ui, coins) = desk();
    let answer = ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap();
    assert_eq!(answer["status"], "pending");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty(), "no engine started");
    assert!(core.orders_view().is_empty(), "no order sent");
    let view = core.proposals_view(now_ms());
    let p = &view["pending"][0];
    assert_eq!(p["source"], "script");
    assert_eq!(p["client"], NAME);
    assert_eq!(p["label"], "script:ema cross");
    assert_eq!(p["size_usd"], 40.0);
    assert_eq!(p["method"], "smart_maker");
    assert!(p["reason"].as_str().unwrap().contains("rsi 28.4"));
    assert_eq!(p["status"], "pending");
    // the execution log names the strategy as the source
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "proposal" && e.detail.contains("by script:ema cross")));
    // the strategy can read it, with whether a task works for it (none yet)
    let read = status(&mut core, NAME, &id_of(&answer)).unwrap();
    assert_eq!(read["status"], "pending");
    assert_eq!(read["task_active"], false);
}

#[test]
fn the_scripts_stop_loss_becomes_the_price_of_the_exchange_stop() {
    let (mut core, _rx, _ui, coins) = desk();
    let mid = core.mid_of(&coins[0]).unwrap();
    let mut long = entry_of(NAME, &coins[0], 40.0);
    long.stop_pct = Some(5.0);
    let id = id_of(&ask(&mut core, long).unwrap());
    let stop = proposal_of(&core, &id).stop_px.unwrap();
    assert!((stop - mid * 0.95).abs() < mid * 1e-5, "{stop} vs {mid}");
    // a short's stop stands above the price
    let mut short = entry_of("short one", &coins[1], 40.0);
    short.is_buy = false;
    short.stop_pct = Some(2.0);
    let mid = core.mid_of(&coins[1]).unwrap();
    let id = id_of(&ask(&mut core, short).unwrap());
    let stop = proposal_of(&core, &id).stop_px.unwrap();
    assert!((stop - mid * 1.02).abs() < mid * 1e-5, "{stop} vs {mid}");
    // a stop the exchange could not take is refused, not dropped
    for bad in [0.0, 50.0, 80.0, f64::NAN] {
        let mut wrong = entry_of("stop too far", &coins[2], 40.0);
        wrong.stop_pct = Some(bad);
        let err = ask(&mut core, wrong).unwrap_err();
        assert!(err.starts_with("bad_proposal: "), "{bad}: {err}");
    }
}

#[test]
fn the_buses_limits_refuse_a_strategy_and_name_themselves() {
    let (mut core, _rx, _ui, coins) = desk();
    // over the limit per proposal, under the minimum
    let err = ask(&mut core, entry_of(NAME, &coins[0], 250.0)).unwrap_err();
    assert!(err.starts_with("limit_per_proposal: "), "{err}");
    assert!(err.contains("$250.00") && err.contains("$100.00"), "{err}");
    assert!(ask(&mut core, entry_of(NAME, &coins[0], 5.0))
        .unwrap_err()
        .starts_with("below_minimum: "));
    // one waiting proposal per source, name and market; another strategy, an MCP agent of the
    // same name and another market are different agents
    assert!(ask(&mut core, entry_of(NAME, &coins[0], 40.0)).is_ok());
    let again = ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap_err();
    assert!(again.starts_with("limit_one_per_market: "), "{again}");
    assert!(ask(&mut core, entry_of("another", &coins[0], 40.0)).is_ok());
    assert!(mcp_buy(&mut core, NAME, &coins[0], 40.0).is_ok());
    assert!(ask(&mut core, entry_of(NAME, &coins[1], 40.0)).is_ok());
    // the rolling hour (4 proposals of $40 so far) and the queue length
    settings(&mut core, json!({ "max_usd_per_hour": 200 }));
    let hour = ask(&mut core, entry_of("fifth", &coins[2], 60.0)).unwrap_err();
    assert!(hour.starts_with("limit_per_hour: "), "{hour}");
    settings(
        &mut core,
        json!({ "max_usd_per_hour": 500, "max_pending": 4 }),
    );
    let full = ask(&mut core, entry_of("fifth", &coins[2], 40.0)).unwrap_err();
    assert!(full.starts_with("limit_pending: "), "{full}");
    // what a limit refused is counted against the strategy on the Agent Scorecard
    let card = core
        .on_api(ApiRequest::Proposal(ProposalOp::Scorecard {
            range: "all".into(),
            mode: None,
        }))
        .unwrap();
    let rows = card["rows"].as_array().unwrap();
    let mine = rows
        .iter()
        .find(|r| r["label"] == "script:ema cross")
        .unwrap();
    assert_eq!(mine["source"], "script");
    assert_eq!(mine["counts"]["proposed"], 2);
    assert_eq!(mine["counts"]["refused_limits"], 2, "{mine}");
    // and the MCP agent of the same name has a row of its own
    assert!(rows.iter().any(|r| r["label"] == "mcp:ema cross"));
}

#[test]
fn a_strategys_proposal_that_runs_out_of_time_is_never_executed() {
    let (mut core, mut rx, _ui, coins) = desk();
    let mut quick = entry_of(NAME, &coins[0], 40.0);
    quick.ttl_s = Some(5);
    let id = id_of(&ask(&mut core, quick).unwrap());
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(6_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    let read = status(&mut core, NAME, &id).unwrap();
    assert_eq!(read["status"], "expired");
    assert_eq!(read["status_reason"], "not decided within 5 s");
    // a confirm that comes late sends nothing
    let late = confirm(&mut core, &id).unwrap_err();
    assert!(
        late.starts_with("expired: ") || late.starts_with("not_pending: "),
        "{late}"
    );
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty() && core.orders_view().is_empty());
    // the market is free for the strategy again
    assert!(ask(&mut core, entry_of(NAME, &coins[0], 40.0)).is_ok());
}

#[test]
fn pause_bots_cancel_all_and_flatten_all_clear_and_hold_a_strategys_proposals() {
    for action in ["pause", "cancel_all", "flatten_all"] {
        let (mut core, mut rx, _ui, coins) = desk();
        // the kill switches hold the queue where the API is on (or an agent may propose)
        core.ext_flags
            .api_on
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let id = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
        match action {
            "pause" => {
                core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
                core.proposals_tick(now_ms());
            }
            "cancel_all" => {
                core.on_api(ApiRequest::CancelAll).unwrap();
            }
            _ => {
                core.on_api(ApiRequest::FlattenAll {
                    sell_spot: Some(false),
                })
                .unwrap();
            }
        }
        let read = status(&mut core, NAME, &id).unwrap();
        assert_eq!(read["status"], "cancelled", "{action}");
        assert!(read["status_reason"]
            .as_str()
            .unwrap()
            .starts_with("cancelled by "));
        // held: a new proposal is refused until RESUME BOTS, in the bus's own words
        let held = ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap_err();
        assert!(held.starts_with("bots_paused: "), "{action}: {held}");
        core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
        assert!(ask(&mut core, entry_of(NAME, &coins[0], 40.0)).is_ok());
        pump(&mut core, &mut rx);
        assert!(core.chases.is_empty(), "{action}");
    }
}

#[test]
fn the_strategy_reads_what_became_of_its_proposal_and_a_confirm_starts_one_task() {
    let (mut core, mut rx, _ui, coins) = desk();
    // rejected: nothing started, the words are the desk's
    let id = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: id.clone() }))
        .unwrap();
    let read = status(&mut core, NAME, &id).unwrap();
    assert_eq!(read["status"], "rejected");
    assert_eq!(read["status_reason"], "rejected at the desk");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
    // confirmed: one Smart Maker works, and the strategy is told which task and that it works
    let id = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
    confirm(&mut core, &id).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1);
    let read = status(&mut core, NAME, &id).unwrap();
    assert_eq!(read["status"], "executed");
    assert_eq!(read["decided_by"], "desk");
    let task = read["task_id"].as_u64().unwrap() as u32;
    assert_eq!(read["task_active"], true);
    // the task ends: the strategy sees it is over
    core.on_api(ApiRequest::ChaseCancel { id: task }).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(status(&mut core, NAME, &id).unwrap()["task_active"], false);
    // refused at the confirm by a guard of the desk: failed, with the guard's words
    core.reduce_only.insert(coins[1].clone());
    let id = id_of(&ask(&mut core, entry_of(NAME, &coins[1], 40.0)).unwrap());
    let refused = confirm(&mut core, &id).unwrap_err();
    assert!(refused.starts_with("refused: "), "{refused}");
    let read = status(&mut core, NAME, &id).unwrap();
    assert_eq!(read["status"], "failed");
    assert!(!read["status_reason"].as_str().unwrap().is_empty());
}

#[test]
fn a_strategy_sees_and_takes_back_only_its_own_proposals() {
    let (mut core, mut rx, _ui, coins) = desk();
    let mine = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
    let other = id_of(&ask(&mut core, entry_of("another", &coins[1], 40.0)).unwrap());
    let agent = id_of(&mcp_buy(&mut core, NAME, &coins[2], 40.0).unwrap());
    // another strategy's, an MCP agent's (even of the same name), and one that is not there
    for id in [&other, &agent, "pr-00000000"] {
        let seen = status(&mut core, NAME, id).unwrap_err();
        assert!(seen.starts_with("not_found: "), "{id}: {seen}");
        let taken = withdraw(&mut core, NAME, id).unwrap_err();
        assert!(taken.starts_with("not_found: "), "{id}: {taken}");
        if id != "pr-00000000" {
            assert_eq!(proposal_of(&core, id).status, ProposalStatus::Pending);
        }
    }
    // its own waiting one is taken back: cancelled, in the queue's records, never sent
    let back = withdraw(&mut core, NAME, &mine).unwrap();
    assert_eq!(back["status"], "cancelled");
    assert!(back["status_reason"]
        .as_str()
        .unwrap()
        .starts_with("withdrawn by the strategy: "));
    let p = proposal_of(&core, &mine);
    assert_eq!((p.status, p.decided_by), (ProposalStatus::Cancelled, None));
    assert!(core.exec_log.iter().any(|e| e.kind == "proposal"
        && e.detail.contains(&mine)
        && e.detail.contains("cancelled")));
    // it cannot be confirmed afterwards
    assert!(confirm(&mut core, &mine)
        .unwrap_err()
        .starts_with("not_pending: "));
    // one a person confirmed meanwhile is only reported: its task keeps working
    let id = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
    confirm(&mut core, &id).unwrap();
    let back = withdraw(&mut core, NAME, &id).unwrap();
    assert_eq!(back["status"], "executed");
    assert_eq!(back["task_active"], true);
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1);
}

#[test]
fn an_exit_is_the_whole_position_as_a_chase_exit_and_an_exit_of_nothing_is_refused() {
    let (mut core, mut rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    // no position: nothing to close, nothing proposed
    let none = ask(&mut core, exit_of(NAME, &coin, false)).unwrap_err();
    assert!(none.starts_with("no_position: "), "{none}");
    assert!(core.proposals.pending.is_empty());
    long_of(&mut core, &mut rx, &coin, 40.0, 1);
    // the wrong side of a long is refused by the bus as it refuses an agent's
    let wrong = ask(&mut core, exit_of(NAME, &coin, true)).unwrap_err();
    assert!(wrong.starts_with("no_position: "), "{wrong}");
    // the right side: the whole position at the mid, a Chase Exit
    let answer = ask(&mut core, exit_of(NAME, &coin, false)).unwrap();
    assert_eq!(answer["method"], "chase_exit");
    assert_eq!(answer["side"], "sell");
    let mid = core.mid_of(&coin).unwrap();
    let size = answer["size_usd"].as_f64().unwrap();
    assert!((size - mid).abs() < 0.01, "{size} vs {mid}");
    let id = id_of(&answer);
    confirm(&mut core, &id).unwrap();
    pump(&mut core, &mut rx);
    let task = status(&mut core, NAME, &id).unwrap()["task_id"]
        .as_u64()
        .unwrap() as u32;
    let chase = core.chases.get(&task).expect("the exit's task");
    assert!(chase.config().reduce_only, "a close never opens");
    assert!(!chase.snapshot().is_buy);
}

/// An agent's close (MCP) as the tool sends it.
fn mcp_exit(
    core: &mut Core,
    agent: &str,
    coin: &str,
    is_buy: bool,
    usd: f64,
) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
        ProposeParams {
            origin: Origin {
                source: ProposalSource::Mcp,
                name: agent.into(),
            },
            coin: coin.into(),
            is_buy,
            size_usd: usd,
            method: ProposalMethod::ChaseExit,
            limit_px: None,
            stop_px: None,
            reason: "test".into(),
            ttl_s: Some(45),
            urgency: None,
        },
    )))
}

/// A close only reduces a position, so no dollar limit may stand between a person and it: a position
/// that grew past the limit per proposal is exited, and the hour's limit neither refuses it nor counts it.
#[test]
fn a_close_is_not_held_to_the_dollar_limits() {
    let (mut core, mut rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    // a position worth $150 against a limit of $100 per proposal and $100 an hour
    long_of(&mut core, &mut rx, &coin, 150.0, 1);
    settings(&mut core, json!({ "max_usd_per_hour": 100 }));
    let mid = core.mid_of(&coin).unwrap();
    let answer = ask(&mut core, exit_of(NAME, &coin, false)).unwrap();
    assert_eq!(answer["method"], "chase_exit");
    assert!((answer["size_usd"].as_f64().unwrap() - mid).abs() < 0.01);
    assert!(answer["size_usd"].as_f64().unwrap() > 100.0);
    // the hour does not count it: $100 of entries still fit, the view says nothing was proposed
    assert_eq!(core.proposals_view(now_ms())["used"]["hour_usd"], 0.0);
    // the same from an AI agent
    let agent = mcp_exit(&mut core, "cursor", &coin, false, 150.0).unwrap();
    assert_eq!(agent["method"], "chase_exit");
    // an entry has no such exemption, whatever the position
    let entry = ask(&mut core, entry_of("another", &coins[1], 150.0)).unwrap_err();
    assert!(entry.starts_with("limit_per_proposal: "), "{entry}");
    let hour = ask(&mut core, entry_of("another", &coins[1], 100.0)).unwrap();
    assert_eq!(hour["status"], "pending");
    let hour = ask(&mut core, entry_of("third", &coins[2], 10.0)).unwrap_err();
    assert!(hour.starts_with("limit_per_hour: "), "{hour}");
    // a close still obeys the queue: its length and one waiting per source, name and market
    let again = ask(&mut core, exit_of(NAME, &coin, false)).unwrap_err();
    assert!(again.starts_with("limit_one_per_market: "), "{again}");
    settings(&mut core, json!({ "max_pending": 3 }));
    let full = ask(&mut core, exit_of("late", &coin, false)).unwrap_err();
    assert!(full.starts_with("limit_pending: "), "{full}");
}

/// The exemption cannot be used to open or grow a position: only a close on the side that reduces
/// what is held is taken, its size is capped to the position when it is proposed and again when it
/// is confirmed, and what starts is a reduce-only order.
#[test]
fn the_exemption_cannot_open_or_grow_a_position() {
    let (mut core, mut rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    // nothing held: nothing to close, whatever the size or the side
    for is_buy in [true, false] {
        let err = mcp_exit(&mut core, "cursor", &coin, is_buy, 1_000_000.0).unwrap_err();
        assert!(err.starts_with("no_position: "), "{err}");
    }
    long_of(&mut core, &mut rx, &coin, 150.0, 2);
    let mid = core.mid_of(&coin).unwrap();
    // held long: the side that would add to it is refused
    let grow = mcp_exit(&mut core, "cursor", &coin, true, 1_000_000.0).unwrap_err();
    assert!(grow.starts_with("no_position: "), "{grow}");
    assert!(core.proposals.pending.is_empty());
    // a close of a million dollars is the position, as large as it is (2 x mid) and no larger
    let big = mcp_exit(&mut core, "cursor", &coin, false, 1_000_000.0).unwrap();
    let asked = big["size_usd"].as_f64().unwrap();
    assert!(
        (asked - 2.0 * mid).abs() < 0.01,
        "{asked} against {}",
        2.0 * mid
    );
    assert!(
        proposal_of(&core, &id_of(&big)).needs_double_confirm,
        "a large close still needs the second press, as any proposal above the double-confirm size"
    );
    // the position shrinks before the confirm: what starts is the part that is left, reduce-only, a sell
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(1), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::from(1));
    let id = id_of(&big);
    let first = core
        .on_api(ApiRequest::Proposal(ProposalOp::Confirm {
            id: id.clone(),
            double: false,
        }))
        .unwrap_err();
    assert!(first.starts_with("double_confirm_required: "), "{first}");
    let done = confirm(&mut core, &id).unwrap();
    pump(&mut core, &mut rx);
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    let chase = core.chases.get(&task).unwrap();
    assert!(chase.config().reduce_only, "a close never opens");
    assert!(!chase.snapshot().is_buy);
    assert!(
        chase.total_sz() <= core.paper.position(&coin),
        "{} against {}",
        chase.total_sz(),
        core.paper.position(&coin)
    );
    // the position is gone before another is confirmed: nothing is started
    core.on_api(ApiRequest::ChaseCancel { id: task }).unwrap();
    pump(&mut core, &mut rx);
    let again = id_of(&mcp_exit(&mut core, "cursor", &coin, false, 1_000_000.0).unwrap());
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(1), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    let gone = confirm(&mut core, &again).unwrap_err();
    assert!(gone.starts_with("refused: "), "{gone}");
    assert_eq!(proposal_of(&core, &again).status, ProposalStatus::Failed);
    pump(&mut core, &mut rx);
    assert!(
        core.chases.values().all(|c| c.is_terminal()),
        "nothing new works"
    );
    // and an entry of that size is still refused, with its limit's words
    let entry = mcp_buy(&mut core, "cursor", &coin, 1_000_000.0).unwrap_err();
    assert!(entry.starts_with("limit_per_proposal: "), "{entry}");
}

#[test]
fn a_strategy_asks_for_a_smart_maker_or_a_chase_exit_and_nothing_else() {
    let (mut core, _rx, _ui, coins) = desk();
    let mut limit = entry_of(NAME, &coins[0], 40.0);
    limit.method = ProposalMethod::Limit;
    let err = ask(&mut core, limit).unwrap_err();
    assert!(err.starts_with("bad_proposal: "), "{err}");
    assert!(core.proposals.pending.is_empty());
}

#[test]
fn the_paper_auto_confirm_takes_a_strategys_proposal_and_live_never_does() {
    // PAPER with the setting on: confirmed at once, through the same path, within the limits
    let (mut core, mut rx, _ui, coins) = desk();
    settings(&mut core, json!({ "auto_confirm_paper": true }));
    let done = ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap();
    assert_eq!(done["status"], "executed");
    assert_eq!(done["decided_by"], "auto_paper");
    assert!(done["task_id"].as_u64().is_some());
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1, "the paper order works");
    let over = ask(&mut core, entry_of("big", &coins[1], 400.0)).unwrap_err();
    assert!(over.starts_with("limit_per_proposal: "), "{over}");
    // LIVE with the setting on: it waits for a person, whatever the strategy is
    let (mut core, mut rx, _ui, coins) = desk();
    core.exec_mode = ExecMode::Live;
    settings(&mut core, json!({ "auto_confirm_paper": true }));
    let waiting = ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap();
    assert_eq!(waiting["status"], "pending", "LIVE never auto-confirms");
    let id = id_of(&waiting);
    core.proposals_tick(now_ms());
    assert_eq!(proposal_of(&core, &id).status, ProposalStatus::Pending);
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty() && core.orders_view().is_empty());
}

#[test]
fn a_strategy_cannot_decide_a_proposal_by_any_route() {
    let (mut core, mut rx, _ui, coins) = desk();
    let id = id_of(&ask(&mut core, entry_of(NAME, &coins[0], 40.0)).unwrap());
    // wrapped as an extension's request, the strategy's op is refused like the others
    let wrapped = core
        .on_api(ApiRequest::Ext {
            label: "bot".into(),
            cap_usd: 1_000_000.0,
            inner: Box::new(ApiRequest::ScriptProposal(ScriptProposalOp::Propose(
                entry_of(NAME, &coins[1], 40.0),
            ))),
            source: None,
        })
        .unwrap_err();
    assert!(
        wrapped.contains("cannot confirm or reject a proposal"),
        "{wrapped}"
    );
    // an MCP request that names the source `script` is still an MCP agent's
    let claimed = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
            ProposeParams {
                origin: Origin {
                    source: ProposalSource::Script,
                    name: "impostor".into(),
                },
                coin: coins[2].clone(),
                is_buy: true,
                size_usd: 40.0,
                method: ProposalMethod::SmartMaker,
                limit_px: None,
                stop_px: None,
                reason: "test".into(),
                ttl_s: None,
                urgency: None,
            },
        )))
        .unwrap();
    assert_eq!(
        proposal_of(&core, &id_of(&claimed)).source,
        ProposalSource::Mcp
    );
    assert_eq!(proposal_of(&core, &id).status, ProposalStatus::Pending);
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
}

/// What a strategy may send the queue has no confirm and no reject, and the files that run
/// strategies do not name the requests that decide (the scan of `core_proposals_tests.rs` has
/// them too; this one also looks at the strategy side's own file and at who may name it).
#[test]
fn the_strategy_side_of_the_queue_has_no_way_to_decide_and_only_the_runner_names_it() {
    let own = include_str!("core_proposals_script.rs");
    let own = &own[..own.find("#[cfg(test)]").unwrap()];
    for word in [
        "proposals_confirm",
        "proposals_reject",
        "ProposalOp::Confirm",
        "ProposalOp::Reject",
        "DecidedBy",
    ] {
        assert!(!own.contains(word), "core_proposals_script.rs names {word}");
    }
    // nothing that faces an agent or a hook names the strategy's request, or the source
    for (name, source) in [
        ("mcp.rs", include_str!("mcp.rs")),
        ("mcp_tools.rs", include_str!("mcp_tools.rs")),
        ("mcp_stdio.rs", include_str!("mcp_stdio.rs")),
        ("core_mcp.rs", include_str!("core_mcp.rs")),
        ("ext_api.rs", include_str!("ext_api.rs")),
        ("ext_intents.rs", include_str!("ext_intents.rs")),
        ("ext_hook.rs", include_str!("ext_hook.rs")),
        ("api_proposals.rs", include_str!("api_proposals.rs")),
    ] {
        let body = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
        for word in ["ScriptProposal", "ScriptAsk", "ProposalSource::Script"] {
            assert!(!body.contains(word), "{name} names {word}");
        }
    }
    // the runner names the request, and only the three ops of it
    let runner = include_str!("script_runner.rs");
    let runner = &runner[..runner.find("#[cfg(test)]").unwrap()];
    assert!(runner.contains("ScriptProposalOp::Propose"));
    for word in ["ScriptProposalOp::Confirm", "ScriptProposalOp::Reject"] {
        assert!(!runner.contains(word), "script_runner.rs names {word}");
    }
}
