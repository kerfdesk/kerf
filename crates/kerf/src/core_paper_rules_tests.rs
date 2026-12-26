// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! PAPER refuses where Hyperliquid does, in its words (`core_paper_rules.rs`): the price's tick,
//! the size's step, the margin.

use super::core_bot_asks_tests::{grant, place, status, Paper, MINE};
use super::*;
use crate::bots::BotMode;

fn refused(answer: &Value) -> &str {
    status(answer)["error"].as_str().unwrap_or("taken")
}

#[test]
fn a_bots_price_and_size_are_refused_where_the_exchange_refuses_them() {
    let mut desk = Paper::new();
    let bot = grant(931, BotMode::Paper);
    let off_tick = "Price must be divisible by tick size. asset=0";
    for (n, (px, sz, words)) in [
        // five significant digits, and 6 less szDecimals after the point
        ("9.00037", "5", off_tick),
        ("9.0004", "5", "taken"),
        ("9", "5.001", "Order has invalid size. asset=0"),
        ("9", "5.01", "taken"),
    ]
    .into_iter()
    .enumerate()
    {
        let cloid = format!("0x{n:032x}");
        let answer = desk.act(&bot, place(desk.limit(true, px, sz, "Gtc", &cloid)));
        assert_eq!(refused(&answer), words, "{px} {sz}: {answer}");
    }
    // the order stream gives the refused one the status the exchange would
    let answer = desk.act(&bot, place(desk.limit(true, "9.00037", "5", "Gtc", MINE)));
    assert_eq!(refused(&answer), off_tick);
    let ask = json!({ "type": "orderStatus", "user": MINE, "oid": MINE });
    let told = desk.ask(&bot, ask).unwrap();
    assert_eq!(told["order"]["status"], "tickRejected", "{told}");
}

#[test]
fn an_order_the_account_has_no_margin_for_is_refused_and_what_closes_is_not() {
    let mut desk = Paper::new();
    let coin = desk.coin.clone();
    let place = |is_buy: bool, px: f64, sz: i64, reduce_only: bool| ExecCmd::Place {
        req_id: 1,
        coin: coin.clone(),
        asset: 0,
        is_buy,
        px: px::from_f64(px),
        sz: Decimal::from(sz),
        tif: hl_engines::Tif::Ioc,
        reduce_only,
        cloid: hl_engines::make_cloid(1, 1, 1),
    };
    let words = |core: &Core, cmd: &ExecCmd| core.paper_refusal(cmd).map(|(words, _)| words);
    let none = Some("Insufficient margin to place order. asset=0".to_string());
    // $10,000 at 10x, $10 a coin: 10,000 coins and no more
    assert_eq!(desk.core.leverage_of(&coin).0.value, 10);
    assert_eq!(words(&desk.core, &place(true, 10.0, 9_900, false)), None);
    assert_eq!(words(&desk.core, &place(true, 10.0, 10_100, false)), none);
    assert_eq!(words(&desk.core, &place(false, 10.0, 10_100, false)), none);
    // a market order's limit is through the book: it is worth what it costs there
    assert_eq!(words(&desk.core, &place(true, 10.8, 9_900, false)), None);
    // 6,000 held: 4,100 more is too much, what closes goes, a turn needs only what it adds
    let hold = place(true, 10.0, 6_000, false);
    desk.core.paper.on_fill_for_test(&coin, true, 6_000, 10.0);
    assert_eq!(words(&desk.core, &place(true, 10.0, 3_900, false)), None);
    assert_eq!(words(&desk.core, &hold), none);
    assert_eq!(words(&desk.core, &place(false, 10.0, 6_000, false)), None);
    assert_eq!(words(&desk.core, &place(false, 10.0, 6_000, true)), None);
    assert_eq!(words(&desk.core, &place(false, 10.0, 11_900, false)), None);
    assert_eq!(words(&desk.core, &place(false, 10.0, 20_000, false)), none);
}

