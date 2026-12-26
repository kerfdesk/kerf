// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Anti-Snipe actions on the desk, against the paper exchange: the hold pulls the engines'
//! quotes and lets them go on by itself, stops and positions survive, `cancel_makers` takes the
//! plain limit orders of its scope and nothing of a stop, and a leading venue's quote fires the
//! rule in the milliseconds it takes to reach the desk.

use super::*;
use hl_engines::bracket::BracketConfig;
use hl_engines::ref_move::{MoveDirection, RefVenue};
use hl_engines::rules::{Action as RuleAction, Match, Rule, Trigger};
use reference_desk::LeaderEvent;

fn chase_params(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

/// Lets the settle windows of canceled orders pass.
fn settle(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(320));
    core.on_tick();
    pump(core, rx);
}

fn resting(core: &Core, coin: &str) -> Decimal {
    core.paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| o.sz)
        .sum()
}

fn start_chase(core: &mut Core, coin: &str) -> u32 {
    core.on_api(ApiRequest::ChaseStart(chase_params(coin, 300.0)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32
}

/// A desk with a book on its first market (the leader, SOAK0, about 10) and on SOAK2 (about 24.6).
fn desk() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String, String) {
    let (mut core, rx, _ui) = offline_core(4);
    let (leader, alt) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&leader, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&alt, 24.6, 3)));
    (core, rx, leader, alt)
}

/// A fresh book of each market: starting an engine re-chooses the followed markets, and a market with
/// no feed loses its book.
fn books(core: &mut Core, leader: &str, alt: &str) {
    core.on_ws(WsEvent::Book(synthetic_book(leader, 10.0, 5)));
    core.on_ws(WsEvent::Book(synthetic_book(alt, 24.6, 5)));
}

fn plain_order(core: &mut Core, coin: &str, px: f64) {
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.to_string(),
        is_buy: true,
        px,
        usd: 50.0,
        reduce_only: false,
    })
    .unwrap();
}

fn shock_rule(coin: &str, leader: &str, actions: Vec<RuleAction>) -> Rule {
    Rule {
        id: String::new(),
        name: "BTC shock".into(),
        enabled: true,
        coin: coin.into(),
        match_: Match::All,
        triggers: vec![Trigger::ReferenceMove {
            venue: RefVenue::Binance,
            coin: leader.into(),
            bps: 15.0,
            window_ms: 2_000,
            direction: MoveDirection::Up,
        }],
        actions,
        cooldown_s: 10,
        max_fires_per_hour: 20,
        max_notional_usd: None,
        live: false,
    }
}

fn hold_both() -> Vec<RuleAction> {
    vec![
        RuleAction::CancelMakers {
            scope: hl_engines::rules::MakerScope::Alts,
        },
        RuleAction::PauseSmartMaker { seconds: 10 },
    ]
}

/// The pause holds the engines: the quote is pulled through the engine, nothing new is accepted
/// meanwhile, the engine's log names the rule, and when the time is up it quotes again by itself.
#[test]
fn the_hold_pulls_the_quote_refuses_a_new_one_and_ends_by_itself() {
    let (mut core, mut rx, _leader, alt) = desk();
    let id = start_chase(&mut core, &alt);
    pump(&mut core, &mut rx);
    assert!(resting(&core, &alt) > Decimal::ZERO);
    let now = now_ms();
    let said = core.snipe_pause(10, "BTC shock", now).unwrap();
    assert!(said.contains("held for 10 s"), "{said}");
    settle(&mut core, &mut rx);
    assert!(core.chases[&id].is_paused());
    assert_eq!(resting(&core, &alt), Decimal::ZERO, "the quote was pulled");
    assert_eq!(core.chases[&id].snapshot().phase, "paused");
    let events = core.chases[&id].snapshot().events;
    assert!(
        events.iter().any(|e| e.kind == "pause"
            && e.text.contains("Anti-Snipe")
            && e.text.contains("BTC shock")),
        "{events:?}"
    );
    // a new quote waits for the hold, with the time left
    let refused = core
        .on_api(ApiRequest::ChaseStart(chase_params(&alt, 300.0)))
        .unwrap_err();
    assert!(
        refused.contains("Anti-Snipe is holding new quotes"),
        "{refused}"
    );
    // the state the page sees
    let held = core.anti_snipe.view(now + 1_000);
    assert_eq!(held["holding"], true);
    assert_eq!(held["by"], "BTC shock");
    assert!(held["left_ms"].as_u64().unwrap() <= 9_000);
    // not over at 9 s, over at 10 s: no one resumes it by hand
    core.snipe_tick(now + 9_000);
    assert!(core.chases[&id].is_paused());
    core.snipe_tick(now + 10_000);
    assert!(!core.chases[&id].is_paused(), "it goes on by itself");
    assert_eq!(core.anti_snipe.view(now + 10_000)["holding"], false);
    settle(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&alt, 24.6, 4)));
    pump(&mut core, &mut rx);
    assert!(resting(&core, &alt) > Decimal::ZERO, "it quotes again");
    // and a new quote is accepted
    assert!(core
        .on_api(ApiRequest::ChaseStart(chase_params(&alt, 300.0)))
        .is_ok());
}

