// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot's execution cost it: the fees add up to the cent across bots, people and the account,
//! and an order that did not fill is priced at the mid when it ended.

use super::core_bot_asks_tests::{grant, place, status, Paper};
use super::*;
use crate::bots::BotMode;

fn quote_on(desk: &mut Paper, coin: &str, px: f64) {
    desk.core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    desk.core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
    pump(&mut desk.core, &mut desk.rx);
}

fn order(asset: u32, buy: bool, px: &str, sz: &str, tif: &str, cloid: u64) -> Value {
    place(json!({ "a": asset, "b": buy, "p": px, "s": sz, "r": false,
        "c": format!("0x{cloid:032x}"), "t": { "limit": { "tif": tif } } }))
}

fn sum(rows: &Value, key: &str) -> f64 {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|r| match &r[key] {
            Value::String(s) => s.parse::<f64>().unwrap(),
            v => v.as_f64().unwrap_or(0.0),
        })
        .sum()
}

#[test]
fn the_fees_add_up_to_the_cent_and_each_fill_has_one_owner() {
    let mut desk = Paper::new();
    let markets: Vec<(String, u32)> = desk.core.universe.markets[..3]
        .iter()
        .map(|m| (m.coin.clone(), m.asset_id))
        .collect();
    for (coin, _) in &markets[1..] {
        quote_on(&mut desk, coin, 10.0);
    }
    let (one, two) = (grant(811, BotMode::Paper), grant(812, BotMode::Paper));
    for (bot, (_, asset), n) in [(&one, &markets[0], 1), (&two, &markets[1], 2)] {
        let taken = desk.act(bot, order(*asset, true, "11", "2", "Ioc", n));
        assert!(status(&taken)["filled"].is_object(), "{taken}");
        let taken = desk.act(bot, order(*asset, false, "9", "1.2", "Ioc", n + 10));
        assert!(status(&taken)["filled"].is_object(), "{taken}");
    }
    // a person's own order on a third market
    let third = markets[2].0.clone();
    quote_on(&mut desk, &third, 10.0);
    desk.core
        .on_api(ApiRequest::MarketOrder(market_orders::MarketOrderParams {
            coin: markets[2].0.clone(),
            is_buy: true,
            usd: Some(30.0),
            size: None,
            slippage_bps: None,
            reduce_only: false,
        }))
        .unwrap();
    pump(&mut desk.core, &mut desk.rx);

    let account: f64 = desk.core.fill_journal.iter().filter_map(|f| f.fee).sum();
    let mut owned = 0.0;
    for bot in [&one, &two] {
        let receipts = desk.ask(bot, json!({ "type": "kerfReceipts" })).unwrap();
        let fills = desk
            .ask(bot, json!({ "type": "userFills", "user": "0x0" }))
            .unwrap();
        let costs = desk.ask(bot, json!({ "type": "kerfCosts" })).unwrap();
        let (by_receipts, by_fills) = (sum(&receipts, "fee_usd"), sum(&fills, "fee"));
        let by_orders = costs["orders"]["fee_usd"].as_f64().unwrap();
        assert!(by_receipts > 0.0, "{receipts}");
        assert!(
            (by_receipts - by_fills).abs() < 0.005 && (by_receipts - by_orders).abs() < 0.005,
            "receipts {by_receipts}, userFills {by_fills}, orders {by_orders}"
        );
        assert_eq!(costs["orders"]["orders"], 2, "{costs}");
        assert_eq!(costs["orders"]["fills"], 2, "{costs}");
        owned += by_receipts;
    }
    let people: f64 = desk
        .core
        .fill_journal
        .iter()
        .filter(|f| desk.core.bot_of_fill(f).is_none())
        .filter_map(|f| f.fee)
        .sum();
    assert!(people > 0.0, "the person's order filled");
    assert!(
        (owned + people - account).abs() < 0.005,
        "bots {owned} + people {people} = account {account}"
    );
    // each fill is one bot's or nobody's
    for f in &desk.core.fill_journal {
        let bot = desk.core.bot_of_fill(f);
        assert!(bot.is_none() || matches!(bot, Some(811 | 812)), "{bot:?}");
    }
}

#[test]
fn what_did_not_fill_is_priced_at_the_mid_when_it_ended() {
    let mut desk = Paper::new();
    let bot = grant(813, BotMode::Paper);
    let rests = desk.act(&bot, order(desk.asset, true, "9.9", "3", "Alo", 1));
    assert!(status(&rests)["resting"].is_object(), "{rests}");
    // a post-only order that would take is refused: it missed nothing
    let refused = desk.act(&bot, order(desk.asset, true, "10.5", "3", "Alo", 2));
    assert!(status(&refused)["error"].is_string(), "{refused}");

    // the price runs away from the resting bid, and the bot gives up on it
    desk.quote(10.5);
    let gone = desk.act(
        &bot,
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": format!("0x{:032x}", 1) }] }),
    );
    assert_eq!(gone["status"], "ok", "{gone}");
    let costs = desk
        .ask(&bot, json!({ "type": "kerfCosts", "by": "way" }))
        .unwrap();
    let orders = &costs["orders"];
    assert_eq!(
        (orders["orders"].as_u64(), orders["fills"].as_u64()),
        (Some(2), Some(0)),
        "{costs}"
    );
    assert_eq!(orders["alo_refused"], 1, "{costs}");
    assert_eq!(orders["canceled"], 1, "{costs}");
    // a buy of 3 meant at the mid of 10 that ended at 10.5: 3 · 0.5 = $1.50 missed
    let missed = orders["missed_usd"].as_f64().unwrap();
    assert!((missed - 1.5).abs() < 0.02, "{costs}");
    assert_eq!(costs["rows"][0]["key"], "raw_maker", "{costs}");
    assert!(
        costs["line"]
            .as_str()
            .unwrap()
            .contains("nothing has traded"),
        "{costs}"
    );

    let csv = desk
        .ask(&bot, json!({ "type": "kerfCosts", "format": "csv" }))
        .unwrap();
    let csv = csv["csv"].as_str().unwrap();
    assert_eq!(csv.lines().count(), 3, "{csv}");
    assert!(
        csv.lines().nth(1).unwrap().contains(",raw_maker,buy,3,"),
        "{csv}"
    );
    let bad = desk
        .ask(&bot, json!({ "type": "kerfCosts", "by": "moon" }))
        .unwrap();
    assert_eq!(bad["status"], "err", "{bad}");
}

