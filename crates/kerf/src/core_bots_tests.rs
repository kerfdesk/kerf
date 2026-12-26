// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot's `exchange` actions do on the desk core in PAPER: the SDK's `order`, `cancel` and
//! `cancelByCloid` answered in the exchange's shape, each order under a cloid of the desk's own,
//! and the rules of the grant and the desk's gates before anything is sent.

use super::*;
use crate::bots::{BotGrant, BotMode};

fn grant(id: u32, mode: BotMode, coins: &[&str], max_usd: f64) -> BotGrant {
    BotGrant {
        id,
        name: format!("bot{id}"),
        mode,
        coins: coins.iter().map(|c| c.to_string()).collect(),
        max_order_usd: max_usd,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd: 1e9,
            max_day_loss_usd: 1e9,
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Default::default()
        },
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

fn quote(core: &mut Core, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
}

fn desk() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
    u32,
) {
    let (mut core, rx, ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let asset = core.universe.markets[0].asset_id;
    quote(&mut core, &coin, 10.0);
    (core, rx, ui, coin, asset)
}

fn send(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    who: &BotGrant,
    action: Value,
) -> Value {
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(who.clone(), action, 0.0, reply);
    pump(core, rx);
    answer
        .try_recv()
        .expect("the answer came")
        .expect("an answer, not a core error")
}

fn order(asset: u32, buy: bool, px: &str, sz: &str, tif: &str, cloid: Option<&str>) -> Value {
    let mut wire = json!({ "a": asset, "b": buy, "p": px, "s": sz, "r": false, "t": { "limit": { "tif": tif } } });
    if let Some(c) = cloid {
        wire["c"] = json!(c);
    }
    wire
}

const MINE: &str = "0x00000000000000000000000000000001";

/// (LEDGER 81) After a loss Tilt Guard holds back an entry larger than its limit. A bot's order is such an entry, and
/// what it is worth is its size on the market, not its size at the price the bot wrote: a sell of 5 priced at 20
/// with the market at 99 is "worth $100" by its own price and $495 when it fills. A buy never pays more than its own
/// price (`crate::worth`): 5 at 20 is an entry of $100 and rests, 25 at 20 is one of $500. Under the limit a bot
/// trades on.
#[test]
fn tilt_guard_reads_a_bots_order_by_what_it_is_worth_on_the_market() {
    let (mut core, mut rx, _ui) = offline_core(4);
    // one losing trade of about $200: nothing above about $400 for half an hour; the market is at 99
    let (coin, cap) = super::audit130b_limits_tests::revenge_limit(&mut core, &mut rx);
    let asset = core.universe.markets[0].asset_id;
    assert_eq!(core.universe.markets[0].coin, coin);
    let bot = grant(81, BotMode::Paper, &[], 0.0);
    let said = |core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, wire: Value| {
        let answer = send(
            core,
            rx,
            &bot,
            json!({ "type": "order", "grouping": "na", "orders": [wire] }),
        );
        let status = &answer["response"]["data"]["statuses"][0];
        status["error"].as_str().unwrap_or_default().to_string()
    };
    // (what it is: its price, its size) -> each is $495 or more when it fills, over the limit of about $400
    let over = [
        ("a buy at the market", true, "99.5", "5", "Gtc"),
        (
            "a sell priced far under the market",
            false,
            "20",
            "5",
            "Ioc",
        ),
        (
            "a large buy resting far under the market",
            true,
            "20",
            "25",
            "Alo",
        ),
    ];
    for (what, buy, px, sz, tif) in over {
        let refused = said(&mut core, &mut rx, order(asset, buy, px, sz, tif, None));
        println!("PPV_REACHED {what} of a bot, {sz} at {px} under a Tilt Guard limit of ${cap:.2}: {refused:?}");
        assert!(
            refused.contains("Tilt Guard: this entry is $"),
            "{what} (limit ${cap:.2}): {refused:?}"
        );
        assert!(core.paper.position(&coin).is_zero(), "{what}");
        assert!(core.orders_view().iter().all(|o| o.coin != coin), "{what}");
    }
    // under the limit the bot trades: 2 at 99 is $198
    let small = said(
        &mut core,
        &mut rx,
        order(asset, true, "99.5", "2", "Gtc", None),
    );
    assert_eq!(small, "", "an entry under the limit goes");
    // and a buy far under the market is as large as its own price says: 5 at 20 is $100
    let resting = said(
        &mut core,
        &mut rx,
        order(asset, true, "20", "5", "Alo", None),
    );
    assert_eq!(resting, "", "a small buy far under the market rests");
    let rests: Vec<_> = core.orders_view();
    assert_eq!(rests.iter().filter(|o| o.coin == coin).count(), 1);
}

/// (the audit of 23.12) What the desk itself refuses, with nothing sent, carries the door's mark and is counted with
/// the bot's refusals, whatever its words begin with. Only `limit <rule>: ...` was told from the exchange's answer:
/// an order the desk could not read, a guard's no or "KERF is closing" were "rejected by the exchange" in the bot's
/// journal and in no count. What the (paper) exchange says of an order that went out carries no mark.
#[test]
fn what_the_desk_refuses_itself_is_marked_not_sent_and_counted() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(391, BotMode::Paper, &[], 0.0);
    let ask = |core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, wire: Value| {
        let answer = send(
            core,
            rx,
            &bot,
            json!({ "type": "order", "grouping": "na", "orders": [wire] }),
        );
        answer["response"]["data"]["statuses"][0].clone()
    };
    // a time in force the desk does not know: refused on the desk
    let unread = ask(
        &mut core,
        &mut rx,
        order(asset, true, "9", "5", "Fok", None),
    );
    let counted = core.bots.wall.refusals(bot.id);
    println!(
        "PPV_REACHED an order the desk could not read: {unread}; the bot's refusals {counted:?}"
    );
    assert!(
        unread["error"].as_str().unwrap().starts_with("unknown tif"),
        "{unread}"
    );
    assert_eq!(unread["kerfNotSent"], true, "{unread}");
    assert_eq!(counted.get("desk"), Some(&1), "{counted:?}");
    // a limit counts itself under its own rule, once
    let capped = grant(392, BotMode::Paper, &[], 20.0);
    let over = send(
        &mut core,
        &mut rx,
        &capped,
        json!({ "type": "order", "grouping": "na", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    let over = &over["response"]["data"]["statuses"][0];
    assert!(
        over["error"]
            .as_str()
            .unwrap()
            .starts_with("limit max_order: "),
        "{over}"
    );
    assert_eq!(over["kerfNotSent"], true, "{over}");
    let counted = core.bots.wall.refusals(capped.id);
    assert_eq!(
        (counted.get("max_order"), counted.get("desk")),
        (Some(&1), None),
        "{counted:?}"
    );
    // the exchange's own no to an order that went out: a post-only that would cross
    let crossed = ask(
        &mut core,
        &mut rx,
        order(asset, true, "11", "5", "Alo", None),
    );
    assert!(crossed["error"].is_string(), "{crossed}");
    assert!(crossed.get("kerfNotSent").is_none(), "{crossed}");
    assert_eq!(core.bots.wall.refusals(bot.id).get("desk"), Some(&1));
}

#[test]
fn an_order_rests_is_answered_like_the_exchange_and_cancels_by_the_bots_cloid() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let placed = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "grouping": "na", "orders": [order(asset, true, "9", "5", "Gtc", Some(MINE))] }),
    );
    assert_eq!(placed["status"], "ok", "{placed}");
    assert_eq!(placed["response"]["type"], "order");
    let status = &placed["response"]["data"]["statuses"][0];
    let oid = status["resting"]["oid"].as_u64().expect("it rests");
    assert_eq!(
        status["resting"]["cloid"], MINE,
        "the bot's own cloid comes back"
    );
    // the desk keeps it under a cloid of its own, engine 0 like the person's (re-sync keeps it), written as the bot's
    let kept = core
        .orders_view()
        .into_iter()
        .find(|o| o.oid == oid)
        .expect("it is open");
    assert_eq!(kept.owner, format!("bot#{}", bot.id));
    assert_ne!(kept.cloid.map(|c| c.to_hex()).as_deref(), Some(MINE));
    // the bot sees its cloid, not the desk's
    let open = core.bot_own_info(&bot, "openOrders", &json!({}));
    assert_eq!(open[0]["cloid"], MINE);
    assert_eq!(open[0]["side"], "B");
    // another bot cannot cancel it, this one can by cloid
    let other = grant(2, BotMode::Paper, &[], 0.0);
    let refused = send(
        &mut core,
        &mut rx,
        &other,
        json!({ "type": "cancel", "cancels": [{ "a": asset, "o": oid }] }),
    );
    assert!(
        refused["response"]["data"]["statuses"][0]["error"]
            .as_str()
            .unwrap()
            .contains("not this bot's"),
        "{refused}"
    );
    let canceled = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": asset, "cloid": MINE }] }),
    );
    assert_eq!(
        canceled["response"]["data"]["statuses"][0], "success",
        "{canceled}"
    );
    assert!(core
        .orders_view()
        .iter()
        .all(|o| o.coin != coin || o.oid != oid));
    let again = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "cancel", "cancels": [{ "a": asset, "o": oid }] }),
    );
    assert!(again["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("never placed"));
}

#[test]
fn a_bots_order_the_exchange_refuses_is_told_to_the_bot_and_raises_no_alarm_on_the_desk() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    // an order under the exchange's $10: the exchange refuses it
    let refused = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "grouping": "na", "orders": [order(asset, true, "9", "0.5", "Gtc", Some(MINE))] }),
    );
    let status = &refused["response"]["data"]["statuses"][0];
    assert_eq!(
        status["error"], "Order must have minimum value of $10.",
        "{refused}"
    );
    assert!(
        !core
            .alerts
            .iter()
            .any(|a| a.level == AlertLevel::Critical && a.message.contains("failed")),
        "{:?}",
        core.alerts
            .iter()
            .map(|a| a.message.clone())
            .collect::<Vec<_>>()
    );
}

