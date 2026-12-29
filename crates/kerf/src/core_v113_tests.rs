// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.1.3 failure-mode tests of the core alone (no exchange): the clock check, a lot size that
//! changes in the session, the words of an agent the exchange no longer knows.

use super::regression_tests::critical;
use super::*;

/// A metadata refresh that brings another `szDecimals`: new orders are sized on the new lot at
/// once, and the person is told (an engine already running keeps the spec it started with).
#[test]
fn meta_refresh_applies_a_changed_lot_size() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[1].coin.clone();
    let before = core.universe.markets[1].sz_decimals;
    let mut fresh = core.universe.markets[1].clone();
    fresh.sz_decimals = before + 1;
    fresh.max_leverage = fresh.max_leverage.saturating_sub(1).max(1);
    core.on_meta_refreshed(vec![fresh.clone()]);
    let known = core.universe.get(&coin).unwrap();
    assert_eq!(known.sz_decimals, before + 1);
    assert_eq!(known.max_leverage, fresh.max_leverage);
    assert_eq!(core.market_spec(&coin).unwrap().sz_decimals, before + 1);
    let said = critical(&core, "changed the lot size");
    assert_eq!(said.len(), 1, "{:?}", core.alerts);
    assert!(said[0].contains(&format!("szDecimals {before} -> {}", before + 1)));
    // the same metadata again: nothing new to say
    core.on_meta_refreshed(vec![fresh]);
    assert_eq!(critical(&core, "changed the lot size").len(), 1);
}

/// The start-up clock check: more than two seconds between this machine's clock and the
/// exchange's is said at once; a small drift, or a reading taken over a slow round trip, is not.
#[test]
fn a_drifted_clock_is_reported_at_the_start() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.on_clock_skew(400, 90.0);
    assert_eq!(core.clock_skew_ms, Some(400));
    assert!(critical(&core, "clock").is_empty(), "{:?}", core.alerts);
    // measured over a round trip longer than the limit: the network, not the clock
    core.on_clock_skew(2_600, 2_900.0);
    assert!(critical(&core, "clock").is_empty(), "{:?}", core.alerts);
    core.on_clock_skew(-2_600, 120.0);
    let said = critical(&core, "clock");
    assert_eq!(said.len(), 1, "{:?}", core.alerts);
    assert!(
        said[0].contains("2.6 s behind Hyperliquid's"),
        "{}",
        said[0]
    );
    core.on_clock_skew(7_250, 120.0);
    assert!(critical(&core, "7.2 s ahead of").len() + critical(&core, "7.3 s ahead of").len() == 1);
}

#[test]
fn the_words_of_an_unknown_agent_are_recognized() {
    assert!(is_agent_gone(
        "User or API Wallet 0x7d1f3a25c0b6e4f89a1d2c3b4a5968778695a4b3 does not exist."
    ));
    assert!(is_agent_gone("user or api wallet 0xab does not exist"));
    for other in [
        "Order must have minimum value of $10",
        "Builder fee has not been approved.",
        "Referral code KERF does not exist",
        "Insufficient margin to place order. asset=2",
        "Too many cumulative requests sent",
    ] {
        assert!(!is_agent_gone(other), "{other}");
    }
}

/// The beacon alone: it is not judged before it has spoken three times, ten seconds of silence
/// trip it, a stream that is naturally slow is given three of its own gaps, and a reconnect
/// expects a beacon that was alive to speak again.
#[test]
fn the_beacon_is_armed_by_evidence_and_scaled_to_its_own_pace() {
    use super::panic_desk::{Beacon, BEACON_STALE_MS};
    let mut beacon = Beacon::default();
    assert_eq!(
        beacon.silent_ms(1_000_000),
        None,
        "never heard: never judged"
    );
    beacon.on_frame(1_000);
    beacon.on_frame(2_000);
    assert_eq!(beacon.silent_ms(60_000), None, "two frames are no habit");
    beacon.on_frame(3_000);
    assert_eq!(beacon.silent_ms(3_000 + BEACON_STALE_MS), None);
    assert_eq!(
        beacon.silent_ms(3_001 + BEACON_STALE_MS),
        Some(BEACON_STALE_MS + 1)
    );
    // a new connection: expected to speak from the moment it is up
    beacon.on_connected(50_000);
    assert_eq!(beacon.silent_ms(59_000), None);
    assert!(beacon.silent_ms(60_500).is_some());
    // the stall is over; the stall itself does not count as the stream's pace
    beacon.on_frame(70_000);
    assert_eq!(beacon.silent_ms(80_000), None);
    assert!(beacon.silent_ms(80_001).is_some());
    // a slow stream (a frame every six seconds): eighteen seconds of grace
    let mut slow = Beacon::default();
    for at in [0u64, 6_000, 12_000, 18_000] {
        slow.on_frame(1_000 + at);
    }
    assert_eq!(slow.silent_ms(19_000 + 17_000), None);
    assert!(slow.silent_ms(19_000 + 18_500).is_some());
    // never armed: a reconnect arms nothing
    let mut unseen = Beacon::default();
    unseen.on_connected(5_000);
    assert_eq!(unseen.silent_ms(500_000), None);
}

