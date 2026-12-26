// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The `reference_move` trigger and the Anti-Snipe actions of the rule book: the window math at the
//! book's level, the edge, the limits that stay, and what never fires while the feeds are off.

use super::*;
use crate::ref_move::{MoveDirection, RefVenue};

const T0: u64 = 1_764_000_000_000;

fn shock(venue: RefVenue, bps: f64, window_ms: u64, direction: MoveDirection) -> Trigger {
    Trigger::ReferenceMove {
        venue,
        coin: "BTC".into(),
        bps,
        window_ms,
        direction,
    }
}

fn snipe_rule(trigger: Trigger, actions: Vec<Action>) -> Rule {
    Rule {
        id: String::new(),
        name: "BTC shock".into(),
        enabled: true,
        coin: "BTC".into(),
        match_: Match::All,
        triggers: vec![trigger],
        actions,
        cooldown_s: 10,
        max_fires_per_hour: 20,
        max_notional_usd: None,
        live: false,
    }
}

fn pulling() -> Vec<Action> {
    vec![
        Action::CancelMakers {
            scope: MakerScope::Alts,
        },
        Action::PauseSmartMaker { seconds: 10 },
    ]
}

fn book_with(rule: Rule) -> RuleBook {
    let mut book = RuleBook::default();
    book.set_reference_allowed(true);
    book.save(rule).unwrap();
    book
}

/// A quote of BTC on `feed` at `t`; the rules have no facts of any market.
fn quote(book: &mut RuleBook, feed: RefVenue, mid: f64, t: u64) -> Vec<Firing> {
    book.on_reference(feed, "BTC", mid, t, |_| None, false)
}

#[test]
fn it_fires_on_the_quote_that_crosses_the_move_and_not_before() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    assert!(quote(&mut book, RefVenue::Binance, 60_000.0, T0).is_empty());
    // 5 bps, then 14 bps: not yet
    assert!(quote(&mut book, RefVenue::Binance, 60_030.0, T0 + 100).is_empty());
    assert!(quote(&mut book, RefVenue::Binance, 60_084.0, T0 + 200).is_empty());
    // 16 bps: this very quote fires it, with the leader it names
    let fired = quote(&mut book, RefVenue::Binance, 60_096.0, T0 + 300);
    assert_eq!(fired.len(), 1);
    let fire = &fired[0];
    assert_eq!(fire.leaders, vec!["BTC".to_string()]);
    assert!(
        fire.why.contains("BTC Binance +16.0 bps in 2000 ms"),
        "{}",
        fire.why
    );
    assert_eq!(fire.actions.len(), 2);
    assert!(fire.actions.iter().all(|p| p.skip.is_none()));
    // still moving: the condition stays true, so no second fire (an edge, not a level)
    assert!(quote(&mut book, RefVenue::Binance, 60_200.0, T0 + 400).is_empty());
    // the tick of the book does not fire it again either
    assert!(book.evaluate(|_| None, false, T0 + 500).is_empty());
}

#[test]
fn exactly_the_move_counts_and_a_hair_less_does_not() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Any, 15.0, 1_000, MoveDirection::Up),
        pulling(),
    ));
    assert!(quote(&mut book, RefVenue::Binance, 10_000.0, T0).is_empty());
    // 14.9 bps of 10,000 is 10,014.9
    assert!(quote(&mut book, RefVenue::Binance, 10_014.9, T0 + 50).is_empty());
    // 15 bps exactly: 10,015 / 10,000 - 1 is 0.0015000000000000013
    assert_eq!(
        quote(&mut book, RefVenue::Binance, 10_015.0, T0 + 100).len(),
        1
    );
}

#[test]
fn a_move_older_than_the_window_is_not_a_move() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    quote(&mut book, RefVenue::Binance, 60_000.0, T0);
    // the climb was slow: 20 bps in 2.8 s, never 15 within any 2 s
    for (i, mid) in [60_030.0, 60_060.0, 60_090.0, 60_120.0].iter().enumerate() {
        let fired = quote(
            &mut book,
            RefVenue::Binance,
            *mid,
            T0 + 700 * (i as u64 + 1),
        );
        assert!(fired.is_empty(), "step {i}: {fired:?}");
    }
}