#[test]
fn an_ioc_that_crosses_fills_and_the_answer_says_so() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let done = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "11", "2", "Ioc", None)] }),
    );
    let status = &done["response"]["data"]["statuses"][0];
    assert!(status["filled"]["totalSz"].is_string(), "{done}");
    assert!(status["filled"]["oid"].is_u64());
}

#[test]
fn the_grant_and_the_desk_refuse_before_anything_is_sent() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let sends = |core: &Core| core.orders_view().len();
    // the most one order may be worth
    let small = grant(1, BotMode::Paper, &[], 20.0);
    let big = send(
        &mut core,
        &mut rx,
        &small,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    assert!(
        big["response"]["data"]["statuses"][0]["error"]
            .as_str()
            .unwrap()
            .contains("limit of this bot"),
        "{big}"
    );
    // the markets of the grant
    let elsewhere = grant(1, BotMode::Paper, &["NOT-THIS"], 0.0);
    let wrong = send(
        &mut core,
        &mut rx,
        &elsewhere,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    assert!(
        wrong["response"]["data"]["statuses"][0]["error"]
            .as_str()
            .unwrap()
            .contains(&coin),
        "{wrong}"
    );
    // a LIVE token on a PAPER desk
    let live = grant(1, BotMode::Live, &[], 0.0);
    let held = send(
        &mut core,
        &mut rx,
        &live,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    assert_eq!(held["status"], "err");
    assert!(held["response"].as_str().unwrap().contains("LIVE token"));
    // the grouped orders and the actions that are not orders
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let grouped = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "grouping": "positionTpsl", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    assert!(grouped["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("grouping"));
    for kind in ["usdSend", "withdraw3", "approveAgent", "spotSend"] {
        let r = send(&mut core, &mut rx, &bot, json!({ "type": kind }));
        assert_eq!(r["status"], "err", "{kind}");
    }
    // PAUSE BOTS holds a new order, never a reduce-only one
    core.ext_flags
        .paused
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let paused = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    assert!(paused["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("bots_paused"));
    assert_eq!(sends(&core), 0, "nothing of it reached the book");
}

#[test]
fn an_answer_that_does_not_come_is_unknown_never_not_placed() {
    let (mut core, _rx, _ui, _coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
        0.0,
        reply,
    );
    // the exchange's answer is never pumped: thirty seconds go by
    core.bot_expire(now_ms() + 31_000);
    let value = answer.try_recv().unwrap().unwrap();
    let error = value["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap();
    assert!(
        error.starts_with("unknown") && error.contains("orderStatus"),
        "{error}"
    );
}

#[test]
fn a_modify_is_the_exchanges_own_replace_by_oid_or_cloid_and_only_for_the_bots_own_order() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let placed = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", Some(MINE))] }),
    );
    let oid = placed["response"]["data"]["statuses"][0]["resting"]["oid"]
        .as_u64()
        .unwrap();
    // by oid, to another price: one answer, a new oid, the old order gone, never two orders
    let moved = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "modify", "oid": oid, "order": order(asset, true, "9.5", "5", "Gtc", Some(MINE)) }),
    );
    assert_eq!(moved["status"], "ok", "{moved}");
    assert_eq!(moved["response"]["type"], "modify");
    let new_oid = moved["response"]["data"]["statuses"][0]["resting"]["oid"]
        .as_u64()
        .expect("it rests again");
    assert_ne!(new_oid, oid);
    let mine: Vec<_> = core
        .orders_view()
        .into_iter()
        .filter(|o| o.coin == coin)
        .collect();
    assert_eq!(mine.len(), 1, "one order, not the old and the new");
    assert_eq!(mine[0].oid, new_oid);
    assert_eq!(mine[0].px, "9.5");
    // by cloid, in a batchModify
    let batch = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "batchModify", "modifies": [
            { "oid": MINE, "order": order(asset, true, "9.25", "4", "Gtc", Some(MINE)) }] }),
    );
    assert_eq!(batch["response"]["type"], "batchModify", "{batch}");
    assert!(batch["response"]["data"]["statuses"][0]["resting"]["oid"].is_u64());
    // another bot's order is not for it to move; a trigger is not modified
    let other = grant(2, BotMode::Paper, &[], 0.0);
    let live = core
        .orders_view()
        .into_iter()
        .find(|o| o.coin == coin)
        .unwrap();
    let refused = send(
        &mut core,
        &mut rx,
        &other,
        json!({ "type": "modify", "oid": live.oid, "order": order(asset, true, "9", "5", "Gtc", None) }),
    );
    assert!(refused["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("not this bot's"));
    let trigger = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "modify", "oid": live.oid, "order": { "a": asset, "b": true, "p": "9", "s": "5", "r": false,
            "t": { "trigger": { "isMarket": false, "triggerPx": "9", "tpsl": "sl" } } } }),
    );
    assert!(trigger["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("only a limit order"));
    // an order that is gone cannot be modified
    let gone = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "modify", "oid": 999_999, "order": order(asset, true, "9", "5", "Gtc", None) }),
    );
    assert!(gone["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap()
        .contains("canceled or filled"));
}

