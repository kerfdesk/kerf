// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0 (ff6826d): the proofs of its findings. Each test states what a person expects; `fNN_*` FAILED on ff6826d,
//! before finding NN was fixed. A child module of `core` (it uses the test desks of the bots' own tests).

use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::mock_chaos_tests::d;
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xA130_0000usize + n)
}

fn error(answer: &Value) -> String {
    status(answer)["error"].as_str().unwrap_or("").to_string()
}

/// F-01 (P0). `max_order_usd` reads an order's worth as its own limit price times its size. A sell that opens a short
/// and is priced far under the market is filled at the market, so it is worth the mark times its size: five times the
/// cap goes out and fills. (The buy of the same size at the market is refused, as it should be.)
#[test]
fn f01_a_sell_priced_under_the_market_is_not_held_by_max_order() {
    let mut desk = Paper::new(); // SOAK0, mark 10.00, 20 levels a side
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: Limits {
            max_orders_min: 0,
            ..Limits::default() // max_price_bps 200, as a new token has it
        },
        ..grant(1, BotMode::Paper)
    };
    // the control: 50 at the market is $500, five times the cap, and a buy of it is refused
    let buy = desk.act(&me, place(desk.limit(true, "10.2", "50", "Ioc", &cloid(1))));
    assert!(error(&buy).starts_with("limit max_order"), "{buy}");
    // the same 50 sold, priced at 2: "worth $100" to the cap, $500 on the market
    let sell = desk.act(&me, place(desk.limit(false, "2", "50", "Ioc", &cloid(2))));
    let short = desk.core.position_of(&desk.coin);
    assert!(
        error(&sell).starts_with("limit max_order") && short.is_zero(),
        "max_order_usd is $100, and the bot is short {short} of {} at a mark of 10 (${}): {sell}",
        desk.coin,
        short.abs() * Decimal::from(10)
    );
}

/// F-01 in LIVE, on the mock exchange with Hyperliquid's 80 % price corridor (oracle 2000: nothing under 400 is
/// taken). The cap is $100. A sell of 0.238 ETH ($476 at the mark) priced at 420 is "worth $99.96": it goes out and
/// the exchange fills it at the bids. Priced at 39, 2.5 ETH ($5,000) is "worth $97.50": the desk itself moves an IOC
/// priced outside the corridor to its edge (`band_gate`), and the exchange fills that too, fifty times the cap.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f01_live_sells_priced_far_under_the_market_fill_at_many_times_the_cap() {
    let live = Live::start().await;
    live.mock.price_band(Some("80"), true);
    let me = BotGrant {
        coins: vec!["ETH".into()],
        max_order_usd: 100.0,
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default() // max_price_bps 200
        },
        ..grant(2, BotMode::Live)
    };
    let sell = |px: &str, sz: &str, n: usize| json!({ "a": ASSET, "b": false, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": "Ioc" } } });
    let mut told = Vec::new();
    for (px, sz, n) in [("420", "0.238", 3), ("39", "2.5", 4), ("39", "2.5", 5)] {
        let answer = live.act(&me, place(sell(px, sz, n))).await;
        let short = live.mock.position("ETH");
        told.push(format!(
            "sell {sz} at {px} (worth ${} to the cap): the account is at {short} ETH; {}",
            d(px) * d(sz),
            status(&answer)
        ));
    }
    let short = live.mock.position("ETH");
    assert!(
        short.is_zero(),
        "max_order_usd is $100 and every order was let through; the exchange holds {short} ETH for the account (${} at the oracle of 2000):\n{}",
        short.abs() * Decimal::from(2000),
        told.join("\n")
    );
}

// ---- F-01, why `max_price_bps` let it through, and whether the same order gets past
// `max_position_usd` and the daily loss. `c01_*` are controls: they PASS on ff6826d and say what does hold.

fn sell(desk: &Paper, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    place(desk.limit(false, px, sz, tif, &cloid(n)))
}

fn limits() -> Limits {
    // the defaults of a token (max_price_bps 200), without the count of orders a minute
    Limits {
        max_orders_min: 0,
        ..Limits::default()
    }
}

/// F-01 with a trigger: a sell stop that OPENS a short (not reduce-only), 50 at a mark of 10 ($500), with the limit
/// price 0.5 after the trigger. To the cap it is "worth $25". The price rule does not read triggers at all
/// (docs: "a trigger nothing yet"), so nothing but `max_position_usd` holds it.
#[test]
fn f01_an_underpriced_trigger_sell_opens_five_times_the_cap() {
    let mut desk = Paper::new();
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: limits(),
        ..grant(6, BotMode::Paper)
    };
    let mut order = desk.limit(false, "0.5", "50", "Gtc", &cloid(20));
    order["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "9.95", "tpsl": "sl" } });
    let answer = desk.act(&me, place(order));
    desk.quote(9.92);
    for step in 0..6 {
        desk.core.bot_tick(now_ms() + step * 500);
        pump(&mut desk.core, &mut desk.rx);
    }
    let short = desk.core.position_of(&desk.coin);
    assert!(
        error(&answer).starts_with("limit max_order") && short.is_zero(),
        "max_order_usd is $100; the stop was taken ({}) and once the mark fell to 9.92 the bot is short {short} (${})",
        status(&answer),
        short.abs() * d("9.92")
    );
}

/// What F-01 does to the daily loss. A token with max_order_usd $100 and max_day_loss_usd $5: an order of $100 that
/// trades as far as the price rule lets it (200 bps) can lose $2. One sell of 150 priced at 0.6 ("worth $90") walks
/// fifteen levels of the book and loses $12.5 at once: two and a half days' limit in one order under the cap. The
/// figure of the day itself is right (it is counted from the fills), and the bot is stopped at the next look.
#[test]
fn f01_one_order_under_the_cap_loses_more_than_the_daily_loss_limit() {
    let mut desk = Paper::new();
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: Limits {
            max_day_loss_usd: 5.0,
            ..limits()
        },
        ..grant(5, BotMode::Paper)
    };
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    let answer = desk.act(&me, sell(&desk, "0.6", "150", "Ioc", 10));
    let lost = -desk
        .core
        .bot_day_pnl(5, now_ms())
        .expect("the day's figure is known");
    desk.core.bots.watch.looked_ms = 0;
    desk.core.bot_watch(t + 2_000);
    // an order let through that loses more than the day allows does stop the bot: the figure is not fooled
    assert!(
        lost < 5.0 || desk.core.bots.accounts.book.stop_of(5).stopped,
        "lost ${lost:.2} and not stopped"
    );
    assert!(
        lost <= 5.0 + 2.0,
        "max_order_usd $100, max_price_bps 200, max_day_loss_usd $5: one order lost ${lost:.2}; it was answered {}",
        status(&answer)
    );
}

