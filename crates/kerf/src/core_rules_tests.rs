// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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

/// 2 of `coin` bought on paper at the ask of a book around 100.
fn long_of_two(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) {
    core.on_api(ApiRequest::Select { coin: coin.into() })
        .unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(coin, 100.0, 5)));
    core.send_ioc(Owner::Manual, coin, true, Decimal::from(2), false)
        .unwrap();
    pump(core, rx);
    assert_eq!(core.paper.position(coin), Decimal::from(2));
}

fn close_rule(coin: &str, fraction: f64) -> Rule {
    let close = RuleAction::ClosePosition {
        fraction,
        maker: false,
    };
    let mut rule = obi_rule(coin, 0.3, vec![close]);
    // a rule that only closes counts nothing against a cap: it is saved without one
    rule.max_notional_usd = None;
    rule
}

fn fired_close(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) -> Value {
    lean(core, coin, false);
    core.on_tick();
    lean(core, coin, true);
    core.on_tick();
    pump(core, rx);
    core.rules_view(now_ms())["log"][0]["actions"][0].clone()
}

/// The log of a rule that closed says how much was closed, and at what price.
#[test]
fn a_rule_that_closes_says_what_it_closed_and_at_what_price() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[1].coin.clone();
    long_of_two(&mut core, &mut rx, &coin);
    core.on_api(ApiRequest::RulesSave(Box::new(close_rule(&coin, 0.5))))
        .unwrap();
    let action = fired_close(&mut core, &mut rx, &coin);
    assert_eq!(core.paper.position(&coin), Decimal::ONE);
    let best = core.books.get(&coin).unwrap().best_bid().unwrap().px;
    let name = core.display_name(&coin);
    let words = format!(
        "closed 1 {name} at {} (${:.2})",
        px::wire(best),
        to_f64(best)
    );
    assert_eq!(action["ok"], true, "{action}");
    assert_eq!(action["detail"], json!(words));
    assert!(core.rule_book.closes.is_empty(), "nothing is waited for");
}

/// A close the exchange refused is a failure in the log, in the exchange's words.
#[test]
fn a_close_that_was_refused_is_not_a_close_in_the_log() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[1].coin.clone();
    long_of_two(&mut core, &mut rx, &coin);
    core.on_api(ApiRequest::RulesSave(Box::new(close_rule(&coin, 1.0))))
        .unwrap();
    lean(&mut core, &coin, false);
    core.on_tick();
    lean(&mut core, &coin, true);
    core.on_tick();
    // the answer of the close itself, before the paper exchange's
    let CloseBy::Order(req, _) = core.rule_book.closes[0].by else {
        panic!("an order at market")
    };
    let sent = core.rules_view(now_ms())["log"][0]["actions"][0].clone();
    assert!(sent["detail"]
        .as_str()
        .unwrap()
        .starts_with("closing 100% of 2 "));
    core.rule_close_answered(
        req,
        &ExecResult::Rejected {
            kind: RejectKind::NoLiquidity,
            message: "no match".into(),
        },
    );
    let action = core.rules_view(now_ms())["log"][0]["actions"][0].clone();
    assert_eq!(action["ok"], false);
    assert_eq!(action["detail"], "not closed: no match");
}

/// An order nobody answered may have closed the position: the log does not call it refused.
#[test]
fn a_close_without_an_answer_is_not_called_refused() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[1].coin.clone();
    long_of_two(&mut core, &mut rx, &coin);
    core.on_api(ApiRequest::RulesSave(Box::new(close_rule(&coin, 1.0))))
        .unwrap();
    lean(&mut core, &coin, false);
    core.on_tick();
    lean(&mut core, &coin, true);
    core.on_tick();
    let CloseBy::Order(req, _) = core.rule_book.closes[0].by else {
        panic!("an order at market")
    };
    core.rule_close_answered(req, &ExecResult::transport("timed out"));
    let action = core.rules_view(now_ms())["log"][0]["actions"][0].clone();
    assert_eq!(action["ok"], false);
    assert_eq!(
        action["detail"],
        "no answer, look at the position: timed out"
    );
}

/// A Smart Maker a rule closes with is named while it works, and an end without a fill is said.
#[test]
fn a_maker_close_is_followed_to_its_end() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[1].coin.clone();
    long_of_two(&mut core, &mut rx, &coin);
    let mut rule = close_rule(&coin, 1.0);
    rule.actions = vec![RuleAction::ClosePosition {
        fraction: 1.0,
        maker: true,
    }];
    core.on_api(ApiRequest::RulesSave(Box::new(rule))).unwrap();
    let action = fired_close(&mut core, &mut rx, &coin);
    let id = *core.chases.keys().next().expect("a Smart Maker");
    let words = action["detail"].as_str().unwrap();
    assert!(
        words.starts_with(&format!("Smart Maker #{id} is closing 100% of 2 ")),
        "{words}"
    );
    core.on_api(ApiRequest::ChaseCancel { id }).unwrap();
    for _ in 0..4 {
        pump(&mut core, &mut rx);
        core.on_tick();
    }
    let action = core.rules_view(now_ms())["log"][0]["actions"][0].clone();
    assert_eq!(action["ok"], false, "{action}");
    let ended = format!("Smart Maker #{id} ended: nothing was closed");
    assert_eq!(action["detail"], json!(ended));
}

/// The desk follows the market of a rule itself: a large print of a market outside X-Ray's own list fires it. A
/// sum under what X-Ray keeps says so.
#[test]
fn a_whale_rule_hears_its_own_market_and_names_the_smallest_print() {
    use hl_core::signing::Address;
    let (mut core, mut rx, _ui) = offline_core(6);
    let selected = core.selected.clone();
    let coin = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.clone())
        .find(|c| *c != selected && !["BTC", "ETH", "HYPE"].contains(&c.as_str()))
        .unwrap();
    let mut rule = obi_rule(&coin, 0.3, vec![RuleAction::Alert { text: None }]);
    rule.triggers = vec![Trigger::WhalePrint {
        min_usd: 20_000.0,
        side: hl_engines::rules::PrintSide::Any,
        intents: Vec::new(),
    }];
    core.on_api(ApiRequest::RulesSave(Box::new(rule))).unwrap();
    assert!(core.trade_subs.contains(&coin), "its prints are followed");
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 5)));
    let print = |sz: &str, time: u64| hl_core::ws::Trade {
        coin: coin.clone(),
        side: "B".into(),
        px: "100".parse().unwrap(),
        sz: sz.parse().unwrap(),
        time,
        tid: time,
        users: Some([Address([7u8; 20]), Address([9u8; 20])]),
    };
    core.on_ws(WsEvent::Trades(vec![print("300", 1)]));
    core.on_tick();
    pump(&mut core, &mut rx);
    let view = core.rules_view(now_ms());
    assert_eq!(view["log"], json!([]), "$30,000 is under what X-Ray keeps");
    assert_eq!(
        view["rules"][0]["state"]["readings"][0],
        "no print; X-Ray keeps prints from $100k"
    );
    core.on_ws(WsEvent::Trades(vec![print("2000", 2)]));
    core.on_tick();
    pump(&mut core, &mut rx);
    let view = core.rules_view(now_ms());
    assert_eq!(view["log"][0]["coin"], json!(coin), "{view}");
}

#[test]
fn a_price_has_its_thousands_apart() {
    for (px, words) in [
        ("0.0123", "0.0123"),
        ("950", "950"),
        ("1524.2", "1,524.2"),
        ("60250.5", "60,250.5"),
        ("1234567", "1,234,567"),
    ] {
        assert_eq!(apart(px), words);
    }
}