/// A hold that is still on when the market's data goes stale and comes back keeps the engine held.
#[test]
fn a_hold_outlives_a_stale_spell_of_the_market() {
    let (mut core, mut rx, _leader, alt) = desk();
    let id = start_chase(&mut core, &alt);
    pump(&mut core, &mut rx);
    let now = now_ms();
    core.snipe_pause(30, "BTC shock", now).unwrap();
    settle(&mut core, &mut rx);
    assert!(core.chases[&id].is_paused());
    // stale, then fresh again: the stale guard lets go, the hold does not
    core.book_rx.insert(alt.clone(), now - 20_000);
    core.ctx_rx.remove(&alt);
    core.refresh_stale(now);
    core.book_rx.insert(alt.clone(), now_ms());
    core.ctx_rx.insert(alt.clone(), now_ms());
    core.refresh_stale(now_ms());
    assert!(
        core.chases[&id].is_paused(),
        "still held by the Anti-Snipe pause"
    );
    core.snipe_tick(now + 30_000);
    assert!(!core.chases[&id].is_paused());
}

/// Stops, take-profits and positions are not the hold's business.
#[test]
fn stops_and_positions_survive_both_actions() {
    let (mut core, mut rx, leader, alt) = desk();
    // a long on the alt with a stop and a take-profit on the exchange
    core.send_ioc(Owner::Manual, &alt, true, Decimal::from(20), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::PositionStop {
        coin: alt.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: Some(3.0),
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let size = core.paper.position(&alt);
    assert!(size > Decimal::ZERO);
    let stops = core.paper.triggers().filter(|t| t.coin == alt).count();
    assert_eq!(stops, 2, "stop and take-profit rest on the exchange");
    start_chase(&mut core, &alt);
    plain_order(&mut core, &alt, 24.0);
    pump(&mut core, &mut rx);
    let now = now_ms();
    core.snipe_cancel_makers(
        hl_engines::rules::MakerScope::All,
        &leader,
        std::slice::from_ref(&leader),
        "BTC shock",
        now,
    )
    .unwrap();
    core.snipe_pause(10, "BTC shock", now).unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.position(&alt), size, "the position is untouched");
    assert_eq!(
        core.paper.triggers().filter(|t| t.coin == alt).count(),
        stops,
        "the stop and the take-profit rest"
    );
    assert_eq!(
        resting(&core, &alt),
        Decimal::ZERO,
        "makers and plain limit orders are gone"
    );
}

/// `alts` spares the leader and takes the rest; `market` takes its own; `all` takes everything.
#[test]
fn the_scopes_take_what_they_name() {
    for (scope, leader_left, alt_left) in [
        (hl_engines::rules::MakerScope::Alts, true, false),
        (hl_engines::rules::MakerScope::Market, true, false),
        (hl_engines::rules::MakerScope::All, false, false),
    ] {
        let (mut core, mut rx, leader, alt) = desk();
        let leader_chase = start_chase(&mut core, &leader);
        let alt_chase = start_chase(&mut core, &alt);
        books(&mut core, &leader, &alt);
        plain_order(&mut core, &leader, 9.9);
        plain_order(&mut core, &alt, 24.4);
        pump(&mut core, &mut rx);
        let (before_leader, before_alt) = (resting(&core, &leader), resting(&core, &alt));
        assert!(before_leader > Decimal::ZERO && before_alt > Decimal::ZERO);
        // `market`: the rule's own market is the alt here
        let (rule_coin, leaders) = match scope {
            hl_engines::rules::MakerScope::Market => (alt.clone(), Vec::new()),
            _ => (leader.clone(), vec![leader.clone()]),
        };
        let said = core
            .snipe_cancel_makers(scope, &rule_coin, &leaders, "BTC shock", now_ms())
            .unwrap();
        settle(&mut core, &mut rx);
        assert_eq!(
            resting(&core, &leader) > Decimal::ZERO,
            leader_left,
            "{scope:?} leader: {said}"
        );
        assert_eq!(
            resting(&core, &alt) > Decimal::ZERO,
            alt_left,
            "{scope:?} alt: {said}"
        );
        assert_eq!(
            core.chases[&leader_chase].is_paused(),
            !leader_left,
            "{scope:?}"
        );
        assert!(core.chases[&alt_chase].is_paused(), "{scope:?}");
        // the hold of a pull is short: a moment later the engines quote again
        core.snipe_tick(now_ms() + 3_000);
        assert!(!core.chases[&alt_chase].is_paused(), "{scope:?}");
    }
}

/// A rule on an `alts` scope that names no leader spares its own market.
#[test]
fn alts_without_a_named_leader_spares_the_rules_own_market() {
    let (mut core, mut rx, leader, alt) = desk();
    start_chase(&mut core, &leader);
    start_chase(&mut core, &alt);
    books(&mut core, &leader, &alt);
    pump(&mut core, &mut rx);
    assert!(resting(&core, &leader) > Decimal::ZERO && resting(&core, &alt) > Decimal::ZERO);
    core.snipe_cancel_makers(
        hl_engines::rules::MakerScope::Alts,
        &leader,
        &[],
        "r",
        now_ms(),
    )
    .unwrap();
    settle(&mut core, &mut rx);
    assert!(resting(&core, &leader) > Decimal::ZERO);
    assert_eq!(resting(&core, &alt), Decimal::ZERO);
}

/// A quote of the leader reaches the rule book the moment it arrives: the rule fires, the desk
/// pulls and holds, the log carries what was done and how fast, and the page is told at once.
#[test]
fn a_leaders_quote_fires_the_rule_and_the_desk_reacts_in_milliseconds() {
    let (mut core, mut rx, leader, alt) = desk();
    let mut page = core.ui.subscribe();
    let id = start_chase(&mut core, &alt);
    let leader_chase = start_chase(&mut core, &leader);
    books(&mut core, &leader, &alt);
    plain_order(&mut core, &alt, 24.4);
    pump(&mut core, &mut rx);
    assert!(resting(&core, &alt) > Decimal::ZERO && resting(&core, &leader) > Decimal::ZERO);
    let saved = core
        .on_api(ApiRequest::RulesSave(Box::new(shock_rule(
            &leader,
            &leader,
            hold_both(),
        ))))
        .unwrap();
    assert_eq!(saved["rules"][0]["id"], "r1");
    // the feeds are on (the tests never open the gate of their process)
    core.leaders_sync_as(true);
    core.leaders.follow_for_test(RefVenue::Binance, &leader);
    let quote = |mid: f64| LeaderEvent::Quote {
        venue: RefVenue::Binance,
        coin: leader.clone(),
        bid: mid - 0.5,
        ask: mid + 0.5,
        event_ms: None,
    };
    core.on_leader(quote(60_000.0));
    core.on_leader(quote(60_030.0));
    assert!(core.rule_book.book.rules().len() == 1);
    assert_eq!(
        core.rules_view(now_ms())["log"],
        json!([]),
        "5 bps: nothing yet"
    );
    while page.try_recv().is_ok() {}
    // 16 bps: this quote fires it
    let machine = crate::test_timing::Calibration::begin();
    let started = Instant::now();
    core.on_leader(quote(60_096.0));
    let reaction = started.elapsed();
    let view = core.rules_view(now_ms());
    let log = &view["log"][0];
    assert_eq!(log["rule_id"], "r1", "{view}");
    assert!(
        log["why"].as_str().unwrap().contains("BTC")
            || log["why"].as_str().unwrap().contains("SOAK0")
    );
    let actions = log["actions"].as_array().unwrap();
    assert_eq!(actions[0]["kind"], "cancel_makers");
    assert_eq!(actions[0]["ok"], true, "{actions:?}");
    assert!(
        actions[0]["detail"]
            .as_str()
            .unwrap()
            .contains("ms after the quote"),
        "{actions:?}"
    );
    assert_eq!(actions[1]["kind"], "pause_smart_maker");
    assert!(actions[1]["detail"]
        .as_str()
        .unwrap()
        .contains("held for 10 s"));
    // the desk did what the rule says: the alt's maker and plain order are pulled, every engine held
    settle(&mut core, &mut rx);
    assert!(core.chases[&id].is_paused());
    assert!(
        core.chases[&leader_chase].is_paused(),
        "the pause holds every engine"
    );
    assert_eq!(resting(&core, &alt), Decimal::ZERO);
    // the page heard the rules at once, and the hold shows on the state
    let mut heard = Vec::new();
    while let Ok(text) = page.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        heard.push(message["t"].as_str().unwrap_or_default().to_string());
    }
    assert!(heard.iter().any(|t| t == "rules"), "{heard:?}");
    assert_eq!(view["hold"]["holding"], true);
    // the numbers for the notes: the reaction from the quote to the actions built
    let us = core.anti_snipe.last_reaction_us.unwrap();
    println!(
        "reaction: quote -> cancel and hold requests built: {us} us (whole call {} us)",
        reaction.as_micros()
    );
    // 50 ms as it stands on the gate machine, and times its slowness anywhere else
    machine.within("the quote's handling", reaction, Duration::from_millis(50));
    machine.within(
        "the reaction the rule measured itself",
        Duration::from_micros(us),
        Duration::from_millis(50),
    );
    // the rule fires once: more of the same move does not fire again, and the cooldown holds
    core.on_leader(quote(60_300.0));
    assert_eq!(core.rule_book.book.log().count(), 1);
}

