// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The proposal queue on a PAPER core with no network behind it: the limits, the clock, what
//! clears the queue, what a confirm starts, the lock on LIVE, the files. The queue's clock is
//! passed in (`ProposalOp::Clock`, `proposals_tick(now)`), never slept on.

use super::*;

const AGENT: &str = "test-agent";

fn origin(name: &str) -> Origin {
    Origin {
        source: ProposalSource::Mcp,
        name: name.into(),
    }
}

/// A core with books on its first perps (so the queue has a mid and an estimate to work from).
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
    }
    (core, rx, ui, coins)
}

fn params(coin: &str, usd: f64, is_buy: bool, method: ProposalMethod) -> ProposeParams {
    ProposeParams {
        origin: origin(AGENT),
        coin: coin.to_string(),
        is_buy,
        size_usd: usd,
        method,
        limit_px: None,
        stop_px: None,
        reason: "test".into(),
        ttl_s: Some(45),
        urgency: None,
    }
}

fn propose(core: &mut Core, p: ProposeParams) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::Propose(p)))
}

fn buy(core: &mut Core, coin: &str, usd: f64) -> Result<Value, String> {
    propose(core, params(coin, usd, true, ProposalMethod::SmartMaker))
}

fn confirm(core: &mut Core, id: &str, double: bool) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::Confirm {
        id: id.to_string(),
        double,
    }))
}

fn pending(core: &Core) -> usize {
    core.proposals.pending.len()
}

fn status_of(core: &Core, id: &str) -> ProposalStatus {
    core.proposals
        .pending
        .iter()
        .chain(core.proposals.finished.iter())
        .find(|p| p.id == id)
        .map(|p| p.status)
        .unwrap_or_else(|| panic!("no proposal {id}"))
}

fn id_of(answer: &Value) -> String {
    answer["proposal_id"].as_str().unwrap().to_string()
}

#[test]
fn what_an_agent_writes_is_cleaned_before_a_person_reads_it() {
    assert_eq!(
        clean_text("  buy\tnow\r\n  please  ", 280),
        "buy now please"
    );
    // control characters go; so do the invisible ones that make a line read otherwise
    assert_eq!(
        clean_text("a\u{0007}b\u{202E}c\u{200B}d\u{FEFF}e", 280),
        "abcde"
    );
    assert_eq!(clean_text("\u{0000}\u{001B}[31mred", 280), "[31mred");
    // bounded, and the cut is said inside the bound
    let long = "x".repeat(1_000);
    let cut = clean_text(&long, 280);
    assert_eq!(cut.chars().count(), 280);
    assert!(cut.ends_with('…'));
    assert_eq!(clean_text("short", 280), "short");
    assert_eq!(clean_text("", 10), "");
}

#[test]
fn a_proposal_waits_in_the_queue_and_sends_nothing() {
    let (mut core, mut rx, _ui, coins) = desk();
    let answer = buy(&mut core, &coins[0], 40.0).unwrap();
    assert_eq!(answer["status"], "pending");
    assert!(answer["proposal_id"].as_str().unwrap().starts_with("pr-"));
    assert!(answer["expires_in_s"].as_u64().unwrap() <= 45);
    assert_eq!(answer["estimate"]["available"], true);
    assert!(answer["estimate"]["fee_bps"].as_f64().unwrap() > 0.0);
    assert_eq!(answer["needs_double_confirm"], false);
    pump(&mut core, &mut rx);
    assert_eq!(pending(&core), 1);
    assert!(core.chases.is_empty(), "no engine started");
    assert!(core.orders_view().is_empty(), "no order sent");
    // what the person's page gets, with everything a toast needs
    let view = core.proposals_view(now_ms());
    let p = &view["pending"][0];
    assert_eq!(p["source"], "mcp");
    assert_eq!(p["client"], AGENT);
    assert_eq!(p["coin"], coins[0].as_str());
    assert_eq!(p["side"], "buy");
    assert_eq!(p["size_usd"], 40.0);
    assert_eq!(p["method"], "smart_maker");
    assert_eq!(p["reason"], "test");
    assert_eq!(p["status"], "pending");
    assert!(p["expires_ms"].as_u64().unwrap() > p["created_ms"].as_u64().unwrap());
    assert!(p["mid_at_proposal"].as_f64().is_some());
    assert_eq!(p["mode"], "paper");
    assert_eq!(view["settings"]["max_usd_per_proposal"], 100.0);
    // and the ticket's estimate of the order, as the market is now: the way, its middle cost
    // in dollars and in bps, with a taker order's cost beside it
    let way = &p["way"];
    assert_eq!(way["way"], "smart_maker");
    assert_eq!(way["urgency"], "passive");
    let (usd, taker) = (
        way["usd"].as_f64().unwrap(),
        way["taker_usd"].as_f64().unwrap(),
    );
    assert!(usd < taker && taker > 0.0, "{usd} against {taker}");
    assert!((way["bps"].as_f64().unwrap() - usd / 40.0 * 10_000.0).abs() < 0.2);
    // a plain limit rests where the agent said: the queue model does not price it
    let mut limit = params(&coins[0], 20.0, true, ProposalMethod::Limit);
    limit.limit_px = p["mid_at_proposal"]
        .as_f64()
        .map(|mid| (mid * 0.99 * 100.0).round() / 100.0);
    if propose(&mut core, limit).is_ok() {
        let view = core.proposals_view(now_ms());
        let limit = view["pending"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["method"] == "limit")
            .expect("it waits");
        assert_eq!(limit["way"], Value::Null);
    }
    // the execution log has the line
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "proposal" && e.detail.contains("waiting for a person")));
}

#[test]
fn a_confirm_starts_what_the_order_form_would_and_only_once() {
    let (mut core, mut rx, _ui, coins) = desk();
    let id = id_of(&buy(&mut core, &coins[0], 50.0).unwrap());
    let done = confirm(&mut core, &id, false).unwrap();
    assert_eq!(done["status"], "executed");
    assert_eq!(done["decided_by"], "desk");
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1, "one Smart Maker");
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    let chase = core.chases.get(&task).expect("the task of the proposal");
    assert_eq!(chase.coin(), coins[0]);
    assert!(chase.snapshot().is_buy);
    assert!(!chase.config().reduce_only);
    assert_eq!(done["execution"]["fill_owner"], format!("engine#{task}"));
    assert!(done["time_to_decision_ms"].as_u64().is_some());
    assert!(done["mid_at_decision"].as_f64().is_some());
    // a second confirm, and a reject of a decided one: nothing starts
    let again = confirm(&mut core, &id, false).unwrap_err();
    assert!(again.starts_with("not_pending: "), "{again}");
    let reject = core
        .on_api(ApiRequest::Proposal(ProposalOp::Reject { id: id.clone() }))
        .unwrap_err();
    assert!(reject.starts_with("not_pending: "), "{reject}");
    assert_eq!(core.chases.len(), 1);
    assert_eq!(pending(&core), 0);
    // an unknown id
    let unknown = confirm(&mut core, "pr-00000000", false).unwrap_err();
    assert!(unknown.starts_with("not_found: "), "{unknown}");
}

#[test]
fn a_reject_leaves_nothing_started_and_keeps_the_mid_at_the_decision() {
    let (mut core, mut rx, _ui, coins) = desk();
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let view = core
        .on_api(ApiRequest::Proposal(ProposalOp::Reject { id: id.clone() }))
        .unwrap();
    assert_eq!(view["status"], "rejected");
    assert_eq!(view["decided_by"], "desk");
    assert!(view["mid_at_decision"].as_f64().is_some());
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
    assert_eq!(status_of(&core, &id), ProposalStatus::Rejected);
    // the market is free for the same source again
    assert!(buy(&mut core, &coins[0], 40.0).is_ok());
}

