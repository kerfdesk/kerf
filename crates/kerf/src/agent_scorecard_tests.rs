// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Agent Scorecard: the maths on a hand-made history (signs, null against zero, PAPER against
//! LIVE, what is attributed, an open position kept apart, the shadow horizons), then the same
//! numbers reached through a PAPER core with no network behind it: a fill and its markouts land on
//! the proposal, a rejected proposal is looked at again after 30 s and 5 min on the queue's test
//! clock (never slept on), a market that went stale leaves a null, an agent reads only its own row.

use super::*;

const AGENT: &str = "scorecard-agent";
const NOW: u64 = 2_000_000;

fn near(value: Option<f64>, wanted: f64) -> bool {
    value.is_some_and(|v| (v - wanted).abs() < 1e-6)
}

fn proposal(id: &str, client: &str, status: ProposalStatus) -> Proposal {
    Proposal {
        id: id.to_string(),
        source: ProposalSource::Mcp,
        client: client.to_string(),
        coin: "BTC".into(),
        name: "BTC".into(),
        side: "buy".into(),
        size_usd: 100.0,
        method: ProposalMethod::SmartMaker,
        limit_px: None,
        stop_px: None,
        urgency: None,
        reason: String::new(),
        ttl_s: 45,
        created_ms: 1_000_000,
        expires_ms: 1_045_000,
        needs_double_confirm: false,
        status,
        status_reason: None,
        decided_ms: Some(1_010_000),
        decided_by: match status {
            ProposalStatus::Executed | ProposalStatus::Failed | ProposalStatus::Rejected => {
                Some(DecidedBy::Desk)
            }
            _ => None,
        },
        mid_at_proposal: Some(100.0),
        mid_at_decision: Some(100.0),
        time_to_decision_ms: Some(10_000),
        estimate: Value::Null,
        mode: "paper".into(),
        network: "mainnet".into(),
        execution: None,
        fills: FillTotals::default(),
        shadow: None,
    }
}

fn store() -> StoreInfo {
    StoreInfo {
        kept: 0,
        limit: 300,
        full: false,
        oldest_ms: None,
    }
}

/// The card of `list` for `mode`, with the positions and prices the closures give.
fn card(
    list: &[Proposal],
    refusals: &[Refusal],
    mode: &str,
    window: Window,
    position: &dyn Fn(&str) -> Option<f64>,
    mid: &dyn Fn(&str) -> Option<f64>,
    current: bool,
) -> Scorecard {
    let all: Vec<&Proposal> = list.iter().collect();
    let refused: Vec<&Refusal> = refusals.iter().collect();
    build(
        &all,
        &refused,
        store(),
        window,
        &Facts {
            now: NOW,
            session_start_ms: 900_000,
            mode,
            network: "mainnet",
            marks_possible: current,
            position,
            mid,
        },
    )
}

fn plain(list: &[Proposal], mode: &str) -> Scorecard {
    card(
        list,
        &[],
        mode,
        Window::All,
        &|_| None,
        &|_| None,
        mode == "paper",
    )
}

fn row<'a>(card: &'a Scorecard, label: &str) -> &'a AgentCard {
    card.rows
        .iter()
        .find(|r| r.label == label)
        .unwrap_or_else(|| {
            panic!(
                "no row {label}: {:?}",
                card.rows.iter().map(|r| &r.label).collect::<Vec<_>>()
            )
        })
}

/// An executed proposal with the fills `fills` says it had.
fn executed(id: &str, fills: FillTotals) -> Proposal {
    let mut p = proposal(id, "a", ProposalStatus::Executed);
    p.fills = fills;
    p
}

/// 1.0 BTC bought in two fills at 99.8 (0.6) and 99.9 (0.4): the entry of a $100 proposal made at a
/// mid of 100, fees 0.02 of which 0.006 KERF's, markouts +5 s on both, +30 s on the first.
fn bought_one() -> FillTotals {
    FillTotals {
        count: 2,
        maker_count: 2,
        sz: 1.0,
        usd: 99.84,
        avg_px: Some(99.84),
        fee_usd: 0.02,
        builder_fee_usd: 0.006,
        in_sz: 1.0,
        in_usd: 99.84,
        // (99.8 - 100) * 0.6 + (99.9 - 100) * 0.4: bought under the mid, a gain: a negative cost
        slip_mid_usd: -0.16,
        slip_mid_notional: 99.84,
        m5: MarkSum {
            n: 2,
            usd: 0.08,
            notional: 99.84,
        },
        m30: MarkSum {
            n: 1,
            usd: -0.02,
            notional: 59.88,
        },
        ..FillTotals::default()
    }
}

#[test]
fn counts_and_the_time_decisions_took_by_hand() {
    let mut list = Vec::new();
    // confirmed by the desk after 2, 4, 9 and 12 s (the last one refused by a guard), once by the
    // PAPER auto-confirm, three rejections, an expiry, a cancel and one still waiting
    for (n, ms) in [2_000u64, 4_000, 9_000].into_iter().enumerate() {
        let mut p = proposal(&format!("e{n}"), "a", ProposalStatus::Executed);
        p.time_to_decision_ms = Some(ms);
        list.push(p);
    }
    let mut failed = proposal("f", "a", ProposalStatus::Failed);
    failed.time_to_decision_ms = Some(12_000);
    list.push(failed);
    let mut auto = proposal("auto", "a", ProposalStatus::Executed);
    auto.decided_by = Some(DecidedBy::AutoPaper);
    auto.time_to_decision_ms = Some(0);
    list.push(auto);
    for (n, ms) in [1_000u64, 2_000, 6_000].into_iter().enumerate() {
        let mut p = proposal(&format!("r{n}"), "a", ProposalStatus::Rejected);
        p.time_to_decision_ms = Some(ms);
        list.push(p);
    }
    list.push(proposal("x", "a", ProposalStatus::Expired));
    list.push(proposal("c", "a", ProposalStatus::Cancelled));
    list.push(proposal("w", "a", ProposalStatus::Pending));
    let sc = plain(&list, "paper");
    let a = row(&sc, "mcp:a");
    let c = &a.counts;
    assert_eq!(c.proposed, 11);
    assert_eq!((c.pending, c.executed, c.failed), (1, 4, 1));
    // a confirm a guard then refused is still the person's confirm
    assert_eq!((c.confirmed_desk, c.confirmed_auto), (4, 1));
    assert_eq!((c.rejected, c.expired, c.cancelled), (3, 1, 1));
    // confirm times 0, 2, 4, 9, 12 s: median 4 s, p90 by nearest rank is the 5th, 12 s
    assert_eq!(a.confirm_ms.n, 5);
    assert_eq!(a.confirm_ms.median_ms, Some(4_000));
    assert_eq!(a.confirm_ms.p90_ms, Some(12_000));
    // rejections 1, 2, 6 s
    assert_eq!(a.reject_ms.median_ms, Some(2_000));
    assert_eq!(a.reject_ms.p90_ms, Some(6_000));
    // an even number of decisions: the middle two are averaged
    let two = Spread::of(vec![9_000, 1_000]);
    assert_eq!((two.median_ms, two.p90_ms), (Some(5_000), Some(9_000)));
    // none at all is not a zero
    let none = Spread::of(Vec::new());
    assert_eq!((none.n, none.median_ms, none.p90_ms), (0, None, None));
    assert_eq!(a.first_ms, Some(1_000_000));
}

