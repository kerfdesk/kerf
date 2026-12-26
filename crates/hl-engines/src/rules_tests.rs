// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

const T0: u64 = 1_764_000_000_000;

fn obi_rule(value: f64) -> Rule {
    Rule {
        id: String::new(),
        name: "bids lean".into(),
        enabled: true,
        coin: "BTC".into(),
        match_: Match::All,
        triggers: vec![Trigger::ObiAbove { value }],
        actions: vec![Action::Alert { text: None }],
        cooldown_s: 60,
        max_fires_per_hour: 4,
        max_notional_usd: None,
        live: false,
    }
}

fn buying(usd: f64, cap: f64) -> Rule {
    Rule {
        actions: vec![Action::SmartMaker {
            side: Side::Buy,
            usd,
            offset_ticks: 0,
            stop_pct: Some(1.0),
            reduce_only: false,
        }],
        max_notional_usd: Some(cap),
        cooldown_s: 0,
        max_fires_per_hour: 60,
        ..obi_rule(0.3)
    }
}

fn facts(obi: f64) -> Facts {
    Facts {
        mid: Some(60_000.0),
        spread_bps: Some(0.2),
        obi: Some(obi),
        vpin: Some(0.4),
        position: Some(0.0),
        ..Facts::default()
    }
}

/// Runs one evaluation with `f` as the facts of every market.
fn run(book: &mut RuleBook, f: &Facts, live: bool, now: u64) -> Vec<Firing> {
    book.evaluate(|_| Some(f), live, now)
}

#[test]
fn rules_out_of_range_are_refused_with_the_reason() {
    let ok = obi_rule(0.3);
    assert!(ok.clone().checked().is_ok());
    let cases: Vec<(Rule, &str)> = vec![
        (
            Rule {
                name: " ".into(),
                ..ok.clone()
            },
            "name",
        ),
        (
            Rule {
                coin: "".into(),
                ..ok.clone()
            },
            "market",
        ),
        (
            Rule {
                triggers: vec![],
                ..ok.clone()
            },
            "triggers",
        ),
        (
            Rule {
                triggers: vec![Trigger::ObiAbove { value: 0.1 }; 7],
                ..ok.clone()
            },
            "triggers",
        ),
        (
            Rule {
                actions: vec![],
                ..ok.clone()
            },
            "actions",
        ),
        (
            Rule {
                cooldown_s: 86_401,
                ..ok.clone()
            },
            "cooldown",
        ),
        (
            Rule {
                max_fires_per_hour: 0,
                ..ok.clone()
            },
            "times an hour",
        ),
        (
            Rule {
                max_fires_per_hour: 61,
                ..ok.clone()
            },
            "times an hour",
        ),
        (
            Rule {
                triggers: vec![Trigger::ObiAbove { value: 1.5 }],
                ..ok.clone()
            },
            "-1 to 1",
        ),
        (
            Rule {
                triggers: vec![Trigger::VpinAbove { value: f64::NAN }],
                ..ok.clone()
            },
            "VPIN",
        ),
        (
            Rule {
                triggers: vec![Trigger::PriceBelow { px: 0.0 }],
                ..ok.clone()
            },
            "price",
        ),
        (
            Rule {
                triggers: vec![Trigger::WhalePrint {
                    min_usd: 5_000.0,
                    side: PrintSide::Any,
                    intents: vec![],
                }],
                ..ok.clone()
            },
            "$10,000",
        ),
        (
            Rule {
                triggers: vec![Trigger::MagnetNear {
                    within_bps: 0.0,
                    min_usd: 0.0,
                    side: MagnetSide::Any,
                }],
                ..ok.clone()
            },
            "bps",
        ),
        (
            Rule {
                triggers: vec![Trigger::TimeBetween {
                    from: "25:00".into(),
                    to: "01:00".into(),
                }],
                ..ok.clone()
            },
            "HH:MM",
        ),
        (
            Rule {
                triggers: vec![Trigger::TimeBetween {
                    from: "08:00".into(),
                    to: "08:00".into(),
                }],
                ..ok.clone()
            },
            "two different",
        ),
        (
            Rule {
                triggers: vec![Trigger::News {
                    keywords: vec![],
                    window_s: 60,
                }],
                ..ok.clone()
            },
            "keywords",
        ),
        (
            Rule {
                triggers: vec![Trigger::News {
                    keywords: vec!["etf".into()],
                    window_s: 1,
                }],
                ..ok.clone()
            },
            "5 to 600",
        ),
        (
            Rule {
                actions: vec![Action::Alert {
                    text: Some("x".repeat(121)),
                }],
                ..ok.clone()
            },
            "120",
        ),
        (
            Rule {
                max_notional_usd: None,
                ..buying(100.0, 500.0)
            },
            "Max notional",
        ),
        (buying(5.0, 500.0), "$10 or more"),
        (buying(600.0, 500.0), "more than Max notional"),
        (
            Rule {
                actions: vec![Action::SmartMaker {
                    side: Side::Buy,
                    usd: 100.0,
                    offset_ticks: 30,
                    stop_pct: None,
                    reduce_only: false,
                }],
                ..buying(100.0, 500.0)
            },
            "ticks",
        ),
        (
            Rule {
                actions: vec![Action::SmartMaker {
                    side: Side::Buy,
                    usd: 100.0,
                    offset_ticks: 0,
                    stop_pct: Some(80.0),
                    reduce_only: false,
                }],
                ..buying(100.0, 500.0)
            },
            "stop",
        ),
        (
            Rule {
                actions: vec![Action::ClosePosition {
                    fraction: 0.0,
                    maker: true,
                }],
                ..ok.clone()
            },
            "1% to 100%",
        ),
    ];
    for (rule, words) in cases {
        let error = rule.clone().checked().expect_err(&format!("{rule:?}"));
        assert!(error.contains(words), "{error} should say {words}");
    }
}