/// Why `max_price_bps` (200) does not hold the sell of F-01: the rule reads where the order would TRADE by the book
/// the desk has (docs/bots.md, the table of limits: "how far past the mark an order may take liquidity, by the book
/// the desk has"), not what it is priced at. Priced at 0.6 (9,400 bps under the mark) 150 trade as far as 9.84, 160
/// bps: let through. Only an order the twenty visible levels cannot fill is read at its own price and refused. So
/// what F-01 lets through is as large as the visible book within 200 bps of the mark: here 207 units, $2,070.
#[test]
fn c01_max_price_bps_reads_where_the_book_fills_the_order_not_its_price() {
    let mut desk = Paper::new();
    let me = BotGrant {
        limits: limits(),
        ..grant(7, BotMode::Paper)
    };
    let book = desk.core.books.get(&desk.coin).unwrap().clone();
    let shown: Decimal = book.bids.iter().map(|l| l.sz).sum();
    assert_eq!((book.bids.len(), shown), (20, d("207")));
    assert_eq!(
        crate::bot_wall::reached(&book, false, d("150"), d("0.6"), false),
        Some(9.84)
    );
    assert_eq!(
        crate::bot_wall::reached(&book, false, d("208"), d("0.6"), false),
        Some(0.6)
    );
    let held = desk.act(&me, sell(&desk, "0.6", "208", "Ioc", 30));
    assert!(error(&held).starts_with("limit price"), "{held}");
    let passed = desk.act(&me, sell(&desk, "0.6", "150", "Ioc", 31));
    assert_eq!(status(&passed)["filled"]["totalSz"], "150", "{passed}");
}

/// `max_position_usd` is NOT got past by the same order: it counts the size at the mark, whatever the order's price.
/// IOC, GTC, post-only and a trigger, a price of 2 and of 0.0001; and up to the limit it does let through.
#[test]
fn c01_max_position_holds_the_underpriced_sell() {
    let mut desk = Paper::new();
    let me = BotGrant {
        limits: Limits {
            max_position_usd: 100.0,
            ..limits()
        },
        ..grant(8, BotMode::Paper)
    };
    let mut n = 40;
    for px in ["2", "0.0001"] {
        for tif in ["Ioc", "Gtc", "Alo", "trigger"] {
            n += 1;
            let mut order = desk.limit(
                false,
                px,
                "50",
                if tif == "trigger" { "Gtc" } else { tif },
                &cloid(n),
            );
            if tif == "trigger" {
                order["t"] =
                    json!({ "trigger": { "isMarket": true, "triggerPx": "9.95", "tpsl": "sl" } });
            }
            let held = desk.act(&me, place(order));
            assert!(
                error(&held).starts_with("limit max_position"),
                "{tif} at {px}: {held}"
            );
        }
    }
    assert!(desk.core.position_of(&desk.coin).is_zero());
    // 10 at a mark of 10 is the limit: let through; one more is not
    let passed = desk.act(&me, sell(&desk, "2", "10", "Ioc", 60));
    assert_eq!(status(&passed)["filled"]["totalSz"], "10", "{passed}");
    let held = desk.act(&me, sell(&desk, "2", "1", "Ioc", 61));
    assert!(error(&held).starts_with("limit max_position"), "{held}");
    assert_eq!(desk.core.position_of(&desk.coin), d("-10"));
}