/// BE counts the funding the position has paid since it was opened (the exchange's
/// `cumFunding.sinceOpen`) on top of the fees: a long that paid 50 bps of funding has its
/// breakeven 50 bps higher. Funding received lowers the carried cost, never below zero.
#[test]
fn breakeven_counts_the_funding_paid_since_the_open() {
    use super::breakeven_desk::Inputs;
    use hl_core::px::Grid;
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    assert_eq!(
        core.funding_fraction(&coin, 100.0, 1.0),
        0.0,
        "nothing read yet"
    );
    // 2 units entered at 100: $1.00 of funding paid is 50 bps of the $200 notional
    core.funding_since_open.insert(coin.clone(), 1.0);
    assert!((core.funding_fraction(&coin, 100.0, 2.0) - 0.005).abs() < 1e-12);
    assert_eq!(core.funding_fraction("NOPE", 100.0, 2.0), 0.0);
    assert_eq!(
        core.funding_fraction(&coin, 0.0, 2.0),
        0.0,
        "no notional, no fraction"
    );

    let grid = Grid::perp(2);
    let mut inputs = Inputs {
        is_long: true,
        entry: 100.0,
        mark: 110.0,
        entry_fee: 0.0005,
        entry_known: true,
        exit_fee: 0.0005,
        funding: 0.005,
        grid,
    };
    let level = |cost: f64, is_long: bool| {
        bracket::breakeven_level(is_long, 100.0, cost, 0.0005, grid)
            .unwrap()
            .stop_px
    };
    let (plain, with_funding) = (level(0.0005, true), level(inputs.carried_cost(), true));
    assert!(
        (with_funding - plain - 0.5).abs() < 0.011,
        "50 bps of funding paid move a long's breakeven up by 0.50: {plain} -> {with_funding}"
    );
    // a short that paid funding: breakeven moves down by the same
    let (plain_short, short) = (level(0.0005, false), level(inputs.carried_cost(), false));
    assert!(
        (plain_short - short - 0.5).abs() < 0.011,
        "{plain_short} -> {short}"
    );
    // funding received: credited against the entry fee, never past it
    inputs.funding = -0.0003;
    assert!((inputs.carried_cost() - 0.0002).abs() < 1e-12);
    inputs.funding = -0.02;
    assert_eq!(inputs.carried_cost(), 0.0);
    assert!(
        level(inputs.carried_cost(), true) > 100.0,
        "still above the entry by the exit fee"
    );
    // an absurd reading is bounded
    core.funding_since_open.insert(coin.clone(), 1e9);
    assert_eq!(core.funding_fraction(&coin, 100.0, 2.0), 0.05);
}

/// FLATTEN ALL and dust. What is left when the rounds are spent and is worth less than the
/// exchange's $10 minimum is reported as `DUST (< $10)` - a status, not a residual alarm - and a
/// market whose close the exchange refused as under the minimum is not asked for again.
#[test]
fn flatten_all_reports_dust_instead_of_looping() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let mid = core.mid_of(&coin).expect("the offline core has prices");
    let now = now_ms();
    let run = |core: &mut Core| {
        core.flatten = Some(Flatten {
            started_ms: now,
            sweeps: Vec::new(),
            held: HashSet::new(),
            looked_ms: now,
            closing: HashMap::new(),
            unanswered: HashMap::new(),
            sends: 0,
            refunded: 0,
            refused_429: 0,
            caps_bps: vec![300.0; 2],
            // the market was tried in both rounds
            anchors: HashMap::from([(coin.clone(), Decimal::ONE)]),
            step: 2,
            reason: "FLATTEN ALL",
            first_done: true,
            flat_ms: None,
            dust: HashSet::new(),
            unread_asked_ms: 0,
            stale_from_ms: now,
            found: Vec::new(),
        });
    };
    // $4 of the market left: dust
    let small = px::from_f64(4.0 / mid);
    run(&mut core);
    core.flatten_verdict(vec![(coin.clone(), small, true)], now);
    assert_eq!(core.flat.residual.len(), 1);
    assert!(core.flat.residual[0].dust);
    let said = core
        .alerts
        .iter()
        .rev()
        .find(|a| a.message.contains("DUST (< $10)"));
    assert!(said.is_some(), "{:?}", core.alerts);
    assert!(
        critical(&core, "RESIDUAL POSITION REMAINS").is_empty(),
        "dust is no residual alarm: {:?}",
        core.alerts
    );
    let done = core.flatten.take().unwrap();
    core.flatten_finished(done, now);
    assert_eq!(core.flat.last.as_ref().unwrap()["state"], "dust");

    // $400 left: a residual, as before
    let big = px::from_f64(400.0 / mid);
    run(&mut core);
    core.flatten_verdict(vec![(coin.clone(), big, true)], now);
    assert!(!core.flat.residual[0].dust);
    assert_eq!(critical(&core, "RESIDUAL POSITION REMAINS").len(), 1);
    let done = core.flatten.take().unwrap();
    core.flatten_finished(done, now);
    assert_eq!(core.flat.last.as_ref().unwrap()["state"], "residual");

    // the exchange refused the close as under its minimum: dust whatever the mark says
    run(&mut core);
    core.flatten.as_mut().unwrap().dust.insert(coin.clone());
    core.flatten_verdict(vec![(coin.clone(), big, true)], now);
    assert!(core.flat.residual[0].dust);
}