#[test]
fn a_modify_keeps_the_tif_so_a_gtc_may_take_and_an_alo_may_not() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let placed = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", None)] }),
    );
    let oid = placed["response"]["data"]["statuses"][0]["resting"]["oid"]
        .as_u64()
        .unwrap();
    // Alo across the book is refused and the order stays where it was
    let refused = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "modify", "oid": oid, "order": order(asset, true, "11", "5", "Alo", None) }),
    );
    assert!(
        refused["response"]["data"]["statuses"][0]["error"].is_string(),
        "{refused}"
    );
    assert!(core.orders_view().iter().any(|o| o.oid == oid));
    // Gtc across the book fills, in the same step
    let taken = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "modify", "oid": oid, "order": order(asset, true, "11", "5", "Gtc", None) }),
    );
    assert!(
        taken["response"]["data"]["statuses"][0]["filled"]["totalSz"].is_string(),
        "{taken}"
    );
    assert!(core.orders_view().iter().all(|o| o.oid != oid));
}

#[test]
fn the_account_feeds_of_a_bots_socket_get_its_order_updates_and_fills_only() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(77, BotMode::Paper, &[], 0.0);
    let mut feed = crate::bots::feed().subscribe();
    send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", Some(MINE))] }),
    );
    send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "11", "2", "Ioc", None)] }),
    );
    let mut channels = Vec::new();
    let mut statuses = Vec::new();
    while let Ok((who, channel, text)) = feed.try_recv() {
        if who != 77 {
            continue;
        }
        channels.push(channel);
        let v: Value = serde_json::from_str(&text).unwrap();
        if channel == "orderUpdates" {
            statuses.push(v["data"][0]["status"].as_str().unwrap().to_string());
            assert!(v["data"][0]["order"]["oid"].is_u64(), "{v}");
        }
    }
    assert!(statuses.contains(&"open".to_string()), "{statuses:?}");
    assert!(statuses.contains(&"filled".to_string()), "{statuses:?}");
    assert!(channels.contains(&"userFills"), "{channels:?}");
    assert!(channels.contains(&"user"), "{channels:?}");
}