#[test]
fn paper_and_live_are_never_added_together() {
    let mut live = proposal("l1", "a", ProposalStatus::Executed);
    live.mode = "live".into();
    live.fills = bought_one();
    let mut testnet = proposal("t1", "a", ProposalStatus::Executed);
    testnet.network = "testnet".into();
    let mut live_only = proposal("l2", "only-live", ProposalStatus::Rejected);
    live_only.mode = "live".into();
    let list = vec![
        executed("p1", bought_one()),
        proposal("p2", "a", ProposalStatus::Rejected),
        live,
        testnet,
        live_only,
    ];
    let paper = plain(&list, "paper");
    assert_eq!(paper.mode, "paper");
    assert_eq!(row(&paper, "mcp:a").counts.proposed, 2);
    assert!(
        paper.rows.iter().all(|r| r.label != "mcp:only-live"),
        "the live-only agent is not on the PAPER card"
    );
    // the LIVE card carries the one LIVE proposal of "a" (the testnet one is another network)
    let live = plain(&list, "live");
    assert_eq!(row(&live, "mcp:a").counts.proposed, 1);
    assert_eq!(row(&live, "mcp:only-live").counts.proposed, 1);
    // the numbers do not leak across: the PAPER card's fills are the PAPER proposal's alone
    assert!(near(Some(row(&paper, "mcp:a").executed.volume_usd), 99.84));
    // a proposal the limits refused is the mode's and network's too
    let refusal = |mode: &str, network: &str| Refusal {
        id: "rf-1".into(),
        t_ms: 1_500_000,
        source: ProposalSource::Mcp,
        client: "a".into(),
        code: "limit_per_hour".into(),
        mode: mode.into(),
        network: network.into(),
    };
    let refusals = [
        refusal("paper", "mainnet"),
        refusal("live", "mainnet"),
        refusal("paper", "testnet"),
    ];
    let sc = card(
        &list,
        &refusals,
        "paper",
        Window::All,
        &|_| None,
        &|_| None,
        true,
    );
    assert_eq!(row(&sc, "mcp:a").counts.refused_limits, 1);
}

#[test]
fn an_executed_proposal_has_the_numbers_of_its_fills() {
    let list = vec![executed("e1", bought_one())];
    let sc = plain(&list, "paper");
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!((x.proposals, x.with_fills), (1, 1));
    assert!(near(Some(x.volume_usd), 99.84));
    assert!(
        near(x.fill_ratio, 0.9984),
        "filled over proposed: {:?}",
        x.fill_ratio
    );
    // fees are a COST: positive is paid
    assert!(near(Some(x.fees_usd), 0.02) && near(Some(x.builder_fee_usd), 0.006));
    // nothing was closed: realized is zero, a known zero, and the P&L after fees is the fees
    assert!(near(x.realized_usd, 0.0));
    assert!(near(x.pnl_usd, -0.02), "{:?}", x.pnl_usd);
    // markouts are positive when the price moved the fill's way, weighted by notional
    assert_eq!(x.markout_5s.n, 2);
    assert!(near(x.markout_5s.usd, 0.08));
    assert!(near(x.markout_5s.bps, 0.08 / 99.84 * 10_000.0));
    assert_eq!(x.markout_30s.n, 1);
    assert!(
        near(x.markout_30s.bps, -0.02 / 59.88 * 10_000.0),
        "adverse is negative"
    );
    // slippage against the mid at the proposal is a cost: buying under the mid is negative
    assert!(near(x.slippage_vs_mid.usd, -0.16));
    assert!(near(x.slippage_vs_mid.bps, -0.16 / 99.84 * 10_000.0));
    // no limit price was named: that measure does not exist
    assert_eq!(x.slippage_vs_limit.usd, None);
    assert_eq!(x.slippage_vs_limit.bps, None);
}

#[test]
fn what_cannot_be_known_is_null_with_its_reason_and_never_a_zero() {
    // executed, nothing filled yet
    let sc = plain(&[executed("e", FillTotals::default())], "paper");
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.with_fills, 0);
    assert_eq!(x.pnl_usd, None);
    assert_eq!(x.realized_usd, None);
    assert!(x.pnl_why.as_deref().unwrap().contains("filled"));
    assert_eq!(x.net_usd, None);
    assert_eq!(x.markout_5s.usd, None);
    assert_eq!(x.markout_5s.bps, None);
    assert_eq!(x.slippage_vs_mid.bps, None);
    // nothing filled is a ratio of zero (known), volume and fees are zero (known)
    assert_eq!(x.fill_ratio, Some(0.0));
    assert_eq!((x.volume_usd, x.fees_usd), (0.0, 0.0));
    // a closing fill the exchange gave no realized P&L for: the result is not guessed
    let mut f = bought_one();
    f.realized_missing = 1;
    let sc = plain(&[executed("e", f)], "paper");
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.pnl_usd, None);
    assert!(x.pnl_why.as_deref().unwrap().contains("did not report"));
    // fills with no markout yet: null markouts, but the rest is there
    let mut f = bought_one();
    f.m5 = MarkSum::default();
    f.m30 = MarkSum::default();
    let sc = plain(&[executed("e", f)], "paper");
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!((x.markout_5s.n, x.markout_5s.bps), (0, None));
    assert!(x.pnl_usd.is_some());
    // an agent with nothing executed has no fill ratio
    let sc = plain(&[proposal("r", "a", ProposalStatus::Rejected)], "paper");
    assert_eq!(row(&sc, "mcp:a").executed.fill_ratio, None);
    assert_eq!(row(&sc, "mcp:a").executed.pnl_usd, None);
}