#[test]
fn a_rule_fires_on_the_edge_not_on_every_evaluation() {
    let mut book = RuleBook::default();
    let rule = book
        .save(Rule {
            cooldown_s: 0,
            ..obi_rule(0.3)
        })
        .unwrap();
    assert_eq!(rule.id, "r1");
    assert!(run(&mut book, &facts(0.1), false, T0).is_empty());
    let fired = run(&mut book, &facts(0.5), false, T0 + 250);
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].why, "OBI +0.50");
    assert!(fired[0].actions.iter().all(|a| a.skip.is_none()));
    // still true: no second fire
    for k in 2..10 {
        assert!(run(&mut book, &facts(0.6), false, T0 + k * 250).is_empty());
    }
    // false, then true again: fires again
    assert!(run(&mut book, &facts(0.0), false, T0 + 3_000).is_empty());
    assert_eq!(run(&mut book, &facts(0.4), false, T0 + 3_250).len(), 1);
    let view = &book.views(T0 + 3_300)[0];
    assert_eq!(view.state.fires_hour, 2);
    assert_eq!(view.state.truth, vec![Some(true)]);
    // it only alerts, which needs no arming: armed on either desk
    assert_eq!(view.state.status, "armed");
    assert_eq!(book.views_on(T0 + 3_300, true)[0].state.status, "armed");
}