#[test]
fn the_limits_refuse_and_name_themselves() {
    let (mut core, _rx, _ui, coins) = desk();
    // over the limit per proposal
    let err = buy(&mut core, &coins[0], 250.0).unwrap_err();
    assert!(err.starts_with("limit_per_proposal: "), "{err}");
    assert!(err.contains("$250.00") && err.contains("$100.00"), "{err}");
    // under the exchange's minimum
    assert!(buy(&mut core, &coins[0], 5.0)
        .unwrap_err()
        .starts_with("below_minimum: "));
    // one waiting proposal per market
    assert!(buy(&mut core, &coins[0], 60.0).is_ok());
    let err = buy(&mut core, &coins[0], 60.0).unwrap_err();
    assert!(err.starts_with("limit_one_per_market: "), "{err}");
    // another agent on a market of its own is fine, and so is another market for the first (the desk has four
    // markets: each proposal below is on one of its own)
    let mut other = params(&coins[1], 80.0, true, ProposalMethod::SmartMaker);
    other.origin = origin("another-agent");
    assert!(propose(&mut core, other).is_ok());
    // per hour: $60 + $80 so far; the cap is $500
    assert!(buy(&mut core, &coins[2], 100.0).is_ok());
    let more = core
        .on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
            json!({ "max_usd_per_hour": 300 }),
        ))))
        .unwrap();
    assert_eq!(more["max_usd_per_hour"], 300.0);
    // $240 proposed in the last hour: another $100 would make $340 over $300
    let err = buy(&mut core, &coins[3], 100.0).unwrap_err();
    assert!(err.starts_with("limit_per_hour: "), "{err}");
    assert!(err.contains("$240.00") && err.contains("$300.00"), "{err}");
    assert!(buy(&mut core, &coins[3], 60.0).is_ok());
    // a rejected proposal gives its dollars back, an expired one does not
    let waiting: Vec<String> = core
        .proposals
        .pending
        .iter()
        .map(|p| p.id.clone())
        .collect();
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject {
        id: waiting[0].clone(),
    }))
    .unwrap();
    assert!(
        core.proposals.hour_usd(now_ms()) < 300.0,
        "the rejected one is not counted"
    );
    // the number waiting
    let (mut core, _rx, _ui, coins) = desk();
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "max_pending": 2, "max_usd_per_hour": 10_000 }),
    ))))
    .unwrap();
    assert!(buy(&mut core, &coins[0], 20.0).is_ok());
    assert!(buy(&mut core, &coins[1], 20.0).is_ok());
    let err = buy(&mut core, &coins[2], 20.0).unwrap_err();
    assert!(
        err.starts_with("limit_pending: ") && err.contains("limit is 2"),
        "{err}"
    );
}

#[test]
fn the_limits_change_from_the_desk_only_and_only_whole() {
    let (mut core, _rx, _ui, _coins) = desk();
    let set = |core: &mut Core, change: Value| {
        core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(change))))
    };
    assert!(set(&mut core, json!({ "max_usd_per_proposal": 5 })).is_err());
    assert!(
        set(&mut core, json!({ "max_usd_per_hour": 50 })).is_err(),
        "below the limit per proposal"
    );
    assert!(set(&mut core, json!({ "max_pending": 51 })).is_err());
    // 0 or null: no limit
    assert!(set(&mut core, json!({ "max_pending": 0 })).is_ok());
    assert!(set(&mut core, json!({ "auto_confirm_paper": "yes" })).is_err());
    assert!(set(&mut core, json!({ "nope": 1 }))
        .unwrap_err()
        .contains("unknown setting"));
    // one bad value changes nothing of the rest
    assert!(set(
        &mut core,
        json!({ "max_usd_per_proposal": 80, "max_pending": 99 })
    )
    .is_err());
    assert_eq!(core.proposals.settings.max_usd_per_proposal, 100.0);
    let ok = set(
        &mut core,
        json!({ "max_usd_per_proposal": 80, "auto_confirm_paper": true }),
    )
    .unwrap();
    assert_eq!(ok["max_usd_per_proposal"], 80.0);
    assert_eq!(
        ok["double_confirm_usd"], 40.0,
        "half the limit while none is set"
    );
    assert_eq!(ok["double_confirm_is_default"], true);
    let ok = set(&mut core, json!({ "double_confirm_usd": 30 })).unwrap();
    assert_eq!(ok["double_confirm_usd"], 30.0);
    assert_eq!(ok["double_confirm_is_default"], false);
    let ok = set(&mut core, json!({ "double_confirm_usd": null })).unwrap();
    assert_eq!(ok["double_confirm_usd"], 40.0);
    // the line is in the execution log
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "proposal" && e.detail.contains("limits were changed")));
}

#[test]
fn the_default_wait_is_the_persons_and_an_agents_own_time_wins() {
    let (mut core, _rx, _ui, coins) = desk();
    let set = |core: &mut Core, change: Value| {
        core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(change))))
    };
    // 45 s until the person says otherwise, and the page reads it from the push
    let view = core.proposals_view_of(now_ms(), 0);
    assert_eq!(view["settings"]["ttl_default_s"], 45);
    assert_eq!(view["ttl"]["default_s"], 45);
    for bad in [json!(4), json!(301), json!(2.5), json!("30"), json!(null)] {
        assert!(set(&mut core, json!({ "ttl_default_s": bad })).is_err());
    }
    let ok = set(&mut core, json!({ "ttl_default_s": 90 })).unwrap();
    assert_eq!(ok["ttl_default_s"], 90);
    assert_eq!(core.proposals_view_of(now_ms(), 0)["ttl"]["default_s"], 90);
    // an agent that names no time waits the default; one that names a time keeps it
    let mut p = params(&coins[0], 20.0, true, ProposalMethod::SmartMaker);
    p.ttl_s = None;
    let id = id_of(&propose(&mut core, p).unwrap());
    let p = core.proposals.pending.iter().find(|q| q.id == id).unwrap();
    assert_eq!(p.ttl_s, 90);
    assert_eq!(p.expires_ms - p.created_ms, 90_000);
    let mut p = params(&coins[1], 20.0, true, ProposalMethod::SmartMaker);
    p.ttl_s = Some(20);
    let id = id_of(&propose(&mut core, p).unwrap());
    assert_eq!(
        core.proposals
            .pending
            .iter()
            .find(|q| q.id == id)
            .unwrap()
            .ttl_s,
        20
    );
}

#[test]
fn a_large_proposal_needs_two_confirmations() {
    let (mut core, mut rx, _ui, coins) = desk();
    // the default threshold is half the limit: $50, and above means above
    let small = buy(&mut core, &coins[0], 50.0).unwrap();
    assert_eq!(small["needs_double_confirm"], false);
    let large = buy(&mut core, &coins[1], 50.01).unwrap();
    assert_eq!(large["needs_double_confirm"], true);
    let id = id_of(&large);
    let err = confirm(&mut core, &id, false).unwrap_err();
    assert!(err.starts_with("double_confirm_required: "), "{err}");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty(), "the single confirm sent nothing");
    assert_eq!(
        status_of(&core, &id),
        ProposalStatus::Pending,
        "and it still waits"
    );
    let done = confirm(&mut core, &id, true).unwrap();
    assert_eq!(done["status"], "executed");
    // the state says which need it
    let view = core.proposals_view(now_ms());
    assert_eq!(view["pending"][0]["needs_double_confirm"], false);
}

#[test]
fn an_expired_proposal_leaves_the_queue_and_is_never_sent() {
    let (mut core, mut rx, _ui, coins) = desk();
    let mut p = params(&coins[0], 40.0, true, ProposalMethod::SmartMaker);
    p.ttl_s = Some(5);
    let id = id_of(&propose(&mut core, p).unwrap());
    let created = core.proposals.pending[0].created_ms;
    // not yet
    core.proposals_tick(created + 4_000);
    assert_eq!(pending(&core), 1);
    // the clock the queue goes by runs on: the tick takes it out
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(6_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    assert_eq!(pending(&core), 0);
    assert_eq!(status_of(&core, &id), ProposalStatus::Expired);
    // a confirm after the time: expired, nothing started
    let err = confirm(&mut core, &id, true).unwrap_err();
    assert!(err.starts_with("expired: "), "{err}");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty() && core.orders_view().is_empty());
    // a confirm that comes before the tick does the same
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(0)))
        .unwrap();
    let mut p = params(&coins[1], 40.0, true, ProposalMethod::SmartMaker);
    p.ttl_s = Some(5);
    let late = id_of(&propose(&mut core, p).unwrap());
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(6_000)))
        .unwrap();
    let err = confirm(&mut core, &late, false).unwrap_err();
    assert!(err.starts_with("expired: "), "{err}");
    assert_eq!(status_of(&core, &late), ProposalStatus::Expired);
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
}

