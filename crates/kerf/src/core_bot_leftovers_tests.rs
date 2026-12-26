// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot leaves resting when its position is gone: a stop, a target, an order of an intent that only closes. The
//! exchange counts such an order from the position of the account, so beside what a person holds on the same market it
//! trades the person's. When a bot's account of a market is at zero and none of its orders can open there, the desk
//! takes them off and says so in `kerfEvents`; while an order of the bot that opens rests, is on its way or is in doubt,
//! they stay. PAPER on the desk core, LIVE on the mock exchange (a restart of the desk included).

use super::bots_desk::{Sent, BOT_LEG};
use super::core_bot_asks_tests::{grant, place, status, Paper, ASSET};
use super::mock_chaos_tests::{d, ready};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::bot_ledger::DAY_MS;
use crate::bot_wall::{Ask, Limits};
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::MockExchange;
use std::path::PathBuf;

// ---- PAPER ----

pub(super) fn bot(id: u32) -> BotGrant {
    BotGrant {
        limits: Limits {
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Paper)
    }
}

/// A desk that knows this bot; its market trades at 10.
pub(super) fn desk(me: &BotGrant) -> Paper {
    let desk = Paper::new();
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    desk
}

pub(super) fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0x1EF7_0000usize + n)
}

/// A person trades on the bot's market, from the desk.
pub(super) fn by_hand(desk: &mut Paper, buy: bool, sz: i64) {
    let (coin, size) = (desk.coin.clone(), Decimal::from(sz));
    desk.core
        .send_ioc_capped_req(Owner::Manual, &coin, buy, size, false, 1_000.0, None)
        .unwrap();
    pump(&mut desk.core, &mut desk.rx);
}

/// The bot takes: an IOC far through the book.
pub(super) fn take(
    desk: &mut Paper,
    me: &BotGrant,
    buy: bool,
    sz: &str,
    reduce: bool,
    n: usize,
) -> Value {
    let px = if buy { "20" } else { "5" };
    let mut order = desk.limit(buy, px, sz, "Ioc", &cloid(n));
    order["r"] = json!(reduce);
    let answer = desk.act(me, place(order));
    assert!(status(&answer).get("filled").is_some(), "{answer}");
    answer
}

/// A stop of a long: sells `sz` when the price is at 8 or under, reduce-only.
pub(super) fn stop(desk: &Paper, sz: &str, n: usize) -> Value {
    let mut order = desk.limit(false, "7", sz, "Gtc", &cloid(n));
    order["r"] = json!(true);
    order["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "8", "tpsl": "sl" } });
    order
}

/// A target of a long: a sell of `sz` resting at 12, reduce-only.
pub(super) fn target(desk: &Paper, sz: &str, n: usize) -> Value {
    let mut order = desk.limit(false, "12", sz, "Gtc", &cloid(n));
    order["r"] = json!(true);
    order
}

fn rest(desk: &mut Paper, me: &BotGrant, orders: Vec<Value>) {
    let count = orders.len();
    let all = json!({ "type": "order", "orders": orders, "grouping": "na" });
    let answer = desk.act(me, all);
    for at in 0..count {
        let status = &answer["response"]["data"]["statuses"][at];
        assert!(status.get("resting").is_some(), "{answer}");
    }
}

thread_local! {
    /// Where the clock of this test's desk stands: it does not go back between two calls of [`settle`].
    static CLOCK: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Three seconds of the desk's clock.
pub(super) fn settle(desk: &mut Paper) {
    let t = CLOCK.get().max(now_ms());
    for step in 0..10 {
        desk.core.bot_tick(t + step * 300);
        pump(&mut desk.core, &mut desk.rx);
    }
    CLOCK.set(t + 3_000);
}

/// `ms` of the desk's clock, a tenth of a second at a time.
pub(super) fn pass(desk: &mut Paper, ms: u64) {
    let t = CLOCK.get().max(now_ms());
    for step in 1..=ms / 100 {
        desk.core.bot_tick(t + step * 100);
        pump(&mut desk.core, &mut desk.rx);
    }
    CLOCK.set(t + ms);
}

/// The orders of the bot the exchange shows.
fn resting(desk: &Paper, me: &BotGrant) -> usize {
    desk.core.bot_exit_orders(me.id, &[]).len()
}

pub(super) fn held(desk: &Paper) -> Decimal {
    desk.core.position_of(&desk.coin)
}

/// What `kerfEvents` told the bot of orders taken off because nothing of its own was left for them to close.
fn told(desk: &mut Paper, me: &BotGrant) -> Vec<Value> {
    let state = desk
        .ask(me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let events = state["events"].as_array().cloned().unwrap_or_default();
    events
        .into_iter()
        .filter(|e| e["event"] == "leftovers")
        .collect()
}

/// The bot's 4 beside the person's 6, with the bot's stop and target over its own 4.
fn beside_a_person(id: u32) -> (Paper, BotGrant) {
    let me = bot(id);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let both = vec![stop(&desk, "4", 2), target(&desk, "4", 3)];
    rest(&mut desk, &me, both);
    by_hand(&mut desk, true, 6);
    assert_eq!(held(&desk), Decimal::from(10));
    assert_eq!(resting(&desk, &me), 2, "the stop and the target stay");
    (desk, me)
}

#[test]
fn a_stop_a_bot_left_behind_does_not_sell_what_a_person_holds() {
    let (mut desk, me) = beside_a_person(1);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6));
    // the price falls through the stop of the position the bot has closed
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person held 6, the bot nothing: its stop sold the person's"
    );
    assert_eq!(resting(&desk, &me), 0);
    let told = told(&mut desk, &me);
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["coin"], desk.coin, "{told:?}");
    assert_eq!(
        told[0]["orders"].as_array().map(Vec::len),
        Some(2),
        "{told:?}"
    );
    assert_eq!(told[0]["orders"][0]["cloid"], cloid(2), "{told:?}");
}