#[test]
fn a_market_the_desk_does_not_look_at_is_followed_from_the_bots_first_order() {
    let (mut core, mut rx, _ui, _coin, _asset) = desk();
    let other = core.universe.markets[1].clone();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    assert!(!core.warm.contains_key(&other.coin));
    // the order is not refused: it waits inside the desk for the book of its market
    let (reply, mut answer) = oneshot::channel();
    let action =
        json!({ "type": "order", "orders": [order(other.asset_id, true, "1", "20", "Gtc", None)] });
    core.bot_action(bot.clone(), action.clone(), 0.0, reply);
    pump(&mut core, &mut rx);
    assert!(answer.try_recv().is_err(), "no answer while it waits");
    assert!(
        core.warm.contains_key(&other.coin),
        "the desk follows it now"
    );
    // the book comes: the order goes on at the next tick and rests
    quote(&mut core, &other.coin, 2.0);
    core.bot_tick(now_ms());
    pump(&mut core, &mut rx);
    let placed = answer
        .try_recv()
        .expect("answered")
        .expect("not a core error");
    assert!(
        placed["response"]["data"]["statuses"][0]["resting"]["oid"].is_u64(),
        "{placed}"
    );
    // no book in five seconds: only then the refusal, with the reason
    let third = core.universe.markets[2].clone();
    let (reply, mut answer) = oneshot::channel();
    let action =
        json!({ "type": "order", "orders": [order(third.asset_id, true, "1", "20", "Gtc", None)] });
    core.bot_action(bot, action, 0.0, reply);
    core.bot_tick(now_ms() + 1_000);
    pump(&mut core, &mut rx);
    assert!(answer.try_recv().is_err(), "it still waits after a second");
    core.bot_tick(now_ms() + super::bots_desk::BOOK_WAIT_MS + 1);
    pump(&mut core, &mut rx);
    let refused = answer
        .try_recv()
        .expect("answered")
        .expect("not a core error");
    let said = refused["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap_or_default();
    assert!(said.contains("stale"), "{refused}");
}

/// The first order of a bot may come before the first book of its market: the desk has just started, or the machine
/// is loaded. The order waited two seconds and was then refused ("no market data for this market yet" in PAPER), and
/// a bot written for the SDK does not ask again: many stop at their first refusal. It waits five, as a basket does.
#[test]
fn a_book_that_comes_three_seconds_after_the_bots_first_order_finds_the_order_waiting() {
    let (mut core, mut rx, _ui, _coin, _asset) = desk();
    let other = core.universe.markets[1].clone();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    let (reply, mut answer) = oneshot::channel();
    let action =
        json!({ "type": "order", "orders": [order(other.asset_id, true, "1", "20", "Gtc", None)] });
    let sent = now_ms();
    core.bot_action(bot, action, 0.0, reply);
    pump(&mut core, &mut rx);
    assert!(answer.try_recv().is_err(), "no answer while it waits");
    // three seconds on and still no book
    core.bot_tick(sent + 3_000);
    pump(&mut core, &mut rx);
    let early = answer.try_recv();
    println!("PPV_REACHED three seconds on, no book yet: {early:?}");
    assert!(
        early.is_err(),
        "the order still waits for its book: {early:?}"
    );
    // the book comes: the order goes on and rests
    quote(&mut core, &other.coin, 2.0);
    core.bot_tick(now_ms());
    pump(&mut core, &mut rx);
    let placed = answer
        .try_recv()
        .expect("answered")
        .expect("not a core error");
    assert!(
        placed["response"]["data"]["statuses"][0]["resting"]["oid"].is_u64(),
        "{placed}"
    );
}

/// The desk stops following a market (the person's chart went to another one) and drops its book. The time of that
/// book stayed behind, so for five seconds the market read as live with no book: a bot's order there did not wait, and
/// was refused with "no market data for this market yet". It waits for the next book, as on any market with none.
#[test]
fn an_order_on_a_market_whose_book_the_desk_has_just_dropped_waits_for_the_next_one() {
    let (mut core, mut rx, _ui, _coin, _asset) = desk();
    let other = core.universe.markets[1].clone();
    let bot = grant(1, BotMode::Paper, &[], 0.0);
    // the chart was on the market and has left it
    core.selected = other.coin.clone();
    core.resync_subscriptions();
    quote(&mut core, &other.coin, 2.0);
    core.selected = core.universe.markets[0].coin.clone();
    core.resync_subscriptions();
    assert!(
        !core.books.contains_key(&other.coin),
        "the scenario did not build: the book is still there"
    );
    let (reply, mut answer) = oneshot::channel();
    let action =
        json!({ "type": "order", "orders": [order(other.asset_id, true, "1", "20", "Gtc", None)] });
    core.bot_action(bot, action, 0.0, reply);
    pump(&mut core, &mut rx);
    let early = answer.try_recv();
    println!("PPV_REACHED an order on a market whose book was just dropped: {early:?}");
    assert!(early.is_err(), "it waits for a book: {early:?}");
    quote(&mut core, &other.coin, 2.0);
    core.bot_tick(now_ms());
    pump(&mut core, &mut rx);
    let placed = answer
        .try_recv()
        .expect("answered")
        .expect("not a core error");
    assert!(
        placed["response"]["data"]["statuses"][0]["resting"]["oid"].is_u64(),
        "{placed}"
    );
}

/// The keys of a perp fill row of Hyperliquid (mainnet `userFills` of a public vault address,
/// 2026-12-15: 2000 rows, one key set; `liquidation` on three, `cloid` and `builderFee` when
/// the order had them).
const HL_FILL_KEYS: &[&str] = &[
    "coin",
    "px",
    "sz",
    "side",
    "time",
    "startPosition",
    "dir",
    "closedPnl",
    "hash",
    "oid",
    "crossed",
    "fee",
    "tid",
    "feeToken",
    "twapId",
];

fn ioc(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    bot: &BotGrant,
    asset: u32,
    buy: bool,
    sz: &str,
) {
    let px = if buy { "11" } else { "9" };
    let done = send(
        core,
        rx,
        bot,
        json!({ "type": "order", "orders": [order(asset, buy, px, sz, "Ioc", Some(MINE))] }),
    );
    assert!(
        done["response"]["data"]["statuses"][0]["filled"].is_object(),
        "{done}"
    );
}

#[test]
fn a_fill_row_is_hyperliquids_with_the_position_before_it_the_direction_and_what_it_realized() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(5, BotMode::Paper, &[], 0.0);
    let mut feed = crate::bots::feed().subscribe();
    ioc(&mut core, &mut rx, &bot, asset, true, "4");
    ioc(&mut core, &mut rx, &bot, asset, false, "2");
    ioc(&mut core, &mut rx, &bot, asset, false, "6");
    // oldest first by time, newest first without it - as the exchange answers
    let rows = core.bot_own_info(&bot, "userFillsByTime", &json!({ "startTime": 0 }));
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 3, "{rows:?}");
    let newest = core.bot_own_info(&bot, "userFills", &json!({}));
    assert_eq!(newest[0]["tid"], rows[2]["tid"]);
    for row in rows {
        let keys: Vec<&str> = row
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        for key in HL_FILL_KEYS {
            assert!(keys.contains(key), "{key} is missing: {row}");
        }
        for key in &keys {
            assert!(
                HL_FILL_KEYS.contains(key) || ["cloid", "builderFee"].contains(key),
                "{key} is not a key of Hyperliquid's row: {row}"
            );
        }
        for key in ["px", "sz", "startPosition", "closedPnl", "fee"] {
            let text = row[key].as_str().unwrap();
            assert!(
                text.contains('.') && text.parse::<f64>().is_ok(),
                "{key}: {row}"
            );
        }
        assert_eq!(row["hash"].as_str().unwrap().len(), 66);
        assert_eq!(row["feeToken"], "USDC");
        assert_eq!(row["cloid"], MINE, "the bot's own cloid");
        assert!(row["twapId"].is_null());
    }
    let seen: Vec<(&str, &str)> = rows
        .iter()
        .map(|r| {
            (
                r["dir"].as_str().unwrap(),
                r["startPosition"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        seen,
        vec![
            ("Open Long", "0.0"),
            ("Close Long", "4.0"),
            ("Long > Short", "2.0")
        ]
    );
    assert_eq!(rows[0]["closedPnl"], "0.0");
    // what the close realized: the size closed times the way from the entry to the exit
    let entry: f64 = rows[0]["px"].as_str().unwrap().parse().unwrap();
    for (row, closed) in [(&rows[1], 2.0), (&rows[2], 2.0)] {
        let exit: f64 = row["px"].as_str().unwrap().parse().unwrap();
        let said: f64 = row["closedPnl"].as_str().unwrap().parse().unwrap();
        assert!((said - closed * (exit - entry)).abs() < 1e-6, "{row}");
        assert!(
            said != 0.0,
            "a close that crossed the spread realized something: {row}"
        );
    }
    let fee: f64 = rows[0]["fee"].as_str().unwrap().parse().unwrap();
    assert!(fee > 0.0, "a taker fill pays a fee: {}", rows[0]);
    // the socket's push is the same row, without `isSnapshot`
    let mut pushed = Vec::new();
    while let Ok((who, channel, text)) = feed.try_recv() {
        if who == 5 && channel == "userFills" {
            pushed.push(serde_json::from_str::<Value>(&text).unwrap());
        }
    }
    assert_eq!(pushed.len(), 3);
    assert!(pushed[1]["data"].get("isSnapshot").is_none());
    assert_eq!(pushed[1]["data"]["fills"][0], rows[1]);
}

#[test]
fn hyperliquids_words_for_the_direction_of_a_fill() {
    use super::bots_desk::{hl_dir, hl_num};
    assert_eq!(hl_dir(false, 0.0, true, 1.0), "Open Long");
    assert_eq!(hl_dir(false, -7605.9, false, 19.6), "Open Short");
    assert_eq!(hl_dir(false, 20952.0, false, 111.0), "Close Long");
    assert_eq!(hl_dir(false, -63320829.0, true, 1818182.0), "Close Short");
    assert_eq!(hl_dir(false, 2.0, false, 2.0), "Close Long");
    assert_eq!(hl_dir(false, -297.0, true, 1005.0), "Short > Long");
    assert_eq!(hl_dir(false, 4.704, false, 4.77), "Long > Short");
    assert_eq!(hl_dir(true, 5.0, false, 1.0), "Sell");
    assert_eq!(hl_num(0.0, 6), "0.0");
    assert_eq!(hl_num(111.0, 8), "111.0");
    assert_eq!(hl_num(-7.862352, 6), "-7.862352");
    assert_eq!(hl_num(-0.0000001, 6), "0.0");
}

#[test]
fn a_funding_payment_reaches_the_bot_that_held_the_position_and_its_userfunding_read() {
    let (mut core, _rx, _ui, coin, _asset) = desk();
    let bot = grant(77, BotMode::Paper, &[], 0.0);
    // the whole of the account's position is the bot's, since before the payments
    let held = "-0.14681".parse().unwrap();
    core.bots.accounts.book.open(77, &coin, 0);
    core.bots
        .accounts
        .book
        .fill(77, &coin, 500, held, Decimal::ONE, 0.0);
    let mut feed = crate::bots::feed().subscribe();
    let payment = |time: u64, usdc: &str| hl_core::funding::FundingPayment {
        time,
        coin: coin.clone(),
        usdc: usdc.parse().unwrap(),
        szi: "-0.14681".parse().unwrap(),
        funding_rate: "0.0000017874".parse().unwrap(),
    };
    core.bot_funding(&payment(2_000, "0.011469"));
    core.bot_funding(&payment(1_000, "-0.5"));
    let rows = core.bot_own_info(&bot, "userFunding", &json!({ "startTime": 0 }));
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[0]["time"], 1_000, "oldest first: {rows}");
    assert_eq!(rows[1]["hash"].as_str().unwrap().len(), 66);
    assert_eq!(
        rows[1]["delta"],
        json!({ "type": "funding", "coin": coin, "usdc": "0.011469", "szi": "-0.14681",
            "fundingRate": "0.0000017874", "nSamples": null })
    );
    assert_eq!(
        core.bot_own_info(&bot, "userFunding", &json!({ "startTime": 1_500 }))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // the feed is one for the process: the other tests' bots speak on it too
    let mut pushed = None;
    while let Ok((who, channel, text)) = feed.try_recv() {
        let v: Value = serde_json::from_str(&text).unwrap();
        if who == 77 && channel == "userFundings" && v["data"]["fundings"][0]["usdc"] == "0.011469"
        {
            pushed = Some(v);
        }
    }
    let v = pushed.expect("pushed to the bot");
    assert_eq!(v["data"]["fundings"][0]["time"], 2_000);
}

fn child(asset: u32, buy: bool, trigger: &str, tpsl: &str, sz: &str) -> Value {
    json!({ "a": asset, "b": buy, "p": trigger, "s": sz, "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": trigger, "tpsl": tpsl } } })
}