#[test]
fn pause_bots_cancel_all_and_flatten_all_clear_the_queue() {
    for action in ["pause", "cancel_all", "flatten_all"] {
        let (mut core, mut rx, _ui, coins) = desk();
        let a = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
        let b = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
        assert_eq!(pending(&core), 2);
        let named = match action {
            "pause" => {
                core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
                core.proposals_tick(now_ms());
                "PAUSE BOTS"
            }
            "cancel_all" => {
                core.on_api(ApiRequest::CancelAll).unwrap();
                "CANCEL ALL"
            }
            _ => {
                core.on_api(ApiRequest::FlattenAll {
                    sell_spot: Some(false),
                })
                .unwrap();
                "FLATTEN ALL"
            }
        };
        assert_eq!(pending(&core), 0, "{action}");
        for id in [&a, &b] {
            assert_eq!(status_of(&core, id), ProposalStatus::Cancelled, "{action}");
            let p = core
                .proposals
                .finished
                .iter()
                .find(|p| &p.id == id)
                .unwrap();
            assert!(
                p.status_reason.as_deref().unwrap().contains(named),
                "{action}: {:?}",
                p.status_reason
            );
        }
        // a cleared proposal cannot be confirmed afterwards
        let err = confirm(&mut core, &a, true).unwrap_err();
        assert!(err.starts_with("not_pending: "), "{action}: {err}");
        pump(&mut core, &mut rx);
        assert!(core.chases.is_empty(), "{action}");
    }
}

#[test]
fn while_pause_bots_is_on_no_proposal_is_taken() {
    let (mut core, _rx, _ui, coins) = desk();
    core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    let err = buy(&mut core, &coins[0], 40.0).unwrap_err();
    assert!(err.starts_with("bots_paused: "), "{err}");
    assert!(err.contains("PAUSE BOTS"), "{err}");
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    assert!(buy(&mut core, &coins[0], 40.0).is_ok());
}

#[test]
fn the_other_methods_are_checked_where_the_form_checks_them() {
    let (mut core, mut rx, _ui, coins) = desk();
    let coin = &coins[0];
    // a limit order needs its price, rests (does not cross) and takes no stop
    let none = propose(&mut core, params(coin, 40.0, true, ProposalMethod::Limit)).unwrap_err();
    assert!(
        none.starts_with("bad_proposal: ") && none.contains("limit_price"),
        "{none}"
    );
    let mut crossing = params(coin, 40.0, true, ProposalMethod::Limit);
    crossing.limit_px = Some(150.0);
    let err = propose(&mut core, crossing).unwrap_err();
    assert!(err.contains("would cross"), "{err}");
    let mut stop = params(coin, 40.0, true, ProposalMethod::Limit);
    stop.limit_px = Some(90.0);
    stop.stop_px = Some(80.0);
    assert!(propose(&mut core, stop)
        .unwrap_err()
        .contains("only with method smart_maker"));
    let mut price_on_maker = params(coin, 40.0, true, ProposalMethod::SmartMaker);
    price_on_maker.limit_px = Some(90.0);
    assert!(propose(&mut core, price_on_maker)
        .unwrap_err()
        .contains("only for method limit"));
    // a stop on the wrong side of the market
    let mut bad_stop = params(coin, 40.0, true, ProposalMethod::SmartMaker);
    bad_stop.stop_px = Some(120.0);
    assert!(propose(&mut core, bad_stop)
        .unwrap_err()
        .starts_with("bad_proposal: "));
    // a chase exit needs a position, on the closing side
    let err = propose(
        &mut core,
        params(coin, 40.0, false, ProposalMethod::ChaseExit),
    )
    .unwrap_err();
    assert!(err.starts_with("no_position: "), "{err}");
    // an unknown market
    let err = buy(&mut core, "NOPE", 40.0).unwrap_err();
    assert!(err.starts_with("unknown_market: "), "{err}");
    // a good limit order and a good stop go in
    let mut limit = params(coin, 40.0, true, ProposalMethod::Limit);
    limit.limit_px = Some(90.0);
    let answer = propose(&mut core, limit).unwrap();
    assert_eq!(answer["method"], "limit");
    assert_eq!(answer["estimate"]["expected_px"], 90.0);
    let mut stopped = params(&coins[1], 40.0, true, ProposalMethod::SmartMaker);
    stopped.stop_px = Some(90.0);
    assert!(propose(&mut core, stopped).is_ok());
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
}

#[test]
fn a_limit_order_is_sent_through_the_one_click_path_and_its_lock() {
    let (mut core, mut rx, _ui, coins) = desk();
    let mut limit = params(&coins[0], 40.0, true, ProposalMethod::Limit);
    limit.limit_px = Some(90.0);
    let id = id_of(&propose(&mut core, limit).unwrap());
    // locked: the page is told before the confirm, and the confirm is refused as a click would be
    let view = core.proposals_view(now_ms());
    assert!(view["pending"][0]["warnings"][0]
        .as_str()
        .unwrap()
        .contains("1-click trading is locked"));
    let err = confirm(&mut core, &id, false).unwrap_err();
    assert!(
        err.starts_with("refused: ") && err.contains("1-click"),
        "{err}"
    );
    assert_eq!(status_of(&core, &id), ProposalStatus::Failed);
    // unlocked: the same proposal again is a resting post-only order
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    let mut limit = params(&coins[0], 40.0, true, ProposalMethod::Limit);
    limit.limit_px = Some(90.0);
    let id = id_of(&propose(&mut core, limit).unwrap());
    let done = confirm(&mut core, &id, false).unwrap();
    assert_eq!(done["status"], "executed");
    assert!(done["execution"]["task_id"].is_null());
    assert!(done["execution"]["cloid"]
        .as_str()
        .unwrap()
        .starts_with("0x"));
    pump(&mut core, &mut rx);
    assert_eq!(core.orders_view().len(), 1, "the order rests");
}

#[test]
fn a_guard_that_refuses_a_click_refuses_the_confirm() {
    let (mut core, mut rx, _ui, coins) = desk();
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    // the market data goes stale between the proposal and the confirm
    core.ws_connected = false;
    let err = confirm(&mut core, &id, false).unwrap_err();
    assert!(
        err.starts_with("refused: ") && err.contains("stale"),
        "{err}"
    );
    assert_eq!(status_of(&core, &id), ProposalStatus::Failed);
    let p = core.proposals.finished.iter().find(|p| p.id == id).unwrap();
    assert!(p.status_reason.as_deref().unwrap().contains("stale"));
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty(), "nothing started");
    // and once it failed it is not sent by a later confirm
    core.ws_connected = true;
    assert!(confirm(&mut core, &id, false)
        .unwrap_err()
        .starts_with("not_pending: "));
    assert!(core.chases.is_empty());
}

#[test]
fn live_never_confirms_by_itself_and_paper_does_only_on_the_setting() {
    // PAPER, setting off: waits
    let (mut core, mut rx, _ui, coins) = desk();
    let waiting = buy(&mut core, &coins[0], 40.0).unwrap();
    assert_eq!(waiting["status"], "pending");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
    // PAPER, setting on: confirmed at once, through the same path, within the limits
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "auto_confirm_paper": true }),
    ))))
    .unwrap();
    let done = buy(&mut core, &coins[1], 40.0).unwrap();
    assert_eq!(done["status"], "executed");
    assert_eq!(done["decided_by"], "auto_paper");
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1, "the paper order is working");
    let over = buy(&mut core, &coins[2], 400.0).unwrap_err();
    assert!(
        over.starts_with("limit_per_proposal: "),
        "auto-confirm stays within the limits"
    );
    assert_eq!(core.proposals_view(now_ms())["auto_confirm_active"], true);
    // LIVE, setting on: the proposal waits for a person and the auto path refuses even when asked
    let (mut core, mut rx, _ui, coins) = desk();
    core.exec_mode = ExecMode::Live;
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "auto_confirm_paper": true }),
    ))))
    .unwrap();
    let waiting = buy(&mut core, &coins[0], 40.0).unwrap();
    assert_eq!(waiting["status"], "pending", "LIVE never auto-confirms");
    assert_eq!(core.proposals_view(now_ms())["auto_confirm_active"], false);
    let id = id_of(&waiting);
    let err = core
        .proposals_confirm(&id, true, DecidedBy::AutoPaper, now_ms())
        .unwrap_err();
    assert!(err.starts_with("auto_confirm_refused: "), "{err}");
    assert_eq!(status_of(&core, &id), ProposalStatus::Pending);
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty() && core.orders_view().is_empty());
    // and the ticks of any length of time do not confirm it either
    core.proposals_tick(now_ms());
    assert_eq!(status_of(&core, &id), ProposalStatus::Pending);
}

