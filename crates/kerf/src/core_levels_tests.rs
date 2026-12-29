// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A stop or a target that is another market's price is refused on every way in, before anything is sent, and a
//! level of this market is not. HYPE of the finding (64 dollars, the stop of a short at 60136 from the chart of BTC)
//! is the first synthetic market here, with its mark at 64.

use super::super::core_bot_asks_tests::{grant, place, status, Paper};
use super::super::intents_desk::IntentTag;
use super::super::proposals_desk::{
    McpProposalOp, Origin, ProposalMethod, ProposalSource, ProposeParams,
};
use super::*;
use crate::bots::BotMode;

/// The desk with its first market at 64.
fn desk() -> Paper {
    let mut desk = Paper::new();
    desk.quote(64.0);
    desk
}

/// The request by the door every request of the page, of the automation API and of a strategy comes in at.
fn asked(desk: &mut Paper, request: ApiRequest) -> Result<Value, String> {
    let (reply, mut answer) = oneshot::channel();
    desk.core.handle(CoreMsg::Api(request, reply));
    pump(&mut desk.core, &mut desk.rx);
    answer.try_recv().expect("answered at once")
}

fn from<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request reads")
}

/// The stop, the take-profit and a rung of a ladder at a price of another market, for a short and for a long.
fn foreign() -> Vec<(bool, &'static str, Value)> {
    vec![
        (
            false,
            "stop 60136 is 940 times",
            json!({ "stop_px": 60136.0 }),
        ),
        (true, "stop 0.8 is 1/80 of", json!({ "stop_px": 0.8 })),
        (
            true,
            "take-profit 60136 is 940 times",
            json!({ "stop_pct": 2.0, "tp_px": 60136.0 }),
        ),
        (
            false,
            "take-profit 0.8 is 1/80 of",
            json!({ "stop_pct": 2.0, "tp_px": 0.8 }),
        ),
        (
            true,
            "take-profit 60136 is 940 times",
            json!({ "stop_pct": 2.0, "tp_ladder": [{ "share_pct": 50.0, "px": 70.0 }, { "share_pct": 50.0, "px": 60136.0 }] }),
        ),
    ]
}

/// Every request that carries a stop or a target, with `stop` on it.
fn requests(coin: &str, buy: bool, stop: &Value) -> Vec<(&'static str, ApiRequest)> {
    let chase = json!({ "coin": coin, "is_buy": buy, "usd": 500.0, "exchange_stop": stop });
    let ladder = json!({ "coin": coin, "is_buy": buy, "total_usd": 500.0, "orders": 3, "start_bps": 10.0, "end_bps": 50.0,
        "profile": "flat", "exchange_stop": stop });
    let twap = json!({ "coin": coin, "is_buy": buy, "usd": 500.0, "duration_min": 10.0, "exchange_stop": stop });
    let level = if buy { 66.0 } else { 62.0 };
    let entry =
        json!({ "coin": coin, "is_buy": buy, "level": level, "usd": 500.0, "exchange_stop": stop });
    let order = json!({ "coin": coin, "is_buy": buy, "reduce_sz": 0.0, "open_sz": 5.0, "slippage_bps": 20.0,
        "max_order_usd": null, "max_position_usd": null, "source": "a strategy" });
    let coin = coin.to_string();
    vec![
        ("a Smart Maker", ApiRequest::ChaseStart(from(chase.clone()))),
        ("a ladder", ApiRequest::LadderStart(from(ladder.clone()))),
        (
            "a ladder's preview",
            ApiRequest::LadderPreview(from(ladder)),
        ),
        ("a TWAP", ApiRequest::TwapStart(from(twap.clone()))),
        ("a TWAP's preview", ApiRequest::TwapPreview(from(twap))),
        (
            "an entry at a level",
            ApiRequest::EntryStart(from(entry.clone())),
        ),
        ("an entry's preview", ApiRequest::EntryPreview(from(entry))),
        (
            "a strategy's order",
            ApiRequest::StrategyEntry {
                order: from(order),
                stop: from(stop.clone()),
            },
        ),
        (
            "the stop of a position",
            ApiRequest::PositionStop {
                coin: coin.clone(),
                cfg: from(stop.clone()),
            },
        ),
        (
            "Cover all",
            ApiRequest::PositionStopCover {
                coin,
                cfg: Some(from(stop.clone())),
            },
        ),
        (
            "the automation API",
            ApiRequest::Ext {
                label: "a signal".into(),
                cap_usd: 10_000.0,
                inner: Box::new(ApiRequest::ChaseStart(from(chase.clone()))),
                source: None,
            },
        ),
        (
            "an intent of the automation API",
            ApiRequest::ExtIntent {
                tag: IntentTag {
                    intent: "smart_maker",
                    client_id: "one".into(),
                    fingerprint: 1,
                    exit: None,
                },
                label: "an intent".into(),
                cap_usd: 10_000.0,
                inner: Box::new(ApiRequest::ChaseStart(from(chase))),
                source: None,
            },
        ),
    ]
}