/// `armed` is said only by a rule that would act for real: armed for a live desk, or one whose
/// actions never reach the exchange. Whatever stands above `dry` in the list still wins.
#[test]
fn a_rule_that_is_not_armed_for_live_is_dry_and_never_armed() {
    let mut book = RuleBook::default();
    // two rules that send an order, one of them armed for a live desk, and one that only alerts
    let armed = book
        .save(Rule {
            live: true,
            ..buying(100.0, 1_000.0)
        })
        .unwrap();
    let dry = book
        .save(Rule {
            name: "not armed".into(),
            ..buying(100.0, 1_000.0)
        })
        .unwrap();
    let alerting = book
        .save(Rule {
            cooldown_s: 0,
            name: "alert only".into(),
            ..obi_rule(0.3)
        })
        .unwrap();
    // before the first evaluation nobody is armed or dry yet
    assert!(book.views(T0).iter().all(|v| v.state.status == "no_data"));
    run(&mut book, &facts(0.1), false, T0);
    let status = |book: &RuleBook, id: &str, desk_live: bool| {
        let views = book.views_on(T0 + 1, desk_live);
        let view = views.iter().find(|v| v.rule.id == id).unwrap();
        (view.state.status, view.state.detail.clone())
    };
    for desk_live in [false, true] {
        assert_eq!(status(&book, &armed.id, desk_live).0, "armed");
        assert_eq!(status(&book, &alerting.id, desk_live).0, "armed");
    }
    assert_eq!(status(&book, &dry.id, true), ("dry", DRY_LIVE.to_string()));
    assert_eq!(
        status(&book, &dry.id, false),
        ("dry", DRY_PAPER.to_string())
    );
    // paused and off stand above it
    book.pause(true, Some("CANCEL ALL paused the rules".into()));
    assert_eq!(
        status(&book, &dry.id, true),
        ("paused", "CANCEL ALL paused the rules".to_string())
    );
    book.pause(false, None);
    book.enable(&dry.id, false).unwrap();
    assert_eq!(status(&book, &dry.id, true).0, "off");
}

#[test]
fn the_cooldown_and_the_hourly_count_let_an_edge_go() {
    let mut book = RuleBook::default();
    book.save(Rule {
        cooldown_s: 30,
        max_fires_per_hour: 2,
        ..obi_rule(0.3)
    })
    .unwrap();
    let mut t = T0;
    /// The condition false, then true a second later: how many fires that made.
    fn edge(book: &mut RuleBook, t: &mut u64) -> usize {
        run(book, &facts(0.0), false, *t);
        *t += 1_000;
        let n = run(book, &facts(0.5), false, *t).len();
        *t += 1_000;
        n
    }
    assert_eq!(edge(&mut book, &mut t), 1);
    // inside the cooldown: let go, and not fired later while it stays true
    assert_eq!(edge(&mut book, &mut t), 0);
    assert_eq!(book.views(t)[0].state.status, "cooling");
    t += 30_000;
    assert!(run(&mut book, &facts(0.5), false, t).is_empty());
    assert_eq!(edge(&mut book, &mut t), 1);
    t += 31_000;
    // two fires this hour: the third edge is let go
    assert_eq!(edge(&mut book, &mut t), 0);
    assert_eq!(book.views(t)[0].state.status, "capped");
    // an hour after the first fire the count slides
    t = T0 + 3_600_000 + 2_000;
    assert_eq!(edge(&mut book, &mut t), 1);
}

#[test]
fn the_hourly_notional_cap_skips_what_would_pass_it() {
    let mut book = RuleBook::default();
    book.save(buying(200.0, 500.0)).unwrap();
    let mut sent = 0;
    for k in 0..6u64 {
        run(&mut book, &facts(0.0), false, T0 + k * 10_000);
        let fired = run(&mut book, &facts(0.5), false, T0 + k * 10_000 + 1);
        assert_eq!(fired.len(), 1);
        let planned = &fired[0].actions[0];
        match &planned.skip {
            None => sent += 1,
            Some(why) => assert!(why.contains("Max notional $500")),
        }
    }
    assert_eq!(sent, 2, "two $200 orders fit $500, the third would not");
    assert_eq!(book.views(T0 + 60_000)[0].state.notional_hour, 400.0);
    // an hour later there is room again
    let later = T0 + 3_600_000 + 20_000;
    run(&mut book, &facts(0.0), false, later);
    let fired = run(&mut book, &facts(0.5), false, later + 1);
    assert!(fired[0].actions[0].skip.is_none());
}