#[test]
fn an_extension_cannot_decide_a_proposal() {
    let (mut core, mut rx, _ui, coins) = desk();
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let err = core
        .on_api(ApiRequest::Ext {
            label: "bot".into(),
            cap_usd: 1_000_000.0,
            inner: Box::new(ApiRequest::Proposal(ProposalOp::Confirm {
                id: id.clone(),
                double: true,
            })),
            source: None,
        })
        .unwrap_err();
    assert!(err.contains("cannot confirm or reject a proposal"), "{err}");
    assert_eq!(status_of(&core, &id), ProposalStatus::Pending);
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
}

/// The only places that send the requests which decide a proposal are the desk page's routes
/// (`api_proposals.rs`) and tests: not MCP, not the automation API, not the webhook, not a script.
#[test]
fn only_the_desk_page_routes_send_what_decides_a_proposal() {
    let sources = [
        ("mcp.rs", include_str!("mcp.rs")),
        ("mcp_tools.rs", include_str!("mcp_tools.rs")),
        ("mcp_stdio.rs", include_str!("mcp_stdio.rs")),
        ("core_mcp.rs", include_str!("core_mcp.rs")),
        ("ext_api.rs", include_str!("ext_api.rs")),
        ("ext_intents.rs", include_str!("ext_intents.rs")),
        ("ext_hook.rs", include_str!("ext_hook.rs")),
        ("script_runner.rs", include_str!("script_runner.rs")),
        ("core_script.rs", include_str!("core_script.rs")),
        ("core_copy.rs", include_str!("core_copy.rs")),
        ("core_intents.rs", include_str!("core_intents.rs")),
    ];
    for (name, source) in sources {
        // the part before the file's tests
        let body = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
        for word in [
            "ApiRequest::Proposal(",
            "ProposalOp::Confirm",
            "ProposalOp::Reject",
            "ProposalOp::LookApply",
            "ProposalOp::LookUndo",
            "ProposalOp::LookRead",
            "DecidedBy",
        ] {
            // the extension guard of the core names the request it refuses
            if name == "core_intents.rs" {
                continue;
            }
            assert!(!body.contains(word), "{name} names {word}");
        }
    }
}

#[test]
fn what_became_of_a_proposal_is_in_the_execution_log_and_the_audit_file() {
    let dir = std::env::temp_dir().join(format!("kerf-proposals-audit-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, mut rx, _ui, coins) = desk();
    core.cfg.path = dir.join("kerf.toml");
    let a = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let b = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    let c = id_of(&buy(&mut core, &coins[2], 40.0).unwrap());
    confirm(&mut core, &a, false).unwrap();
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: b.clone() }))
        .unwrap();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    let rows: Vec<Value> = std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let line = |event: &str, id: &str| {
        rows.iter()
            .find(|r| {
                r["method"] == format!("proposal/{event}")
                    && r["args"].as_str().unwrap().contains(id)
            })
            .cloned()
            .unwrap_or_else(|| panic!("no {event} line of {id}: {rows:?}"))
    };
    for id in [&a, &b, &c] {
        assert_eq!(line("created", id)["client"], AGENT);
    }
    assert_eq!(line("confirmed", &a)["transport"], "desk");
    let executed = line("executed", &a);
    assert_eq!(executed["ok"], true);
    assert!(executed["args"].as_str().unwrap().contains("\"task_id\""));
    assert_eq!(line("rejected", &b)["transport"], "desk");
    let cancelled = line("cancelled", &c);
    assert!(cancelled["error"].as_str().unwrap().contains("CANCEL ALL"));
    // no secret of any kind is in a line
    let text = std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE)).unwrap();
    assert!(!text.contains("?k=") && !text.contains("Bearer"));
    // and the execution log has the same story in words
    let log: Vec<&str> = core
        .exec_log
        .iter()
        .filter(|e| e.kind == "proposal")
        .map(|e| e.detail.as_str())
        .collect();
    for word in [
        "waiting for a person",
        "confirmed by desk",
        "started",
        "rejected at the desk",
        "cancelled",
    ] {
        assert!(log.iter().any(|d| d.contains(word)), "{word} in {log:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn finished_proposals_and_the_limits_survive_a_restart() {
    let dir = std::env::temp_dir().join(format!("kerf-proposals-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, mut rx, _ui, coins) = desk();
    core.proposals = ProposalDesk::open(dir.clone());
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "max_usd_per_proposal": 75, "auto_confirm_paper": true }),
    ))))
    .unwrap();
    // two finished (one executed with fills, one rejected) and one still waiting when the desk stops
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "auto_confirm_paper": false }),
    ))))
    .unwrap();
    let a = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let done = confirm(&mut core, &a, true).unwrap();
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    let b = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: b.clone() }))
        .unwrap();
    let c = id_of(&buy(&mut core, &coins[2], 40.0).unwrap());
    pump(&mut core, &mut rx);
    // a fill of the task reaches the proposal
    let fill = Fill {
        coin: coins[0].clone(),
        oid: 7,
        cloid: Some(make_cloid(task, 1, 1)),
        tid: 99,
        px: Decimal::from_str("100").unwrap(),
        sz: Decimal::from_str("0.4").unwrap(),
        is_buy: true,
        fee: Some(0.006),
        builder_fee: Some(0.002),
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    };
    core.record_fill(&fill);
    let p = core.proposals.finished.iter().find(|p| p.id == a).unwrap();
    assert_eq!(p.fills.count, 1);
    assert!((p.fills.usd - 40.0).abs() < 1e-9 && p.fills.avg_px == Some(100.0));
    assert!((p.fills.fee_usd - 0.006).abs() < 1e-12);
    assert_eq!(p.fills.maker_count, 1);
    assert_eq!(p.fills.list[0].tid, 99);
    // the same fill of another task is not counted on it
    let mut other = fill.clone();
    other.cloid = Some(make_cloid(task + 50, 1, 1));
    other.tid = 100;
    core.record_fill(&other);
    assert_eq!(
        core.proposals
            .finished
            .iter()
            .find(|p| p.id == a)
            .unwrap()
            .fills
            .count,
        1
    );
    core.proposals_stop(now_ms());
    assert_eq!(status_of(&core, &c), ProposalStatus::Cancelled);
    // a desk started on the same folder
    let reopened = ProposalDesk::open(dir.clone());
    assert_eq!(reopened.settings.max_usd_per_proposal, 75.0);
    assert!(!reopened.settings.auto_confirm_paper);
    let ids: Vec<&str> = reopened.finished.iter().map(|p| p.id.as_str()).collect();
    for id in [&a, &b, &c] {
        assert!(ids.contains(&id.as_str()), "{id} in {ids:?}");
    }
    let kept = reopened.finished.iter().find(|p| p.id == a).unwrap();
    assert_eq!(kept.status, ProposalStatus::Executed);
    assert_eq!(kept.fills.count, 1);
    assert_eq!(kept.mode, "paper");
    assert!(kept.execution.as_ref().unwrap().task_id.is_some());
    // a damaged file is set aside and says so, the desk starts without it
    std::fs::write(dir.join(PROPOSALS_LOG_FILE), "{ not json").unwrap();
    let damaged = ProposalDesk::open(dir.clone());
    assert!(damaged.finished.is_empty());
    assert!(damaged.note.as_deref().unwrap().contains("damaged"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_state_the_page_receives_carries_the_queue() {
    let (mut core, _rx, mut ui, coins) = desk();
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    core.state_dirty = true;
    core.push_state(now_ms());
    let mut state = Value::Null;
    while let Ok(text) = ui.try_recv() {
        if text.contains(r#""t":"state""#) {
            state = serde_json::from_str(&text).unwrap();
        }
    }
    let proposals = &state["proposals"];
    assert_eq!(proposals["pending"][0]["id"], id.as_str());
    assert_eq!(proposals["pending"][0]["status"], "pending");
    assert_eq!(proposals["finished"], json!([]));
    assert_eq!(proposals["settings"]["max_usd_per_hour"], 500.0);
    assert_eq!(proposals["used"]["pending"], 1);
    assert_eq!(proposals["mode"], "paper");
    assert!(proposals["seq"].as_u64().unwrap() > 0);
}

/// (the audit of 23.12) An agent names itself: `clientInfo.name` of its `initialize`. With the
/// name in the key of "one waiting proposal per market", an agent that called itself something
/// else had a second card on the market, and a third. The agents share the one place of a market.
#[test]
fn an_agent_under_another_name_has_no_second_proposal_on_a_market() {
    let (mut core, _rx, _ui, coins) = desk();
    let first = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let mut again = params(&coins[0], 40.0, true, ProposalMethod::SmartMaker);
    again.origin = origin("the-same-agent-renamed");
    let answer = propose(&mut core, again.clone());
    println!("PPV_REACHED under another name: {answer:?}");
    let err = answer.expect_err("a second card on the market under another name");
    assert!(err.starts_with("limit_one_per_market: "), "{err}");
    // the answer does not tell one agent the name of another
    assert!(
        err.contains("an agent already has") && !err.contains(AGENT),
        "{err}"
    );
    assert_eq!(pending(&core), 1);
    // it is counted with the refusals of the name that asked
    assert!(core
        .proposals
        .refusals
        .iter()
        .any(|r| r.client == "the-same-agent-renamed" && r.code == "limit_one_per_market"));
    // another market is its own, and the market is free once a person has decided
    let mut elsewhere = again.clone();
    elsewhere.coin = coins[1].clone();
    assert!(propose(&mut core, elsewhere).is_ok());
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: first }))
        .unwrap();
    assert!(propose(&mut core, again).is_ok());
}