fn triggers(core: &Core) -> Vec<OrderView> {
    core.orders_view()
        .into_iter()
        .filter(|o| o.trigger_px.is_some())
        .collect()
}

#[test]
fn a_normal_tpsl_group_in_paper_places_the_stop_and_target_only_after_the_entry_fills() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(9, BotMode::Paper, &[], 0.0);
    // an entry that rests: the children wait, nothing of them is on the book
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [
        order(asset, true, "9", "5", "Gtc", None),
        child(asset, false, "12", "tp", "5"),
        child(asset, false, "8", "sl", "5"),
    ] });
    let placed = send(&mut core, &mut rx, &bot, group);
    let statuses = placed["response"]["data"]["statuses"]
        .as_array()
        .unwrap()
        .clone();
    let oid = statuses[0]["resting"]["oid"]
        .as_u64()
        .expect("the entry rests");
    assert_eq!(statuses[1], "waitingForFill", "{placed}");
    assert_eq!(statuses[2], "waitingForFill", "{placed}");
    core.bot_tick(now_ms() + 5_000);
    pump(&mut core, &mut rx);
    assert!(triggers(&core).is_empty(), "no stop before the entry");
    // the entry is canceled with nothing filled: its children go with it
    let canceled = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "cancel", "cancels": [{ "a": asset, "o": oid }] }),
    );
    assert_eq!(
        canceled["response"]["data"]["statuses"][0], "success",
        "{canceled}"
    );
    core.bot_tick(now_ms() + 5_000);
    pump(&mut core, &mut rx);
    assert!(triggers(&core).is_empty(), "nothing filled, nothing armed");
    // an entry that fills at once: the children are told armed, and are placed after the fill
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [
        order(asset, true, "11", "5", "Gtc", None),
        child(asset, false, "12", "tp", "5"),
        child(asset, false, "8", "sl", "5"),
    ] });
    let placed = send(&mut core, &mut rx, &bot, group);
    let statuses = placed["response"]["data"]["statuses"]
        .as_array()
        .unwrap()
        .clone();
    assert!(statuses[0]["filled"].is_object(), "{placed}");
    assert_eq!(statuses[1], "waitingForTrigger", "{placed}");
    core.bot_tick(now_ms());
    pump(&mut core, &mut rx);
    let armed = triggers(&core);
    assert_eq!(armed.len(), 2, "the stop and the target: {armed:?}");
    assert!(armed
        .iter()
        .all(|o| !o.is_buy && o.reduce_only && o.owner.starts_with("bot#")));
    // a group that is not one is refused whole, with the reason
    let bad = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "grouping": "normalTpsl", "orders": [
        order(asset, true, "9", "5", "Gtc", None),
        child(asset, true, "12", "tp", "5"),
    ] }),
    );
    let said = bad["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(said.contains("the other side"), "{bad}");
    assert_eq!(
        core.orders_view()
            .iter()
            .filter(|o| o.trigger_px.is_none())
            .count(),
        0,
        "the entry was not sent"
    );
}

#[test]
fn a_normal_tpsl_group_goes_live_as_one_action_of_the_exchange() {
    let (core, _rx, _ui, coin, asset) = desk();
    let d = |s: &str| s.parse::<Decimal>().unwrap();
    let whole = ExecCmd::PlaceTpsl {
        req_id: 1,
        coin,
        asset,
        entry: hl_engines::BatchOrder {
            is_buy: true,
            px: d("9"),
            sz: d("5"),
            tif: Tif::Gtc,
            reduce_only: false,
            cloid: make_cloid(0, super::bots_desk::BOT_LEG, 1),
        },
        children: vec![
            hl_engines::TpslChild {
                is_buy: false,
                trigger_px: d("12"),
                limit_px: d("12"),
                sz: d("5"),
                tpsl: hl_core::actions::Tpsl::Tp,
                cloid: make_cloid(0, super::bots_desk::BOT_LEG, 2),
            },
            hl_engines::TpslChild {
                is_buy: false,
                trigger_px: d("8"),
                limit_px: d("8"),
                sz: d("5"),
                tpsl: hl_core::actions::Tpsl::Sl,
                cloid: make_cloid(0, super::bots_desk::BOT_LEG, 3),
            },
        ],
    };
    assert_eq!(whole.weight(), 3);
    let action = core.build_action(Owner::Manual, &whole).expect("it builds");
    let wire = serde_json::to_value(&action).unwrap();
    assert_eq!(wire["grouping"], "normalTpsl", "{wire}");
    let orders = wire["orders"].as_array().unwrap();
    assert_eq!(orders.len(), 3);
    assert_eq!(orders[0]["r"], false);
    assert!(orders[0]["t"]["limit"].is_object());
    for (at, tpsl) in [(1, "tp"), (2, "sl")] {
        assert_eq!(orders[at]["r"], true, "a child only reduces");
        assert_eq!(orders[at]["b"], false);
        assert_eq!(orders[at]["t"]["trigger"]["tpsl"], tpsl);
    }
}

// ---- stage 2: exits that are confirmed, the receipt of each fill ----

type BotFeed = broadcast::Receiver<(u32, &'static str, Arc<str>)>;

/// KERF's own events one bot has been sent since the last look.
fn kerf_events(feed: &mut BotFeed, bot: u32) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok((who, channel, text)) = feed.try_recv() {
        if who == bot && channel == KERF_EVENTS {
            out.push(serde_json::from_str::<Value>(&text).unwrap()["data"].clone());
        }
    }
    out
}

/// The bots' part of the desk's tick over `ms`, the simulator's answers taken in between.
fn run(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, ms: u64) {
    let start = now_ms();
    for step in 0..=ms / 50 {
        pump(core, rx);
        core.bot_tick(start + step * 50);
    }
    pump(core, rx);
}