#[test]
fn the_direction_and_the_venue_are_respected() {
    // a fall does not fire an `up` rule; an `either` one takes both
    let mut up = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    let mut either = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Either),
        pulling(),
    ));
    for book in [&mut up, &mut either] {
        quote(book, RefVenue::Binance, 60_000.0, T0);
    }
    assert!(quote(&mut up, RefVenue::Binance, 59_900.0, T0 + 200).is_empty());
    let fired = quote(&mut either, RefVenue::Binance, 59_900.0, T0 + 200);
    assert_eq!(fired.len(), 1);
    assert!(fired[0].why.contains("-16.7 bps"), "{}", fired[0].why);
    // a rule on Binance never reads Coinbase's quotes
    let mut binance = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    quote(&mut binance, RefVenue::Coinbase, 60_000.0, T0);
    assert!(quote(&mut binance, RefVenue::Coinbase, 60_200.0, T0 + 100).is_empty());
    // `any` reads whichever moves
    let mut any = book_with(snipe_rule(
        shock(RefVenue::Any, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    quote(&mut any, RefVenue::Coinbase, 60_000.0, T0);
    assert_eq!(
        quote(&mut any, RefVenue::Coinbase, 60_200.0, T0 + 100).len(),
        1
    );
    // another leader's quote is nothing to a BTC rule
    let mut other = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    other.on_reference(RefVenue::Binance, "ETH", 3_000.0, T0, |_| None, false);
    assert!(other
        .on_reference(RefVenue::Binance, "ETH", 3_100.0, T0 + 100, |_| None, false)
        .is_empty());
}

#[test]
fn with_the_feeds_off_it_never_fires_and_says_what_it_needs() {
    let mut book = RuleBook::default();
    book.save(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ))
    .unwrap();
    assert!(!book.reference_allowed());
    // quotes handed to a book whose feeds are off are ignored
    assert!(quote(&mut book, RefVenue::Binance, 60_000.0, T0).is_empty());
    assert!(quote(&mut book, RefVenue::Binance, 61_000.0, T0 + 100).is_empty());
    assert!(book.evaluate(|_| None, false, T0 + 200).is_empty());
    let view = &book.views(T0 + 200)[0];
    assert_eq!(view.state.status, "needs_feeds");
    assert_eq!(view.state.detail, "needs Read-Only Market Feeds");
    assert_eq!(view.state.truth, vec![None]);
    assert_eq!(view.state.readings[0], "needs Read-Only Market Feeds");
    // switched on: no memory of the quotes of before (they were never kept), a move is a new one
    book.set_reference_allowed(true);
    assert_eq!(book.views(T0 + 300)[0].state.status, "no_data");
    assert!(quote(&mut book, RefVenue::Binance, 61_000.0, T0 + 300).is_empty());
    assert_eq!(
        quote(&mut book, RefVenue::Binance, 61_200.0, T0 + 400).len(),
        1
    );
    // switched off again: the tracks are forgotten, so a later move starts from nothing
    book.set_reference_allowed(false);
    book.set_reference_allowed(true);
    assert!(quote(&mut book, RefVenue::Binance, 61_600.0, T0 + 500).is_empty());
}

#[test]
fn the_limits_of_a_rule_stay() {
    let mut book = book_with(Rule {
        cooldown_s: 5,
        max_fires_per_hour: 2,
        ..snipe_rule(
            shock(RefVenue::Binance, 15.0, 1_000, MoveDirection::Up),
            pulling(),
        )
    });
    let feed = |book: &mut RuleBook, mid: f64, t: u64| quote(book, RefVenue::Binance, mid, t).len();
    let mut fires = 0;
    // shock one
    fires += feed(&mut book, 60_000.0, T0);
    fires += feed(&mut book, 60_100.0, T0 + 100);
    assert_eq!(fires, 1);
    // the price falls back, and shocks again 2 s later: the cooldown (5 s) holds it
    fires += feed(&mut book, 59_990.0, T0 + 1_500);
    fires += feed(&mut book, 60_100.0, T0 + 2_000);
    assert_eq!(fires, 1, "cooling down");
    let held = &book.views(T0 + 2_100)[0];
    assert_eq!(held.state.status, "cooling");
    // after the cooldown a new shock fires, and the hourly count (2) ends it
    fires += feed(&mut book, 59_990.0, T0 + 6_000);
    fires += feed(&mut book, 60_100.0, T0 + 6_100);
    assert_eq!(fires, 2);
    fires += feed(&mut book, 59_990.0, T0 + 20_000);
    fires += feed(&mut book, 60_100.0, T0 + 20_100);
    assert_eq!(fires, 2, "two fires in the hour is the most");
    assert_eq!(book.views(T0 + 20_200)[0].state.status, "capped");
}

#[test]
fn on_a_live_desk_the_new_actions_run_only_for_a_rule_armed_for_live() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    quote(&mut book, RefVenue::Binance, 60_000.0, T0);
    let fired = book.on_reference(RefVenue::Binance, "BTC", 60_200.0, T0 + 100, |_| None, true);
    assert_eq!(fired.len(), 1);
    for planned in &fired[0].actions {
        assert_eq!(
            planned.skip.as_deref(),
            Some("not armed for live: alerted instead")
        );
    }
    // armed: they run
    let mut armed = book_with(Rule {
        live: true,
        ..snipe_rule(
            shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
            pulling(),
        )
    });
    quote(&mut armed, RefVenue::Binance, 60_000.0, T0);
    let fired = armed.on_reference(RefVenue::Binance, "BTC", 60_200.0, T0 + 100, |_| None, true);
    assert!(fired[0].actions.iter().all(|p| p.skip.is_none()));
    assert!(Action::CancelMakers {
        scope: MakerScope::All
    }
    .touches_exchange());
    assert!(Action::PauseSmartMaker { seconds: 5 }.touches_exchange());
    assert_eq!(
        Action::PauseSmartMaker { seconds: 5 }.notional_usd(),
        0.0,
        "no dollars of its own"
    );
}