#[test]
fn a_limit_proposal_is_measured_against_its_price_as_well() {
    let mut p = executed("l", bought_one());
    p.method = ProposalMethod::Limit;
    p.limit_px = Some(99.9);
    // filled at 99.8 and 99.9 against a limit of 99.9: price improvement, never worse
    p.fills.slip_limit_usd = (99.8 - 99.9) * 0.6 + (99.9 - 99.9) * 0.4;
    p.fills.slip_limit_notional = 99.84;
    let sc = plain(&[p], "paper");
    let x = &row(&sc, "mcp:a").executed;
    assert!(
        near(x.slippage_vs_limit.usd, -0.06),
        "{:?}",
        x.slippage_vs_limit.usd
    );
    assert!(x.slippage_vs_limit.bps.unwrap() < 0.0);
    // the mid at the proposal is still there too
    assert!(x.slippage_vs_mid.bps.is_some());
}

#[test]
fn a_position_still_open_is_marked_apart_and_labelled() {
    let list = vec![executed("e1", bought_one())];
    let held = |_: &str| Some(1.0);
    let up = |_: &str| Some(100.5);
    let sc = card(&list, &[], "paper", Window::All, &held, &up, true);
    let x = &row(&sc, "mcp:a").executed;
    // realized after fees stays what it is; the open part is marked: 1.0 * (100.5 - 99.84)
    assert!(near(x.pnl_usd, -0.02));
    assert_eq!(x.open.proposals, 1);
    assert!(near(x.open.mark_usd, 0.66), "{:?}", x.open.mark_usd);
    assert!(near(Some(x.open.usd_at_entry), 99.84));
    assert!(near(x.net_usd, 0.64));
    assert_eq!(x.open.why, None);
    // the market has no price now: the mark is null, and so is the total, with the reason
    let sc = card(&list, &[], "paper", Window::All, &held, &|_| None, true);
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.open.mark_usd, None);
    assert_eq!(x.net_usd, None);
    assert!(x.open.why.as_deref().unwrap().contains("no current price"));
    assert!(
        near(x.pnl_usd, -0.02),
        "what is realized does not depend on a price"
    );
    // a card of the other mode cannot price its positions at all
    let sc = card(&list, &[], "paper", Window::All, &held, &up, false);
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.open.mark_usd, None);
    assert!(x
        .open
        .why
        .as_deref()
        .unwrap()
        .contains("not running in paper"));
    // a short is marked the other way: sold at 99.84, the price went up
    let mut short = executed("s", bought_one());
    short.side = "sell".into();
    let sc = card(
        &[short],
        &[],
        "paper",
        Window::All,
        &|_| Some(-1.0),
        &up,
        true,
    );
    assert!(near(row(&sc, "mcp:a").executed.open.mark_usd, -0.66));
}

#[test]
fn what_left_the_position_by_another_order_is_not_guessed_at() {
    let list = vec![executed("e1", bought_one())];
    let up = |_: &str| Some(100.5);
    // 0.7 of the 1.0 is still held: that part is open, 0.3 left by an order that was not the proposal's
    let sc = card(&list, &[], "paper", Window::All, &|_| Some(0.7), &up, true);
    let x = &row(&sc, "mcp:a").executed;
    assert!(near(x.open.mark_usd, 0.7 * (100.5 - 99.84)));
    assert!(near(Some(x.open.usd_at_entry), 0.7 * 99.84));
    assert!(near(Some(x.open.closed_elsewhere_usd), 0.3 * 99.84));
    // the position is flat: nothing is open, and no price is invented for what was closed
    let sc = card(&list, &[], "paper", Window::All, &|_| Some(0.0), &up, true);
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.open.proposals, 0);
    assert!(near(Some(x.open.closed_elsewhere_usd), 99.84));
    assert!(near(x.net_usd, -0.02), "only what is known: the fees");
    // two proposals opened the same market: the position is shared, the older first
    let mut a = executed("old", bought_one());
    a.fills.in_sz = 0.5;
    a.fills.in_usd = 49.92;
    a.decided_ms = Some(1_010_000);
    let mut b = executed("new", bought_one());
    b.fills.in_sz = 0.5;
    b.fills.in_usd = 49.92;
    b.decided_ms = Some(1_020_000);
    let sc = card(
        &[b, a],
        &[],
        "paper",
        Window::All,
        &|_| Some(0.8),
        &up,
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    // 0.5 + 0.3 held, 0.2 gone: a position is never counted twice
    assert!(near(Some(x.open.usd_at_entry), 0.8 * 99.84));
    assert!(near(Some(x.open.closed_elsewhere_usd), 0.2 * 99.84));
    // a market whose position is not a number the desk has (spot) is not capped
    let sc = card(&list, &[], "paper", Window::All, &|_| None, &up, true);
    assert!(near(
        Some(row(&sc, "mcp:a").executed.open.usd_at_entry),
        99.84
    ));
}