/// With the read-only feeds off the rule shows what it needs and never fires.
#[test]
fn with_the_feeds_off_the_rule_waits_for_them() {
    let (mut core, mut rx, leader, alt) = desk();
    start_chase(&mut core, &alt);
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::RulesSave(Box::new(shock_rule(
        &leader,
        &leader,
        hold_both(),
    ))))
    .unwrap();
    core.leaders_sync_as(false);
    core.leaders.follow_for_test(RefVenue::Binance, &leader);
    for mid in [60_000.0, 60_300.0] {
        core.on_leader(LeaderEvent::Quote {
            venue: RefVenue::Binance,
            coin: leader.clone(),
            bid: mid,
            ask: mid,
            event_ms: None,
        });
    }
    let view = core.rules_view(now_ms());
    assert_eq!(view["rules"][0]["state"]["status"], "needs_feeds", "{view}");
    assert_eq!(
        view["rules"][0]["state"]["detail"],
        "needs Read-Only Market Feeds"
    );
    assert_eq!(view["log"], json!([]));
    assert!(!core.anti_snipe.holds(&leader));
    // the feeds go on: the rule is waiting for quotes, not for the switch
    core.leaders_sync_as(true);
    core.leaders.follow_for_test(RefVenue::Binance, &leader);
    assert_eq!(
        core.rules_view(now_ms())["rules"][0]["state"]["status"],
        "no_data"
    );
}