/// The same in LIVE on the mock exchange: ETH at 2000, the limit of the position $100.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c01_live_max_position_holds_the_underpriced_sell() {
    let live = Live::start().await;
    live.mock.price_band(Some("80"), true);
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_position_usd: 100.0,
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(9, BotMode::Live)
    };
    let sell = |px: &str, sz: &str, n: usize| json!({ "a": ASSET, "b": false, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": "Ioc" } } });
    for (px, sz, n) in [("420", "0.238", 70), ("39", "2.5", 71)] {
        let held = live.act(&me, place(sell(px, sz, n))).await;
        assert!(
            error(&held).starts_with("limit max_position"),
            "{sz} at {px}: {held}"
        );
    }
    assert!(live.mock.position("ETH").is_zero());
    let passed = live.act(&me, place(sell("420", "0.04", 72))).await; // $80 at the mark
    assert_eq!(status(&passed)["filled"]["totalSz"], "0.04", "{passed}");
    let held = live.act(&me, place(sell("420", "0.02", 73))).await; // $120 with it
    assert!(error(&held).starts_with("limit max_position"), "{held}");
    assert_eq!(live.mock.position("ETH"), d("-0.04"));
}

/// F-02. The daily loss between two looks. The limit is $5. The loss of the day is counted right, but the bot is
/// stopped by a look that comes once a second (`bot_watch`, LOOK_EVERY_MS), not when an order is asked: an order that
/// opens is let through while the day's loss is already past the limit. Nothing is underpriced here (no F-01 in it):
/// round trips of 100 at the market ($1,000), each about $11.5 of spread and fees. A person expects the first order
/// after the limit is passed to be refused; on ff6826d all of them go out until the count of orders a minute (120 by
/// default) ends it, $1,382 down.
#[test]
fn f02_orders_open_after_the_daily_loss_limit_is_passed_until_the_next_look() {
    let mut desk = Paper::new();
    let me = BotGrant {
        limits: Limits {
            max_day_loss_usd: 5.0,
            ..Limits::default()
        }, // 120 orders a minute, 200 bps
        ..grant(10, BotMode::Paper)
    };
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    let (mut opened_past, mut ended) = (0, String::from("nothing"));
    for round in 0..200 {
        let lost = -desk.core.bot_day_pnl(10, now_ms()).unwrap_or(0.0);
        let buy = desk.act(
            &me,
            place(desk.limit(true, "10.2", "100", "Ioc", &cloid(100 + round))),
        );
        if !error(&buy).is_empty() {
            ended = error(&buy);
            break;
        }
        if lost >= 5.0 {
            opened_past += 1;
        }
        let mut close = desk.limit(false, "9.8", "100", "Ioc", &cloid(400 + round));
        close["r"] = json!(true);
        desk.act(&me, place(close));
    }
    let lost = -desk.core.bot_day_pnl(10, now_ms()).unwrap_or(0.0);
    assert!(
        opened_past == 0,
        "max_day_loss_usd is $5: {opened_past} orders opened after the day's loss had passed it, ${lost:.2} is lost; what ended it: {ended}"
    );
}

// ---- section 1, the rest

fn eth(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": tif } } })
}

/// Controls of `max_position_usd` (they pass): an order that fills in part and rests with the rest, its cancel, a
/// batch, `modify` and `batchModify`, and reduce-only orders with nothing or less to reduce.
#[test]
fn c1_max_position_through_partial_fills_batches_modify_and_reduce_only() {
    let me = BotGrant {
        limits: Limits {
            max_position_usd: 100.0,
            ..limits()
        },
        ..grant(11, BotMode::Paper)
    };
    let mut desk = Paper::new();
    let coin = desk.coin.clone();
    let worst = |desk: &Paper| {
        desk.core
            .bots
            .wall
            .worst(11, &desk.coin, desk.core.bot_v(11, &desk.coin))
    };
    // 8 fill at 10.01, 2 rest: the limit is full
    assert!(error(&desk.act(&me, buy(&desk, "10.01", "10", "Gtc", 200))).is_empty());
    assert_eq!(
        (desk.core.position_of(&coin), worst(&desk)),
        (d("8"), d("10"))
    );
    assert!(
        error(&desk.act(&me, buy(&desk, "9.5", "1", "Gtc", 201))).starts_with("limit max_position")
    );
    let canceled = desk.act(&me, json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": cloid(200) }] }));
    assert_eq!(status(&canceled), "success", "{canceled}");
    assert!(error(&desk.act(&me, buy(&desk, "9.5", "2", "Gtc", 202))).is_empty());
    assert!(
        error(&desk.act(&me, buy(&desk, "9.5", "1", "Gtc", 203))).starts_with("limit max_position")
    );
    // a batch of 5 x 4: two go, three do not
    let mut desk = Paper::new();
    let orders: Vec<Value> = (0..5)
        .map(|i| desk.limit(true, "9.5", "4", "Gtc", &cloid(210 + i)))
        .collect();
    let batch = desk.act(
        &me,
        json!({ "type": "order", "grouping": "na", "orders": orders }),
    );
    let told = batch["response"]["data"]["statuses"]
        .as_array()
        .unwrap()
        .clone();
    let held = |s: &Value| {
        s["error"]
            .as_str()
            .is_some_and(|e| e.starts_with("limit max_position"))
    };
    assert_eq!(
        told.iter().map(held).collect::<Vec<_>>(),
        [false, false, true, true, true],
        "{batch}"
    );
    // a modify cannot make an order larger than the limit, and two of a batch are counted together
    let larger = desk.act(&me, json!({ "type": "modify", "oid": cloid(210), "order": desk.limit(true, "9.5", "50", "Gtc", &cloid(220)) }));
    assert!(error(&larger).starts_with("limit max_position"), "{larger}");
    assert!(worst(&desk) <= d("10"));
    // reduce-only: flat it is refused, long 5 it sells 5 and no more, resting it never opens a short
    let mut desk = Paper::new();
    let mut close = desk.limit(false, "2", "50", "Ioc", &cloid(230));
    close["r"] = json!(true);
    assert!(error(&desk.act(&me, place(close.clone()))).contains("Reduce only"));
    desk.act(&me, buy(&desk, "10.5", "5", "Ioc", 231));
    close["c"] = json!(cloid(232));
    desk.act(&me, place(close));
    assert!(desk.core.position_of(&coin).is_zero());
    desk.act(&me, buy(&desk, "10.5", "5", "Ioc", 234));
    let mut rest = desk.limit(false, "10.5", "50", "Gtc", &cloid(233));
    rest["r"] = json!(true);
    desk.act(&me, place(rest));
    desk.quote(10.6);
    for step in 0..4 {
        desk.core.bot_tick(now_ms() + step * 500);
        pump(&mut desk.core, &mut desk.rx);
    }
    assert!(desk.core.position_of(&coin).is_zero());
}

/// Control (passes): LIVE, an order that waits for its trigger and would open stays in the count of the position for
/// as long as it waits (the count drops an order the exchange does not show after 5 s: a trigger is shown).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c1_live_a_trigger_that_opens_stays_in_the_count() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_position_usd: 100.0,
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(12, BotMode::Live)
    };
    let stop = |n: usize| {
        json!({ "a": ASSET, "b": false, "p": "1800", "s": "0.05", "r": false, "c": cloid(n),
            "t": { "trigger": { "isMarket": true, "triggerPx": "1900", "tpsl": "sl" } } })
    };
    assert!(error(&live.act(&me, place(stop(300))).await).is_empty());
    for (n, wait) in [(301, 500u64), (302, 6_000), (303, 6_000)] {
        tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
        let held = live.act(&me, place(stop(n))).await;
        assert!(
            error(&held).starts_with("limit max_position"),
            "after {wait} ms: {held}"
        );
    }
    assert_eq!(live.mock.open_triggers(), 1);
}