/// Nothing of a refused request is on the desk: no order, no task, no stop that waits.
fn nothing_started(desk: &Paper) -> bool {
    let core = &desk.core;
    core.orders_view().is_empty()
        && core.chases.is_empty()
        && core.ladders.is_empty()
        && core.twaps.is_empty()
        && core.brackets.is_empty()
}

/// Each on a desk of its own that holds a position of that side, so that a stop on the position has what to cover. All
/// ways in are asked before the test says which of them took the price.
#[test]
fn a_stop_or_a_target_of_another_market_is_refused_on_every_way_in() {
    let mut taken = Vec::new();
    for (buy, words, stop) in foreign() {
        let count = requests("", buy, &stop).len();
        for at in 0..count {
            let mut desk = desk();
            let coin = desk.coin.clone();
            let held: MarketOrderParams = from(json!({ "coin": coin, "is_buy": buy, "size": 5.0 }));
            asked(&mut desk, ApiRequest::MarketOrder(held)).expect("a position to protect");
            assert!(!desk.core.position_of(&coin).is_zero(), "it is held");
            let (what, request) = requests(&coin, buy, &stop).swap_remove(at);
            let answer = asked(&mut desk, request);
            let whole = format!("{words} the market price of {coin}, 64: check the market");
            if answer != Err(whole) || !nothing_started(&desk) {
                taken.push(format!("{what}, {stop}: {answer:?}"));
            }
        }
    }
    assert!(taken.is_empty(), "taken:\n{}", taken.join("\n"));
}

/// The lines a person drags on the chart, and the stop by the oracle's price.
#[test]
fn a_line_dragged_to_another_markets_price_is_refused() {
    let mut desk = desk();
    let coin = desk.coin.clone();
    let line = |kind: &str, px: f64| ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: from(json!(kind)),
        px,
        oid: None,
    };
    let oracle = ApiRequest::GuardOracleStop {
        coin: coin.clone(),
        stop_px: Some(60136.0),
    };
    for (words, request) in [
        ("stop 60136 is 940 times", line("sl", 60136.0)),
        ("take-profit 0.8 is 1/80 of", line("tp", 0.8)),
        ("stop 60136 is 940 times", oracle),
    ] {
        let answer = asked(&mut desk, request);
        let whole = format!("{words} the market price of {coin}, 64: check the market");
        assert_eq!(answer, Err(whole));
    }
}

/// A bot's own stop and target: the words are in its answer, the mark says that the desk refused it, nothing rests.
#[test]
fn a_bots_trigger_at_another_markets_price_is_refused() {
    let mut desk = desk();
    let bot = grant(1, BotMode::Paper);
    let order = desk.limit(false, "60", "5", "Ioc", &format!("0x{:032x}", 1));
    desk.act(&bot, place(order));
    let coin = desk.coin.clone();
    for (tpsl, at, words) in [
        ("sl", "60136", "stop 60136 is 940 times"),
        ("tp", "0.8", "take-profit 0.8 is 1/80 of"),
    ] {
        let trigger = json!({ "a": desk.asset, "b": true, "p": at, "s": "5", "r": true,
            "t": { "trigger": { "isMarket": true, "triggerPx": at, "tpsl": tpsl } } });
        let answer = desk.act(&bot, place(trigger));
        let said = status(&answer)["error"].as_str().unwrap_or_default();
        let whole = format!("{words} the market price of {coin}, 64: check the market");
        assert!(said.contains(&whole), "{answer}");
        assert!(desk.core.orders_view().is_empty(), "{answer}");
    }
    // its close and a stop of this market go
    let stop = json!({ "a": desk.asset, "b": true, "p": "72", "s": "5", "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": "70", "tpsl": "sl" } } });
    let answer = desk.act(&bot, place(stop));
    assert!(status(&answer)["resting"].is_object(), "{answer}");
}

