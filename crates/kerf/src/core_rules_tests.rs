use super::*;
use hl_engines::rules::{Match, Trigger};

fn obi_rule(coin: &str, value: f64, actions: Vec<RuleAction>) -> Rule {
    Rule {
        id: String::new(),
        name: "lean".into(),
        enabled: true,
        coin: coin.into(),
        match_: Match::All,
        triggers: vec![Trigger::ObiAbove { value }],
        actions,
        cooldown_s: 0,
        max_fires_per_hour: 60,
        max_notional_usd: Some(1_000.0),
        live: false,
    }
}

fn maker(usd: f64) -> RuleAction {
    RuleAction::SmartMaker {
        side: RuleSide::Buy,
        usd,
        offset_ticks: 0,
        stop_pct: None,
        reduce_only: false,
    }
}

/// A bid-heavy book of `coin` around 100 (OBI well above 0), or an ask-heavy one.
fn lean(core: &mut Core, coin: &str, bids_heavy: bool) {
    let mut book = synthetic_book(coin, 100.0, 5);
    let side = if bids_heavy {
        &mut book.bids
    } else {
        &mut book.asks
    };
    for level in side.iter_mut() {
        level.sz *= Decimal::from(20);
    }
    core.on_ws(WsEvent::Book(book));
}

/// A rule fires through the desk's own Smart Maker, follows its market, logs and saves; FLATTEN
/// ALL pauses the rules.
#[test]
fn a_rule_fires_a_paper_smart_maker_and_flatten_all_pauses_the_rules() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[1].coin.clone();
    let saved = core
        .on_api(ApiRequest::RulesSave(Box::new(obi_rule(
            &coin,
            0.3,
            vec![
                maker(100.0),
                RuleAction::Alert {
                    text: Some("leaned".into()),
                },
            ],
        ))))
        .unwrap();
    assert_eq!(saved["rules"][0]["id"], "r1");
    // its market is followed like the selected one
    assert!(core.rule_coins().contains(&coin));
    lean(&mut core, &coin, false);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert!(
        core.chases.is_empty(),
        "the book leans the other way: nothing fires"
    );
    lean(&mut core, &coin, true);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(core.chases.len(), 1, "the rule started a Smart Maker");
    let view = core.rules_view(now_ms());
    assert_eq!(view["log"][0]["rule_id"], "r1");
    assert_eq!(view["log"][0]["actions"][0]["kind"], "smart_maker");
    assert_eq!(view["log"][0]["actions"][0]["ok"], true);
    assert_eq!(view["log"][0]["paper"], true);
    assert_eq!(view["rules"][0]["state"]["fires_hour"], 1);
    assert_eq!(view["rules"][0]["state"]["notional_hour"], 100.0);
    // FLATTEN ALL pauses every rule, with the reason
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    let view = core.rules_view(now_ms());
    assert_eq!(view["paused"], true);
    assert_eq!(view["paused_reason"], "FLATTEN ALL paused the rules");
    // resumed by hand
    core.on_api(ApiRequest::RulesPause { paused: false })
        .unwrap();
    assert_eq!(core.rules_view(now_ms())["paused"], false);
}

/// A rule of an unknown market is refused; remove and enable answer the book.
#[test]
fn rules_are_checked_against_the_markets() {
    let (mut core, _rx, _ui) = offline_core(3);
    let refused = core
        .on_api(ApiRequest::RulesSave(Box::new(obi_rule(
            "NOPE",
            0.3,
            vec![maker(50.0)],
        ))))
        .unwrap_err();
    assert!(refused.contains("no market NOPE"));
    let coin = core.universe.markets[0].coin.clone();
    core.on_api(ApiRequest::RulesSave(Box::new(obi_rule(
        &coin,
        0.3,
        vec![RuleAction::Alert { text: None }],
    ))))
    .unwrap();
    let off = core
        .on_api(ApiRequest::RulesEnable {
            id: "r1".into(),
            enabled: false,
        })
        .unwrap();
    assert_eq!(off["rules"][0]["state"]["status"], "off");
    assert!(
        core.rule_coins().is_empty(),
        "a rule switched off follows nothing"
    );
    let gone = core
        .on_api(ApiRequest::RulesRemove { id: "r1".into() })
        .unwrap();
    assert_eq!(gone["rules"], json!([]));
    assert!(core
        .on_api(ApiRequest::RulesRemove { id: "r1".into() })
        .is_err());
}

/// On a live desk a rule not armed for live alerts instead of trading (checked in the engine;
/// here the desk's side: the alert says what was skipped and the log keeps it).
#[test]
fn a_skipped_action_is_alerted_and_logged() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[2].coin.clone();
    let mut rule = obi_rule(&coin, 0.3, vec![maker(600.0), maker(600.0)]);
    rule.max_notional_usd = Some(1_200.0);
    core.on_api(ApiRequest::RulesSave(Box::new(rule))).unwrap();
    lean(&mut core, &coin, false);
    core.on_tick();
    lean(&mut core, &coin, true);
    core.on_tick();
    pump(&mut core, &mut rx);
    lean(&mut core, &coin, false);
    core.on_tick();
    lean(&mut core, &coin, true);
    core.on_tick();
    pump(&mut core, &mut rx);
    // the first fire sent $1,200 (the cap): the second's orders are skipped
    let view = core.rules_view(now_ms());
    let second = &view["log"][0]["actions"];
    assert_eq!(second[0]["ok"], false, "{view}");
    assert!(second[0]["detail"]
        .as_str()
        .unwrap()
        .contains("Max notional"));
    assert!(core
        .alerts
        .iter()
        .any(|a| a.level == AlertLevel::Info && a.message.contains("skipped")));
}
