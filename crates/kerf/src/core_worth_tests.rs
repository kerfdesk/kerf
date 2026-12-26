// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What an order counts as under the dollar limits, on the paths that read it (`worth.rs`): a buy with a price of its
//! own counts at that price, a sell and an order that waits for a trigger at the market or more.

use super::audit130b_limits_tests::revenge_limit;
use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0x3011_0000usize + n)
}

fn capped(id: u32, mode: BotMode) -> BotGrant {
    BotGrant {
        max_order_usd: 100.0,
        limits: Limits {
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, mode)
    }
}

/// Five levels under a market at 10, each as many coins as $100 buys at its own price.
const LEVELS: [(&str, &str); 5] = [
    ("9.9", "10.1"),
    ("9.8", "10.2"),
    ("9.5", "10.5"),
    ("9.1", "10.9"),
    ("8", "12.5"),
];

fn grid(desk: &Paper, is_buy: bool) -> Value {
    let orders: Vec<Value> = LEVELS
        .iter()
        .enumerate()
        .map(|(n, (px, sz))| desk.limit(is_buy, px, sz, "Gtc", &cloid(n)))
        .collect();
    json!({ "type": "order", "grouping": "na", "orders": orders })
}

fn statuses(answer: &Value) -> &Vec<Value> {
    answer["response"]["data"]["statuses"].as_array().unwrap()
}

#[test]
fn a_grid_of_buys_of_exactly_the_limit_goes_out_whole() {
    let mut desk = Paper::new();
    let me = capped(1, BotMode::Paper);
    let request = grid(&desk, true);
    let answer = desk.act(&me, request);
    let resting = statuses(&answer)
        .iter()
        .filter(|s| s.get("resting").is_some())
        .count();
    assert_eq!((resting, desk.core.orders_view().len()), (5, 5), "{answer}");
}

#[test]
fn sells_at_the_same_levels_are_held_by_the_limit() {
    let mut desk = Paper::new();
    let me = capped(2, BotMode::Paper);
    let request = grid(&desk, false);
    let answer = desk.act(&me, request);
    for (told, (_, sz)) in statuses(&answer).iter().zip(LEVELS) {
        // at the mark of 10, whatever is written on it
        let worth = format!("${:.2}", sz.parse::<f64>().unwrap() * 10.0);
        let error = told["error"].as_str().unwrap_or_default();
        assert!(
            error.starts_with("limit max_order") && error.contains(&worth),
            "{worth}: {told}"
        );
    }
    assert!(desk.core.orders_view().is_empty() && desk.core.position_of(&desk.coin).is_zero());
}