#[test]
fn a_target_a_bot_left_behind_does_not_sell_what_a_person_holds() {
    let (mut desk, me) = beside_a_person(2);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    // the price rises through the target
    desk.quote(12.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person held 6, the bot nothing: its target sold the person's"
    );
    assert_eq!(resting(&desk, &me), 0);
}

/// Nobody else on the market: what is left is taken off as well, and the bot trades on with a new stop that stays.
#[test]
fn with_nobody_else_on_the_market_the_bot_goes_on_and_its_next_stop_stays() {
    let me = bot(3);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let both = vec![stop(&desk, "4", 2), target(&desk, "4", 3)];
    rest(&mut desk, &me, both);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 0);
    assert_eq!(told(&mut desk, &me).len(), 1);
    take(&mut desk, &me, true, "2", false, 5);
    let next = vec![stop(&desk, "2", 6)];
    rest(&mut desk, &me, next);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 1, "the stop of what it holds now");
    assert_eq!(told(&mut desk, &me).len(), 1, "told once");
    // and that stop does what a stop is for
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::ZERO);
}

/// A part of the position is closed: the stop and the target guard the rest, and go with it.
#[test]
fn a_position_closed_in_part_keeps_its_stop_and_target_until_the_rest_is_closed() {
    let (mut desk, me) = beside_a_person(4);
    take(&mut desk, &me, false, "2", true, 4);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 2, "the bot still holds 2");
    assert!(told(&mut desk, &me).is_empty());
    take(&mut desk, &me, false, "2", true, 5);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 0);
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6));
}

/// An order of the bot that opens still rests: its stop is the stop of what that order may buy.
#[test]
fn a_stop_stays_while_an_order_of_the_bot_that_opens_rests() {
    let me = bot(5);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let entry = desk.limit(true, "9.5", "3", "Alo", &cloid(7));
    let both = vec![stop(&desk, "4", 2), entry];
    rest(&mut desk, &me, both);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 2, "the entry and the stop");
    assert!(told(&mut desk, &me).is_empty());
    // the bot takes its entry back: nothing is left for the stop
    let cancel =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": cloid(7) }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(gone["response"]["data"]["statuses"][0], "success", "{gone}");
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 0);
    assert_eq!(told(&mut desk, &me).len(), 1);
}

/// An order that opens is on its way to the exchange, or its answer was lost: until its fate is known the stop stays.
#[test]
fn a_stop_stays_while_an_order_of_the_bot_that_opens_is_on_its_way_or_in_doubt() {
    for in_doubt in [false, true] {
        let me = bot(if in_doubt { 7 } else { 6 });
        let mut desk = desk(&me);
        take(&mut desk, &me, true, "4", false, 1);
        let one = vec![stop(&desk, "4", 2)];
        rest(&mut desk, &me, one);
        // a buy of the bot that left the desk and has no answer
        let entry = make_cloid(0, BOT_LEG, (u64::from(me.id) << 48) | 900);
        let coin = desk.coin.clone();
        let ask = Ask {
            bot: me.id,
            coin: &coin,
            is_buy: true,
            sz: Decimal::from(3),
            mark: 10.0,
            reached: None,
        };
        desk.core.bots.wall.sent(entry, 77_000, &ask, now_ms());
        if in_doubt {
            let sent = Sent {
                cloid: entry,
                reduce_only: false,
            };
            let info = json!({ "coin": coin, "side": "B", "origSz": "3" });
            desk.core.bot_doubt(77_000, vec![(info, sent)]);
        }
        take(&mut desk, &me, false, "4", true, 4);
        settle(&mut desk);
        assert_eq!(resting(&desk, &me), 1, "in doubt: {in_doubt}");
        assert!(told(&mut desk, &me).is_empty(), "in doubt: {in_doubt}");
        // the exchange says that the order never was
        desk.core.bots.doubts.remove(&entry);
        desk.core.bots.wall.forget(&entry);
        settle(&mut desk);
        assert_eq!(resting(&desk, &me), 0, "in doubt: {in_doubt}");
    }
}

/// What the bot opens on another market is no reason to keep a stop here: a bot that goes on trading elsewhere would
/// keep its leftovers for ever.
#[test]
fn an_order_that_opens_on_another_market_does_not_keep_a_stop_here() {
    let (mut desk, me) = beside_a_person(9);
    // a buy of the bot on another market, sent, and its answer lost
    let entry = make_cloid(0, BOT_LEG, (u64::from(me.id) << 48) | 901);
    let ask = Ask {
        bot: me.id,
        coin: "ELSEWHERE",
        is_buy: true,
        sz: Decimal::from(3),
        mark: 10.0,
        reached: None,
    };
    desk.core.bots.wall.sent(entry, 77_001, &ask, now_ms());
    let sent = Sent {
        cloid: entry,
        reduce_only: false,
    };
    let info = json!({ "coin": "ELSEWHERE", "side": "B", "origSz": "3" });
    desk.core.bot_doubt(77_001, vec![(info, sent)]);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 0);
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6));
}