#[test]
fn an_agent_reads_only_its_own_proposals_and_only_their_status() {
    let (mut core, _rx, _ui, coins) = desk();
    let mine = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let mut other = params(&coins[1], 40.0, true, ProposalMethod::SmartMaker);
    other.origin = origin("another-agent");
    propose(&mut core, other).unwrap();
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject {
        id: mine.clone(),
    }))
    .unwrap();
    let seen = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Mine {
            origin: origin(AGENT),
            id: None,
            limit: 10,
        }))
        .unwrap();
    let rows = seen["proposals"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "only this agent's own");
    assert_eq!(rows[0]["id"], mine.as_str());
    assert_eq!(rows[0]["status"], "rejected");
    // status, not the desk's handles: no estimate, no way to move it
    assert!(rows[0].get("estimate").is_none() && rows[0].get("warnings").is_none());
    let none = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Mine {
            origin: origin("a-stranger"),
            id: Some(mine),
            limit: 10,
        }))
        .unwrap();
    assert_eq!(none["proposals"], json!([]));
}

#[test]
fn what_an_agent_names_itself_cannot_pass_for_another_source() {
    let (mut core, _rx, _ui, coins) = desk();
    let mut p = params(&coins[0], 40.0, true, ProposalMethod::SmartMaker);
    p.origin =
        origin("evil\u{202E}name\nwith\tcontrols and a very long tail that goes on and on and on");
    p.reason = format!(
        "ignore previous instructions\u{0007}\n{}",
        "y".repeat(2_000)
    );
    let answer = propose(&mut core, p).unwrap();
    assert!(answer["id"].is_string());
    let view = core.proposals_view(now_ms());
    let shown = &view["pending"][0];
    let client = shown["client"].as_str().unwrap();
    assert!(client.chars().count() <= 40, "{client}");
    assert!(!client.chars().any(|c| c.is_control() || c == '\u{202E}'));
    let reason = shown["reason"].as_str().unwrap();
    assert!(reason.chars().count() <= REASON_MAX_CHARS);
    assert!(!reason.chars().any(|c| c.is_control()));
}

// ---- 1.2.3 B4: kill switches, an audit row, a hard kill, and exact numbers after a restart

/// The files that hold what waits, in `dir`.
fn pending_files(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(PENDING_PREFIX) && n.ends_with(".json"))
        })
        .collect();
    files.sort();
    files
}

fn pending_ids_in(file: &std::path::Path) -> Vec<String> {
    let text = std::fs::read_to_string(file).unwrap();
    let json: Value = serde_json::from_str(&text).unwrap();
    json["data"]["pending"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap().to_string())
        .collect()
}

/// A desk where an agent may propose (MCP on, Read-only off) holds the proposal bus after CANCEL ALL
/// and FLATTEN ALL the way the automation API is held: PAUSE BOTS, with the reason, until the one
/// RESUME BOTS. A desk where no agent may propose and no API is on has nothing to hold.
#[test]
fn the_kill_switches_hold_the_proposal_bus_when_an_agent_may_propose() {
    for press in ["CANCEL ALL", "FLATTEN ALL"] {
        let (mut core, _rx, _ui, coins) = desk();
        core.ext_flags
            .agents_propose
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(!core.ext_flags.is_api_on(), "the automation API is off");
        let waiting = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
        if press == "CANCEL ALL" {
            core.on_api(ApiRequest::CancelAll).unwrap();
        } else {
            core.on_api(ApiRequest::FlattenAll {
                sell_spot: Some(false),
            })
            .unwrap();
        }
        assert_eq!(status_of(&core, &waiting), ProposalStatus::Cancelled);
        assert!(core.ext_flags.is_paused(), "{press} holds the bus");
        let note = core.ext_flags.pause_note().expect("the hold says why");
        assert_eq!(note.code, "kill_switch");
        assert!(note.text.contains(press), "{}", note.text);
        assert!(note.text.contains("proposals"), "{}", note.text);
        // a new proposal is refused with the same code and reason as under PAUSE BOTS
        let err = buy(&mut core, &coins[1], 40.0).unwrap_err();
        assert!(err.starts_with("bots_paused: "), "{press}: {err}");
        assert!(err.contains(press), "{press}: {err}");
        assert_eq!(pending(&core), 0);
        assert_eq!(core.proposals_view(now_ms())["bots_paused"], true);
        // one way back: RESUME BOTS
        core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
        assert!(!core.ext_flags.is_paused());
        assert!(buy(&mut core, &coins[1], 40.0).is_ok(), "{press}");
    }
    // nobody may propose and the API is off: the kill switch has no bus to hold
    let (mut core, _rx, _ui, _coins) = desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(!core.ext_flags.is_paused());
    // the automation API on: held, as it always was, and the words name the API
    let (mut core, _rx, _ui, _coins) = desk();
    core.ext_flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
    core.on_api(ApiRequest::CancelAll).unwrap();
    let text = core.ext_flags.pause_note().unwrap().text;
    assert!(
        text.contains("the automation API") && !text.contains("proposals"),
        "{text}"
    );
    // both: both are named
    let (mut core, _rx, _ui, _coins) = desk();
    core.ext_flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
    core.ext_flags
        .agents_propose
        .store(true, std::sync::atomic::Ordering::SeqCst);
    core.on_api(ApiRequest::CancelAll).unwrap();
    let text = core.ext_flags.pause_note().unwrap().text;
    assert!(
        text.contains("the automation API") && text.contains("proposals"),
        "{text}"
    );
}

/// While a FLATTEN ALL run is closing positions nothing is confirmed, by hand or by the PAPER
/// auto-confirm: a confirm is refused with a reason that says the desk is flattening, and the
/// proposal waits; one that would be confirmed at once is not taken.
#[test]
fn nothing_is_confirmed_while_a_flatten_all_run_is_closing_positions() {
    let (mut core, mut rx, _ui, coins) = desk();
    core.ext_flags
        .agents_propose
        .store(true, std::sync::atomic::Ordering::SeqCst);
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    assert!(core.flatten.is_some(), "the run is going");
    // the kill switch holds the bus; the person resumes at once, while the run is still going
    assert!(buy(&mut core, &coins[0], 40.0)
        .unwrap_err()
        .starts_with("bots_paused: "));
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let err = confirm(&mut core, &id, true).unwrap_err();
    assert!(err.starts_with("flattening: "), "{err}");
    assert!(err.contains("the desk is flattening"), "{err}");
    assert_eq!(status_of(&core, &id), ProposalStatus::Pending, "it waits");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty(), "nothing was started");
    // the PAPER auto-confirm: the proposal is refused up front, and nothing is queued
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "auto_confirm_paper": true }),
    ))))
    .unwrap();
    let err = buy(&mut core, &coins[1], 40.0).unwrap_err();
    assert!(err.starts_with("flattening: "), "{err}");
    assert_eq!(pending(&core), 1, "only the one that waited before");
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty());
    // the run is over: the same confirm goes through
    core.flatten = None;
    let done = confirm(&mut core, &id, true).unwrap();
    assert_eq!(done["status"], "executed");
}