/// A close made by a CHASE EXIT proposal of the same agent is that agent's own: it is counted as
/// such, not as "closed elsewhere", and the agent's P&L is the sum it always was. Another agent's
/// exit, a click, a rule are still elsewhere.
#[test]
fn a_close_by_the_same_agents_own_chase_exit_is_not_closed_elsewhere() {
    let entry = executed("e1", bought_one());
    let exit = |id: &str, client: &str, sz: f64| {
        let mut p = proposal(id, client, ProposalStatus::Executed);
        p.method = ProposalMethod::ChaseExit;
        p.side = "sell".into();
        p.fills = FillTotals {
            count: 1,
            maker_count: 1,
            sz,
            usd: sz * 101.0,
            avg_px: Some(101.0),
            in_sz: sz,
            in_usd: sz * 101.0,
            realized_usd: sz * (101.0 - 99.84),
            ..FillTotals::default()
        };
        p
    };
    let up = |_: &str| Some(100.5);
    // 0.6 closed by the agent's own exit, 0.1 by something else, 0.3 still held
    let sc = card(
        &[entry.clone(), exit("x1", "a", 0.6)],
        &[],
        "paper",
        Window::All,
        &|_| Some(0.3),
        &up,
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert!(near(Some(x.open.closed_by_own_exit_usd), 0.6 * 99.84));
    assert!(near(Some(x.open.closed_elsewhere_usd), 0.1 * 99.84));
    assert!(near(Some(x.open.usd_at_entry), 0.3 * 99.84));
    // the P&L is the sum of what the agent's proposals realized, less their fees: the exit's
    // realized P&L plus the entry's, as before
    assert!(
        near(x.pnl_usd, 0.6 * (101.0 - 99.84) - 0.02),
        "{:?}",
        x.pnl_usd
    );
    // nothing else of the position is claimed: the whole position gone, the rest is elsewhere
    let sc = card(
        &[entry.clone(), exit("x1", "a", 0.6)],
        &[],
        "paper",
        Window::All,
        &|_| Some(0.0),
        &up,
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.open.proposals, 0);
    assert!(near(Some(x.open.closed_by_own_exit_usd), 0.6 * 99.84));
    assert!(near(Some(x.open.closed_elsewhere_usd), 0.4 * 99.84));
    // another agent's exit on the same market is not this agent's own close
    let sc = card(
        &[entry.clone(), exit("x2", "b", 0.6)],
        &[],
        "paper",
        Window::All,
        &|_| Some(0.4),
        &up,
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert!(near(Some(x.open.closed_by_own_exit_usd), 0.0));
    assert!(near(Some(x.open.closed_elsewhere_usd), 0.6 * 99.84));
    // an exit that bought (it closed a short) does not touch a long
    let mut backwards = exit("x3", "a", 0.6);
    backwards.side = "buy".into();
    let sc = card(
        &[entry.clone(), backwards],
        &[],
        "paper",
        Window::All,
        &|_| Some(1.0),
        &up,
        true,
    );
    assert!(near(
        Some(row(&sc, "mcp:a").executed.open.closed_by_own_exit_usd),
        0.0
    ));
    // a desk that cannot price its positions still knows what its own exit closed
    let sc = card(
        &[entry, exit("x1", "a", 0.6)],
        &[],
        "paper",
        Window::All,
        &|_| None,
        &|_| None,
        false,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert!(near(Some(x.open.usd_at_entry), 0.4 * 99.84));
    assert!(near(Some(x.open.closed_by_own_exit_usd), 0.6 * 99.84));
}

#[test]
fn the_proposals_own_stop_is_a_close_that_is_attributed() {
    // 1.0 bought at 99.84; its exchange stop sold 0.4 at 98.0, realizing 0.4 * (98.0 - 99.84)
    let mut f = bought_one();
    f.count = 3;
    f.sz = 1.4;
    f.usd = 99.84 + 39.2;
    f.out_sz = 0.4;
    f.out_usd = 39.2;
    f.fee_usd = 0.03;
    f.realized_usd = 0.4 * (98.0 - 99.84);
    let list = vec![executed("e1", f)];
    let sc = card(
        &list,
        &[],
        "paper",
        Window::All,
        &|_| Some(0.6),
        &|_| Some(100.0),
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert!(near(x.realized_usd, -0.736));
    // realized after fees: -0.736 - 0.03
    assert!(near(x.pnl_usd, -0.766), "{:?}", x.pnl_usd);
    // the 0.6 that the stop did not take is open
    assert_eq!(x.open.proposals, 1);
    assert!(near(x.open.mark_usd, 0.6 * (100.0 - 99.84)));
    assert!(near(x.net_usd, -0.766 + 0.6 * 0.16));
    assert!(
        near(Some(x.volume_usd), 99.84 + 39.2),
        "entry and stop both count"
    );
    // a CHASE EXIT is a close by itself: nothing of it is open, its realized P&L is the result
    let mut exit = executed("x1", FillTotals::default());
    exit.method = ProposalMethod::ChaseExit;
    exit.side = "sell".into();
    exit.fills = FillTotals {
        count: 1,
        sz: 1.0,
        usd: 101.0,
        in_sz: 1.0,
        in_usd: 101.0,
        fee_usd: 0.04,
        realized_usd: 1.5,
        ..FillTotals::default()
    };
    let sc = card(
        &[exit],
        &[],
        "paper",
        Window::All,
        &|_| Some(0.0),
        &|_| Some(100.0),
        true,
    );
    let x = &row(&sc, "mcp:a").executed;
    assert_eq!(x.open.proposals, 0);
    assert!(near(x.pnl_usd, 1.46));
}

/// A rejected proposal whose shadow was measured at `px30` and `px5m` (none: no price then).
fn rejected(id: &str, buy: bool, px30: Option<f64>, px5m: Option<f64>, done: bool) -> Proposal {
    let mut p = proposal(id, "a", ProposalStatus::Rejected);
    p.side = if buy { "buy" } else { "sell" }.into();
    p.shadow = Some(Shadow {
        base_mid: Some(100.0),
        px_30s: px30,
        px_5m: px5m,
        done_30s: done || px30.is_some(),
        done_5m: done || px5m.is_some(),
    });
    p
}

#[test]
fn what_was_not_executed_is_valued_at_the_two_horizons() {
    // a $100 buy at 100: +1% at 30 s is +$1, -0.5% at 5 min is -$0.50; a $100 sell is the mirror
    let list = vec![
        rejected("b", true, Some(101.0), Some(99.5), true),
        rejected("s", false, Some(101.0), Some(99.5), true),
    ];
    let sc = plain(&list, "paper");
    let s = &row(&sc, "mcp:a").shadow;
    assert_eq!(s.all.count, 2);
    assert_eq!(s.all.h30s.measured, 2);
    // the buy gained 1.0, the sell lost 1.0: they cancel, and the number is a real zero
    assert!(near(s.all.h30s.pnl_usd, 0.0));
    assert!(near(s.all.h30s.bps, 0.0));
    assert!(near(s.all.h5m.pnl_usd, 0.0));
    let only_buy = plain(&list[..1], "paper");
    let h = &row(&only_buy, "mcp:a").shadow.rejected;
    assert!(near(h.h30s.pnl_usd, 1.0));
    assert!(near(h.h30s.bps, 100.0), "on the size proposed");
    assert!(near(h.h5m.pnl_usd, -0.5));
    // an expiry counts in "all" and not in "rejected": a person did not decide it
    let mut expired = rejected("x", true, Some(102.0), Some(102.0), true);
    expired.status = ProposalStatus::Expired;
    let sc = plain(&[list[0].clone(), expired], "paper");
    let s = &row(&sc, "mcp:a").shadow;
    assert_eq!((s.all.count, s.rejected.count), (2, 1));
    assert!(near(s.all.h30s.pnl_usd, 3.0));
    assert!(near(s.rejected.h30s.pnl_usd, 1.0));
    // an executed proposal has no shadow
    let sc = plain(&[executed("e", bought_one())], "paper");
    assert_eq!(row(&sc, "mcp:a").shadow.all.count, 0);
}

#[test]
fn a_shadow_that_is_not_there_yet_or_never_will_be_is_null_not_zero() {
    // the 30 s horizon came and the market had no price; the 5 min one has not come yet
    let list = vec![rejected("one", true, None, None, false), {
        let mut p = rejected("two", true, None, None, false);
        if let Some(s) = p.shadow.as_mut() {
            s.done_30s = true;
        }
        p
    }];
    let sc = plain(&list, "paper");
    let s = &row(&sc, "mcp:a").shadow.all;
    assert_eq!((s.h30s.measured, s.h30s.waiting, s.h30s.unknown), (0, 1, 1));
    assert_eq!(
        s.h30s.pnl_usd, None,
        "no price at the horizon is not a zero"
    );
    assert_eq!(s.h30s.bps, None);
    assert!(s.h30s.why.is_some());
    assert_eq!((s.h5m.measured, s.h5m.waiting, s.h5m.unknown), (0, 2, 0));
    assert!(s.h5m.why.as_deref().unwrap().contains("not come yet"));
    // one measured, one not: the sum is of the measured, and says how many are missing
    let sc = plain(
        &[
            rejected("a", true, Some(101.0), None, false),
            rejected("b", true, None, None, true),
        ],
        "paper",
    );
    let h = &row(&sc, "mcp:a").shadow.all.h30s;
    assert_eq!((h.measured, h.unknown), (1, 1));
    assert!(near(h.pnl_usd, 1.0));
    // a proposal recorded before the Scorecard measured anything has no shadow: unknown
    let mut old = proposal("old", "a", ProposalStatus::Rejected);
    old.shadow = None;
    let sc = plain(&[old], "paper");
    let s = &row(&sc, "mcp:a").shadow.all;
    assert_eq!((s.count, s.h30s.unknown, s.h30s.pnl_usd), (1, 1, None));
    // nothing to measure at all says so
    let sc = plain(&[executed("e", bought_one())], "paper");
    assert!(row(&sc, "mcp:a")
        .shadow
        .all
        .h30s
        .why
        .as_deref()
        .unwrap()
        .contains("nothing was rejected"));
}

#[test]
fn the_range_picks_the_proposals_and_says_when_the_store_ran_out() {
    let at = |id: &str, created: u64| {
        let mut p = proposal(id, "a", ProposalStatus::Rejected);
        p.created_ms = created;
        p
    };
    let day = 86_400_000u64;
    let now = 40 * day;
    let list = [
        at("fresh", now - 1_000),
        at("yesterday", now - day + 5_000),
        at("lastweek", now - 6 * day),
        at("old", now - 30 * day),
    ];
    let count = |window: Window, session_start: u64| {
        let all: Vec<&Proposal> = list.iter().collect();
        let sc = build(
            &all,
            &[],
            store(),
            window,
            &Facts {
                now,
                session_start_ms: session_start,
                mode: "paper",
                network: "mainnet",
                marks_possible: true,
                position: &|_| None,
                mid: &|_| None,
            },
        );
        sc.rows.first().map_or(0, |r| r.counts.proposed)
    };
    assert_eq!(count(Window::Session, now - 2_000), 1);
    assert_eq!(count(Window::Day, 0), 2);
    assert_eq!(count(Window::Week, 0), 3);
    assert_eq!(count(Window::All, 0), 4);
    assert!(Window::parse("30d").is_err());
    // a full store whose oldest proposal is newer than the start of the range: older ones are gone
    let all: Vec<&Proposal> = list.iter().collect();
    let sc = build(
        &all,
        &[],
        StoreInfo {
            kept: 300,
            limit: 300,
            full: true,
            oldest_ms: Some(now - 6 * day),
        },
        Window::All,
        &Facts {
            now,
            session_start_ms: 0,
            mode: "paper",
            network: "mainnet",
            marks_possible: true,
            position: &|_| None,
            mid: &|_| None,
        },
    );
    assert!(sc.truncated);
    assert_eq!(sc.store.limit, 300);
}

#[test]
fn agents_are_listed_busiest_first_and_one_that_was_only_refused_has_a_row() {
    let mut list = vec![proposal("a1", "quiet", ProposalStatus::Rejected)];
    for n in 0..3 {
        list.push(proposal(&format!("b{n}"), "busy", ProposalStatus::Rejected));
    }
    let refusals = [Refusal {
        id: "rf-2".into(),
        t_ms: 1_500_000,
        source: ProposalSource::Mcp,
        client: "blocked".into(),
        code: "limit_pending".into(),
        mode: "paper".into(),
        network: "mainnet".into(),
    }];
    let sc = card(
        &list,
        &refusals,
        "paper",
        Window::All,
        &|_| None,
        &|_| None,
        true,
    );
    let labels: Vec<&str> = sc.rows.iter().map(|r| r.label.as_str()).collect();
    assert_eq!(labels, ["mcp:busy", "mcp:quiet", "mcp:blocked"]);
    let blocked = row(&sc, "mcp:blocked");
    assert_eq!(
        (blocked.counts.proposed, blocked.counts.refused_limits),
        (0, 1)
    );
    assert_eq!(blocked.first_ms, None);
    assert_eq!(blocked.confirm_ms.median_ms, None);
}

// ---- the same numbers through a core

fn origin(name: &str) -> Origin {
    Origin {
        source: ProposalSource::Mcp,
        name: name.into(),
    }
}

/// A PAPER core whose first perps have a book at a mid of exactly 100.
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
    for coin in &coins {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 100.0, 3)));
    }
    (core, rx, ui, coins)
}