#[test]
fn on_a_live_desk_only_a_rule_armed_for_live_touches_the_exchange() {
    let mut rule = buying(100.0, 500.0);
    rule.actions.push(Action::Alert { text: None });
    rule.actions.push(Action::CancelOrders {});
    let mut book = RuleBook::default();
    book.save(rule.clone()).unwrap();
    run(&mut book, &facts(0.0), true, T0);
    let fired = run(&mut book, &facts(0.5), true, T0 + 1);
    let skips: Vec<bool> = fired[0].actions.iter().map(|a| a.skip.is_some()).collect();
    assert_eq!(skips, vec![true, false, true]);
    assert!(fired[0].actions[0]
        .skip
        .as_ref()
        .unwrap()
        .contains("not armed for live"));
    // nothing was sent: the cap is untouched
    assert_eq!(book.views(T0 + 2)[0].state.notional_hour, 0.0);
    // armed for live: carried out; the same rule in paper always is
    let mut armed = RuleBook::default();
    armed
        .save(Rule {
            live: true,
            ..rule.clone()
        })
        .unwrap();
    run(&mut armed, &facts(0.0), true, T0);
    assert!(run(&mut armed, &facts(0.5), true, T0 + 1)[0]
        .actions
        .iter()
        .all(|a| a.skip.is_none()));
    let mut paper = RuleBook::default();
    paper.save(rule).unwrap();
    run(&mut paper, &facts(0.0), false, T0);
    assert!(run(&mut paper, &facts(0.5), false, T0 + 1)[0]
        .actions
        .iter()
        .all(|a| a.skip.is_none()));
}

#[test]
fn paused_rules_keep_watching_and_never_fire() {
    let mut book = RuleBook::default();
    book.save(Rule {
        cooldown_s: 0,
        ..obi_rule(0.3)
    })
    .unwrap();
    book.pause(true, Some("FLATTEN ALL paused the rules".into()));
    run(&mut book, &facts(0.0), false, T0);
    assert!(run(&mut book, &facts(0.5), false, T0 + 1).is_empty());
    let view = &book.views(T0 + 2)[0];
    assert_eq!(
        (
            view.state.status,
            view.state.detail.as_str(),
            view.state.now
        ),
        ("paused", "FLATTEN ALL paused the rules", Some(true))
    );
    // resumed while the condition holds: it waits for the next edge
    book.pause(false, None);
    assert!(book.paused_reason().is_none());
    assert!(run(&mut book, &facts(0.6), false, T0 + 3).is_empty());
    run(&mut book, &facts(0.0), false, T0 + 4);
    assert_eq!(run(&mut book, &facts(0.5), false, T0 + 5).len(), 1);
}

#[test]
fn all_and_any_and_missing_data() {
    let mut rule = obi_rule(0.3);
    rule.triggers.push(Trigger::VpinAbove { value: 0.6 });
    rule.cooldown_s = 0;
    let mut book = RuleBook::default();
    book.save(rule.clone()).unwrap();
    // VPIN without a value: the ALL rule has no answer, and does not fire
    let mut f = facts(0.5);
    f.vpin = None;
    assert!(run(&mut book, &f, false, T0).is_empty());
    let view = &book.views(T0)[0];
    assert_eq!(view.state.now, None);
    assert_eq!(view.state.status, "no_data");
    assert_eq!(view.state.detail, "VPIN has no value yet");
    f.vpin = Some(0.7);
    let fired = run(&mut book, &f, false, T0 + 1);
    assert_eq!(fired[0].why, "OBI +0.50 · VPIN 0.70");
    // ANY: one is enough, even with the other unknown
    let mut any = RuleBook::default();
    any.save(Rule {
        match_: Match::Any,
        ..rule
    })
    .unwrap();
    let mut g = facts(0.0);
    g.vpin = None;
    run(&mut any, &g, false, T0);
    assert_eq!(any.views(T0)[0].state.now, None);
    g.obi = Some(0.9);
    assert_eq!(run(&mut any, &g, false, T0 + 1).len(), 1);
    // a market the desk knows nothing of
    let mut blind = RuleBook::default();
    blind.save(obi_rule(0.3)).unwrap();
    assert!(blind.evaluate(|_| None, false, T0).is_empty());
    assert_eq!(
        blind.views(T0)[0].state.detail,
        "no data for this market yet"
    );
}