/// F-04. Docs (bots.md, the table of limits: `max_day_loss_usd` "0: none"), the changelog ("Each limit is your
/// choice ... an empty field is no limit") and `Limits::check` ("none is required, LIVE neither") say a
/// LIVE token needs no daily loss limit. A LIVE token made with NO LIMITS opens nothing: every order that opens is
/// refused with "this LIVE token has no daily loss limit: set one in the desk, until then it can only close".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f04_a_live_token_with_no_daily_loss_limit_can_only_close() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: limits(),
        ..grant(13, BotMode::Live)
    };
    assert!(
        me.limits.check(true).is_ok(),
        "the token is a good one for LIVE"
    );
    let answer = live
        .act(&me, place(eth(true, "2010", "0.01", "Ioc", 500)))
        .await;
    assert!(
        error(&answer).is_empty(),
        "a LIVE token with no limits (the person's choice) was refused: {}",
        status(&answer)
    );
}

/// F-05. A token as a build of 15-19.12 wrote it into kerf-bots.json: `max_leverage` 0, which then meant "LIVE, this
/// bot changes no leverage" (the comment on `BotGrant::max_leverage` still says so). The file has no word of which
/// meaning its zeros have (schema_version is 1 before and after), and since 19.12 the same 0 is "the market's
/// highest": the bot of the old token sets ETH to 20x. (`max_order_usd` 0 went the same way, from "the desk's
/// extension cap decides" to "no limit": the gateway's own test
/// `a_bot_with_no_limits_trades_in_paper_and_one_with_one_limit_is_cut_only_by_it` shows a cap of $100 not met.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f05_a_token_made_before_19_12_may_now_raise_the_leverage() {
    let old = r#"{ "id": 14, "name": "old", "mode": "live", "coins": ["ETH"], "max_order_usd": 0.0, "max_leverage": 0,
        "limits": { "max_position_usd": 500.0, "max_total_usd": 0.0, "max_day_loss_usd": 50.0, "day_loss": "cancel",
            "capital_usd": 0.0, "max_price_bps": 200.0, "max_orders_min": 120, "hours": [], "hours_end": "stay",
            "silence_s": 0, "silence": "cancel" },
        "strip_builder": false, "created_ms": 1797379200000, "world_epoch": 1, "token_sha256": "" }"#;
    let me: BotGrant = serde_json::from_str(old).expect("the file of an older build is read");
    let live = Live::start().await;
    let answer = live
        .act(
            &me,
            json!({ "type": "updateLeverage", "asset": ASSET, "isCross": true, "leverage": 20 }),
        )
        .await;
    let sent = live.sent("updateLeverage");
    assert!(
        answer["status"] == "err" && sent.is_empty(),
        "the old token did not let its bot change leverage; now it was answered {answer} and the exchange got {sent:?}"
    );
}

/// Control (passes): a bot's token trades and nothing else. Every other action of Hyperliquid's API is answered
/// `err` and nothing of it reaches the exchange; an order of somebody else is neither canceled nor moved.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c1_live_a_token_trades_and_nothing_else() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(15, BotMode::Live)
    };
    let other = BotGrant {
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(16, BotMode::Live)
    };
    const THEM: &str = "0x1111111111111111111111111111111111111111";
    let before = live.mock.requests().len();
    for kind in [
        "usdSend",
        "spotSend",
        "sendAsset",
        "withdraw3",
        "usdClassTransfer",
        "vaultTransfer",
        "subAccountTransfer",
        "subAccountSpotTransfer",
        "createSubAccount",
        "subAccountModify",
        "approveAgent",
        "approveBuilderFee",
        "setReferrer",
        "registerReferrer",
        "cDeposit",
        "cWithdraw",
        "tokenDelegate",
        "claimRewards",
        "twapOrder",
        "twapCancel",
        "updateIsolatedMargin",
        "topUpIsolatedOnlyMargin",
        "convertToMultiSigUser",
        "multiSig",
        "evmUserModify",
        "evmRawTx",
        "spotUser",
        "perpDeploy",
        "spotDeploy",
        "reserveRequestWeight",
        "noop",
        "agentEnableDexAbstraction",
        "userDexAbstraction",
        "userSetAbstraction",
        "agentSetAbstraction",
        "PerpDexClassTransfer",
        "perpDexClassTransfer",
        "borrowLend",
        "setDisplayName",
        "CValidatorAction",
        "CSignerAction",
        "linkStakingUser",
        "priorityBid",
        "createVault",
        "vaultModify",
        "vaultDistribute",
        "validatorL1Stream",
        "gossipPriorityBid",
        "userPortfolioMargin",
        "sendToEvmWithData",
        "ORDER",
        "Order",
        "",
    ] {
        let action = json!({ "type": kind, "destination": THEM, "amount": "1", "usd": 1000000, "hyperliquidChain": "Mainnet",
            "signatureChainId": "0xa4b1", "agentAddress": THEM, "builder": THEM, "maxFeeRate": "1%", "vaultAddress": THEM,
            "isDeposit": false, "asset": ASSET, "isBuy": true, "ntli": 1000000, "token": "USDC", "toPerp": false,
            "time": now_ms(), "nonce": now_ms(), "a": ASSET, "b": true, "s": "1", "r": false, "m": 5, "t": false,
            "twap": { "a": ASSET, "b": true, "s": "1", "r": false, "m": 5, "t": false } });
        let answer = live.act(&me, action).await;
        assert_eq!(answer["status"], "err", "{kind}: {answer}");
    }
    let got: Vec<String> = live.mock.requests()[before..]
        .iter()
        .map(|r| r.kind().to_string())
        .collect();
    assert!(got.is_empty(), "the exchange got {got:?}");
    // an order that is not this bot's
    let theirs = live
        .act(&other, place(eth(true, "1900", "0.01", "Gtc", 600)))
        .await;
    let oid = status(&theirs)["resting"]["oid"]
        .as_u64()
        .expect("the other bot's order rests");
    let sent_as = live.sent("order")[0]["action"]["orders"][0]["c"]
        .as_str()
        .unwrap()
        .to_string();
    for action in [
        json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": oid }] }),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cloid(600) }] }),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": sent_as }] }),
        json!({ "type": "modify", "oid": oid, "order": eth(true, "1999", "0.02", "Gtc", 601) }),
        json!({ "type": "batchModify", "modifies": [{ "oid": sent_as, "order": eth(true, "1999", "0.02", "Gtc", 602) }] }),
    ] {
        let answer = live.act(&me, action.clone()).await;
        let refused = answer["status"] == "err" || status(&answer).get("error").is_some();
        assert!(refused, "{action}: {answer}");
    }
    assert_eq!(
        live.mock.open_orders(),
        1,
        "the other bot's order rests as it was"
    );
    assert!(
        live.sent("cancel").is_empty()
            && live.sent("cancelByCloid").is_empty()
            && live.sent("modify").is_empty()
            && live.sent("batchModify").is_empty()
    );
}