fn propose_as(core: &mut Core, who: &str, coin: &str, usd: f64) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
        ProposeParams {
            origin: origin(who),
            coin: coin.to_string(),
            is_buy: true,
            size_usd: usd,
            method: ProposalMethod::SmartMaker,
            limit_px: None,
            stop_px: None,
            reason: "scorecard test".into(),
            ttl_s: Some(45),
            urgency: None,
        },
    )))
}

fn id_of(answer: &Value) -> String {
    answer["proposal_id"].as_str().unwrap().to_string()
}

fn confirm(core: &mut Core, id: &str) -> Value {
    core.on_api(ApiRequest::Proposal(ProposalOp::Confirm {
        id: id.to_string(),
        double: true,
    }))
    .unwrap()
}

fn reject(core: &mut Core, id: &str) {
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject {
        id: id.to_string(),
    }))
    .unwrap();
}

fn cards(core: &mut Core, range: &str) -> Value {
    core.on_api(ApiRequest::Proposal(ProposalOp::Scorecard {
        range: range.into(),
        mode: None,
    }))
    .unwrap()
}

fn find<'a>(card: &'a Value, label: &str) -> &'a Value {
    card["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["label"] == label)
        .unwrap_or_else(|| panic!("no row {label} in {card}"))
}

fn fill_of(task: u32, leg: u8, tid: u64, buy: bool, px: &str, sz: &str) -> Fill {
    Fill {
        coin: String::new(),
        oid: tid,
        cloid: Some(make_cloid(task, leg, tid)),
        tid,
        px: Decimal::from_str(px).unwrap(),
        sz: Decimal::from_str(sz).unwrap(),
        is_buy: buy,
        fee: Some(0.006),
        builder_fee: Some(0.002),
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    }
}