/// (Part R, 3) Hyperliquid judges an order's margin when it is placed and once more when a resting order comes to be
/// filled: an order the account can no longer hold is taken off then (`marginCanceled`). PAPER judged it only when
/// the order was placed, so two resting orders that each fitted both filled: $118,200 of coins on $10,000 at 10x, a
/// paper result no account can have. The second is taken off as it comes to be filled, its owner is told the
/// exchange's own status, and the log says why.
#[test]
fn a_resting_order_the_account_cannot_hold_any_more_is_taken_off_as_it_comes_to_be_filled() {
    const OTHER: &str = "0x000000000000000000000000000000c7";
    let mut desk = Paper::new();
    let bot = grant(931, BotMode::Paper);
    // $10,000 at 10x: each of the two is $59,000 of coins and fits; both together do not
    for (px, cloid) in [("9.9", MINE), ("9.8", OTHER)] {
        let placed = desk.act(&bot, place(desk.limit(true, px, "6000", "Gtc", cloid)));
        assert!(status(&placed)["resting"].is_object(), "{placed}");
    }
    desk.quote(10.0);
    assert_eq!(desk.core.paper.orders().count(), 2);
    // the market falls through both
    desk.quote(9.7);
    assert_eq!(
        desk.core.paper.position(&desk.coin),
        Decimal::from(6_000),
        "the first filled, the second could not be held"
    );
    assert_eq!(desk.core.paper.orders().count(), 0, "and it does not rest");
    let told = |desk: &mut Paper, cloid: &str| {
        desk.ask(
            &bot,
            json!({ "type": "orderStatus", "user": "0x0000000000000000000000000000000000000001", "oid": cloid }),
        )
        .unwrap()
    };
    assert_eq!(told(&mut desk, MINE)["order"]["status"], "filled");
    let second = told(&mut desk, OTHER);
    assert_eq!(second["order"]["status"], "marginCanceled", "{second}");
    let line = desk
        .core
        .exec_log
        .iter()
        .find(|e| e.result == "marginCanceled")
        .expect("the log says it");
    assert!(
        line.detail.contains("not enough margin to fill it")
            && line.detail.contains("buy 6000 @ 9.8"),
        "{}",
        line.detail
    );
    assert_eq!(line.owner, "bot#931");
    // what closes needs no margin: a resting sell of the whole position fills
    let close = json!({ "a": desk.asset, "b": false, "p": "9.9", "s": "6000", "r": true, "c": OTHER,
        "t": { "limit": { "tif": "Gtc" } } });
    let placed = desk.act(&bot, place(close));
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    desk.quote(9.7);
    desk.quote(10.1);
    assert!(desk.core.paper.position(&desk.coin).is_zero());
}

/// A stop-entry becomes an order when it fires, and the exchange judges that order's margin then. In PAPER it fired
/// and filled whatever the account held by then.
#[test]
fn a_stop_entry_that_fires_with_no_margin_left_is_refused_and_not_filled() {
    const ENTRY: &str = "0x000000000000000000000000000000c8";
    let mut desk = Paper::new();
    let bot = grant(932, BotMode::Paper);
    // a buy stop just above the market for $60,000 of coins: it fits while the account is empty
    let entry = json!({ "a": desk.asset, "b": true, "p": "10.3", "s": "6000", "r": false, "c": ENTRY,
        "t": { "trigger": { "isMarket": true, "triggerPx": "10.05", "tpsl": "sl" } } });
    let placed = desk.act(&bot, place(entry));
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    // the account fills up meanwhile: a resting buy of 6,000 fills as the market falls through it
    let rests = desk.act(&bot, place(desk.limit(true, "9.9", "6000", "Gtc", MINE)));
    assert!(status(&rests)["resting"].is_object(), "{rests}");
    desk.quote(9.8);
    let held = desk.core.paper.position(&desk.coin);
    assert_eq!(held, Decimal::from(6_000));
    // the price crosses the trigger: $10,000 and what the 6,000 have won since do not hold 6,000 more at 10x
    desk.quote(10.06);
    assert_eq!(desk.core.paper.position(&desk.coin), held, "nothing more");
    assert_eq!(desk.core.paper.triggers().count(), 0);
    let told = desk
        .ask(
            &bot,
            json!({ "type": "orderStatus", "user": "0x0000000000000000000000000000000000000001", "oid": ENTRY }),
        )
        .unwrap();
    assert_eq!(told["order"]["status"], "perpMarginRejected", "{told}");
    assert!(desk
        .core
        .exec_log
        .iter()
        .any(|e| e.result == "perpMarginRejected" && e.detail.contains("as it fired")));
}