#[test]
fn another_trigger_of_the_rule_is_judged_on_the_facts_the_desk_hands() {
    // "BTC shock and I am long ETH": the facts are the rule's own market's
    let mut rule = snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Down),
        pulling(),
    );
    rule.coin = "ETH".into();
    rule.triggers.push(Trigger::Position {
        state: PositionState::Long,
    });
    let flat = Facts {
        position: Some(0.0),
        ..Facts::default()
    };
    let long = Facts {
        position: Some(2.0),
        ..Facts::default()
    };
    let mut book = book_with(rule);
    quote(&mut book, RefVenue::Binance, 60_000.0, T0);
    // the shock with no position: the rule does not fire ...
    let fired = book.on_reference(
        RefVenue::Binance,
        "BTC",
        59_800.0,
        T0 + 100,
        |_| Some(&flat),
        false,
    );
    assert!(fired.is_empty());
    // ... and with no facts of ETH at all it is unknown, not true
    let unknown = book.on_reference(
        RefVenue::Binance,
        "BTC",
        59_790.0,
        T0 + 150,
        |_| None,
        false,
    );
    assert!(unknown.is_empty());
    assert_eq!(book.views(T0 + 160)[0].state.now, None);
    // long: the same shock, a moment later, fires (the move is still on)
    let fired = book.on_reference(
        RefVenue::Binance,
        "BTC",
        59_780.0,
        T0 + 200,
        |_| Some(&long),
        false,
    );
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].coin, "ETH");
}

#[test]
fn the_tick_and_the_quote_share_one_edge() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ));
    quote(&mut book, RefVenue::Binance, 60_000.0, T0);
    // the quote arrives; the book's own tick comes before the next quote
    assert_eq!(
        quote(&mut book, RefVenue::Binance, 60_200.0, T0 + 50).len(),
        1
    );
    assert!(book.evaluate(|_| None, false, T0 + 60).is_empty());
    // the window still holds the move a second later, and it is still one fire
    assert!(book.evaluate(|_| None, false, T0 + 1_000).is_empty());
    assert_eq!(book.views(T0 + 1_000)[0].state.fires_hour, 1);
}

#[test]
fn the_rule_book_follows_the_leaders_of_its_enabled_rules() {
    let mut book = RuleBook::default();
    assert!(book.leaders().is_empty());
    book.save(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    ))
    .unwrap();
    let mut eth = snipe_rule(
        shock(RefVenue::Any, 20.0, 2_000, MoveDirection::Either),
        pulling(),
    );
    eth.triggers = vec![Trigger::ReferenceMove {
        venue: RefVenue::Any,
        coin: "ETH".into(),
        bps: 20.0,
        window_ms: 2_000,
        direction: MoveDirection::Either,
    }];
    eth.coin = "ETH".into();
    let eth = book.save(eth).unwrap();
    let leaders = book.leaders();
    // `any` is the four venues
    assert_eq!(leaders.len(), 1 + 4);
    assert!(leaders.contains(&(RefVenue::Binance, "BTC".to_string())));
    assert!(leaders.contains(&(RefVenue::Okx, "ETH".to_string())));
    // a rule switched off follows nothing
    book.enable(&eth.id, false).unwrap();
    assert_eq!(book.leaders(), vec![(RefVenue::Binance, "BTC".to_string())]);
}