#[test]
fn a_fill_its_markouts_and_its_stop_reach_the_agents_row() {
    let (mut core, mut rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    let id = id_of(&propose_as(&mut core, AGENT, &coin, 40.0).unwrap());
    let done = confirm(&mut core, &id);
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    pump(&mut core, &mut rx);
    // 0.4 bought at 99.9 under a mid of 100 by the proposal's task
    let t = now_ms();
    let mut entry = fill_of(task, 1, 41, true, "99.9", "0.4");
    entry.coin = coin.clone();
    entry.time_ms = t;
    core.record_fill(&entry);
    // the clock is simulated: the market keeps streaming (an unchanged book) meanwhile
    for at in [t + 5_000, t + 30_000] {
        core.last_ws_rx_ms = at;
        core.book_rx.insert(coin.clone(), at);
        core.poll_markouts(at);
    }
    let row = find(&cards(&mut core, "session"), "mcp:scorecard-agent").clone();
    let x = &row["executed"];
    assert_eq!(x["proposals"], 1);
    assert!(near(x["volume_usd"].as_f64(), 0.4 * 99.9), "{x}");
    assert!(near(x["fees_usd"].as_f64(), 0.006));
    assert!(near(x["builder_fee_usd"].as_f64(), 0.002));
    assert!(near(x["fill_ratio"].as_f64(), 0.4 * 99.9 / 40.0));
    // the book is still at 100: the fill was 0.1 under it, so +0.04 and about +10 bps
    assert_eq!(x["markout_5s"]["n"], 1);
    assert!(near(x["markout_5s"]["usd"].as_f64(), 0.04), "{x}");
    assert!(near(x["markout_30s"]["usd"].as_f64(), 0.04));
    let bps = x["markout_5s"]["bps"].as_f64().unwrap();
    assert!((bps - 10.01).abs() < 0.01, "{bps}");
    // bought 0.1 under the mid it was proposed at: a cost of -0.04
    assert!(near(x["slippage_vs_mid"]["usd"].as_f64(), -0.04), "{x}");
    // nothing closed yet: realized 0, the result is the fees, and the position is open
    assert!(near(x["realized_usd"].as_f64(), 0.0));
    assert!(near(x["pnl_usd"].as_f64(), -0.006));
    // this test feeds the fill straight to the core, so the paper exchange holds no position: what
    // the fills opened is not in it, and is reported as having left by an order that was not the
    // proposal's, not marked at a price
    assert_eq!(x["open"]["proposals"], 0);
    assert!(
        near(x["open"]["closed_elsewhere_usd"].as_f64(), 0.4 * 99.9),
        "{x}"
    );
    // the task sells 0.4 at 98.0: PAPER realizes it by the session's own position (bought 0.4 at
    // 99.9), and the sell is the other side of the proposal's: its close
    let mut sell = fill_of(task, 1, 42, false, "98.0", "0.4");
    sell.coin = coin.clone();
    sell.crossed = true;
    core.record_fill(&sell);
    let p = core
        .proposals
        .finished
        .iter()
        .find(|p| p.id == id)
        .unwrap()
        .clone();
    assert_eq!(p.fills.count, 2);
    assert!((p.fills.out_sz - 0.4).abs() < 1e-12 && (p.fills.in_sz - 0.4).abs() < 1e-12);
    let want = 0.4 * (98.0 - 99.9);
    assert!(
        (p.fills.realized_usd - want).abs() < 1e-9,
        "{}",
        p.fills.realized_usd
    );
    assert_eq!(p.fills.realized_missing, 0);
    let x = find(&cards(&mut core, "session"), "mcp:scorecard-agent")["executed"].clone();
    assert!(near(x["realized_usd"].as_f64(), want), "{x}");
    assert!(near(x["pnl_usd"].as_f64(), want - 0.012), "{x}");
    assert!(near(x["volume_usd"].as_f64(), 0.4 * 99.9 + 0.4 * 98.0));
    // the proposal's exchange stop (owner stop#N) is its close too; when the exchange did not
    // report what the fill realized the result is not guessed: null, with the reason
    let mut stopped = fill_of(task, 1, 44, false, "97.0", "0.1");
    stopped.coin = coin.clone();
    core.proposal_on_fill(&stopped, &format!("stop#{task}"), None);
    let p = core.proposals.finished.iter().find(|p| p.id == id).unwrap();
    assert_eq!((p.fills.count, p.fills.realized_missing), (3, 1));
    let x = find(&cards(&mut core, "session"), "mcp:scorecard-agent")["executed"].clone();
    assert_eq!(x["pnl_usd"], Value::Null, "{x}");
    assert!(x["pnl_why"].as_str().unwrap().contains("did not report"));
    // another task's fill is nobody's but its own
    let mut other = fill_of(task + 40, 1, 43, true, "99.0", "1");
    other.coin = coin;
    core.record_fill(&other);
    let again = find(&cards(&mut core, "session"), "mcp:scorecard-agent").clone();
    assert!(near(
        again["executed"]["volume_usd"].as_f64(),
        0.4 * 99.9 + 0.4 * 98.0 + 0.1 * 97.0
    ));
}

#[test]
fn a_rejection_is_looked_at_again_after_30_seconds_and_5_minutes_on_the_test_clock() {
    let (mut core, _rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    let id = id_of(&propose_as(&mut core, AGENT, &coin, 50.0).unwrap());
    reject(&mut core, &id);
    let shadow = |core: &Core| {
        core.proposals
            .finished
            .iter()
            .find(|p| p.id == id)
            .unwrap()
            .shadow
            .clone()
            .unwrap()
    };
    assert_eq!(shadow(&core).base_mid, Some(100.0));
    // the market moves up 1%: nothing is measured before the horizon
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 101.0, 3)));
    core.proposals_tick(now_ms());
    assert_eq!(shadow(&core).px_30s, None);
    // the queue's clock runs 30 s on: the +30 s mid is taken, and only that one
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(30_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    let s = shadow(&core);
    assert_eq!(
        (s.px_30s, s.done_30s, s.px_5m, s.done_5m),
        (Some(101.0), true, None, false)
    );
    let h = find(&cards(&mut core, "session"), "mcp:scorecard-agent")["shadow"]["all"].clone();
    assert!(near(h["h30s"]["pnl_usd"].as_f64(), 0.5), "{h}");
    assert_eq!(h["h5m"]["pnl_usd"], Value::Null);
    assert_eq!(h["h5m"]["waiting"], 1);
    // 5 minutes on the mid is 99: the buy would have lost $0.50
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 99.0, 3)));
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(300_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    let s = shadow(&core);
    assert_eq!((s.px_5m, s.done_5m), (Some(99.0), true));
    // the 30 s mid is not taken again
    assert_eq!(s.px_30s, Some(101.0));
    let h = find(&cards(&mut core, "session"), "mcp:scorecard-agent")["shadow"]["rejected"].clone();
    assert!(near(h["h30s"]["pnl_usd"].as_f64(), 0.5));
    assert!(near(h["h5m"]["pnl_usd"].as_f64(), -0.5), "{h}");
    // an executed proposal gets no shadow at all
    let other = id_of(&propose_as(&mut core, AGENT, &coins[1], 40.0).unwrap());
    confirm(&mut core, &other);
    assert!(core
        .proposals
        .finished
        .iter()
        .find(|p| p.id == other)
        .unwrap()
        .shadow
        .is_none());
}