#[test]
fn a_buy_priced_over_the_market_counts_at_its_price() {
    let mut desk = Paper::new();
    let me = capped(3, BotMode::Paper);
    for (n, tif) in ["Ioc", "Gtc"].into_iter().enumerate() {
        let over = place(desk.limit(true, "10.2", "10", tif, &cloid(20 + n)));
        let answer = desk.act(&me, over);
        let error = status(&answer)["error"].as_str().unwrap_or_default();
        assert!(
            error.starts_with("limit max_order") && error.contains("$102.00"),
            "{tif}: {answer}"
        );
    }
    // a buy that waits for a trigger is no plain limit: it counts at the market though its price is 2
    let mut waits = desk.limit(true, "2", "10.2", "Gtc", &cloid(22));
    waits["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "10.1", "tpsl": "sl" } });
    let answer = desk.act(&me, place(waits));
    let error = status(&answer)["error"].as_str().unwrap_or_default();
    assert!(error.contains("$103.02"), "{answer}");
    assert!(desk.core.position_of(&desk.coin).is_zero());
}

#[test]
fn a_buy_moved_up_is_counted_again() {
    let mut desk = Paper::new();
    let me = capped(4, BotMode::Paper);
    let low = place(desk.limit(true, "5", "20", "Gtc", &cloid(30)));
    let placed = desk.act(&me, low);
    let oid = status(&placed)["resting"]["oid"]
        .as_u64()
        .expect("it rests");
    let rests_at = |desk: &Paper| -> Vec<(String, String)> {
        let orders = desk.core.orders_view();
        orders
            .iter()
            .map(|o| (o.px.to_string(), o.sz.to_string()))
            .collect()
    };
    for kind in ["modify", "batchModify"] {
        // the same 20 coins at 9.9 are $198
        let higher =
            json!({ "oid": oid, "order": desk.limit(true, "9.9", "20", "Gtc", &cloid(31)) });
        let request = if kind == "modify" {
            json!({ "type": kind, "oid": oid, "order": higher["order"] })
        } else {
            json!({ "type": kind, "modifies": [higher] })
        };
        let answer = desk.act(&me, request);
        assert!(answer.to_string().contains("$198.00"), "{kind}: {answer}");
        assert_eq!(
            rests_at(&desk),
            [("5".to_string(), "20".to_string())],
            "{kind}: it stays as it was"
        );
    }
    // to another price at which it is worth the limit it goes
    let order = desk.limit(true, "8", "12.5", "Gtc", &cloid(32));
    let answer = desk.act(&me, json!({ "type": "modify", "oid": oid, "order": order }));
    assert_eq!(
        rests_at(&desk),
        [("8".to_string(), "12.5".to_string())],
        "{answer}"
    );
}

/// The run-in of a LIVE bot ($50 an order) reads the same count.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_live_run_in_counts_a_buy_at_its_price_and_a_sell_at_the_market() {
    let live = Live::start().await; // ETH, mark 2000
    let me = BotGrant {
        coins: vec!["ETH".into()],
        max_order_usd: 0.0,
        run_in: true,
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(5, BotMode::Live)
    };
    let order = |is_buy: bool, px: &str, sz: &str, n: usize| {
        place(
            json!({ "a": ASSET, "b": is_buy, "p": px, "s": sz, "r": false, "c": cloid(n),
            "t": { "limit": { "tif": "Gtc" } } }),
        )
    };
    let answer = live.act(&me, order(true, "1960", "0.0255", 40)).await;
    assert!(status(&answer).get("resting").is_some(), "$49.98: {answer}");
    let answer = live.act(&me, order(false, "1960", "0.0255", 41)).await;
    let error = status(&answer)["error"].as_str().unwrap_or_default();
    assert!(
        error.starts_with("limit max_order") && error.contains("$51.00"),
        "{answer}"
    );
    assert!(live.mock.position("ETH").is_zero());
    // the page's view of the bot counts its fills while the limit holds, and says when it is over
    let run_in = |view: Result<Value, String>| view.expect("the view")["run_in_fills"].clone();
    let state = || live.ask(&me, json!({ "type": "kerfState" }));
    assert_eq!(run_in(state().await), 0);
    for n in 0..20 {
        let answer = live.act(&me, order(true, "2010", "0.0055", 50 + n)).await;
        assert!(status(&answer).get("filled").is_some(), "{n}: {answer}");
    }
    let mut over = run_in(state().await);
    for _ in 0..100 {
        if over.is_null() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        over = run_in(state().await);
    }
    assert!(over.is_null(), "20 fills: {over}");
    let answer = live.act(&me, order(true, "1960", "0.03", 80)).await;
    assert!(
        status(&answer).get("resting").is_some(),
        "$58.80 after the run-in: {answer}"
    );
}

/// The size limit after a loss (about $400, a market at 99) reads the same count for a click, an iceberg, a ladder
/// and a pair.
#[test]
fn the_tilt_guard_counts_buys_under_the_market_at_their_price() {
    let iceberg = |is_buy: bool, a: &str| {
        let p: IcebergParams = from_value(json!({
            "coin": a, "is_buy": is_buy, "px": 49.5, "total_sz": 8, "display_sz": 2, "variance_pct": 0,
            "tif": "gtc", "reduce_only": false
        }));
        ApiRequest::IcebergStart(p)
    };
    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    // 8 coins at 49.5 are $396 to a buyer and $792 to a seller
    core.on_api(iceberg(true, &a)).expect("$396 of buys");
    let refused = core.on_api(iceberg(false, &a)).unwrap_err();
    assert!(
        refused.starts_with("Tilt Guard: this entry is $7"),
        "{refused}"
    );
    // a grid is the sum of its levels at their own prices
    let ladder = |usd: f64| {
        let p: LadderParams = from_value(json!({
            "coin": a, "is_buy": true, "total_usd": usd, "orders": 4, "start_bps": 100, "end_bps": 400, "profile": "flat"
        }));
        ApiRequest::LadderStart(p)
    };
    core.on_api(ladder((cap - 1.0).floor()))
        .expect("under the limit");
    assert!(core.on_api(ladder(cap + 40.0)).is_err());
    // a click far under the market is what was clicked
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    core.on_api(ApiRequest::OneClickOrder {
        coin: a.clone(),
        is_buy: true,
        px: 90.0,
        usd: (cap - 1.0).floor(),
        reduce_only: false,
    })
    .expect("a buy of less than the limit at its price");
    let sold = core.on_api(ApiRequest::OneClickOrder {
        coin: a,
        is_buy: false,
        px: 90.0,
        usd: (cap - 1.0).floor(),
        reduce_only: false,
    });
    assert!(sold.is_err_and(|e| e.starts_with("Tilt Guard:")));
}

fn from_value<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request parses")
}