#[test]
fn no_more_than_a_few_leading_markets() {
    let mut book = RuleBook::default();
    for coin in ["BTC", "ETH", "SOL"] {
        let mut rule = snipe_rule(
            shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
            pulling(),
        );
        rule.triggers = vec![Trigger::ReferenceMove {
            venue: RefVenue::Binance,
            coin: coin.into(),
            bps: 15.0,
            window_ms: 2_000,
            direction: MoveDirection::Up,
        }];
        book.save(rule).unwrap();
    }
    let mut fourth = snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    );
    fourth.triggers = vec![Trigger::ReferenceMove {
        venue: RefVenue::Binance,
        coin: "HYPE".into(),
        bps: 15.0,
        window_ms: 2_000,
        direction: MoveDirection::Up,
    }];
    let refused = book.save(fourth.clone()).unwrap_err();
    assert!(refused.contains("at most 3 leading markets"), "{refused}");
    // switched off, it is no feed: saved
    fourth.enabled = false;
    assert!(book.save(fourth).is_ok());
}

#[test]
fn the_new_triggers_and_actions_are_checked() {
    let ok = snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
        pulling(),
    );
    assert!(ok.clone().checked().is_ok());
    let bad = |trigger: Trigger| {
        Rule {
            triggers: vec![trigger],
            ..ok.clone()
        }
        .checked()
        .unwrap_err()
    };
    assert!(bad(shock(RefVenue::Binance, 0.5, 2_000, MoveDirection::Up)).contains("bps"));
    assert!(bad(shock(RefVenue::Binance, 2_001.0, 2_000, MoveDirection::Up)).contains("bps"));
    assert!(bad(shock(RefVenue::Binance, f64::NAN, 2_000, MoveDirection::Up)).contains("bps"));
    assert!(bad(shock(RefVenue::Binance, 15.0, 99, MoveDirection::Up)).contains("100 ms"));
    assert!(bad(shock(RefVenue::Binance, 15.0, 30_001, MoveDirection::Up)).contains("30 s"));
    for coin in ["", "BTC-USD", "xyz:NVDA", "B T C", "AAAAAAAAAAAAAAAAAAAAA"] {
        let trigger = Trigger::ReferenceMove {
            venue: RefVenue::Binance,
            coin: coin.into(),
            bps: 15.0,
            window_ms: 2_000,
            direction: MoveDirection::Up,
        };
        assert!(bad(trigger).contains("leading market"), "{coin}");
    }
    for seconds in [0, 301] {
        let refused = Rule {
            actions: vec![Action::PauseSmartMaker { seconds }],
            ..ok.clone()
        }
        .checked()
        .unwrap_err();
        assert!(refused.contains("1 to 300 s"), "{refused}");
    }
    for seconds in [1, 300] {
        assert!(Rule {
            actions: vec![Action::PauseSmartMaker { seconds }],
            ..ok.clone()
        }
        .checked()
        .is_ok());
    }
}

#[test]
fn the_rules_read_and_write_the_json_the_page_sends() {
    let json = r#"{
        "name": "BTC shock (Binance)", "coin": "BTC",
        "triggers": [{"kind": "reference_move", "venue": "binance", "coin": "BTC", "bps": 15, "window_ms": 2000, "direction": "up"}],
        "actions": [{"kind": "cancel_makers", "scope": "alts"}, {"kind": "pause_smart_maker", "seconds": 10}],
        "cooldown_s": 10, "max_fires_per_hour": 20
    }"#;
    let rule: Rule = serde_json::from_str(json).unwrap();
    assert!(rule.needs_reference());
    assert_eq!(rule.leaders(), vec!["BTC".to_string()]);
    assert_eq!(
        rule.actions,
        vec![
            Action::CancelMakers {
                scope: MakerScope::Alts
            },
            Action::PauseSmartMaker { seconds: 10 }
        ]
    );
    let back: Rule = serde_json::from_str(&serde_json::to_string(&rule).unwrap()).unwrap();
    assert_eq!(back, rule);
    assert_eq!(rule.actions[0].kind(), "cancel_makers");
    assert_eq!(rule.actions[1].kind(), "pause_smart_maker");
    assert_eq!(rule.actions[0].label(), "cancel makers on the alts");
    assert_eq!(rule.actions[1].label(), "pause Smart Maker 10 s");
    // a venue or a scope nobody knows is refused when the file is read
    assert!(serde_json::from_str::<Rule>(&json.replace("binance", "kraken")).is_err());
    assert!(serde_json::from_str::<Rule>(&json.replace("alts", "everything")).is_err());
}