#[test]
fn a_market_that_went_stale_leaves_a_null_never_a_made_up_zero() {
    let (mut core, _rx, _ui, coins) = desk();
    let coin = coins[0].clone();
    let id = id_of(&propose_as(&mut core, AGENT, &coin, 50.0).unwrap());
    reject(&mut core, &id);
    // the market data connection goes down before the 30 s horizon
    core.ws_connected = false;
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(30_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    let p = core.proposals.finished.iter().find(|p| p.id == id).unwrap();
    // still waiting for a price inside the grace
    let s = p.shadow.clone().unwrap();
    assert_eq!((s.px_30s, s.done_30s), (None, false));
    // the grace passes with no price: given up for good, however fresh the book is afterwards
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(
        30_000 + SHADOW_LATE_MS + 1,
    )))
    .unwrap();
    core.proposals_tick(now_ms());
    core.ws_connected = true;
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 150.0, 3)));
    core.proposals_tick(now_ms());
    let s = core
        .proposals
        .finished
        .iter()
        .find(|p| p.id == id)
        .unwrap()
        .shadow
        .clone()
        .unwrap();
    assert_eq!(
        (s.px_30s, s.done_30s),
        (None, true),
        "a later price is not the price at the horizon"
    );
    let h =
        find(&cards(&mut core, "session"), "mcp:scorecard-agent")["shadow"]["all"]["h30s"].clone();
    assert_eq!(h["pnl_usd"], Value::Null);
    assert_eq!(h["bps"], Value::Null);
    assert_eq!(h["unknown"], 1);
    assert!(h["why"].as_str().unwrap().contains("no current price"));
    // the 5 minute horizon has not come: it is still waiting, not unknown
    assert_eq!(
        find(&cards(&mut core, "session"), "mcp:scorecard-agent")["shadow"]["all"]["h5m"]
            ["waiting"],
        1
    );
}