/// Another bot's orders, and a person's own stop, are nobody's leftovers.
#[test]
fn orders_of_a_person_and_of_other_bots_are_not_touched() {
    let (mut desk, me) = beside_a_person(8);
    // the person's own stop over their 6, from the desk
    let coin = desk.coin.clone();
    let asset = desk.asset;
    let req_id = desk.core.next_manual_req();
    let by_hand = ExecCmd::PlaceTrigger {
        req_id,
        coin,
        asset,
        is_buy: false,
        trigger_px: Decimal::from(8),
        limit_px: Decimal::from(7),
        sz: Decimal::from(6),
        tpsl: hl_core::actions::Tpsl::Sl,
        reduce_only: true,
        cloid: make_cloid(0, 1, 4242),
    };
    desk.core.exec(Owner::Manual, by_hand);
    pump(&mut desk.core, &mut desk.rx);
    let all = |desk: &Paper| desk.core.orders_view().len();
    assert_eq!(all(&desk), 3);
    take(&mut desk, &me, false, "4", true, 4);
    settle(&mut desk);
    assert_eq!(resting(&desk, &me), 0);
    assert_eq!(all(&desk), 1, "the person's stop stays");
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::ZERO,
        "and it is the person's stop that sold"
    );
}

// ---- LIVE, on the mock exchange ----

pub(super) async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

pub(super) fn live_bot(id: u32) -> BotGrant {
    BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Live)
    }
}

/// A mock exchange, and the folder and the key of a desk on it: the desk can be closed and started again.
pub(super) struct Stage {
    pub(super) mock: MockExchange,
    user: Address,
    key: String,
    dir: PathBuf,
}

impl Stage {
    pub(super) async fn new() -> Stage {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let dir = std::env::temp_dir().join(format!(
            "kerf-leftovers-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Stage {
            mock,
            user,
            key,
            dir,
        }
    }

    /// A desk on the stage's folder that knows the bot, as a desk knows the tokens it made.
    pub(super) async fn desk(&self, me: &BotGrant) -> LiveDesk {
        let agent = Wallet::from_hex(&self.key).unwrap();
        let known = me.clone();
        let tweak = move |core: &mut Core| core.bots.watch.roster.lock().unwrap().push(known);
        let desk = LiveDesk::start_tweaked(&self.mock, self.user, agent, self.dir.clone(), tweak);
        ready(&self.mock, &desk, &["ETH"]).await;
        desk
    }
}

pub(super) async fn act(desk: &LiveDesk, me: &BotGrant, action: Value) -> Value {
    let request = ApiRequest::BotAction {
        grant: me.clone(),
        action,
        cap_usd: 10_000.0,
        request: None,
    };
    let answer = desk.handle.request(request).await;
    answer.unwrap_or_else(|e| json!({ "core_error": e }))
}

pub(super) fn live_order(buy: bool, px: &str, tif: &str, reduce: bool, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": "0.01", "r": reduce, "c": cloid(n), "t": { "limit": { "tif": tif } } })
}

/// The bot's 0.01 ETH with its stop at 1900 and its target at 2200, beside the 0.05 ETH a person bought from another app.
async fn live_beside_a_person(stage: &Stage, desk: &LiveDesk, me: &BotGrant) {
    let long = act(desk, me, place(live_order(true, "2100", "Ioc", false, 1))).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    let mut stop = live_order(false, "1800", "Gtc", true, 2);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "1900", "tpsl": "sl" } });
    let target = live_order(false, "2200", "Gtc", true, 3);
    let both = json!({ "type": "order", "orders": [stop, target], "grouping": "na" });
    let both = act(desk, me, both).await;
    for at in 0..2 {
        let status = &both["response"]["data"]["statuses"][at];
        assert!(status.get("resting").is_some(), "{both}");
    }
    stage.mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    pause(1_500).await;
    assert_eq!(stage.mock.position("ETH"), d("0.06"));
    assert_eq!(stage.mock.orders().len(), 2, "the stop and the target stay");
}

/// The bot's own orders the exchange still holds, in words.
pub(super) fn left(mock: &MockExchange) -> Vec<String> {
    let orders = mock.orders();
    orders
        .iter()
        .map(|o| match o.trigger_px {
            Some(at) => format!("stop at {at}"),
            None => format!("order at {}", o.px),
        })
        .collect()
}

async fn live_told(desk: &LiveDesk, me: &BotGrant) -> Vec<Value> {
    let request = ApiRequest::BotInfo {
        grant: me.clone(),
        body: json!({ "type": "kerfState", "kerfGateway": true }),
    };
    let state = desk.handle.request(request).await.unwrap();
    let events = state["events"].as_array().cloned().unwrap_or_default();
    events
        .into_iter()
        .filter(|e| e["event"] == "leftovers")
        .collect()
}

/// The price falls through 1900, then comes back and rises through 2200: what a stop and a target of the bot would
/// trade is traded.
fn through_the_stop_and_the_target(mock: &MockExchange) {
    mock.set_book("ETH", &[("1850", "5")], &[("1852", "5")]);
    mock.set_book("ETH", &[("2190", "5")], &[("2210", "5")]);
    mock.taker("ETH", true, "2200", "0.01");
    mock.set_book("ETH", &[("1999", "50")], &[("2001", "50")]);
}