fn buy(desk: &Paper, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    place(desk.limit(true, px, sz, tif, &cloid(n)))
}

/// F-03. A price or a size of twenty-nine digits in an order of a bot. The gateway passes the text on, the core
/// reads it as a decimal number and multiplies price by size for the cap (`bot_prepare`, `usd = px * sz`): the
/// multiplication overflows and PANICS. The release build has `panic = "abort"` (Cargo.toml: "A panic is logged by
/// the hook in app.rs, then the process ends"): one request of a bot whose world is the desk itself (a LIVE token on a
/// LIVE desk, a PAPER token on a PAPER desk) ends the desk for every bot and for the person, with whatever the desk
/// was guarding in software; a PAPER or REPLAY token on a LIVE desk ends its sandbox (a process of its own). A
/// reduce-only order does it as well.
#[test]
fn f03_a_number_of_29_digits_in_an_order_ends_the_desk() {
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: limits(),
        ..grant(17, BotMode::Paper)
    };
    let huge = "79228162514264337593543950335";
    let mut ended = Vec::new();
    for (n, (px, sz, reduce)) in [
        (huge, "5", false),
        ("10", huge, false),
        (huge, "5", true),
        ("1e3", huge, false),
    ]
    .into_iter()
    .enumerate()
    {
        let mut desk = Paper::new();
        let mut order = desk.limit(true, px, sz, "Ioc", &cloid(1000 + n));
        order["r"] = json!(reduce);
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            desk.act(&me, place(order.clone()))
        }));
        match ran {
            Ok(answer) => assert!(!error(&answer).is_empty(), "p={px} s={sz}: {answer}"),
            Err(e) => {
                let why = e
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()));
                ended.push(format!(
                    "p={px} s={sz} reduce-only={reduce}: panic \"{}\"",
                    why.unwrap_or_default()
                ));
            }
        }
    }
    assert!(ended.is_empty(), "the order is to be refused in words; the core panicked (the release build aborts the process):\n{}", ended.join("\n"));
}