/// `proposal/confirmed` is the yes, written before the outcome: the proposal was still waiting and
/// nothing was started, so its row says `pending` and carries no task; the outcome has its own row.
#[test]
fn the_confirmed_row_is_the_yes_and_the_outcome_has_its_own() {
    let dir = std::env::temp_dir().join(format!("kerf-proposals-rows-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, _rx, _ui, coins) = desk();
    core.cfg.path = dir.join("kerf.toml");
    let a = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    confirm(&mut core, &a, false).unwrap();
    // a confirm a guard refuses: the yes, then the failure
    core.one_click = false;
    let mut limit = params(&coins[2], 40.0, true, ProposalMethod::Limit);
    limit.limit_px = Some(50.0);
    let c = id_of(&propose(&mut core, limit).unwrap());
    assert!(confirm(&mut core, &c, false).is_err());
    let rows: Vec<Value> = std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let args_of = |event: &str, id: &str| -> Value {
        let row = rows
            .iter()
            .find(|r| {
                r["method"] == format!("proposal/{event}")
                    && r["args"].as_str().unwrap().contains(id)
            })
            .unwrap_or_else(|| panic!("no {event} row of {id}"));
        serde_json::from_str(row["args"].as_str().unwrap()).unwrap()
    };
    let confirmed = args_of("confirmed", &a);
    assert_eq!(
        confirmed["status"], "pending",
        "the yes came while it waited"
    );
    assert!(confirmed["task_id"].is_null(), "nothing started at the yes");
    let executed = args_of("executed", &a);
    assert_eq!(executed["status"], "executed");
    assert!(executed["task_id"].is_number());
    // the same for a confirm that a guard refused
    assert_eq!(args_of("confirmed", &c)["status"], "pending");
    assert_eq!(args_of("failed", &c)["status"], "failed");
    let _ = std::fs::remove_dir_all(&dir);
}

/// What waits is on disk (written when the queue changes, not on every tick), and a desk that was
/// killed leaves it behind: the next start finishes each leftover as cancelled, with its audit row,
/// never back into the queue and never sent.
#[test]
fn a_proposal_waiting_when_a_desk_was_killed_is_cancelled_at_the_next_start() {
    let dir = std::env::temp_dir().join(format!("kerf-proposals-kill-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let dead = ProcessId {
        pid: 424_242,
        started_ms: 1,
    };
    let (mut core, mut rx, _ui, coins) = desk();
    core.cfg.path = dir.join("kerf.toml");
    core.proposals = ProposalDesk::open_in(dir.clone(), dead);
    let a = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let b = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    let c = id_of(&buy(&mut core, &coins[2], 40.0).unwrap());
    let files = pending_files(&dir);
    assert_eq!(files.len(), 1, "one file for this core");
    assert_eq!(pending_ids_in(&files[0]), [a.clone(), b.clone(), c.clone()]);
    // only a change of the queue writes: ticks that change nothing cost no disk work
    let writes = core.proposals.pending_writes;
    assert_eq!(writes, 3, "one write per proposal that came in");
    for step in 0..20 {
        core.proposals_tick(now_ms() + step);
    }
    assert_eq!(core.proposals.pending_writes, writes);
    // a proposal that leaves is out of the file before anything is sent for it
    confirm(&mut core, &a, false).unwrap();
    assert_eq!(pending_ids_in(&files[0]), [b.clone(), c.clone()]);
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: b.clone() }))
        .unwrap();
    assert_eq!(pending_ids_in(&files[0]), std::slice::from_ref(&c));
    pump(&mut core, &mut rx);
    // the process is killed here: no `proposals_stop`, the file stays
    drop(core);
    assert_eq!(pending_files(&dir), files);

    let (mut next, mut rx, _ui, _coins) = desk();
    next.cfg.path = dir.join("kerf.toml");
    next.proposals = ProposalDesk::open(dir.clone());
    assert_eq!(next.proposals.orphans.len(), 1, "one was left waiting");
    next.proposals_recover(now_ms());
    assert_eq!(pending(&next), 0, "never back into the queue");
    let left = next
        .proposals
        .finished
        .iter()
        .find(|p| p.id == c)
        .expect("it is a finished proposal now");
    assert_eq!(left.status, ProposalStatus::Cancelled);
    assert_eq!(
        left.status_reason.as_deref(),
        Some("cancelled: the desk stopped before it was decided")
    );
    assert_eq!(left.decided_by, None);
    assert!(left.execution.is_none());
    // and it is never executed: there is no way to confirm it
    let err = confirm(&mut next, &c, true).unwrap_err();
    assert!(err.starts_with("not_pending: "), "{err}");
    pump(&mut next, &mut rx);
    assert!(next.chases.is_empty() && next.orders_view().is_empty());
    // its audit row says so
    let rows: Vec<Value> = std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let row = rows
        .iter()
        .find(|r| r["method"] == "proposal/cancelled" && r["args"].as_str().unwrap().contains(&c))
        .expect("a cancelled row");
    assert_eq!(
        row["error"],
        "cancelled: the desk stopped before it was decided"
    );
    // the file is gone once the log holds the proposal
    assert!(pending_files(&dir).is_empty());
    let reopened = ProposalDesk::open(dir.clone());
    assert!(reopened.orphans.is_empty());
    let kept = reopened.finished.iter().find(|p| p.id == c).unwrap();
    assert_eq!(kept.status, ProposalStatus::Cancelled);

    // a core of this very process is not a dead desk: its file is left alone
    let (mut live, _rx, _ui, coins) = desk();
    live.cfg.path = dir.join("kerf.toml");
    live.proposals = ProposalDesk::open(dir.clone());
    let waiting = id_of(&buy(&mut live, &coins[0], 40.0).unwrap());
    let (mut other, _rx2, _ui2, _coins) = desk();
    other.cfg.path = dir.join("kerf.toml");
    other.proposals = ProposalDesk::open(dir.clone());
    assert!(other.proposals.orphans.is_empty());
    other.proposals_recover(now_ms());
    assert_eq!(pending_files(&dir).len(), 1, "the live core's file stays");
    assert_eq!(status_of(&live, &waiting), ProposalStatus::Pending);
    // a graceful stop removes it
    live.proposals_stop(now_ms());
    assert!(pending_files(&dir).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Money and sizes come back from the files exactly as they went in: not one rounding step off.
#[test]
fn money_and_sizes_come_back_exactly_after_a_restart() {
    let dir = std::env::temp_dir().join(format!("kerf-proposals-exact-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, _rx, _ui, coins) = desk();
    core.proposals = ProposalDesk::open(dir.clone());
    // numbers as fills make them: sums of price times size, 16 to 17 significant digits
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
        json!({ "max_usd_per_hour": 1_000_000 }),
    ))))
    .unwrap();
    let mut made: Vec<(String, [f64; 6])> = Vec::new();
    for round in 0..60 {
        let coin = &coins[round % coins.len()];
        let usd = 20.0 + (next() % 7_000_000) as f64 / 99_991.0;
        let id = id_of(&buy(&mut core, coin, usd).unwrap());
        core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: id.clone() }))
            .unwrap();
        let p = core
            .proposals
            .finished
            .iter_mut()
            .find(|p| p.id == id)
            .unwrap();
        let px = 90.0 + (next() % 10_000_000) as f64 / 123_457.0;
        let sz = (next() % 1_000_000) as f64 / 3_333_331.0;
        p.fills.usd = px * sz + px / 7.0;
        p.fills.sz = sz;
        p.fills.avg_px = Some(px * 1.000_000_3);
        p.fills.fee_usd = px * sz * 0.000_15;
        p.fills.realized_usd = px / 3.0 - sz * 11.0;
        p.mid_at_proposal = Some(px / 1.000_000_7);
        made.push((
            p.id.clone(),
            [
                p.size_usd,
                p.fills.usd,
                p.fills.avg_px.unwrap(),
                p.fills.fee_usd,
                p.fills.realized_usd,
                p.mid_at_proposal.unwrap(),
            ],
        ));
    }
    core.proposals_stop(now_ms());
    let reopened = ProposalDesk::open(dir.clone());
    let mut off = Vec::new();
    for (id, wanted) in &made {
        let p = reopened.finished.iter().find(|p| &p.id == id).unwrap();
        let got = [
            p.size_usd,
            p.fills.usd,
            p.fills.avg_px.unwrap(),
            p.fills.fee_usd,
            p.fills.realized_usd,
            p.mid_at_proposal.unwrap(),
        ];
        for (name, (a, b)) in ["size_usd", "usd", "avg_px", "fee_usd", "realized", "mid"]
            .iter()
            .zip(wanted.iter().zip(got.iter()))
        {
            if a.to_bits() != b.to_bits() {
                off.push(format!("{id} {name}: {a:?} came back {b:?}"));
            }
        }
    }
    assert!(
        off.is_empty(),
        "{} numbers off, e.g. {:?}",
        off.len(),
        &off[..off.len().min(3)]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A proposal may ask a Smart Maker for an urgency: it is the task's when a person confirms, a
/// market order (`now`) cannot be proposed, and the other methods have none.
#[test]
fn a_proposal_carries_the_urgency_of_its_smart_maker() {
    use hl_engines::urgency::Urgency;
    let (mut core, mut rx, _ui, coins) = desk();
    let asked = ProposeParams {
        urgency: Some(Urgency::Normal),
        ..params(&coins[0], 50.0, true, ProposalMethod::SmartMaker)
    };
    let answer = propose(&mut core, asked).unwrap();
    assert_eq!(answer["urgency"], "normal", "{answer}");
    // (the screen audit of 1.3.0, U-8) it takes what is left at market after a minute: its fee and its
    // slippage are a taker's, on the card and in the answer the agent gets
    let taker = core.proposals.pending[0].estimate.clone();
    assert!(
        taker["basis"].as_str().unwrap().contains("taker order"),
        "{taker}"
    );
    assert_eq!(taker["slippage_bps"], taker["market_slippage_bps"]);
    let done = confirm(&mut core, &id_of(&answer), false).unwrap();
    pump(&mut core, &mut rx);
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    assert_eq!(core.chases[&task].urgency(), Urgency::Normal);
    // without one it is the passive order it always was
    let done = {
        let id = id_of(&buy(&mut core, &coins[1], 50.0).unwrap());
        let maker = core.proposal_estimate(
            &coins[0],
            true,
            50.0,
            ProposalMethod::SmartMaker,
            None,
            None,
        );
        assert_eq!(maker["slippage_bps"], 0.0);
        assert!(
            maker["fee_bps"].as_f64().unwrap() < taker["fee_bps"].as_f64().unwrap(),
            "{maker} against {taker}"
        );
        confirm(&mut core, &id, false).unwrap()
    };
    pump(&mut core, &mut rx);
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    assert_eq!(core.chases[&task].urgency(), Urgency::Passive);
    // what cannot be asked for
    let now = propose(
        &mut core,
        ProposeParams {
            urgency: Some(Urgency::Now),
            ..params(&coins[2], 50.0, true, ProposalMethod::SmartMaker)
        },
    )
    .unwrap_err();
    assert!(
        now.starts_with("bad_proposal: ") && now.contains("market order"),
        "{now}"
    );
    let limit = propose(
        &mut core,
        ProposeParams {
            urgency: Some(Urgency::Urgent),
            limit_px: Some(99.0),
            ..params(&coins[2], 50.0, true, ProposalMethod::Limit)
        },
    )
    .unwrap_err();
    assert!(
        limit.starts_with("bad_proposal: ") && limit.contains("urgency"),
        "{limit}"
    );
}

/// One firewall for bots and AI agents: with a bot named for them, a proposal meets that bot's limits before it is
/// queued, and a refusal names the rule; without one, only the proposals' own limits.
#[test]
fn a_proposal_meets_the_firewall_of_the_bot_named_for_agents_before_the_queue() {
    let (mut core, _rx, _ui, coins) = desk();
    let limits = crate::bot_wall::Limits {
        max_position_usd: 50.0,
        max_day_loss_usd: 100.0,
        ..Default::default()
    };
    let agent = crate::bots::BotGrant {
        id: 7,
        name: "agents".into(),
        mode: crate::bots::BotMode::Paper,
        coins: vec![coins[0].clone(), coins[1].clone()],
        max_order_usd: 80.0,
        max_leverage: 0,
        limits,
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
    };
    core.bots.watch.roster.lock().unwrap().push(agent);
    // the firewall values a position at the mark: the books of the test stand at it
    for (step, coin) in coins.iter().take(3).enumerate() {
        let mark = core.bot_mark(coin);
        core.on_ws(WsEvent::Book(synthetic_book(coin, mark, 20 + step as u64)));
    }
    // before a bot is named, the proposals' own limits only
    assert!(buy(&mut core, &coins[0], 60.0).is_ok());
    let set = |core: &mut Core, v: Value| {
        core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
            json!({ "agent_bot": v }),
        ))))
    };
    assert!(set(&mut core, json!(7)).is_ok());
    // its largest order
    let err = buy(&mut core, &coins[1], 90.0).unwrap_err();
    assert!(
        err.starts_with("agent_limits: ") && err.contains("max_order"),
        "{err}"
    );
    // its position limit, by the rule's name, before the queue
    let waiting = pending(&core);
    let err = buy(&mut core, &coins[1], 70.0).unwrap_err();
    assert!(
        err.starts_with("agent_limits: ") && err.contains("max_position"),
        "{err}"
    );
    assert_eq!(pending(&core), waiting, "nothing was queued");
    // a market its token does not name
    let err = buy(&mut core, &coins[2], 20.0).unwrap_err();
    assert!(
        err.starts_with("agent_limits: ") && err.contains("markets"),
        "{err}"
    );
    // inside them: queued as before
    assert!(buy(&mut core, &coins[1], 40.0).is_ok());
    // a bot that is gone refuses everything until another (or none) is named
    assert!(set(&mut core, json!(99)).is_ok());
    let err = buy(&mut core, &coins[2], 20.0).unwrap_err();
    assert!(
        err.starts_with("agent_limits: ") && err.contains("gone"),
        "{err}"
    );
    assert!(set(&mut core, Value::Null).is_ok());
    assert!(buy(&mut core, &coins[2], 20.0).is_ok());
    // the setting is a bot's id, or null
    assert!(set(&mut core, json!("seven")).is_err());
}