/// The bot closes its own 0.01 with an IOC that only reduces; `answers_ms`: the exchange takes that long to answer, so
/// the fill is on the stream before the answer.
async fn live_the_bot_closes_and_the_price_runs(id: u32, answers_ms: u64) {
    let stage = Stage::new().await;
    let me = live_bot(id);
    let desk = stage.desk(&me).await;
    live_beside_a_person(&stage, &desk, &me).await;
    stage.mock.delay_answers(answers_ms);
    let (bid, _) = stage.mock.bbo("ETH");
    let bid = px::wire(bid.expect("ETH has a bid"));
    let sold = act(&desk, &me, place(live_order(false, &bid, "Ioc", true, 4))).await;
    stage.mock.delay_answers(0);
    assert!(status(&sold).get("filled").is_some(), "{sold}");
    pause(3_000).await;
    assert_eq!(stage.mock.position("ETH"), d("0.05"));
    let resting = left(&stage.mock);
    through_the_stop_and_the_target(&stage.mock);
    pause(1_500).await;
    assert_eq!(
        stage.mock.position("ETH"),
        d("0.05"),
        "the person held 0.05 ETH, the bot nothing; before the price ran the exchange held of the bot: {resting:?}"
    );
    assert!(resting.is_empty(), "{resting:?}");
    let told = live_told(&desk, &me).await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(
        told[0]["orders"].as_array().map(Vec::len),
        Some(2),
        "{told:?}"
    );
    super::mock_chaos_tests::stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_stop_and_a_target_a_bot_left_behind_do_not_sell_what_a_person_holds() {
    live_the_bot_closes_and_the_price_runs(221, 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_the_same_when_the_fill_of_the_bots_close_comes_before_its_answer() {
    live_the_bot_closes_and_the_price_runs(222, 300).await;
}

/// The control of the two above: nobody else holds anything, the exchange itself drops what only reduces when the
/// account is flat, and the desk does not mind finding nothing to take off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_control_with_nobody_else_on_the_market_nothing_is_left_and_the_bot_goes_on() {
    let stage = Stage::new().await;
    let me = live_bot(223);
    let desk = stage.desk(&me).await;
    let long = act(&desk, &me, place(live_order(true, "2100", "Ioc", false, 1))).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    let mut stop = live_order(false, "1800", "Gtc", true, 2);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "1900", "tpsl": "sl" } });
    let placed = act(&desk, &me, place(stop.clone())).await;
    assert!(status(&placed).get("resting").is_some(), "{placed}");
    let (bid, _) = stage.mock.bbo("ETH");
    let bid = px::wire(bid.expect("ETH has a bid"));
    let sold = act(&desk, &me, place(live_order(false, &bid, "Ioc", true, 4))).await;
    assert!(status(&sold).get("filled").is_some(), "{sold}");
    pause(3_000).await;
    assert_eq!(stage.mock.position("ETH"), Decimal::ZERO);
    assert!(left(&stage.mock).is_empty());
    // it buys again, and the stop of that position stays
    let long = act(&desk, &me, place(live_order(true, "2100", "Ioc", false, 5))).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    stop["c"] = json!(cloid(6));
    let placed = act(&desk, &me, place(stop)).await;
    assert!(status(&placed).get("resting").is_some(), "{placed}");
    pause(3_000).await;
    assert_eq!(left(&stage.mock), ["stop at 1900"]);
    let state = desk.state();
    let alerts = super::mock_chaos_tests::critical_alerts(&state);
    assert!(alerts.is_empty(), "{alerts:?}");
    super::mock_chaos_tests::stop(desk).await;
}

/// The target fills while KERF is closed: the desk that starts again reads that fill, finds the bot's account at zero
/// and takes the stop off before the price can reach it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_stop_left_while_kerf_was_closed_is_taken_off_after_the_restart() {
    let stage = Stage::new().await;
    let me = live_bot(224);
    let mut first = stage.desk(&me).await;
    live_beside_a_person(&stage, &first, &me).await;
    first.handle.shutdown().await;
    // the price rises through the bot's target and comes back
    stage
        .mock
        .set_book("ETH", &[("2190", "5")], &[("2210", "5")]);
    stage.mock.taker("ETH", true, "2200", "0.01");
    stage
        .mock
        .set_book("ETH", &[("1999", "50")], &[("2001", "50")]);
    assert_eq!(stage.mock.position("ETH"), d("0.05"), "the target filled");
    assert_eq!(left(&stage.mock), ["stop at 1900"]);
    let desk = stage.desk(&me).await;
    pause(5_000).await;
    let resting = left(&stage.mock);
    stage
        .mock
        .set_book("ETH", &[("1850", "5")], &[("1852", "5")]);
    pause(1_500).await;
    assert_eq!(
        stage.mock.position("ETH"),
        d("0.05"),
        "the person held 0.05 ETH, the bot nothing; before the price fell the exchange held of the bot: {resting:?}"
    );
    assert!(resting.is_empty(), "{resting:?}");
    assert_eq!(live_told(&desk, &me).await.len(), 1);
    super::mock_chaos_tests::stop(desk).await;
}

// ---- a stop that waits for its entry, and the stop of what the bot holds ----

/// With nobody else on the market a stop placed before its entry has filled is the entry's, and it stays for as long
/// as the entry rests.
#[test]
fn a_stop_placed_before_its_entry_is_not_taken_off() {
    let me = bot(24);
    let mut desk = desk(&me);
    // the bot holds 4, bids for 3 more and has the stop of all 7 resting already
    take(&mut desk, &me, true, "4", false, 1);
    let entry = desk.limit(true, "9.5", "3", "Alo", &cloid(7));
    rest(&mut desk, &me, vec![entry]);
    let ahead = stop(&desk, "7", 2);
    rest(&mut desk, &me, vec![ahead]);
    pass(&mut desk, 6_000);
    assert_eq!(resting(&desk, &me), 2, "the entry and its stop");
    // and with nothing held at all: the bot closed its 4, the bid still rests
    take(&mut desk, &me, false, "4", true, 4);
    pass(&mut desk, 6_000);
    assert_eq!(resting(&desk, &me), 2, "the entry and its stop");
    assert!(told(&mut desk, &me).is_empty());
}

/// A stop of the direction the bot holds is nobody's leftover, beside a person too.
#[test]
fn the_stop_of_what_the_bot_holds_stays_beside_a_person() {
    let (mut desk, me) = beside_a_person(25);
    pass(&mut desk, 6_000);
    assert_eq!(resting(&desk, &me), 2);
    assert!(told(&mut desk, &me).is_empty());
}

// ---- the audit's scenarios (audit-130, break-leftovers): what a person holds is not traded by an order of a bot that
// holds nothing ----