fn rest(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    bot: &BotGrant,
    wire: Value,
) -> u64 {
    let placed = send(core, rx, bot, json!({ "type": "order", "orders": [wire] }));
    placed["response"]["data"]["statuses"][0]["resting"]["oid"]
        .as_u64()
        .unwrap_or_else(|| panic!("it rests: {placed}"))
}

#[test]
fn a_cancel_the_exchange_refuses_goes_again_while_the_order_rests() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(301, BotMode::Paper, &[], 0.0);
    let mut feed = crate::bots::feed().subscribe();
    let oid = rest(
        &mut core,
        &mut rx,
        &bot,
        order(asset, true, "9", "5", "Gtc", None),
    );
    // the exchange under load: two refusals, the order still rests
    core.bots.refuse_cancels = 2;
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "cancel", "cancels": [{ "a": asset, "o": oid }] }),
        0.0,
        reply,
    );
    pump(&mut core, &mut rx);
    assert!(
        answer.try_recv().is_err(),
        "no answer before the exchange confirmed"
    );
    run(&mut core, &mut rx, 3_000);
    let value = answer.try_recv().unwrap().unwrap();
    assert_eq!(
        value["response"]["data"]["statuses"][0], "success",
        "{value}"
    );
    assert!(core.orders_view().iter().all(|o| o.oid != oid));
    let report = kerf_events(&mut feed, 301)
        .into_iter()
        .find(|e| e["event"] == "exit_report")
        .expect("the report of the cancel");
    assert_eq!(report["kind"], "cancel");
    assert_eq!(report["confirmed"], true, "{report}");
    assert_eq!(report["attempts"], 3, "{report}");

    // refused every time: the bot is told so after the last try, and the order is still its own
    let oid = rest(
        &mut core,
        &mut rx,
        &bot,
        order(asset, true, "9", "5", "Gtc", None),
    );
    core.bots.refuse_cancels = 10;
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "cancel", "cancels": [{ "a": asset, "o": oid }] }),
        0.0,
        reply,
    );
    run(&mut core, &mut rx, 4_000);
    core.bots.refuse_cancels = 0;
    let value = answer.try_recv().unwrap().unwrap();
    assert!(
        value["response"]["data"]["statuses"][0]["error"].is_string(),
        "{value}"
    );
    assert!(core.orders_view().iter().any(|o| o.oid == oid));
    let report = kerf_events(&mut feed, 301)
        .into_iter()
        .find(|e| e["event"] == "exit_report")
        .expect("the report of the cancel");
    assert_eq!(report["confirmed"], false, "{report}");
    assert_eq!(report["attempts"], 4, "{report}");
}

#[test]
fn a_cancel_sent_before_the_answer_to_its_order_still_cancels_it() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(302, BotMode::Paper, &[], 0.0);
    let (reply, mut placed) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "order", "orders": [order(asset, true, "9", "5", "Gtc", Some(MINE))] }),
        0.0,
        reply,
    );
    // the order's answer has not been taken yet: the cancel comes first
    let (reply, mut canceled) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": asset, "cloid": MINE }] }),
        0.0,
        reply,
    );
    run(&mut core, &mut rx, 500);
    let placed = placed.try_recv().unwrap().unwrap();
    assert!(
        placed["response"]["data"]["statuses"][0]["resting"].is_object(),
        "{placed}"
    );
    let canceled = canceled.try_recv().unwrap().unwrap();
    assert_eq!(
        canceled["response"]["data"]["statuses"][0], "success",
        "{canceled}"
    );
    assert!(core.orders_view().is_empty(), "nothing of the bot rests");
}

#[test]
fn kerf_exit_cancels_the_bots_orders_and_closes_what_its_fills_left_and_only_that() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let bot = grant(303, BotMode::Paper, &[], 0.0);
    let other = grant(304, BotMode::Paper, &[], 0.0);
    let mut feed = crate::bots::feed().subscribe();
    // the other bot is on the desk's second market: a market is one bot's at a time. The exit below names no
    // market, so it is every market of the bot's, and this order is still not its to cancel
    let (there, elsewhere) = {
        let market = &core.universe.markets[1];
        (market.coin.clone(), market.asset_id)
    };
    quote(&mut core, &there, 10.0);
    let theirs = rest(
        &mut core,
        &mut rx,
        &other,
        order(elsewhere, true, "9", "2", "Gtc", None),
    );
    // the desk keeps the book of a market it has something on: the first market is quoted again for this bot
    quote(&mut core, &coin, 10.0);
    ioc(&mut core, &mut rx, &bot, asset, true, "2");
    rest(
        &mut core,
        &mut rx,
        &bot,
        order(asset, true, "9", "5", "Gtc", None),
    );
    rest(
        &mut core,
        &mut rx,
        &bot,
        order(asset, false, "11", "3", "Gtc", None),
    );
    assert_eq!(core.position_of(&coin), Decimal::from(2));
    // one cancel is refused on the way: the exit asks again and answers only when all is gone
    core.bots.refuse_cancels = 1;
    let logged = core.exec_log.len();
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "kerfExit", "flatten": true }),
        0.0,
        reply,
    );
    pump(&mut core, &mut rx);
    assert!(
        answer.try_recv().is_err(),
        "no answer before the exchange confirmed"
    );
    run(&mut core, &mut rx, 5_000);
    let value = answer.try_recv().unwrap().unwrap();
    assert_eq!(value["status"], "ok", "{value}");
    let report = &value["response"]["data"];
    assert_eq!(report["confirmed"], true, "{report}");
    assert_eq!(report["orders_canceled"], 2, "{report}");
    assert_eq!(report["attempts"], 2, "{report}");
    assert_eq!(report["closed"][0]["szi"], "-2", "{report}");
    assert_eq!(report["left"]["orders"], 0, "{report}");
    assert!(
        core.position_of(&coin).is_zero(),
        "the bot's long is closed"
    );
    // the other bot's order is not this bot's to cancel
    let left = core.orders_view();
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].oid, theirs);
    let events = kerf_events(&mut feed, 303);
    assert!(
        events
            .iter()
            .any(|e| e["event"] == "exit_report" && e["kind"] == "exit"),
        "{events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| e["event"] == "fill_receipt" && e["exit"] == true),
        "the closing fill is the bot's, marked as its exit: {events:?}"
    );
    // (A, 23.12) the person pressed nothing here, and the log and the journal of fills say so: the cancels, the
    // closing order and its fill were written "manual", and Review counted the bot's result as one by hand
    let mine = format!("bot#{}", bot.id);
    let of_the_exit: Vec<(&str, &str)> = core
        .exec_log
        .iter()
        .skip(logged)
        .map(|e| (e.kind, e.owner.as_str()))
        .collect();
    let bots = of_the_exit.iter().filter(|(_, owner)| *owner == mine);
    assert!(bots.count() >= 3, "{of_the_exit:?}");
    assert!(
        of_the_exit.iter().all(|(_, owner)| *owner != "manual"),
        "{of_the_exit:?}"
    );
    let closing = core.fill_journal.back().expect("the closing fill");
    assert_eq!(
        (closing.owner.as_str(), closing.is_buy),
        (mine.as_str(), false)
    );
    // a person's own market order has the same kind of client id, and stays the person's
    core.send_ioc_capped_req(
        Owner::Manual,
        &coin,
        true,
        Decimal::from(2),
        false,
        1_000.0,
        None,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.fill_journal.back().unwrap().owner, "manual");
    core.send_ioc_capped_req(
        Owner::Manual,
        &coin,
        false,
        Decimal::from(2),
        true,
        1_000.0,
        None,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(core.position_of(&coin).is_zero());
    // nothing left to do: a second exit is confirmed at once and sends nothing
    let again = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "kerfExit", "flatten": true }),
    );
    assert_eq!(again["response"]["data"]["orders_canceled"], 0, "{again}");
    assert_eq!(again["response"]["data"]["closes"], 0, "{again}");
}