/// A quote of BTC on `feed` that the venue stamped with `event` and that reached the desk at `t`.
fn timed_quote(book: &mut RuleBook, feed: RefVenue, mid: f64, t: u64, event: u64) -> Vec<Firing> {
    book.on_reference_at(feed, "BTC", mid, t, Some(event), |_| None, false)
}

/// Binance's futures `bookTicker` stamps its quotes (`E`). A socket that stalls for four seconds
/// and then delivers the backlog within milliseconds - a slow 20 bps drift - does not fire the
/// BTC shock rule (15 bps in 2 s): the rule counts its window on the venue's clock, where the
/// drift is 10 bps in two seconds.
#[test]
fn a_buffered_backlog_with_old_event_times_raises_no_alarm() {
    let mut book = book_with(snipe_rule(
        shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Either),
        pulling(),
    ));
    for i in 0..40u64 {
        let at = T0 + i * 25;
        assert!(timed_quote(&mut book, RefVenue::Binance, 60_000.0, at, at - 40).is_empty());
    }
    let backlog = [
        (1_000, 60_000.0),
        (1_700, 60_018.0),
        (2_400, 60_036.0),
        (3_100, 60_060.0),
        (3_800, 60_084.0),
        (4_500, 60_108.0),
        (4_960, 60_120.0),
    ];
    let mut fired = 0;
    for (i, (event, mid)) in backlog.into_iter().enumerate() {
        let arrival = T0 + 5_000 + i as u64;
        fired += timed_quote(&mut book, RefVenue::Binance, mid, arrival, T0 + event).len();
    }
    assert_eq!(fired, 0, "20 bps over four seconds is no 15 bps in two");
    // the tick of the rule book right after the burst does not fire it either
    assert!(book.evaluate(|_| None, false, T0 + 5_100).is_empty());
}

/// A real impulse right after a pause fires on the frame that crosses the move, with no blind
/// interval: three fresh quotes within 10 ms, 16 bps up. The same quotes on a stream without a
/// venue time (the old spot feed) are held back for 250 ms.
#[test]
fn a_real_impulse_after_a_pause_fires_at_once_on_event_time() {
    let rule = || {
        snipe_rule(
            shock(RefVenue::Binance, 15.0, 2_000, MoveDirection::Up),
            pulling(),
        )
    };
    let impulse = [(5_000u64, 60_000.0), (5_005, 60_048.0), (5_010, 60_096.0)];

    let mut timed = book_with(rule());
    for i in 0..40u64 {
        let at = T0 + i * 25;
        timed_quote(&mut timed, RefVenue::Binance, 60_000.0, at, at - 40);
    }
    let mut fired_at = None;
    for (at, mid) in impulse {
        let fired = timed_quote(&mut timed, RefVenue::Binance, mid, T0 + at, T0 + at - 40);
        if !fired.is_empty() && fired_at.is_none() {
            fired_at = Some(at);
            assert!(
                fired[0].why.contains("BTC Binance +16.0 bps"),
                "{}",
                fired[0].why
            );
        }
    }
    assert_eq!(
        fired_at,
        Some(5_010),
        "on the quote that crosses 15 bps, 10 ms in"
    );

    let mut untimed = book_with(rule());
    for i in 0..40u64 {
        quote(&mut untimed, RefVenue::Binance, 60_000.0, T0 + i * 25);
    }
    let mut early = 0;
    for (at, mid) in impulse {
        early += quote(&mut untimed, RefVenue::Binance, mid, T0 + at).len();
    }
    assert_eq!(early, 0, "without a venue time the desk waits out 250 ms");
}