/// A stop of a short: buys `sz` when the price is at 12 or over, reduce-only.
fn cover(desk: &Paper, sz: &str, n: usize) -> Value {
    let mut order = desk.limit(true, "13", sz, "Gtc", &cloid(n));
    order["r"] = json!(true);
    order["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "12", "tpsl": "sl" } });
    order
}

/// A1 as the audit wrote it: the bot bought 4 with a stop at 8 and bids again at 6, far under the stop's trigger;
/// a person buys 6; the bot closes its 4. The desk lets no bot open beside somebody else: the bid is taken off when
/// the person comes (and one placed after that is refused, `limit outside`), so nothing is left to keep the stop,
/// and the fall through 8 sells nothing.
#[test]
fn audit_a1_a_stop_left_behind_is_not_kept_by_a_bid_beyond_its_trigger() {
    let me = bot(31);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let one = stop(&desk, "4", 2);
    rest(&mut desk, &me, vec![one]);
    let entry = desk.limit(true, "6", "3", "Alo", &cloid(7));
    rest(&mut desk, &me, vec![entry]);
    settle(&mut desk);
    by_hand(&mut desk, true, 6);
    assert_eq!(held(&desk), Decimal::from(10));
    take(&mut desk, &me, false, "4", true, 4);
    // a new bid beside the person is refused
    let again = desk.limit(true, "6", "3", "Alo", &cloid(8));
    let bid = desk.act(&me, place(again));
    let refused = status(&bid)["error"]
        .as_str()
        .or(bid["response"].as_str())
        .unwrap_or_default()
        .to_string();
    assert!(refused.starts_with("limit outside"), "{bid}");
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6));
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person held 6 and the bot nothing: the stop it left sold the person's"
    );
    assert_eq!(resting(&desk, &me), 0);
}

/// A2: the other side. A bot that was short leaves a buying stop beside a person's short.
#[test]
fn audit_a2_a_buying_stop_left_behind_does_not_buy_back_what_a_person_is_short() {
    let me = bot(32);
    let mut desk = desk(&me);
    take(&mut desk, &me, false, "4", false, 1);
    let one = cover(&desk, "4", 2);
    rest(&mut desk, &me, vec![one]);
    by_hand(&mut desk, false, 6);
    assert_eq!(held(&desk), Decimal::from(-10));
    take(&mut desk, &me, true, "4", true, 4);
    settle(&mut desk);
    desk.quote(12.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(-6),
        "the person was short 6, the bot nothing"
    );
    assert_eq!(resting(&desk, &me), 0);
}

/// A3: not the bot but a person closes what the bot holds, and then buys 6 of their own. The bot's stop and target
/// were over the bot's 4, which is gone.
#[test]
fn audit_a3_what_a_person_closed_for_the_bot_leaves_no_stop_over_what_the_person_buys_next() {
    let me = bot(33);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let both = vec![stop(&desk, "4", 2), target(&desk, "4", 3)];
    rest(&mut desk, &me, both);
    by_hand(&mut desk, false, 4);
    assert_eq!(held(&desk), Decimal::ZERO);
    settle(&mut desk);
    by_hand(&mut desk, true, 6);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6));
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person bought 6 after the bot's 4 was closed by hand"
    );
    assert_eq!(resting(&desk, &me), 0);
}

/// A4: an exit that keeps the stops ("orders off, stops kept") right after the bot closed its own: the exit keeps
/// what only closes, and nothing is left for it to close.
#[test]
fn audit_a4_a_stop_kept_by_an_exit_goes_when_the_bot_holds_nothing() {
    let me = bot(34);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let one = stop(&desk, "4", 2);
    rest(&mut desk, &me, vec![one]);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "4", true, 4);
    let exit = desk.act(&me, json!({ "type": "kerfExit", "keep_reduce_only": true }));
    settle(&mut desk);
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6), "{exit}");
    assert_eq!(resting(&desk, &me), 0);
}

/// A5: the bot is removed by a person. Remove takes the bot out of the desk's list and exits it with its stops kept:
/// the stop of a bot that is no more does not stay over what a person holds.
#[test]
fn audit_a5_a_stop_of_a_bot_that_was_removed_does_not_sell_what_a_person_holds() {
    let me = bot(35);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let one = stop(&desk, "4", 2);
    rest(&mut desk, &me, vec![one]);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "4", true, 4);
    // Remove: out of the list first, then the exit that keeps the stops
    let mut roster = desk.core.bots.watch.roster.lock().unwrap();
    roster.retain(|g| g.id != me.id);
    drop(roster);
    let exit = desk.act(&me, json!({ "type": "kerfExit", "keep_reduce_only": true }));
    settle(&mut desk);
    desk.quote(7.5);
    settle(&mut desk);
    assert_eq!(held(&desk), Decimal::from(6), "{exit}");
    assert_eq!(resting(&desk, &me), 0);
}