/// A leader without a counterpart on the venues is refused when the rule is saved.
#[test]
fn a_market_without_a_counterpart_cannot_lead() {
    let (mut core, _rx, leader, _alt) = desk();
    let hip3 = core.universe.markets[1].coin.clone();
    let refused = core
        .on_api(ApiRequest::RulesSave(Box::new(shock_rule(
            &leader,
            &hip3,
            hold_both(),
        ))))
        .unwrap_err();
    assert!(refused.contains("cannot lead a rule"), "{refused}");
    assert!(refused.contains("HIP-3"), "{refused}");
    assert!(core
        .on_api(ApiRequest::RulesSave(Box::new(shock_rule(
            &leader,
            &leader,
            hold_both()
        ))))
        .is_ok());
}

/// A quote of a leader no rule follows (a late one of a dropped feed) is nothing to the desk.
#[test]
fn a_late_quote_of_a_dropped_feed_is_ignored() {
    let (mut core, _rx, leader, _alt) = desk();
    core.leaders_sync_as(true);
    core.on_leader(LeaderEvent::Quote {
        venue: RefVenue::Coinbase,
        coin: leader,
        bid: 1.0,
        ask: 2.0,
        event_ms: None,
    });
    assert_eq!(core.leaders.view(now_ms())["quotes"], 0);
}