#[test]
fn a_bots_markets_are_checked_against_the_desks_list_and_kept_as_the_exchange_spells_them() {
    let (mut core, _rx, _ui) = offline_core(4);
    let answer = core
        .on_api(ApiRequest::BotCoins {
            coins: vec!["soak0".into(), "XYZ:SOAK1".into()],
        })
        .unwrap();
    assert_eq!(answer, json!({ "coins": ["SOAK0", "xyz:SOAK1"] }));
    // a name that is no market is the desk's answer, not a failure: Create shows it and keeps nothing
    let answer = core
        .on_api(ApiRequest::BotCoins {
            coins: vec!["SOAK0".into(), "BTCC".into()],
        })
        .unwrap();
    assert_eq!(
        answer,
        json!({ "refused": "“BTCC” is not a Hyperliquid market" })
    );
}

#[test]
fn kerf_exit_on_a_hip3_market_finds_the_bots_orders_whatever_case_the_name_is_in() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let market = core.universe.markets[1].clone();
    assert!(
        market.is_hip3 && market.coin == "xyz:SOAK1",
        "{}",
        market.coin
    );
    let (coin, asset) = (market.coin, market.asset_id);
    quote(&mut core, &coin, 10.0);
    // as an older page stored it: the whole name in capitals
    let bot = grant(307, BotMode::Paper, &["XYZ:SOAK1"], 0.0);
    ioc(&mut core, &mut rx, &bot, asset, true, "2");
    rest(
        &mut core,
        &mut rx,
        &bot,
        order(asset, true, "9", "5", "Gtc", None),
    );
    assert_eq!(core.position_of(&coin), Decimal::from(2));
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "kerfExit", "coins": ["XYZ:SOAK1"], "flatten": true }),
        0.0,
        reply,
    );
    run(&mut core, &mut rx, 3_000);
    let value = answer.try_recv().unwrap().unwrap();
    assert_eq!(value["status"], "ok", "{value}");
    let report = &value["response"]["data"];
    assert_eq!(report["orders_canceled"], 1, "{report}");
    assert_eq!(report["left"]["orders"], 0, "{report}");
    assert!(core.orders_view().is_empty(), "nothing of the bot rests");
    assert!(
        core.position_of(&coin).is_zero(),
        "the bot's long is closed"
    );
}

#[test]
fn kerf_exit_never_closes_more_than_the_bot_opened() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let bot = grant(306, BotMode::Paper, &[], 0.0);
    // the account is long 5: 2 of the bot's, 3 of a person's
    ioc(&mut core, &mut rx, &bot, asset, true, "2");
    let by_hand = Decimal::from(3);
    core.send_ioc_capped_req(Owner::Manual, &coin, true, by_hand, false, 1_000.0, None)
        .unwrap();
    pump(&mut core, &mut rx);
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(
        bot.clone(),
        json!({ "type": "kerfExit", "coins": [coin], "flatten": true }),
        0.0,
        reply,
    );
    run(&mut core, &mut rx, 3_000);
    let value = answer.try_recv().unwrap().unwrap();
    assert_eq!(value["status"], "ok", "{value}");
    assert_eq!(core.position_of(&coin), Decimal::from(3));
}

#[test]
fn a_fill_has_a_receipt_and_the_markouts_come_after_it() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let bot = grant(305, BotMode::Paper, &[], 0.0);
    let mut feed = crate::bots::feed().subscribe();
    ioc(&mut core, &mut rx, &bot, asset, true, "2");
    let events = kerf_events(&mut feed, 305);
    let receipt = events
        .iter()
        .find(|e| e["event"] == "fill_receipt")
        .unwrap_or_else(|| panic!("a receipt: {events:?}"));
    assert_eq!(receipt["liquidity"], "taker");
    assert_eq!(receipt["cloid"], MINE);
    let desks = receipt["kerfCloid"].as_str().expect("the desk's cloid");
    assert!(desks.starts_with("0xed6e") && desks != MINE, "{receipt}");
    assert_eq!(receipt["exit"], false);
    let decided = receipt["decision_px"]
        .as_f64()
        .expect("the mid it was decided at");
    assert!((decided - 10.0).abs() < 0.1, "{receipt}");
    assert!(receipt["slippage_bps"].as_f64().unwrap() > 0.0, "{receipt}");
    assert!(receipt["fee_usd"].as_f64().unwrap() > 0.0, "{receipt}");
    assert_eq!(
        receipt["fee_kerf_usd"], 0.0,
        "a raw order of a bot carries no builder code"
    );
    assert_eq!(receipt["final"], false);
    assert!(receipt["markout_30s_bps"].is_null());
    // the 30 s markout is measured: the receipt comes again, final
    let tid = receipt["tid"].as_u64().unwrap();
    core.apply_markout(&MarkoutResult {
        id: tid,
        coin,
        is_buy: true,
        horizon_s: 30,
        fill_px: receipt["px"].as_f64().unwrap(),
        mid_after: 9.99,
        bps: -1.5,
        usd: -0.003,
        notional: 20.0,
    });
    let events = kerf_events(&mut feed, 305);
    let last = events.last().expect("the receipt again");
    assert_eq!(
        (last["tid"].as_u64(), &last["final"]),
        (Some(tid), &json!(true))
    );
    assert_eq!(last["markout_30s_bps"], -1.5);
    // the same by a read, and what the bot's fills cost it in all
    let ask = |core: &mut Core, kind: &str| {
        let (reply, mut answer) = oneshot::channel();
        core.bot_info(bot.clone(), json!({ "type": kind }), reply);
        answer.try_recv().unwrap().unwrap()
    };
    let rows = ask(&mut core, "kerfReceipts");
    assert_eq!(rows.as_array().map(Vec::len), Some(1), "{rows}");
    assert_eq!(rows[0]["final"], true);
    let costs = ask(&mut core, "kerfCosts");
    assert_eq!(costs["all"]["fills"], 1, "{costs}");
    assert_eq!(costs["taker"]["fills"], 1);
    assert_eq!(costs["maker"]["fills"], 0);
    let fee = costs["all"]["fee_bps"].as_f64().unwrap();
    let cost = costs["all"]["cost_after_30s_bps"].as_f64().unwrap();
    assert!((cost - (fee + 1.5)).abs() < 1e-9, "{costs}");
    // an order the bot gave no cloid: `cloid` is null, the desk's own is still told
    let done = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "orders": [order(asset, true, "11", "1", "Ioc", None)] }),
    );
    assert_eq!(done["status"], "ok", "{done}");
    let bare = kerf_events(&mut feed, 305);
    let bare = bare.iter().find(|e| e["event"] == "fill_receipt").unwrap();
    assert!(bare["cloid"].is_null(), "{bare}");
    assert!(bare["kerfCloid"].is_string(), "{bare}");
}