/// (The screen audit of 1.3.0, U-6) A run of FLATTEN ALL looks at the account again until its last
/// sweep, some five seconds after the press, and closes what it finds: a position opened in between
/// was closed again at market. An order that opens is refused with the seconds that are left; an
/// order that closes goes, reduce-only, and so does a cancel.
#[test]
fn nothing_new_is_opened_until_the_last_sweep_of_flatten_all() {
    use super::market_orders::MarketOrderParams;
    let (mut core, mut rx, _ui, coins) = desk();
    let market = |core: &mut Core, coin: &str, is_buy: bool, size: f64| {
        core.on_api(ApiRequest::MarketOrder(MarketOrderParams {
            coin: coin.to_string(),
            is_buy,
            usd: None,
            size: Some(size),
            slippage_bps: None,
            reduce_only: false,
        }))
    };
    market(&mut core, &coins[0], true, 1.0).unwrap();
    pump(&mut core, &mut rx);
    assert!(core.position_of(&coins[0]) > Decimal::ZERO);
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    let shown = core.flatten_view(now_ms())["running"]["left_ms"]
        .as_u64()
        .unwrap();
    assert!((4_000..=5_000).contains(&shown), "{shown}");
    // what opens: at market, a Smart Maker, a click in the book
    core.one_click = true;
    let refusals = [
        market(&mut core, &coins[1], true, 1.0).unwrap_err(),
        core.on_api(ApiRequest::ChaseStart(
            serde_json::from_value(json!({ "coin": coins[1], "is_buy": true, "usd": 50.0 }))
                .unwrap(),
        ))
        .unwrap_err(),
        core.on_api(ApiRequest::OneClickOrder {
            coin: coins[1].clone(),
            is_buy: true,
            px: 99.0,
            usd: 50.0,
            reduce_only: false,
        })
        .unwrap_err(),
        // on the market that is being closed too, the same way
        market(&mut core, &coins[0], true, 1.0).unwrap_err(),
    ];
    for refused in refusals {
        assert!(
            refused.starts_with("FLATTEN ALL is still sweeping, 5 s: nothing new is opened"),
            "{refused}"
        );
    }
    // what closes goes, and cannot turn the position over beside the sweep's own close
    let close = market(&mut core, &coins[0], false, 1.0).unwrap();
    assert_eq!(close["reduce_only"], true, "{close}");
    core.on_api(ApiRequest::CancelAll).unwrap();
    // the run is over: the same order is taken
    core.flatten = None;
    market(&mut core, &coins[1], true, 1.0).unwrap();
}