#[test]
fn each_trigger_reads_its_facts() {
    let now = T0 + 100_000;
    let mut f = facts(0.0);
    f.xray = true;
    f.prints = vec![
        PrintFact {
            at_ms: now - 2_000,
            usd: 300_000.0,
            buy: false,
            intent: Some(Intent::OpenShort),
        },
        PrintFact {
            at_ms: now - 30_000,
            usd: 900_000.0,
            buy: true,
            intent: Some(Intent::OpenLong),
        },
    ];
    f.magnets = vec![
        MagnetFact {
            longs: true,
            usd: 2_000_000.0,
            distance_bps: -80.0,
        },
        MagnetFact {
            longs: false,
            usd: 400_000.0,
            distance_bps: 30.0,
        },
    ];
    f.absorbed(BookSide::Bid, now - 1_000);
    f.absorbed(BookSide::Ask, now - 9_000);
    f.funding_bps_per_hour = Some(0.125);
    f.news_allowed = true;
    f.news = vec![NewsFact {
        at_ms: now - 20_000,
        text: "sec approves spot etf options".into(),
        coins: vec!["BTC".into()],
    }];
    let holds = |t: Trigger| t.eval(&f, "BTC", now).0;
    let whale = |min_usd: f64, side: PrintSide, intents: Vec<Intent>| Trigger::WhalePrint {
        min_usd,
        side,
        intents,
    };
    // the $900k buy is 30 s old: outside the 10 s window
    assert_eq!(holds(whale(100_000.0, PrintSide::Buy, vec![])), Some(false));
    assert_eq!(holds(whale(100_000.0, PrintSide::Sell, vec![])), Some(true));
    assert_eq!(holds(whale(500_000.0, PrintSide::Any, vec![])), Some(false));
    assert_eq!(
        holds(whale(100_000.0, PrintSide::Any, vec![Intent::CloseShort])),
        Some(false)
    );
    assert_eq!(
        holds(whale(100_000.0, PrintSide::Any, vec![Intent::OpenShort])),
        Some(true)
    );
    assert_eq!(
        whale(100_000.0, PrintSide::Any, vec![])
            .eval(&f, "BTC", now)
            .1,
        "sell $300k OPEN SHORT"
    );
    let magnet = |within_bps: f64, min_usd: f64, side: MagnetSide| Trigger::MagnetNear {
        within_bps,
        min_usd,
        side,
    };
    assert_eq!(holds(magnet(50.0, 0.0, MagnetSide::Any)), Some(true));
    assert_eq!(holds(magnet(50.0, 0.0, MagnetSide::Longs)), Some(false));
    assert_eq!(
        holds(magnet(100.0, 1_000_000.0, MagnetSide::Longs)),
        Some(true)
    );
    assert_eq!(
        holds(magnet(100.0, 5_000_000.0, MagnetSide::Any)),
        Some(false)
    );
    // the ask absorption is 9 s old: past the 5 s window
    assert_eq!(
        holds(Trigger::Absorption {
            side: AbsorbSide::Bid
        }),
        Some(true)
    );
    assert_eq!(
        holds(Trigger::Absorption {
            side: AbsorbSide::Ask
        }),
        Some(false)
    );
    assert_eq!(
        holds(Trigger::FundingAbove { bps_per_hour: 0.1 }),
        Some(true)
    );
    assert_eq!(
        holds(Trigger::FundingBelow { bps_per_hour: 0.1 }),
        Some(false)
    );
    assert_eq!(holds(Trigger::SpreadBelow { bps: 0.5 }), Some(true));
    assert_eq!(holds(Trigger::PriceAbove { px: 59_000.0 }), Some(true));
    assert_eq!(
        holds(Trigger::Position {
            state: PositionState::Flat
        }),
        Some(true)
    );
    assert_eq!(holds(Trigger::PnlBelow { usd: -10.0 }), Some(false));
    let news = |words: &[&str], window_s: u64| Trigger::News {
        keywords: words.iter().map(|w| w.to_string()).collect(),
        window_s,
    };
    assert_eq!(holds(news(&["ETF"], 60)), Some(true));
    assert_eq!(holds(news(&["hack"], 60)), Some(false));
    assert_eq!(holds(news(&["etf"], 10)), Some(false));
    // an item naming its markets matches only those
    assert_eq!(news(&["etf"], 60).eval(&f, "ETH", now).0, Some(false));
    // X-Ray not reading the market, the position not read, news not allowed: no answer
    let mut blind = f.clone();
    blind.xray = false;
    blind.position = None;
    blind.news_allowed = false;
    for t in [
        whale(100_000.0, PrintSide::Any, vec![]),
        magnet(50.0, 0.0, MagnetSide::Any),
        Trigger::Position {
            state: PositionState::Flat,
        },
        Trigger::PnlAbove { usd: 0.0 },
        news(&["etf"], 60),
    ] {
        assert_eq!(t.eval(&blind, "BTC", now).0, None, "{t:?}");
    }
    // a position and its P&L
    let mut long = f.clone();
    long.position = Some(0.5);
    long.upnl = Some(-42.0);
    assert_eq!(
        Trigger::PnlBelow { usd: -40.0 }.eval(&long, "BTC", now).0,
        Some(true)
    );
    assert_eq!(
        Trigger::Position {
            state: PositionState::Long
        }
        .eval(&long, "BTC", now)
        .0,
        Some(true)
    );
}