/// An agent's proposal is refused when it is made, not first when a person confirms it.
#[test]
fn a_proposals_stop_at_another_markets_price_is_refused() {
    let mut desk = desk();
    let coin = desk.coin.clone();
    let propose = ProposeParams {
        origin: Origin {
            source: ProposalSource::Mcp,
            name: "an agent".into(),
        },
        coin: coin.clone(),
        is_buy: false,
        size_usd: 100.0,
        method: ProposalMethod::SmartMaker,
        limit_px: None,
        stop_px: Some(60136.0),
        reason: "test".into(),
        ttl_s: Some(45),
        urgency: None,
    };
    let answer = asked(
        &mut desk,
        ApiRequest::McpProposal(McpProposalOp::Propose(propose)),
    );
    let said = answer.expect_err("refused");
    let whole = format!("stop 60136 is 940 times the market price of {coin}, 64: check the market");
    assert!(said.contains(&whole), "{said}");
    assert_eq!(desk.core.proposals_view(now_ms())["pending"], json!([]));
}

/// Five times and a fifth are the market's own; what the exchange holds already is not judged again, so a position
/// that made seven times its price can still be given a take-profit beside its old stop; and a market with no price
/// yet, a close, a cancel and a flatten are asked nothing.
#[test]
fn a_level_of_this_market_and_a_request_with_no_level_pass() {
    let mut desk = desk();
    let coin = desk.coin.clone();
    let of = |core: &Core, request: &ApiRequest| core.level_refusal(request);
    for (buy, stop) in [
        (true, json!({ "stop_px": 12.8, "tp_px": 320.0 })),
        (false, json!({ "stop_px": 320.0, "tp_px": 12.8 })),
        (true, json!({ "stop_pct": 2.0, "tp_pct": 400.0 })),
    ] {
        for (what, request) in requests(&coin, buy, &stop) {
            assert_eq!(of(&desk.core, &request), None, "{what} {stop}");
        }
    }
    let spec = desk.core.market_spec(&coin).unwrap();
    let old: BracketConfig = from(json!({ "stop_px": 60.0 }));
    desk.core
        .brackets
        .insert(7, Bracket::new(7, spec, true, old));
    desk.quote(420.0);
    let both = |stop: f64| ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: from(json!({ "stop_px": stop, "tp_px": 500.0 })),
    };
    assert_eq!(of(&desk.core, &both(60.0)), None, "the stop it has");
    assert_eq!(
        of(&desk.core, &both(61.0)),
        Some(format!(
            "stop 61 is 1/6.9 of the market price of {coin}, 420: check the market"
        ))
    );
    for request in [
        ApiRequest::ClosePosition {
            coin: coin.clone(),
            fraction: 1.0,
            maker: false,
        },
        ApiRequest::Flatten { coin: coin.clone() },
        ApiRequest::CancelMarket { coin: coin.clone() },
        ApiRequest::CancelAll,
        ApiRequest::BreakevenStop { coin: coin.clone() },
    ] {
        assert_eq!(of(&desk.core, &request), None, "{request:?}");
    }
    assert_eq!(
        far_level("stop", 60136.0, "HYPE", 0.0),
        None,
        "no price yet"
    );
}

/// The price a trail starts at is a price of the market too. A long's trail that starts at 60136 with the market at 64
/// never starts: the position keeps its old stop while the desk says that it trails. A short's starts at once.
#[test]
fn a_trail_that_starts_at_another_markets_price_is_refused() {
    let mut desk = desk();
    let coin = desk.coin.clone();
    let trail = |px: f64| json!({ "mode": "trail", "trail_pct": 1.0, "activate_px": px });
    let protect = |px: f64| ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(from(trail(px))),
    };
    let entry = |px: f64| {
        ApiRequest::EntryStart(from(
            json!({ "coin": coin, "is_buy": true, "level": 66.0, "usd": 500.0,
            "exchange_stop": { "stop_pct": 2.0 }, "protect": trail(px) }),
        ))
    };
    for (request, said) in [
        (protect(60136.0), "trail start 60136 is 940 times"),
        (protect(0.8), "trail start 0.8 is 1/80 of"),
        (entry(60136.0), "trail start 60136 is 940 times"),
    ] {
        let why = asked(&mut desk, request).unwrap_err();
        assert!(why.starts_with(said) && why.contains(&coin), "{why}");
    }
    assert!(nothing_started(&desk) && desk.core.protectors.is_empty());
    // a price of this market, and settings that name no price
    assert_eq!(desk.core.level_refusal(&protect(70.0)), None);
    assert_eq!(desk.core.level_refusal(&entry(70.0)), None);
    for cfg in [
        None,
        Some(from(json!({ "mode": "trail", "trail_pct": 1.0 }))),
        Some(from(json!({ "mode": "auto_be", "trigger_pct": 1.0 }))),
    ] {
        let coin = coin.clone();
        let request = ApiRequest::Protect { coin, cfg };
        assert_eq!(desk.core.level_refusal(&request), None, "{request:?}");
    }
}