/// F-03, the fuzz: 26 texts of a price by 26 of a size by 4 kinds of order. None may panic the core, and none may
/// leave the bot past its `max_position_usd` (that part holds).
#[test]
fn f03_fuzz_of_extreme_prices_and_sizes() {
    let texts = [
        "0",
        "-1",
        "-0",
        "1e3",
        "1E-3",
        "0.00000001",
        "0.0000000000000000000000000001",
        "79228162514264337593543950335",
        "792281625142643375935439503350",
        "99999999999999999999",
        "7922816251426433759354395033.5",
        "NaN",
        "inf",
        "Infinity",
        " 5 ",
        "5.",
        ".5",
        "0x10",
        "1_000",
        "",
        "5,5",
        "+5",
        "10",
        "9.5",
        "0.5",
        "1000000000000",
    ];
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: Limits {
            max_position_usd: 100.0,
            ..limits()
        },
        ..grant(17, BotMode::Paper)
    };
    let mut panics = Vec::new();
    let mut odd = Vec::new();
    let mut n = 1000;
    for px in texts {
        for sz in texts {
            for (buy, tif, reduce) in [
                (true, "Ioc", false),
                (false, "Gtc", false),
                (true, "Alo", false),
                (false, "Ioc", true),
            ] {
                n += 1;
                let mut desk = Paper::new();
                let mut order = desk.limit(buy, px, sz, tif, &cloid(n));
                order["r"] = json!(reduce);
                let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let answer = desk.act(&me, place(order.clone()));
                    let pos = desk.core.position_of(&desk.coin);
                    let worst =
                        desk.core
                            .bots
                            .wall
                            .worst(17, &desk.coin, desk.core.bot_v(17, &desk.coin));
                    (answer, pos, worst)
                }));
                match ran {
                    Err(e) => {
                        let why = e
                            .downcast_ref::<String>()
                            .cloned()
                            .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
                            .unwrap_or_default();
                        panics.push(format!(
                            "p={px:?} s={sz:?} buy={buy} {tif} r={reduce}: {why}"
                        ));
                    }
                    Ok((answer, pos, worst)) => {
                        if pos.abs() > d("10") || worst > d("10") {
                            odd.push(format!("p={px:?} s={sz:?} buy={buy} {tif} r={reduce}: pos {pos} worst {worst}: {}", status(&answer)));
                        }
                    }
                }
            }
        }
    }
    assert!(
        odd.is_empty(),
        "past the limit of the position:\n{}",
        odd.join("\n")
    );
    assert!(
        panics.is_empty(),
        "{} of {} orders panicked the core; the first of them:\n{}",
        panics.len(),
        n - 1000,
        panics
            .iter()
            .take(8)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

// ---- section 2: the worlds

async fn within(ms: u64, what: impl Fn() -> bool) -> bool {
    let until = tokio::time::Instant::now() + std::time::Duration::from_millis(ms);
    while tokio::time::Instant::now() < until {
        if what() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    what()
}

/// F-07. "A person moves a bot; it leaves a world with nothing behind" (CHANGELOG, docs/bots.md). The move
/// (`hl_compat::world_route`) lets a bot go when `held_now` reads no resting order and no position of it, and says
/// nothing to the core: a work the bot started (`kerfIntent`) is not ended, as `kerfExit` and a removal do end it.
/// A work has no order on the book while PAUSE BOTS holds it (its quote is pulled), and a slice has none while the
/// price is outside its corridor. So: LIVE, a smart_maker of the bot quotes; PAUSE BOTS; the bot reads as empty and
/// is moved to PAPER; RESUME BOTS - and the work of the bot that is now in PAPER puts its order back on the exchange.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f07_a_work_with_its_quote_pulled_outlives_the_move_of_its_bot_out_of_live() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(20, BotMode::Live)
    };
    let intent = json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "a130-7", "coin": "ETH",
        "side": "buy", "size": "0.01" });
    let answer = live.act(&me, intent).await;
    assert_eq!(answer["status"], "ok", "{answer}");
    assert!(
        within(8_000, || live.mock.open_orders() == 1).await,
        "the work quotes on the exchange"
    );
    live.desk
        .handle
        .request(ApiRequest::ExtPause { paused: true })
        .await
        .expect("PAUSE BOTS");
    assert!(
        within(8_000, || live.mock.open_orders() == 0).await,
        "PAUSE BOTS pulls the quote"
    );
    // what the move read before it let the bot go: the bot's resting orders and positions, as the bot reads them (the
    // desk hears of the cancel a moment after the exchange)
    let mut read = (usize::MAX, usize::MAX);
    for _ in 0..80 {
        let of = |kind: &str| json!({ "type": kind, "user": "0x0" });
        let orders = live.ask(&me, of("openOrders")).await.unwrap();
        let account = live.ask(&me, of("clearinghouseState")).await.unwrap();
        let count = |all: &Value| all.as_array().map_or(0, Vec::len);
        read = (count(&orders), count(&account["assetPositions"]));
        if read == (0, 0) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(read, (0, 0), "the bot reads as empty");
    // the move reads `kerfHeld` now: the work is named there with no order on the book, so the bot stays in LIVE
    let held = live.ask(&me, json!({ "type": "kerfHeld" })).await.unwrap();
    assert_eq!(
        held["works"],
        json!(["smart_maker on ETH (client_id a130-7)"]),
        "{held}"
    );
    let way_out = held["way_out"].as_str().unwrap_or("");
    assert!(way_out.contains("Stop, cancel all"), "{held}");
    // ... and what it tells the person to press ends the work: after RESUME BOTS nothing comes back
    let stopped = live.act(&me, json!({ "type": "kerfStop" })).await;
    assert_eq!(stopped["status"], "ok", "{stopped}");
    let mut left = held;
    for _ in 0..80 {
        left = live.ask(&me, json!({ "type": "kerfHeld" })).await.unwrap();
        if left["left"].is_null() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(left["left"].is_null(), "{left}");
    live.desk
        .handle
        .request(ApiRequest::ExtPause { paused: false })
        .await
        .expect("RESUME BOTS");
    let back = within(8_000, || live.mock.open_orders() > 0).await;
    assert!(!back, "{} order(s) back", live.mock.open_orders());
}

/// Control (section 2). The second line behind the gateway's routing: the core of a LIVE desk takes nothing from a
/// PAPER token, a REPLAY token or a PAPER token with Chaos, whatever the action - nothing reaches the exchange; and
/// the core of a PAPER desk takes nothing from a LIVE token.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c2_a_token_of_another_world_reaches_no_exchange() {
    let live = Live::start().await;
    let before = live.mock.requests().len();
    let paper = BotGrant {
        coins: vec!["ETH".into()],
        ..grant(31, BotMode::Paper)
    };
    let replay = BotGrant {
        coins: vec!["ETH".into()],
        tape: Some("t".into()),
        ..grant(32, BotMode::Replay)
    };
    let chaos = BotGrant {
        chaos: true,
        ..paper.clone()
    };
    let actions = [
        place(eth(true, "2100", "0.01", "Ioc", 900)),
        place(eth(false, "1900", "0.01", "Gtc", 901)),
        json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": 1 }] }),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cloid(900) }] }),
        json!({ "type": "modify", "oid": 1, "order": { "a": ASSET, "b": true, "p": "2000", "s": "0.01", "r": false,
            "t": { "limit": { "tif": "Gtc" } } } }),
        json!({ "type": "batchModify", "modifies": [{ "oid": 1, "order": { "a": ASSET, "b": true, "p": "2000", "s": "0.01",
            "r": false, "t": { "limit": { "tif": "Gtc" } } } }] }),
        json!({ "type": "scheduleCancel", "time": now_ms() + 60_000 }),
        json!({ "type": "updateLeverage", "asset": ASSET, "isCross": true, "leverage": 2 }),
        json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "a130-c2", "coin": "ETH", "side": "buy", "size": "0.01" }),
        json!({ "type": "kerfExit", "flatten": true }),
    ];
    for who in [&paper, &replay, &chaos] {
        for action in &actions {
            let answer = live.act(who, action.clone()).await;
            assert!(
                answer["status"] == "err" || answer.get("core_error").is_some(),
                "{:?} {} on a LIVE desk: {answer}",
                who.mode,
                action["type"]
            );
        }
    }
    tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
    let got: Vec<String> = live.mock.requests()[before..]
        .iter()
        .map(|r| r.kind().to_string())
        .collect();
    assert!(got.is_empty(), "the exchange got {got:?}");

    // a LIVE token on a PAPER desk
    let mut desk = Paper::new();
    let token = grant(33, BotMode::Live);
    let order = json!({ "a": 0, "b": true, "p": "10.05", "s": "5", "r": false, "c": cloid(910), "t": { "limit": { "tif": "Ioc" } } });
    let answer = desk.act(&token, place(order));
    assert!(
        answer["status"] == "err"
            && answer["response"]
                .as_str()
                .unwrap_or("")
                .contains("LIVE token"),
        "{answer}"
    );
    assert_eq!(desk.core.paper.orders().count(), 0);
}