#[test]
fn a_time_window_wraps_midnight() {
    let at = |h: u64, m: u64| T0 - T0 % 86_400_000 + (h * 60 + m) * 60_000;
    let night = Trigger::TimeBetween {
        from: "22:30".into(),
        to: "06:00".into(),
    };
    let day = Trigger::TimeBetween {
        from: "08:00".into(),
        to: "16:00".into(),
    };
    let f = Facts::default();
    assert_eq!(night.eval(&f, "BTC", at(23, 0)).0, Some(true));
    assert_eq!(night.eval(&f, "BTC", at(5, 59)).0, Some(true));
    assert_eq!(night.eval(&f, "BTC", at(6, 0)).0, Some(false));
    assert_eq!(night.eval(&f, "BTC", at(12, 0)).0, Some(false));
    assert_eq!(day.eval(&f, "BTC", at(8, 0)).0, Some(true));
    assert_eq!(day.eval(&f, "BTC", at(16, 0)).0, Some(false));
    assert_eq!(day.eval(&f, "BTC", at(9, 5)).1, "09:05 UTC");
}

#[test]
fn rules_are_saved_edited_removed_and_restored() {
    let mut book = RuleBook::default();
    let a = book.save(obi_rule(0.3)).unwrap();
    let b = book
        .save(Rule {
            coin: "ETH".into(),
            ..obi_rule(0.2)
        })
        .unwrap();
    assert_eq!((a.id.as_str(), b.id.as_str()), ("r1", "r2"));
    assert!(book.take_changed());
    assert!(!book.take_changed());
    // an edit by id
    let edited = book
        .save(Rule {
            name: "renamed".into(),
            ..a.clone()
        })
        .unwrap();
    assert_eq!(edited.id, "r1");
    assert_eq!(book.rules()[0].name, "renamed");
    assert!(book
        .save(Rule {
            id: "r9".into(),
            ..a.clone()
        })
        .is_err());
    // eight markets at most among the enabled rules
    for coin in ["SOL", "HYPE", "DOGE", "XRP", "AVAX", "LINK"] {
        book.save(Rule {
            coin: coin.into(),
            ..obi_rule(0.1)
        })
        .unwrap();
    }
    let ninth = book.save(Rule {
        coin: "SUI".into(),
        ..obi_rule(0.1)
    });
    assert!(ninth.unwrap_err().contains("8 markets"));
    // a rule switched off does not count
    let off = book.save(Rule {
        coin: "SUI".into(),
        enabled: false,
        ..obi_rule(0.1)
    });
    assert!(off.is_ok());
    assert!(book.enable(&off.unwrap().id, true).is_err());
    assert_eq!(book.coins().len(), 8);
    book.remove("r2").unwrap();
    assert!(book.remove("r2").is_err());
    // saved and read back; a broken rule in the file is left out with why, ids go on
    let mut saved = book.saved();
    saved.paused = true;
    saved.rules.push(Rule {
        id: "r40".into(),
        triggers: vec![],
        ..obi_rule(0.1)
    });
    let json = serde_json::to_string(&saved).unwrap();
    let (back, notes) = RuleBook::restore(serde_json::from_str(&json).unwrap());
    assert_eq!(back.rules().len(), book.rules().len());
    assert!(back.is_paused());
    assert_eq!(notes.len(), 1);
    assert!(notes[0].contains("r40"));
    let mut back = back;
    let next = back
        .save(Rule {
            coin: "BTC".into(),
            ..obi_rule(0.5)
        })
        .unwrap();
    assert_eq!(next.id, "r10", "after r9, the highest id kept");
}