#[test]
fn a_shadow_that_was_open_when_the_desk_stopped_is_not_measured_late() {
    let dir = std::env::temp_dir().join(format!("kerf-scorecard-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, _rx, _ui, coins) = desk();
    core.proposals = ProposalDesk::open(dir.clone());
    let id = id_of(&propose_as(&mut core, AGENT, &coins[0], 50.0).unwrap());
    reject(&mut core, &id);
    core.proposals_stop(now_ms());
    // an hour later a desk reads the file: the market is there, but it is not the price 30 s after
    let mut later = ProposalDesk::open(dir.clone());
    let (mut core, _rx, _ui, coins) = desk();
    later.skew_ms = 3_600_000;
    core.proposals = later;
    core.on_ws(WsEvent::Book(synthetic_book(&coins[0], 100.0, 3)));
    core.proposals_tick(now_ms());
    let s = core
        .proposals
        .finished
        .iter()
        .find(|p| p.id == id)
        .unwrap()
        .shadow
        .clone()
        .unwrap();
    assert!(s.done_30s && s.done_5m);
    assert_eq!((s.px_30s, s.px_5m), (None, None));
    // a proposal still waiting in a file whose desk died has no decision time: nothing to measure
    let waiting = proposal("died", AGENT, ProposalStatus::Pending);
    crate::schema::write_json(
        &dir.join(PROPOSALS_LOG_FILE),
        SCHEMA,
        &LogFile {
            proposals: vec![waiting],
            refusals: Vec::new(),
            looks: Vec::new(),
        },
    )
    .unwrap();
    let reopened = ProposalDesk::open(dir.clone());
    let p = reopened.finished.iter().find(|p| p.id == "died").unwrap();
    assert_eq!(p.status, ProposalStatus::Cancelled);
    let s = p.shadow.clone().unwrap();
    assert!(s.done_30s && s.done_5m && s.base_mid.is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn what_the_limits_refuse_is_counted_and_kept_across_a_restart() {
    let dir = std::env::temp_dir().join(format!("kerf-scorecard-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, _rx, _ui, coins) = desk();
    core.proposals = ProposalDesk::open(dir.clone());
    // over the limit per proposal twice, and a slip that is not a limit
    assert!(propose_as(&mut core, AGENT, &coins[0], 250.0)
        .unwrap_err()
        .starts_with("limit_per_proposal"));
    assert!(propose_as(&mut core, AGENT, &coins[0], 900.0).is_err());
    assert!(propose_as(&mut core, AGENT, "NOSUCH", 40.0)
        .unwrap_err()
        .starts_with("unknown_market"));
    assert!(propose_as(&mut core, AGENT, &coins[0], 5.0)
        .unwrap_err()
        .starts_with("below_minimum"));
    // another agent has its own count
    assert!(propose_as(&mut core, "other", &coins[0], 700.0).is_err());
    let sc = cards(&mut core, "session");
    assert_eq!(
        find(&sc, "mcp:scorecard-agent")["counts"]["refused_limits"],
        2
    );
    assert_eq!(find(&sc, "mcp:scorecard-agent")["counts"]["proposed"], 0);
    assert_eq!(find(&sc, "mcp:other")["counts"]["refused_limits"], 1);
    core.proposals_stop(now_ms());
    let reopened = ProposalDesk::open(dir.clone());
    assert_eq!(reopened.refusals.len(), 3);
    assert!(reopened
        .refusals
        .iter()
        .all(|r| r.mode == "paper" && r.code.starts_with("limit_")));
    // a second desk of the folder keeps what the first wrote
    let (mut second, _rx2, _ui2, coins) = desk();
    second.proposals = ProposalDesk::open(dir.clone());
    assert!(propose_as(&mut second, AGENT, &coins[0], 300.0).is_err());
    second.proposals_stop(now_ms());
    assert_eq!(ProposalDesk::open(dir.clone()).refusals.len(), 4);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_agent_reads_its_own_row_and_nobody_elses() {
    let (mut core, _rx, _ui, coins) = desk();
    let mine = id_of(&propose_as(&mut core, AGENT, &coins[0], 40.0).unwrap());
    let theirs = id_of(&propose_as(&mut core, "someone-else", &coins[1], 60.0).unwrap());
    reject(&mut core, &mine);
    reject(&mut core, &theirs);
    let ask = |core: &mut Core, who: &str| {
        core.on_api(ApiRequest::McpProposal(McpProposalOp::Scorecard {
            origin: origin(who),
            range: "session".into(),
            mode: None,
        }))
        .unwrap()
    };
    let seen = ask(&mut core, AGENT);
    let rows = seen["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{seen}");
    assert_eq!(rows[0]["label"], "mcp:scorecard-agent");
    assert_eq!(rows[0]["counts"]["rejected"], 1);
    assert!(!seen.to_string().contains("someone-else"), "{seen}");
    assert_eq!(seen["agent"], "mcp:scorecard-agent");
    // a stranger has no row, and the answer says so without naming anyone
    let stranger = ask(&mut core, "a-stranger");
    assert_eq!(stranger["rows"], json!([]));
    assert!(!stranger.to_string().contains("someone-else"));
    // the other mode is asked for by name; an unknown one or range is refused in words
    let live = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Scorecard {
            origin: origin(AGENT),
            range: "all".into(),
            mode: Some("live".into()),
        }))
        .unwrap();
    assert_eq!(
        live["rows"],
        json!([]),
        "LIVE has none of this PAPER desk's proposals"
    );
    assert_eq!(live["mode"], "live");
    for (range, mode) in [("1y", None), ("all", Some("demo"))] {
        let err = core
            .on_api(ApiRequest::McpProposal(McpProposalOp::Scorecard {
                origin: origin(AGENT),
                range: range.into(),
                mode: mode.map(str::to_string),
            }))
            .unwrap_err();
        assert!(err.contains("range is") || err.contains("mode is"), "{err}");
    }
}

#[test]
fn the_automation_apis_scorecard_answer_carries_the_agents_section() {
    let (mut core, _rx, _ui, coins) = desk();
    let id = id_of(&propose_as(&mut core, AGENT, &coins[0], 40.0).unwrap());
    reject(&mut core, &id);
    let answer = core.on_api(ApiRequest::ExtScorecard).unwrap();
    // what was there before is where it was
    assert!(answer["scorecard"]["net_usd"].is_number());
    let agents = &answer["agents"];
    assert_eq!(agents["mode"], "paper");
    assert_eq!(agents["network"], "mainnet");
    for range in ["session", "24h", "7d", "all"] {
        let card = &agents["ranges"][range];
        assert_eq!(card["mode"], "paper", "{range}");
        assert_eq!(card["range"], range);
        assert_eq!(card["rows"][0]["label"], "mcp:scorecard-agent");
        assert_eq!(card["rows"][0]["counts"]["rejected"], 1);
        assert_eq!(card["store"]["limit"], 300);
        assert!(card["rows"][0]["executed"]["pnl_usd"].is_null());
    }
    assert!(agents["notes"]["shadow"]
        .as_str()
        .unwrap()
        .contains("no fees"));
}

#[test]
fn the_proposal_rows_of_the_audit_show_in_setups_list() {
    let dir = std::env::temp_dir().join(format!("kerf-scorecard-audit-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut core, _rx, _ui, coins) = desk();
    core.cfg.path = dir.join("kerf.toml");
    let runtime = crate::mcp::McpRuntime::open(&dir);
    assert!(runtime.audit_rows().is_empty());
    let id = id_of(&propose_as(&mut core, AGENT, &coins[0], 40.0).unwrap());
    reject(&mut core, &id);
    // an MCP call and the core's rows are one list, newest first, in the shape a tool call has
    runtime.audit(crate::mcp::AuditRow {
        t_ms: now_ms(),
        client: AGENT.into(),
        transport: "http".into(),
        method: "tools/call".into(),
        tool: Some("get_proposals".into()),
        args: "{}".into(),
        ok: true,
        error: None,
        ms: 1.0,
        bytes: 10,
    });
    let rows = runtime.audit_rows();
    let methods: Vec<&str> = rows.iter().map(|r| r.method.as_str()).collect();
    assert_eq!(
        methods,
        ["tools/call", "proposal/rejected", "proposal/created"],
        "{rows:?}"
    );
    let rejected = &rows[1];
    assert_eq!(rejected.client, AGENT);
    assert_eq!(rejected.transport, "desk");
    assert!(rejected.ok && rejected.args.contains(&id));
    // a runtime opened on the folder again (the page reloaded its state) sees them too
    assert_eq!(crate::mcp::McpRuntime::open(&dir).audit_rows().len(), 3);
    // another folder has its own list
    let other =
        std::env::temp_dir().join(format!("kerf-scorecard-audit-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&other).unwrap();
    assert!(crate::mcp::McpRuntime::open(&other).audit_rows().is_empty());
    // bounded to the last 200
    for n in 0..230u64 {
        runtime.audit(crate::mcp::AuditRow {
            t_ms: n,
            client: "x".into(),
            transport: "http".into(),
            method: "tools/call".into(),
            tool: None,
            args: String::new(),
            ok: true,
            error: None,
            ms: 0.0,
            bytes: 0,
        });
    }
    assert_eq!(runtime.audit_rows().len(), 200);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other);
}