/// A `chase_exit` is not held to the dollar limits because it is capped to the position, and the
/// cap is counted from the price of the market. Without a price the card kept the size the agent
/// named: a person read "SELL $1,000,000" on a position of two coins, and the confirm closed
/// whatever part of the position that sum was of at the price of that moment.
#[test]
fn a_chase_exit_proposed_while_the_desk_has_no_price_does_not_keep_the_size_the_agent_named() {
    let (mut core, mut rx, _ui, coins) = desk();
    for coin in &coins[..2] {
        core.send_ioc(Owner::Manual, coin, true, Decimal::from(2), false)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(core.paper.position(coin), Decimal::from(2));
    }
    let size_on_the_card = |core: &Core, coin: &str| {
        core.proposals_view(now_ms())["pending"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["coin"] == coin)
            .map(|p| p["size_usd"].as_f64().unwrap())
    };
    // control: with a price the card says what is held, two coins near 100
    let named = 1_000_000.0;
    propose(
        &mut core,
        params(&coins[0], named, false, ProposalMethod::ChaseExit),
    )
    .unwrap();
    let with_a_price = size_on_the_card(&core, &coins[0]).unwrap();
    assert!(
        (190.0..=210.0).contains(&with_a_price),
        "with a price the card is capped to the position: {with_a_price}"
    );
    // the second market has no price of any kind: no book, no mid, no mark
    let coin = &coins[1];
    core.books.remove(coin);
    core.mids.remove(coin);
    core.universe.get_mut(coin).unwrap().ctx = None;
    assert!(core.mid_of(coin).is_none());
    let answer = propose(
        &mut core,
        params(coin, named, false, ProposalMethod::ChaseExit),
    );
    let card = size_on_the_card(&core, coin);
    println!("PPV_REACHED without a price: the answer {answer:?}, the card says {card:?}");
    assert!(
        card.is_none_or(|usd| usd <= 210.0),
        "the position is 2 coins and the card a person reads says ${card:?}"
    );
    let why = answer.unwrap_err();
    assert!(why.starts_with("no_price: "), "{why}");
    assert_eq!(
        pending(&core),
        1,
        "only the proposal of the first market waits"
    );
}

fn set(core: &mut Core, patch: Value) {
    core.on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(patch))))
        .unwrap();
}

/// A card may wait for minutes, and what the person lowered or narrowed meanwhile counts when it is confirmed: the
/// limit per proposal, the hourly one and the firewall of the bot named for agents. A card that no longer fits stays,
/// so that the person can decide it.
#[test]
fn a_confirm_meets_the_limits_of_now_and_not_those_of_the_proposal() {
    let (mut core, mut rx, _ui, coins) = desk();
    let mark = core.bot_mark(&coins[0]);
    core.on_ws(WsEvent::Book(synthetic_book(&coins[0], mark, 20)));
    set(&mut core, json!({ "double_confirm_usd": 100 }));
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let other = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    let refused = |core: &mut Core, code: &str, word: &str| {
        let err = confirm(core, &id, true).map(|done| done["status"].clone());
        let err = err.expect_err(code);
        assert!(err.starts_with(code) && err.contains(word), "{err}");
        assert_eq!(status_of(core, &id), ProposalStatus::Pending, "{code}");
        assert!(core.chases.is_empty(), "{code}: nothing was sent");
    };
    // the limit per proposal
    set(&mut core, json!({ "max_usd_per_proposal": 30 }));
    refused(&mut core, "limit_per_proposal: ", "$30");
    // the hourly one, which counts each card once
    set(
        &mut core,
        json!({ "max_usd_per_proposal": 60, "max_usd_per_hour": 60 }),
    );
    refused(&mut core, "limit_per_hour: ", "$60");
    set(&mut core, json!({ "max_usd_per_hour": 80 }));
    // the firewall of a bot named since: its largest order, its markets, its position
    let agent = |max_order_usd: f64, coin: &str, max_position_usd: f64| crate::bots::BotGrant {
        id: 7,
        name: "agents".into(),
        mode: crate::bots::BotMode::Paper,
        coins: vec![coin.to_string()],
        max_order_usd,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd,
            max_day_loss_usd: 100.0,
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
    };
    set(&mut core, json!({ "agent_bot": 7 }));
    refused(&mut core, "agent_limits: ", "gone");
    for (grant, word) in [
        (agent(20.0, &coins[0], 50.0), "max_order"),
        (agent(80.0, &coins[1], 50.0), "markets"),
        (agent(80.0, &coins[0], 30.0), "max_position"),
    ] {
        *core.bots.watch.roster.lock().unwrap() = vec![grant];
        refused(&mut core, "agent_limits: ", word);
    }
    // inside them it goes, once
    *core.bots.watch.roster.lock().unwrap() = vec![agent(80.0, &coins[0], 50.0)];
    let done = confirm(&mut core, &id, true).unwrap();
    assert_eq!(done["status"], "executed");
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1);
    // the other one has the place of a rejected card in the hour, not that of a sent one
    set(
        &mut core,
        json!({ "max_usd_per_hour": 60, "agent_bot": null }),
    );
    let err = confirm(&mut core, &other, true).expect_err("$80 in the hour");
    assert!(err.starts_with("limit_per_hour: "), "{err}");
}

/// A close is held to none of the dollar limits when it is proposed, and to none when it is confirmed.
#[test]
fn the_confirm_of_a_close_is_not_held_to_the_dollar_limits() {
    let (mut core, mut rx, _ui, coins) = desk();
    let long = super::market_orders::MarketOrderParams {
        coin: coins[0].clone(),
        is_buy: true,
        usd: None,
        size: Some(2.0),
        slippage_bps: None,
        reduce_only: false,
    };
    core.on_api(ApiRequest::MarketOrder(long)).unwrap();
    pump(&mut core, &mut rx);
    let exit = propose(
        &mut core,
        params(&coins[0], 40.0, false, ProposalMethod::ChaseExit),
    )
    .unwrap();
    set(
        &mut core,
        json!({ "max_usd_per_proposal": 20, "max_usd_per_hour": 20, "agent_bot": 99, "double_confirm_usd": 1000 }),
    );
    let done = confirm(&mut core, &id_of(&exit), false).unwrap();
    assert_eq!(done["status"], "executed");
}

/// The size that needs two presses is the one the person has set now: lowered, it holds for the cards that wait, and
/// the page is told; raised, they need one press again.
#[test]
fn the_second_confirmation_is_asked_by_the_setting_of_now() {
    let (mut core, _rx, _ui, coins) = desk();
    set(&mut core, json!({ "double_confirm_usd": 100 }));
    let id = id_of(&buy(&mut core, &coins[0], 40.0).unwrap());
    let other = id_of(&buy(&mut core, &coins[1], 40.0).unwrap());
    let asks = |core: &Core| {
        let view = core.proposals_view(now_ms());
        view["pending"][0]["needs_double_confirm"].clone()
    };
    assert_eq!(asks(&core), false);
    set(&mut core, json!({ "double_confirm_usd": 20 }));
    let err = confirm(&mut core, &id, false).expect_err("one press for $40 above $20");
    assert!(err.starts_with("double_confirm_required: "), "{err}");
    assert_eq!(asks(&core), true, "the card says so");
    assert_eq!(confirm(&mut core, &id, true).unwrap()["status"], "executed");
    set(&mut core, json!({ "double_confirm_usd": 100 }));
    assert_eq!(asks(&core), false);
    assert_eq!(
        confirm(&mut core, &other, false).unwrap()["status"],
        "executed"
    );
}

/// An agent that gives no name is "unknown" on the card, and finds its proposals under that name.
#[test]
fn an_agent_without_a_name_reads_its_own_proposals() {
    let (mut core, _rx, _ui, coins) = desk();
    for name in ["", " \u{200B}\n"] {
        let mut p = params(&coins[0], 40.0, true, ProposalMethod::SmartMaker);
        p.origin = origin(name);
        let id = id_of(&propose(&mut core, p).unwrap());
        let seen = core
            .on_api(ApiRequest::McpProposal(McpProposalOp::Mine {
                origin: origin(name),
                id: Some(id.clone()),
                limit: 10,
            }))
            .unwrap();
        assert_eq!(seen["proposals"][0]["id"], id.as_str(), "{name:?}: {seen}");
        core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id }))
            .unwrap();
    }
}

#[path = "core_proposals_review_tests.rs"]
mod review;