#[test]
fn a_bot_that_traded_is_told_what_it_pays_in_one_line() {
    let mut desk = Paper::new();
    let bot = grant(814, BotMode::Paper);
    let taken = desk.act(&bot, order(desk.asset, true, "11", "2", "Ioc", 1));
    assert!(status(&taken)["filled"].is_object(), "{taken}");
    let costs = desk
        .ask(&bot, json!({ "type": "kerfCosts", "by": "size" }))
        .unwrap();
    let line = costs["line"].as_str().unwrap();
    assert!(
        line.starts_with("pays ") && line.contains("fees "),
        "{line}"
    );
    assert_eq!(costs["rows"][0]["key"], "<100", "{costs}");
    assert!(
        costs["orders"]["price_bps"].as_f64().unwrap() > 0.0,
        "a taker pays half the spread: {costs}"
    );
    assert!(
        costs["orders"]["requests_per_usd"].as_f64().unwrap() > 0.0,
        "{costs}"
    );
}

#[test]
fn the_cost_table_walks_the_book_for_take_and_names_what_each_row_rests_on() {
    let mut desk = Paper::new();
    let bot = grant(815, BotMode::Paper);
    let coin = desk.coin.clone();
    let table = desk
        .ask(
            &bot,
            json!({ "type": "kerfCost", "coin": coin, "side": "buy", "usd": 500 }),
        )
        .unwrap();
    let rows = table["rows"].as_array().expect("rows");
    let ways: Vec<&str> = rows.iter().map(|r| r["way"].as_str().unwrap()).collect();
    assert_eq!(ways, ["take", "smart_maker", "slice"], "{table}");
    assert!(
        table.get("best").is_none() && table.get("cheapest").is_none(),
        "{table}"
    );
    for r in rows {
        assert!(
            r["basis"]["source"].is_string() && r["basis"]["n"].is_u64(),
            "{r}"
        );
        assert_eq!(r["calib"]["n"], 0, "{r}");
    }

    // take, walked by hand: the asks for the size, against the mid, plus the taker fee
    let book = desk.core.books[&coin].clone();
    let mid = book.mid().unwrap();
    let size = table["size"].as_f64().unwrap();
    let (mut left, mut paid) = (size, 0.0);
    for level in &book.asks {
        let take = left.min(to_f64(level.sz));
        paid += take * to_f64(level.px);
        left -= take;
        if left <= 1e-12 {
            break;
        }
    }
    assert!(left <= 1e-12, "the book holds the size");
    let vwap = paid / size;
    let taker = desk.core.universe.get(&coin).unwrap().fees.taker;
    let by_hand = (vwap - mid) / mid * 1e4 + taker * 1e4;
    let take = rows[0]["bps"].as_f64().unwrap();
    assert!(
        (take - by_hand).abs() < 0.1,
        "take {take} against {by_hand}"
    );
    assert!(
        rows[0]["basis"]["n"].as_u64().unwrap() > 1,
        "more than one level: {}",
        rows[0]
    );

    let bad = desk
        .ask(
            &bot,
            json!({ "type": "kerfCost", "coin": coin, "side": "up", "usd": 50 }),
        )
        .unwrap();
    assert_eq!(bad["status"], "err", "{bad}");
}

#[test]
fn what_an_order_cost_is_put_against_what_the_table_expected() {
    let mut desk = Paper::new();
    let bot = grant(816, BotMode::Paper);
    for n in 1..=2 {
        let taken = desk.act(
            &bot,
            order(
                desk.asset,
                n == 1,
                if n == 1 { "11" } else { "9" },
                "2",
                "Ioc",
                n,
            ),
        );
        assert!(status(&taken)["filled"].is_object(), "{taken}");
    }
    let costs = desk.ask(&bot, json!({ "type": "kerfCosts" })).unwrap();
    let orders = &costs["orders"];
    let (est, gap) = (
        orders["estimate_bps"].as_f64().expect("an estimate"),
        orders["fact_minus_estimate_bps"].as_f64().expect("a gap"),
    );
    assert!(
        est > 0.0 && gap.abs() < 1.0,
        "a taker in a still book costs what was expected: {costs}"
    );
    let coin = desk.coin.clone();
    let table = desk
        .ask(
            &bot,
            json!({ "type": "kerfCost", "coin": coin, "side": "buy", "usd": 20 }),
        )
        .unwrap();
    let calib = &table["rows"][0]["calib"];
    assert_eq!(calib["n"], 2, "{table}");
    assert!(
        calib["bias_bps"].is_f64() && calib["degraded"] == false,
        "{calib}"
    );
}