// ---- section 3: signing and sending

/// F-09. "An answer that does not come in 30 s is `unknown: check orderStatus by cloid` - never "not placed", never
/// sent again by itself" (docs/bots.md, the head of core_bots.rs). The desk's HTTP client gives up after 15 s
/// (`hl-core/src/client.rs:726`), and any failure of the transport (a timeout, a reset, a 502 of the gateway in
/// front of the exchange) is an `ExecResult::Rejected { kind: Transport }` long before the 30 s: the bot's answer
/// is then an `error` status with the words of the HTTP client, and its order stream says `rejected` - what
/// Hyperliquid says of an order that is not on the book. Here the exchange took the order and only its answer was
/// lost: the order rests on the exchange and the bot is told it was refused. A bot that places it again holds
/// twice the size.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f09_an_order_whose_answer_was_lost_is_told_to_the_bot_as_refused() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(40, BotMode::Live)
    };
    let mut feed = crate::bots::feed().subscribe();
    live.mock.fail_exchange(502, 1, true);
    let answer = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 950)))
        .await;
    assert!(
        within(5_000, || live.mock.open_orders() == 1).await,
        "the exchange took the order: it rests there"
    );
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let mut said = Vec::new();
    while let Ok((bot, channel, text)) = feed.try_recv() {
        if bot == me.id && channel == "orderUpdates" {
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            for row in v["data"].as_array().cloned().unwrap_or_default() {
                said.push(row["status"].as_str().unwrap_or("").to_string());
            }
        }
    }
    let told = error(&answer);
    assert!(
        told.starts_with("unknown") && !said.iter().any(|s| s == "rejected"),
        "the order rests on the exchange ({} open); the bot's answer: {answer}; its order stream said {said:?}",
        live.mock.open_orders()
    );
}

// ---- section 5: stopping

/// Control (section 5). FLATTEN ALL while the exchange answers HTTP 429 to the first requests: the resting order of
/// a bot is taken off, the bot's position is closed, and until a person presses RESUME BOTS the bot opens nothing
/// (its order that only closes is still taken).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c5_flatten_all_through_429_takes_off_what_a_bot_holds_and_holds_the_bot() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(42, BotMode::Live)
    };
    let long = live
        .act(&me, place(eth(true, "2100", "0.02", "Ioc", 970)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let rests = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 971)))
        .await;
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    live.mock.fail_exchange(429, 2, false);
    let pressed = live
        .desk
        .handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await;
    assert!(pressed.is_ok(), "{pressed:?}");
    let flat = within(45_000, || {
        live.mock.open_orders() == 0 && live.mock.position("ETH").is_zero()
    })
    .await;
    assert!(
        flat,
        "after FLATTEN ALL through two 429: {} resting, position {}",
        live.mock.open_orders(),
        live.mock.position("ETH")
    );
    // the hold after a kill switch, where the automation API is on (a bot is served only while it is: `hl_compat::admit_as`)
    let mut desk = Paper::new();
    desk.core
        .ext_flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let bot = grant(43, BotMode::Paper);
    let order = buy(&desk, "9.5", "5", "Gtc", 973);
    let rests = desk.act(&bot, order);
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    desk.core.on_api(ApiRequest::CancelAll).expect("CANCEL ALL");
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(
        desk.core.paper.orders().count(),
        0,
        "CANCEL ALL takes the bot's order off"
    );
    let order = buy(&desk, "9.5", "5", "Gtc", 974);
    let again = desk.act(&bot, order);
    let said = format!("{again}");
    assert!(
        desk.core.paper.orders().count() == 0 && said.contains("PAUSE BOTS"),
        "after CANCEL ALL the bot opens nothing until RESUME BOTS: {said}"
    );
}