/// (a desk in PAPER, 23.12) The bot is removed while it holds something: the position stays with its stop, the account's
/// from then on. The person closes the position - and the stop stayed for ever, because a person's trade is not counted
/// off a bot that is out of the list. It fired on the next position of the market, the person's own. The last bot of the
/// desk (the list is empty then) and one with another bot beside it.
#[test]
fn the_stop_a_removed_bot_left_goes_when_the_person_closes_the_position() {
    for another in [false, true] {
        let me = bot(36);
        let mut desk = desk(&me);
        take(&mut desk, &me, true, "4", false, 1);
        let one = stop(&desk, "4", 2);
        rest(&mut desk, &me, vec![one]);
        {
            let mut roster = desk.core.bots.watch.roster.lock().unwrap();
            roster.retain(|g| g.id != me.id);
            if another {
                roster.push(bot(37));
            }
        }
        desk.act(&me, json!({ "type": "kerfExit", "keep_reduce_only": true }));
        settle(&mut desk);
        assert_eq!(held(&desk), Decimal::from(4), "what it held stays");
        assert_eq!(resting(&desk, &me), 1, "and the stop of it");
        // a part of it closed: the rest has its stop still
        by_hand(&mut desk, false, 2);
        settle(&mut desk);
        assert_eq!(held(&desk), Decimal::from(2));
        assert_eq!(resting(&desk, &me), 1, "2 are left to protect");
        desk.quote(10.0); // a new book: PAPER keeps what was taken out of the last one
        by_hand(&mut desk, false, 2);
        settle(&mut desk);
        assert!(held(&desk).is_zero(), "the person has closed it");
        println!(
            "PPV_REACHED another {another}: {} held, {} order(s) of the removed bot",
            held(&desk),
            resting(&desk, &me)
        );
        assert_eq!(resting(&desk, &me), 0, "nothing is left to protect");
        // the person's own position is nobody else's to close
        desk.quote(10.0);
        by_hand(&mut desk, true, 6);
        desk.quote(7.5);
        settle(&mut desk);
        assert_eq!(held(&desk), Decimal::from(6), "another {another}");
    }
}

/// LIVE: a read of the account that lacks the position of a removed bot is one read. It may be behind (another node of the
/// exchange answered), and the stop it would take off is all that protects the position. A second one has to agree.
#[test]
fn live_the_stop_a_removed_bot_left_goes_on_the_word_of_two_reads() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let dex = hip3::split_coin(&coin).0.to_string();
    let t = now_ms();
    core.bots.accounts.book.open(36, &coin, t / DAY_MS);
    core.bots
        .accounts
        .book
        .fill(36, &coin, t, Decimal::from(4), Decimal::from(10), 0.0);
    core.bots.net.insert((36, coin.clone()), Decimal::from(4));
    assert!(core.bot_watched().is_empty(), "the bot is out of the list");
    assert!(
        core.live_positions.is_empty(),
        "the read lacks the position"
    );
    let (first, seen) = (t + 3_000, t + 3_500);
    core.dex_requested_ms.insert(dex.clone(), first);
    assert!(core.bot_gone_and_closed(36, &coin));
    for later in [0, 5_000, 60_000] {
        assert!(
            !core.bot_leftovers_sure(36, &coin, seen, seen + later),
            "one read, {later} ms on"
        );
    }
    core.dex_requested_ms.insert(dex, seen + 2_000);
    assert!(
        core.bot_leftovers_sure(36, &coin, seen, seen + 2_500),
        "two"
    );
}

// ---- the wallet's word on a bot's spot tokens ----

/// A spot pair `@1` (SOAK0/USDC) at 10.02.
fn soak_spot_pair() -> hl_core::hip3::Market {
    use hl_core::hip3::{FeeRates, Market, MarketKind};
    Market {
        coin: "@1".into(),
        kind: MarketKind::Spot,
        name: "SOAK0/USDC".into(),
        base: "SOAK0".into(),
        quote: "USDC".into(),
        base_full_name: None,
        carry_perp: None,
        dex: hl_core::spot::SPOT_DEX.into(),
        dex_index: 0,
        index_in_meta: 1,
        asset_id: 10_001,
        sz_decimals: 2,
        max_leverage: 1,
        is_hip3: false,
        only_isolated: false,
        margin_mode: None,
        is_delisted: false,
        growth_mode: false,
        deployer_fee_scale: 0.0,
        collateral_token: 0,
        fees: FeeRates {
            taker: 0.0007,
            maker: 0.0004,
        },
        ctx: Some(AssetCtx::spot(10.02, Some(10.02), 2_000_000.0, 10.0)),
        oi_cap_usd: None,
    }
}

/// A LIVE desk whose bot has just bought 3 tokens of the spot pair `@1`; the wallet the desk holds was read before.
fn a_bot_that_bought_spot_tokens(bot: u32, heard_back_ms: u64) -> Core {
    let (mut core, _rx, _ui) = offline_core(4);
    core.universe.add_spot(vec![soak_spot_pair()]);
    core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
    core.exec_mode = ExecMode::Live;
    let now = now_ms();
    core.route_fill(Fill {
        coin: "@1".into(),
        oid: 1,
        cloid: Some(hl_engines::make_cloid(
            0,
            BOT_LEG,
            (u64::from(bot) << 48) | 1,
        )),
        tid: 1,
        px: d("10.02"),
        sz: d("3"),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now - heard_back_ms,
    });
    core.balance = Some(hl_core::account::AccountBalance::default());
    core.balance_requested_ms = now - 1_000;
    core
}

/// (audit of 1.3.0, finding 8; fixed in 75b964d with no test of this part) The tokens of a spot pair a bot bought hold
/// it where it trades, as its orders and positions do: a move to another world, new markets and Chaos ask `kerfHeld`
/// and are refused while they are there, and the words say who sells them. Sold, they hold nothing.
#[test]
fn the_spot_tokens_of_a_bot_hold_it_in_its_world() {
    let bot = 78u32;
    let mut core = a_bot_that_bought_spot_tokens(bot, 0);
    let now = now_ms();
    core.startup_orders_ms = now;
    let held = core.bot_held_view(bot, now).unwrap();
    assert_eq!(held["spot"], json!(["SOAK0/USDC"]), "{held}");
    let words = |key: &str| held[key].as_str().unwrap_or_default().to_string();
    assert!(
        words("left").contains("1 spot holding (SOAK0/USDC)"),
        "{held}"
    );
    assert!(
        words("way_out").contains("KERF does not sell a bot's spot tokens"),
        "{held}"
    );
    let held: crate::bot_held::Held = serde_json::from_value(held).unwrap();
    let refusal = held.refusal("mm", "A bot moves to another world").unwrap();
    assert!(
        refusal.contains("mm still holds 1 spot holding"),
        "{refusal}"
    );
    // the wallet, read well after the buy, has none of them: sold
    core.balance_requested_ms = now_ms() + 10_000;
    let held = core.bot_held_view(bot, now_ms()).unwrap();
    assert_eq!(
        (&held["spot"], &held["left"]),
        (&json!([]), &Value::Null),
        "{held}"
    );
}