/// While the exchange refuses the address: a bot's reduce-only order is refused in words; its cancel of an order that
/// rests is held and goes out after what the person asked for; a cancel of an order that is not there is answered by
/// the desk.
#[test]
fn live_while_the_exchange_refuses_the_address_a_bots_exits_and_cancels_wait_for_the_persons() {
    let (mut core, mut rx, _ui, coin, asset) = desk();
    let resting = [
        "0x4b455246000000000000000000000077",
        "0x4b455246000000000000000000000078",
    ];
    let quotes = resting.map(|c| order(asset, true, "9", "2", "Alo", Some(c)));
    let placed = send(
        &mut core,
        &mut rx,
        &grant(1, BotMode::Paper, &[], 0.0),
        json!({ "type": "order", "grouping": "na", "orders": quotes }),
    );
    let rests = core.orders_view();
    assert_eq!(rests.len(), 2, "{placed}");
    let oid = rests[0].oid;
    core.exec_mode = ExecMode::Live;
    core.live_orders = rests.into_iter().map(|o| (o.oid, o)).collect();
    core.limiter.on_rate_limited(now_ms());
    let bot = grant(1, BotMode::Live, &[], 0.0);
    let mut close = order(asset, false, "9", "2", "Ioc", Some(MINE));
    close["r"] = json!(true);
    let held = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "order", "grouping": "na", "orders": [close] }),
    );
    assert!(held.to_string().contains("limit rate"), "{held}");
    let cancel = send(
        &mut core,
        &mut rx,
        &bot,
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": asset, "cloid": MINE }] }),
    );
    assert!(cancel.to_string().contains("never placed"), "{cancel}");
    assert!(core.deferred.is_empty(), "neither of them is sent");
    // the bot's cancels of its resting orders are not refused: they wait for their turn, one request at a time, and
    // the person's of the same moment goes out before them
    let cancels = resting.map(|c| json!({ "asset": asset, "cloid": c }));
    let of_the_bot = json!({ "type": "cancelByCloid", "cancels": cancels });
    let (reply, _answer) = oneshot::channel();
    core.bot_action(bot, of_the_bot, 0.0, reply);
    assert_eq!(core.deferred.len(), 2, "held, not refused");
    let by_person = core.next_manual_req();
    core.exec(
        Owner::Manual,
        ExecCmd::Cancel {
            req_id: by_person,
            coin,
            asset,
            oid,
        },
    );
    let due = core.deferred.iter().map(|d| d.due_ms).max().unwrap();
    core.send_deferred(due);
    let order: Vec<u64> = core.deferred.iter().map(|d| d.cmd.req_id()).collect();
    assert_eq!(order.len(), 3, "all are still held");
    assert_eq!(order[0], by_person, "the person's goes first");
}

#[test]
fn a_bots_ioc_held_by_the_rate_guard_keeps_the_bots_price() {
    let (mut core, _rx, _ui, coin, asset) = desk();
    let cmd = |cloid| ExecCmd::Place {
        req_id: 5,
        coin: coin.clone(),
        asset,
        is_buy: true,
        px: Decimal::from(9),
        sz: Decimal::from(2),
        tif: Tif::Ioc,
        reduce_only: false,
        cloid,
    };
    let bots = make_cloid(0, bots_desk::BOT_LEG, (1u64 << 48) | 7);
    match core.refresh_deferred(Owner::Manual, cmd(bots)) {
        Some(ExecCmd::Place { px, .. }) => assert_eq!(px, Decimal::from(9)),
        other => panic!("{other:?}"),
    }
    // the person's own IOC is priced again from the book
    match core.refresh_deferred(Owner::Manual, cmd(make_cloid(0, 0, 7))) {
        Some(ExecCmd::Place { px, .. }) => assert_ne!(px, Decimal::from(9)),
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_engines_answer_is_never_taken_for_a_bots_or_a_persons_order_of_the_same_number() {
    let (mut core, _rx, _ui, coin, asset) = desk();
    core.exec_mode = ExecMode::Live;
    let place = |leg: u32| ExecCmd::Place {
        req_id: 3,
        coin: coin.clone(),
        asset,
        is_buy: true,
        px: Decimal::from(9),
        sz: Decimal::from(2),
        tif: Tif::Alo,
        reduce_only: false,
        cloid: make_cloid(leg, 0, 3),
    };
    core.note_placing(Owner::Chase(1), &place(1));
    core.note_placing(Owner::Manual, &place(0));
    assert_eq!(core.placing.len(), 2, "neither takes the other's place");
    core.placed_answer((Owner::Chase(1), 3), &ExecResult::Canceled);
    assert!(core.placing.contains_key(&(Owner::Manual, 3)));
    core.placed_answer((Owner::Manual, 3), &ExecResult::Resting { oid: 77 });
    assert!(
        core.live_orders.contains_key(&77),
        "the person's order is on the desk at once"
    );
}

#[test]
fn an_order_that_filled_is_told_by_the_bots_cloid() {
    let (mut core, mut rx, _ui, _coin, asset) = desk();
    let bot = grant(306, BotMode::Paper, &[], 0.0);
    ioc(&mut core, &mut rx, &bot, asset, true, "2");
    let (reply, mut answer) = oneshot::channel();
    core.bot_info(bot, json!({ "type": "orderStatus", "oid": MINE }), reply);
    let told = answer.try_recv().unwrap().unwrap();
    assert_eq!(told["order"]["status"], "filled", "{told}");
}

/// (RC7) a second window of the desk in LIVE stood at "Loading…": each poll of the Bots screen asked a LIVE bot's receipts,
/// which waited up to 10 s for the account's orders to be read. The page's reads of KERF's records answer now; a bot's own
/// read of the account still waits.
#[test]
fn live_before_the_accounts_orders_are_read_the_pages_reads_answer_and_the_bots_wait() {
    let (mut core, _rx, _ui, _coin, _asset) = desk();
    core.exec_mode = ExecMode::Live;
    core.offline = false;
    core.user = Some(
        hl_core::signing::Address::from_hex("0x00000000000000000000000000000000000000aa").unwrap(),
    );
    core.startup_orders_ms = 0;
    assert!(!core.bot_ready());
    let bot = grant(1, BotMode::Live, &[], 0.0);
    let (reply, mut page) = oneshot::channel();
    core.bot_info(
        bot.clone(),
        json!({ "type": "kerfReceipts", "limit": 2000, "kerfGateway": true }),
        reply,
    );
    assert!(
        page.try_recv().expect("answered at once").is_ok(),
        "the page's read does not wait"
    );
    let (reply, mut own) = oneshot::channel();
    core.bot_info(bot, json!({ "type": "openOrders", "user": "0x0" }), reply);
    assert!(
        own.try_recv().is_err(),
        "the bot's read of its orders waits for the account"
    );
}