#[test]
fn rules_read_their_json() {
    let text = r#"{
        "name": "fade whale shorts", "coin": "BTC", "match": "any",
        "triggers": [
            {"kind": "whale_print", "min_usd": 250000, "side": "sell", "intents": ["open_short"]},
            {"kind": "magnet_near", "within_bps": 40, "side": "shorts"},
            {"kind": "time_between", "from": "13:30", "to": "20:00"},
            {"kind": "news", "keywords": ["etf"]}
        ],
        "actions": [
            {"kind": "smart_maker", "side": "buy", "usd": 150, "stop_pct": 0.8},
            {"kind": "alert", "text": "faded"},
            {"kind": "cancel_orders"},
            {"kind": "pause_rules"}
        ],
        "max_notional_usd": 600
    }"#;
    let rule: Rule = serde_json::from_str(text).unwrap();
    let rule = rule.checked().unwrap();
    assert_eq!(rule.match_, Match::Any);
    assert_eq!(
        (
            rule.cooldown_s,
            rule.max_fires_per_hour,
            rule.enabled,
            rule.live
        ),
        (60, 4, true, false)
    );
    assert!(rule.needs_news());
    assert_eq!(
        rule.triggers[3],
        Trigger::News {
            keywords: vec!["etf".into()],
            window_s: 60
        }
    );
    let back = serde_json::to_value(&rule).unwrap();
    assert_eq!(back["match"], "any");
    assert_eq!(back["actions"][2]["kind"], "cancel_orders");
    assert!(serde_json::from_str::<Rule>(
        r#"{"name":"x","coin":"BTC","triggers":[{"kind":"moon"}],"actions":[]}"#
    )
    .is_err());
}

#[test]
fn the_log_keeps_the_newest_fires() {
    let mut book = RuleBook::default();
    for k in 0..(LOG_KEPT as u64 + 20) {
        book.record(Fire {
            t_ms: T0 + k,
            rule_id: "r1".into(),
            name: "n".into(),
            coin: "BTC".into(),
            why: String::new(),
            paper: true,
            actions: vec![],
        });
    }
    let times: Vec<u64> = book.log().map(|f| f.t_ms).collect();
    assert_eq!(times.len(), LOG_KEPT);
    assert_eq!(times[0], T0 + LOG_KEPT as u64 + 19);
}