/// (E.4) The tokens a bot bought on a spot pair are its own until the wallet says they are gone, and a read of the
/// wallet from before the buy says nothing of them. "From before" was told by the exchange's time of the fill against
/// this machine's clock: on a machine whose clock runs 10 s ahead of the exchange's every read looked late enough,
/// the tokens just bought were "not in the wallet", and the bot's exit left them without a word. Both moments are
/// this desk's clock now: when it heard of the fill, and when it asked for the wallet.
#[test]
fn a_wallet_read_from_before_a_buy_is_not_believed_whatever_the_exchanges_clock_says() {
    use hl_core::hip3::{FeeRates, Market, MarketKind};
    let (mut core, _rx, _ui) = offline_core(4);
    let pair = Market {
        coin: "@1".into(),
        kind: MarketKind::Spot,
        name: "SOAK0/USDC".into(),
        base: "SOAK0".into(),
        quote: "USDC".into(),
        base_full_name: None,
        carry_perp: None,
        dex: hl_core::spot::SPOT_DEX.into(),
        dex_index: 0,
        index_in_meta: 1,
        asset_id: 10_001,
        sz_decimals: 2,
        max_leverage: 1,
        is_hip3: false,
        only_isolated: false,
        margin_mode: None,
        is_delisted: false,
        growth_mode: false,
        deployer_fee_scale: 0.0,
        collateral_token: 0,
        fees: FeeRates {
            taker: 0.0007,
            maker: 0.0004,
        },
        ctx: Some(AssetCtx::spot(10.02, Some(10.02), 2_000_000.0, 10.0)),
        oi_cap_usd: None,
    };
    core.universe.add_spot(vec![pair]);
    core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
    core.exec_mode = ExecMode::Live;
    let bot = 77u32;
    let now = now_ms();
    // The bot bought 3 tokens. This machine's clock runs 15 s ahead of the exchange's: the fill the desk hears now
    // carries a time 15 s back.
    core.route_fill(Fill {
        coin: "@1".into(),
        oid: 1,
        cloid: Some(hl_engines::make_cloid(
            0,
            BOT_LEG,
            (u64::from(bot) << 48) | 1,
        )),
        tid: 1,
        px: d("10.02"),
        sz: d("3"),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now - 15_000,
    });
    assert_eq!(core.bot_ledger(bot, "@1"), d("3"));
    // the read of the wallet the desk holds was asked for a second before it heard of the fill: no tokens in it
    core.balance = Some(hl_core::account::AccountBalance::default());
    core.balance_requested_ms = now - 1_000;
    assert_eq!(
        core.bot_spot_left(bot, &[]),
        vec![("@1".to_string(), d("3"))],
        "the tokens just bought are the bot's, whatever an older wallet says"
    );
    // a read asked for ten seconds after the desk heard of the buy is the wallet's word: they were sold elsewhere
    core.balance_requested_ms = now_ms() + 10_000;
    assert!(core.bot_spot_left(bot, &[]).is_empty());
}

// ---- beside the rule "a market is one bot's at a time" (efe4c14) ----

/// What the desk said of an order ("" when it went).
fn said(answer: &Value) -> String {
    status(answer)["error"].as_str().unwrap_or("").to_string()
}

/// A person's action on a bot from the desk (a stop, a removal), with the time its exit takes: the answer comes when
/// the bot's orders are confirmed off.
fn by_the_person(desk: &mut Paper, me: &BotGrant, action: Value) -> Value {
    let (reply, mut answer) = oneshot::channel();
    desk.core.bot_action(me.clone(), action.clone(), 0.0, reply);
    let t = CLOCK.get().max(now_ms());
    for step in 1..=100 {
        pump(&mut desk.core, &mut desk.rx);
        if let Ok(told) = answer.try_recv() {
            CLOCK.set(t + step * 100);
            return told.expect("an answer");
        }
        desk.core.bot_tick(t + step * 100);
    }
    panic!("no answer to {action}");
}