/// F-13. "`scheduleCancel` answers `ok` only while the exchange holds a deadline for the account" (docs/bots.md, "If
/// this machine stops"): the bot counts on the exchange to cancel its orders when KERF is gone. A clean exit of KERF
/// (QUIT ENGINE, Ctrl+C, the console window closed: `app.rs` run -> `StopAll`, then `CoreHandle::shutdown`) does not
/// touch the bot's resting orders (`StopAll` stops the desk's own engines) and then takes the deadline off the exchange
/// (`disarm_dms_on_exit`: "nothing of ours rests any more"). The bot's orders stay on the exchange with nobody to
/// cancel them: the bot has no key, and the door it would ask is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f13_a_clean_quit_leaves_the_bots_orders_resting_and_takes_their_deadline_off() {
    let mut live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(44, BotMode::Live)
    };
    let rests = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 980)))
        .await;
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    live.desk
        .handle
        .request(ApiRequest::DmsEnable { on: true })
        .await
        .expect("the switch is on");
    let armed = live
        .act(
            &me,
            json!({ "type": "scheduleCancel", "time": now_ms() + 60_000 }),
        )
        .await;
    assert_eq!(
        armed["status"], "ok",
        "the bot is told that the exchange holds a deadline: {armed}"
    );
    assert!(live.mock.dead_mans_switch().1.is_some(), "and it does");

    // QUIT ENGINE as `app.rs` does it: the engines are stopped, their cancels are waited for, the core ends
    let _ = live.desk.handle.request(ApiRequest::StopAll).await;
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        match live.desk.handle.request(ApiRequest::ActiveCount).await {
            Ok(value) if value["active"].as_u64().unwrap_or(0) == 0 => break,
            _ => {}
        }
    }
    live.desk.handle.shutdown().await;

    let (_, deadline, fired) = live.mock.dead_mans_switch();
    let resting = live.mock.open_orders();
    assert!(
        resting == 0 || deadline.is_some(),
        "KERF has quit: {resting} order(s) of the bot rest on the exchange, the deadline the bot was told of is {deadline:?} (fired {fired} time(s)), and nobody can cancel them"
    );
}

/// F-10. "An opening order is refused by the desk before the exchange would refuse it; cancels, `kerfExit` and
/// orders that only close are not" (docs/bots.md, "What the account can still afford"). `bot_exit_refusal`
/// (`core_bot_safety.rs:367`) refuses a bot's cancel and its reduce-only order once nine tenths of the address's
/// weight of the minute are spent ("the last tenth ... is kept for the person and the desk"), and the exchange
/// itself would still take them. A bot with a position and a resting order can then neither take the order off
/// nor close the position until the minute's weight falls back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f10_at_nine_tenths_of_the_minutes_weight_a_bot_cancels_and_leaves_with_kerf_exit() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(41, BotMode::Live)
    };
    let long = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 960)))
        .await;
    assert!(
        status(&long).get("filled").is_some(),
        "a long of the bot: {long}"
    );
    let rests = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 961)))
        .await;
    assert!(
        status(&rests).get("resting").is_some(),
        "an order of the bot rests: {rests}"
    );
    // the minute of the address at 91% of its weight (reads of the desk and of bots, the orders of the minute)
    let host = live.mock.api_url.clone();
    let cap = hl_core::client::ip_weight::cap();
    let used = hl_core::client::ip_weight::used(&host, now_ms());
    hl_core::client::ip_weight::note(&host, (cap * 91 / 100).saturating_sub(used), now_ms());
    let cancel = live
        .act(&me, json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cloid(961) }] }))
        .await;
    let close = live
        .act(&me, place(json!({ "a": ASSET, "b": false, "p": "1900", "s": "0.01", "r": true, "c": cloid(962),
            "t": { "limit": { "tif": "Ioc" } } })))
        .await;
    let (used, _) = (hl_core::client::ip_weight::used(&host, now_ms()), ());
    // (the owner's rule: a cancel of an order that rests always goes; the last tenth of the weight is not for a bot's
    // reduce-only order, which is told of the way that is always open: kerfExit)
    assert!(
        status(&cancel) == "success" && live.mock.open_orders() == 0,
        "{used} of {cap} weight spent, the exchange refuses nothing; the bot's cancel: {cancel}"
    );
    assert!(
        error(&close).contains("kerfExit"),
        "its reduce-only close: {close}"
    );
    // a cancel of an order that is not there costs the exchange nothing
    let sent = live.mock.requests().len();
    let gone = live
        .act(&me, json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cloid(999) }] }))
        .await;
    assert!(error(&gone).contains("never placed"), "{gone}");
    assert_eq!(live.mock.requests().len(), sent, "nothing was sent for it");
    let began = std::time::Instant::now();
    let exit = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    assert!(
        live.mock.position("ETH").is_zero() && began.elapsed().as_secs() < 8,
        "kerfExit goes whatever is left of the weight: {exit} after {:?}",
        began.elapsed()
    );
}

// ---- section 7: new in 1.3.0

/// F-11. A bot's REST read of `allMids` is answered from the desk's socket while the last `allMids` frame is at
/// most 15 s old (`bot_stream.rs`, `MIDS_FRESH_MS`), and the exchange pushes that stream once in about 12 s
/// (docs/bots.md:29). The REST answer has no time in it, so the bot cannot tell. docs/bots.md:194 gives one second
/// for the prices a bot is served from a copy ("`allMids` (1 s)"), and :198 names only the book's age. Here: the
/// socket is alive, the last `allMids` frame is 14 s old, and that is what the REST read gets.
#[test]
fn f11_a_rest_read_of_all_mids_gets_prices_fourteen_seconds_old() {
    use crate::bot_stream::{subs_of, Store};
    let now = 10_000_000;
    let mut socket = Store::default();
    socket.want(
        &subs_of(&json!({ "type": "allMids" })).unwrap(),
        now - 20_000,
    );
    socket.frame(
        "allMids",
        now - 14_000,
        &json!({ "mids": { "BTC": "100000" } }),
    );
    socket.frame("bbo:BTC", now - 50, &json!({})); // the socket is alive
    let served = socket.mids(now);
    assert!(
        served.is_none(),
        "a REST read of allMids now is answered {served:?}: the prices of 14 s ago, with nothing that says so"
    );
}