/// Random rules over random facts: a rule never fires more than its hourly count, never sends
/// more than its hourly cap, never fires inside its cooldown, while paused, or when switched off,
/// and on a live desk never touches the exchange unless armed for live.
#[test]
fn fuzz_rule_limits_hold() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    let mut seed = 0x5eed_u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for _episode in 0..(40 * scale) {
        let mut book = RuleBook::default();
        let live = next() % 2 == 0;
        for i in 0..(1 + next() % 5) {
            let usd = 10.0 + (next() % 300) as f64;
            let cap = usd * (1.0 + (next() % 4) as f64);
            let rule = Rule {
                id: String::new(),
                name: format!("fuzz {i}"),
                coin: ["BTC", "ETH"][(next() % 2) as usize].into(),
                enabled: next() % 5 != 0,
                match_: if next() % 2 == 0 {
                    Match::All
                } else {
                    Match::Any
                },
                triggers: vec![
                    Trigger::ObiAbove {
                        value: (next() % 100) as f64 / 100.0 - 0.5,
                    },
                    Trigger::VpinAbove {
                        value: (next() % 100) as f64 / 100.0,
                    },
                ],
                actions: vec![
                    Action::SmartMaker {
                        side: Side::Buy,
                        usd,
                        offset_ticks: 0,
                        stop_pct: None,
                        reduce_only: false,
                    },
                    Action::Alert { text: None },
                ],
                cooldown_s: next() % 120,
                max_fires_per_hour: 1 + (next() % 10) as u32,
                max_notional_usd: Some(cap),
                live: next() % 2 == 0,
            };
            book.save(rule).unwrap();
        }
        let mut fires: std::collections::HashMap<String, Vec<(u64, f64)>> = Default::default();
        let mut t = T0;
        for _step in 0..2_000 {
            t += 250 + next() % 20_000;
            if next() % 200 == 0 {
                book.pause(next() % 2 == 0, Some("fuzz".into()));
            }
            let paused = book.is_paused();
            let f = Facts {
                obi: (next() % 10 != 0).then(|| (next() % 200) as f64 / 100.0 - 1.0),
                vpin: (next() % 10 != 0).then(|| (next() % 100) as f64 / 100.0),
                mid: Some(100.0),
                ..Facts::default()
            };
            for firing in book.evaluate(|_| Some(&f), live, t) {
                assert!(!paused, "a fire while paused");
                let rule = book
                    .rules()
                    .iter()
                    .find(|r| r.id == firing.rule_id)
                    .unwrap()
                    .clone();
                assert!(rule.enabled);
                let list = fires.entry(rule.id.clone()).or_default();
                if let Some((last, _)) = list.last() {
                    assert!(t - last >= rule.cooldown_s * 1_000, "inside the cooldown");
                }
                let sent: f64 = firing
                    .actions
                    .iter()
                    .filter(|p| p.skip.is_none())
                    .map(|p| p.action.notional_usd())
                    .sum();
                if live && !rule.live {
                    assert!(firing
                        .actions
                        .iter()
                        .filter(|p| p.action.touches_exchange())
                        .all(|p| p.skip.is_some()));
                }
                list.push((t, sent));
                let hour: Vec<&(u64, f64)> =
                    list.iter().filter(|(at, _)| t - at < 3_600_000).collect();
                assert!(
                    hour.len() as u32 <= rule.max_fires_per_hour,
                    "too many fires"
                );
                let usd: f64 = hour.iter().map(|(_, usd)| usd).sum();
                assert!(usd <= rule.max_notional_usd.unwrap() + 1e-6, "over the cap");
            }
        }
    }
}