/// A bot that was removed left a position (it stays, with its stops: "the position and they are the account's from
/// now"). By the rule that a market is the bot's that is on it, the removed bot went on holding its market against
/// every other bot, in the words "is bot41's right now ... it is free when bot41 has closed" - of a bot that is no
/// more. And for ever: when the person closed what it had left, the count of the removed bot stayed as it was (a
/// person's trade is not the bot's), in LIVE over a restart too, since the file of the bots' fills brings the count
/// back. Now what it left is the account's and no bot's: the others are kept off it as off any position of a
/// person, in those words, and the market is free when the person has closed it. A desk knows a removed bot by its
/// list of tokens; a sandbox has no list and is told. And a sandbox has no person: what a removed bot holds there is
/// closed as the bot is removed, or it would keep the others off that market for as long as the sandbox runs.
#[test]
fn a_removed_bot_holds_no_market_against_the_other_bots() {
    let (old, new) = (bot(41), bot(42));
    for sandbox in [false, true] {
        let mut desk = Paper::new();
        desk.core.bots.watch.sandbox = sandbox;
        if !sandbox {
            let mut roster = desk.core.bots.watch.roster.lock().unwrap();
            roster.extend([old.clone(), new.clone()]);
        }
        let bought = desk.act(&old, place(desk.limit(true, "10.5", "5", "Ioc", &cloid(1))));
        assert!(status(&bought)["filled"].is_object(), "{bought}");
        let entry = |desk: &mut Paper, n: usize| {
            let order = desk.limit(true, "9.5", "2", "Gtc", &cloid(n));
            desk.act(&new, place(order))
        };
        let held = said(&entry(&mut desk, 2));
        assert!(
            held.contains("right now: a market is one bot's at a time"),
            "sandbox {sandbox}: {held}"
        );
        // a person removes the bot: the desk's list has it no more, and its world is told (the route does both)
        desk.core
            .bots
            .watch
            .roster
            .lock()
            .unwrap()
            .retain(|g| g.id != old.id);
        if sandbox {
            let removed = by_the_person(&mut desk, &old, json!({ "type": "kerfRemoved" }));
            assert_eq!(removed["status"], "ok", "{removed}");
            pass(&mut desk, 2_000);
            assert_eq!(
                desk.core.paper.position(&desk.coin),
                Decimal::ZERO,
                "nobody could close it in a sandbox: it was closed with the bot"
            );
        } else {
            assert_eq!(
                desk.core.paper.position(&desk.coin),
                Decimal::from(5),
                "what it held stays, the account's"
            );
            let beside = said(&entry(&mut desk, 3));
            assert!(
                beside.starts_with("limit outside: the account holds 5 of "),
                "it is the account's, and said so: {beside}"
            );
            // the person closes what the removed bot left
            by_hand(&mut desk, false, 5);
            pass(&mut desk, 2_000);
            assert_eq!(desk.core.paper.position(&desk.coin), Decimal::ZERO);
        }
        let placed = entry(&mut desk, 4);
        assert!(
            status(&placed)["resting"].is_object(),
            "sandbox {sandbox}: the market is free for the other bot: {placed}"
        );
    }
}

/// PAUSE BOTS takes the resting entries of the bots off (efe4c14), by the desk's list of tokens. A sandbox is
/// another process: it has no such list and flags of its own, so the entries of a paused PAPER bot of a LIVE desk went
/// on resting there, and could fill under the pause. The sandbox hears of the pause with the bot's grant and takes
/// them off then, once; what only closes stays.
#[test]
fn a_world_that_is_another_process_takes_a_paused_bots_entries_off_when_it_hears_of_the_pause() {
    let me = bot(43);
    let mut desk = Paper::new();
    let bought = desk.act(&me, place(desk.limit(true, "10.5", "5", "Ioc", &cloid(1))));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    let mut closes = desk.limit(false, "10.5", "5", "Gtc", &cloid(2));
    closes["r"] = json!(true);
    assert_eq!(said(&desk.act(&me, place(closes))), "");
    let opens = desk.limit(true, "9.5", "2", "Gtc", &cloid(3));
    assert_eq!(said(&desk.act(&me, place(opens))), "");
    let rests = |desk: &Paper| -> Vec<bool> {
        let orders = desk.core.bot_exit_orders(me.id, &[]);
        let mut all: Vec<bool> = orders.iter().map(|o| o.reduce_only).collect();
        all.sort();
        all
    };
    assert_eq!(rests(&desk), [false, true]);
    // the desk's door stamps the pause into the grant; this core's own flags know nothing of it
    let mut paused = me.clone();
    paused.kept.pause_all = true;
    assert!(!desk.core.ext_flags.is_paused());
    let start = now_ms();
    desk.ask(
        &paused,
        json!({ "type": "kerfLimits", "kerfGateway": true }),
    )
    .unwrap();
    for step in 0..=40 {
        pump(&mut desk.core, &mut desk.rx);
        desk.core.bot_tick(start + step * 50);
    }
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(rests(&desk), [true], "the entry is off, what closes stays");
    assert_eq!(desk.core.bot_v(me.id, &desk.coin), Decimal::from(5));
    // a new entry is held back while the grant says so, and goes when it does not
    let held = desk.limit(true, "9.5", "2", "Gtc", &cloid(4));
    let held = said(&desk.act(&paused, place(held)));
    assert!(held.starts_with("bots_paused"), "{held}");
    let goes = desk.limit(true, "9.5", "2", "Gtc", &cloid(5));
    assert_eq!(said(&desk.act(&me, place(goes))), "");
}

/// PAPER keeps the request budget of the address as the exchange does, and a bot that has spent it gets "Too many
/// cumulative requests sent" for all but one request in 10 s. A person's Stop went through the same count: of a bot
/// that ran away with its requests, the stop from the desk was refused with the bot's own refusal.
#[test]
fn a_persons_stop_is_not_refused_by_the_request_budget_the_bot_has_spent() {
    let me = bot(44);
    let mut desk = Paper::new();
    let rests = desk.limit(true, "9.5", "2", "Gtc", &cloid(1));
    assert_eq!(said(&desk.act(&me, place(rests))), "");
    desk.core.bots.safety.paper_requests = 10_000;
    // the one request in 10 s that still goes is spent, and the next is refused: the budget holds
    let one = desk.limit(true, "9.4", "2", "Gtc", &cloid(2));
    assert_eq!(said(&desk.act(&me, place(one))), "");
    let over = desk.limit(true, "9.3", "2", "Gtc", &cloid(3));
    let over = desk.act(&me, place(over));
    assert_eq!(over["status"], "err", "{over}");
    let stop = json!({ "type": "kerfStop", "flatten": false });
    let stopped = by_the_person(&mut desk, &me, stop);
    assert_eq!(stopped["status"], "ok", "a person's stop goes: {stopped}");
    assert!(desk.core.bots.watch.by_person.contains(&me.id));
    assert!(
        desk.core.bot_exit_orders(me.id, &[]).is_empty(),
        "its resting orders are off"
    );
}
