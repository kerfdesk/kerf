// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The stops of a bot, or its targets, that are together larger than what the bot still holds: one set over all 6
//! when the bot has closed 2 since, two of 3 when 4 are left. Beside what a person holds in the same direction the
//! exchange would fill all of them, a part out of the person's position. The desk counts them again at once after
//! every trade and takes what is over from the farthest from the price: one `modify`, or a cancel when nothing is left
//! for the order, and says so in `kerfEvents`. What a new order of the bot itself puts over is taken from its oldest
//! order with the answer to the new one, which stays whole.
//! With nobody else there the orders are left alone. PAPER on the desk core, LIVE on the mock exchange (a lost answer,
//! a refusal and a restart of the desk included); the audit's scenarios B0 to B13 are at the end of the PAPER part.

use super::bots_desk::BOT_LEG;
use super::core_bot_asks_tests::{place, status, Paper};
use super::core_bot_leftovers_tests::{
    act, bot, by_hand, cloid, desk, held, live_bot, live_order, pass, pause, settle, stop, take,
    target, Stage,
};
use super::mock_chaos_tests::d;
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::bots::BotGrant;
use crate::mock_exchange::MockExchange;

// ---- PAPER ----

/// Rests the orders; their order ids.
fn rest(desk: &mut Paper, me: &BotGrant, orders: Vec<Value>) -> Vec<u64> {
    let count = orders.len();
    let all = json!({ "type": "order", "orders": orders, "grouping": "na" });
    let answer = desk.act(me, all);
    let oid = |at: usize| answer["response"]["data"]["statuses"][at]["resting"]["oid"].as_u64();
    (0..count)
        .map(|at| oid(at).unwrap_or_else(|| panic!("{answer}")))
        .collect()
}

fn words(order: &OrderView) -> String {
    let kind = match (order.reduce_only, order.trigger_px.is_some()) {
        (false, _) => "entry",
        (true, true) => "stop",
        (true, false) => "target",
    };
    format!("{kind} {}", order.sz)
}

/// The orders of the bot the exchange shows, in words.
fn shown(desk: &Paper, me: &BotGrant) -> Vec<String> {
    let mut all: Vec<String> = desk
        .core
        .bot_exit_orders(me.id, &[])
        .iter()
        .map(words)
        .collect();
    all.sort();
    all
}

/// What `kerfEvents` told the bot under this name.
fn told(desk: &mut Paper, me: &BotGrant, event: &str) -> Vec<Value> {
    let state = desk
        .ask(me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let events = state["events"].as_array().cloned().unwrap_or_default();
    events.into_iter().filter(|e| e["event"] == event).collect()
}

/// The bot's 6 with its stop and its target over all 6, and - if `person` - the 6 a person holds beside them. Then the
/// bot closes 2 of its own: 4 are left. The order ids the stop and the target were placed under.
fn four_left_of_six(id: u32, person: bool) -> (Paper, BotGrant, Vec<u64>) {
    let me = bot(id);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "6", false, 1);
    let both = vec![stop(&desk, "6", 2), target(&desk, "6", 3)];
    let oids = rest(&mut desk, &me, both);
    if person {
        by_hand(&mut desk, true, 6);
    }
    take(&mut desk, &me, false, "2", true, 4);
    let all = if person { 10 } else { 4 };
    assert_eq!(held(&desk), Decimal::from(all));
    (desk, me, oids)
}

#[test]
fn a_stop_larger_than_what_the_bot_has_left_does_not_sell_what_a_person_holds() {
    let (mut desk, me, _) = four_left_of_six(301, true);
    pass(&mut desk, 3_000);
    // the price falls through the stop
    desk.quote(7.5);
    pass(&mut desk, 3_000);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person held 6 and the bot 4: the bot's stop sells the bot's 4"
    );
    assert!(shown(&desk, &me).is_empty(), "{:?}", shown(&desk, &me));
}

#[test]
fn a_target_larger_than_what_the_bot_has_left_does_not_sell_what_a_person_holds() {
    let (mut desk, _, _) = four_left_of_six(302, true);
    pass(&mut desk, 3_000);
    // the price rises through the target
    desk.quote(12.5);
    pass(&mut desk, 3_000);
    assert_eq!(
        held(&desk),
        Decimal::from(6),
        "the person held 6 and the bot 4: the bot's target sells the bot's 4"
    );
}

/// With the bot's own close each order is made as large as what the bot holds, once, and the bot is told: at once, no
/// look of the desk's clock in between.
#[test]
fn with_the_bots_close_the_stop_and_the_target_are_made_as_large_as_what_is_left() {
    let (mut desk, me, oids) = four_left_of_six(303, true);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    let events = told(&mut desk, &me, "resized");
    assert_eq!(events.len(), 2, "{events:?}");
    let now = desk.core.bot_exit_orders(me.id, &[]);
    for event in &events {
        assert_eq!(event["coin"], desk.coin.as_str(), "{event}");
        assert_eq!(event["sz"], "4", "{event}");
        assert_eq!(event["was"]["sz"], "6", "{event}");
        let was = event["was"]["oid"].as_u64().unwrap();
        assert!(oids.contains(&was), "{event}");
        let order = now.iter().find(|o| Some(o.oid) == event["oid"].as_u64());
        let order =
            order.unwrap_or_else(|| panic!("the event names the order that rests: {event}"));
        assert_ne!(order.oid, was);
        assert_eq!(order.sz, "4");
        let stop = event["was"]["isTrigger"] == true;
        assert_eq!(order.trigger_px.is_some(), stop, "{event}");
        assert_eq!(
            event["was"]["cloid"],
            cloid(if stop { 2 } else { 3 }),
            "{event}"
        );
        assert!(event["why"]
            .as_str()
            .unwrap()
            .contains("larger than what this bot holds"));
    }
    // and that is all: nothing more is sent, nothing is said twice
    pass(&mut desk, 6_000);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(told(&mut desk, &me, "resized").len(), 2);
    assert!(told(&mut desk, &me, "resize_failed").is_empty());
    assert!(told(&mut desk, &me, "leftovers").is_empty());
}

/// The smaller order is the bot's as the order was: by the bot's client id and by the order id the bot was answered.
#[test]
fn an_order_made_smaller_answers_to_the_ids_the_bot_knows() {
    let (mut desk, me, oids) = four_left_of_six(304, true);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    let ask = |desk: &mut Paper, oid: Value| {
        desk.ask(&me, json!({ "type": "orderStatus", "oid": oid }))
            .unwrap()
    };
    for (n, oid) in [(2, oids[0]), (3, oids[1])] {
        for by in [json!(oid), json!(cloid(n))] {
            let said = ask(&mut desk, by.clone());
            assert_eq!(said["order"]["status"], "open", "{by}: {said}");
            assert_eq!(said["order"]["order"]["sz"], "4", "{by}: {said}");
            assert_eq!(said["order"]["order"]["cloid"], cloid(n), "{by}: {said}");
        }
    }
    // the bot moves its target by the order id it has: the one from before
    let mut higher = target(&desk, "4", 3);
    higher["p"] = json!("13");
    let moved = desk.act(
        &me,
        json!({ "type": "modify", "oid": oids[1], "order": higher }),
    );
    assert_eq!(moved["status"], "ok", "{moved}");
    assert!(status(&moved).get("error").is_none(), "{moved}");
    let now = desk.core.bot_exit_orders(me.id, &[]);
    assert!(now.iter().any(|o| o.px == "13" && o.sz == "4"), "{now:?}");
    // and takes its stop off by the order id from before
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oids[0] }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(status(&gone), "success", "{gone}");
    assert_eq!(shown(&desk, &me), ["target 4"]);
    let cancel =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": cloid(3) }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(status(&gone), "success", "{gone}");
    assert!(shown(&desk, &me).is_empty());
}

/// Nobody else holds anything there: the exchange itself fills no more than the position, and the orders are the
/// bot's to keep as they are.
#[test]
fn with_nobody_else_on_the_market_the_orders_stay_as_they_are() {
    let (mut desk, me, _) = four_left_of_six(305, false);
    pass(&mut desk, 8_000);
    assert_eq!(shown(&desk, &me), ["stop 6", "target 6"]);
    assert!(told(&mut desk, &me, "resized").is_empty());
    assert!(told(&mut desk, &me, "resize_failed").is_empty());
    desk.quote(7.5);
    pass(&mut desk, 3_000);
    assert_eq!(
        held(&desk),
        Decimal::ZERO,
        "the stop closes the 4 that are there"
    );
}

/// A stop of a long at another trigger price.
fn stop_at(desk: &Paper, trigger: &str, sz: &str, n: usize) -> Value {
    let mut order = stop(desk, sz, n);
    order["t"]["trigger"]["triggerPx"] = json!(trigger);
    order
}

/// The stops of the bot as the exchange shows them: the trigger price of each.
fn triggers(desk: &Paper, me: &BotGrant) -> Vec<String> {
    let orders = desk.core.bot_exit_orders(me.id, &[]);
    let mut all: Vec<String> = orders.iter().filter_map(|o| o.trigger_px.clone()).collect();
    all.sort();
    all
}

/// No trade made the stops too large: the bot moves its stop by placing the new one first. With the answer to it the
/// old one is taken off - at once, there is no time in which both could fill - and the new one stays whole. The bot is
/// told, and its own cancel of the old one finds it gone, in the exchange's words.
#[test]
fn a_bot_that_places_its_new_stop_first_keeps_it_whole_and_the_old_one_goes_at_once() {
    let (mut desk, me, oids) = four_left_of_six(306, true);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(triggers(&desk, &me), ["8"]);
    let nearer = vec![stop_at(&desk, "8.5", "4", 5)];
    rest(&mut desk, &me, nearer);
    // no time has passed
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(triggers(&desk, &me), ["8.5"], "the new one stays, whole");
    let events = told(&mut desk, &me, "resized");
    assert_eq!(
        events.len(),
        3,
        "the two of its close, and the old stop: {events:?}"
    );
    let off: Vec<&Value> = events.iter().filter(|e| e["canceled"] == true).collect();
    assert_eq!(off.len(), 1, "{events:?}");
    let off = off[0];
    assert_eq!(off["sz"], "0", "{off}");
    assert_eq!(off["was"]["cloid"], cloid(2), "{off}");
    assert_eq!(off["was"]["sz"], "4", "{off}");
    assert!(off.get("oid").is_none(), "{off}");
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oids[0] }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(
        status(&gone)["error"],
        "Order was never placed, already canceled, or filled.",
        "{gone}"
    );
    // once, and the price then sells the bot's 4 and no more
    pass(&mut desk, 8_000);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(told(&mut desk, &me, "resized").len(), 3);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// The same when the bot moves its stop away from the price: the new one is the farther of the two, and it is still
/// the old one that goes.
#[test]
fn a_new_stop_farther_from_the_price_stays_whole_too() {
    let (mut desk, me, _) = four_left_of_six(310, true);
    let farther = vec![stop_at(&desk, "7.5", "4", 5)];
    rest(&mut desk, &me, farther);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(triggers(&desk, &me), ["7.5"], "the new one stays, whole");
    let events = told(&mut desk, &me, "resized");
    assert_eq!(events.len(), 3, "{events:?}");
    let off: Vec<&Value> = events.iter().filter(|e| e["canceled"] == true).collect();
    assert_eq!(off.len(), 1, "{events:?}");
    assert_eq!(off[0]["was"]["cloid"], cloid(2), "{}", off[0]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// A new stop smaller than what is over leaves the old one what is left for it: 4 held, the old stop over 4, a new one
/// over 1 - the old one is made 3.
#[test]
fn a_small_new_stop_makes_the_old_one_smaller_by_as_much() {
    let (mut desk, me, oids) = four_left_of_six(314, true);
    let small = vec![stop_at(&desk, "8.5", "1", 5)];
    rest(&mut desk, &me, small);
    assert_eq!(shown(&desk, &me), ["stop 1", "stop 3", "target 4"]);
    // the old one still answers to the order id the bot has
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oids[0] }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(status(&gone), "success", "{gone}");
    assert_eq!(shown(&desk, &me), ["stop 1", "target 4"]);
    assert_eq!(triggers(&desk, &me), ["8.5"]);
}

/// The oldest order is the one that was placed first, and not the one with the smallest number: the smaller order
/// the desk puts in place of a stop gets a new number, and by its number the bot's first stop was its newest. With a
/// third stop of the bot the excess was then taken from the second, which went whole, and the first stayed as it was.
#[test]
fn a_stop_the_desk_made_smaller_is_still_as_old_as_it_was() {
    let (mut desk, me, _) = four_left_of_six(316, true);
    let second = vec![stop_at(&desk, "8.5", "1", 5)];
    rest(&mut desk, &me, second);
    assert_eq!(shown(&desk, &me), ["stop 1", "stop 3", "target 4"]);
    let third = vec![stop_at(&desk, "8.6", "1", 6)];
    rest(&mut desk, &me, third);
    assert_eq!(
        shown(&desk, &me),
        ["stop 1", "stop 1", "stop 2", "target 4"],
        "the first stop gives way again, the second stays"
    );
    assert_eq!(triggers(&desk, &me), ["8", "8.5", "8.6"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// The answer to a new stop of the bot comes while what a trade left over is still to be counted (the position had
/// not come to agree yet). What is over was then taken from the farthest order as after a trade, and the stop the bot
/// had just placed beyond its old one was the farthest: the new one went and the old one stayed. The order the bot
/// has just placed is the last to give way in that moment too.
#[test]
fn a_new_stop_placed_in_the_moment_after_a_trade_stays_whole_as_well() {
    let (mut desk, me, _) = four_left_of_six(318, true);
    let coin = desk.coin.clone();
    desk.core.bots.oversize.trade_heard(&coin);
    let farther = vec![stop_at(&desk, "7.5", "4", 5)];
    rest(&mut desk, &me, farther);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    assert_eq!(triggers(&desk, &me), ["7.5"], "the new one stays, whole");
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// (D.6) The stop of a `normalTpsl` group against the sum of the bot's stops. While its entry rests the stop waits
/// and closes nothing: it is no part of the sum, and the stop the bot has for what it holds stays whole when a person
/// comes (the group's entry is taken off then, its stop with it). Once the entry has filled the stop is one of the
/// bot's stops as any other. `positionTpsl`, which the exchange sizes by the whole position of the account - a
/// person's part of it too - is not passed from a bot at all.
#[test]
fn the_stop_of_a_group_is_counted_when_its_entry_has_filled_and_not_while_it_waits() {
    let group = |desk: &Paper| {
        let entry = desk.limit(true, "9.5", "3", "Gtc", &cloid(3));
        let orders = [entry, stop_at(desk, "8.5", "3", 4)];
        json!({ "type": "order", "grouping": "normalTpsl", "orders": orders })
    };
    let begin = |id: u32| {
        let me = bot(id);
        let mut desk = desk(&me);
        take(&mut desk, &me, true, "2", false, 1);
        let own = vec![stop(&desk, "2", 2)];
        rest(&mut desk, &me, own);
        let answer = desk.act(&me, group(&desk));
        assert!(status(&answer)["resting"].is_object(), "{answer}");
        assert_eq!(shown(&desk, &me), ["entry 3", "stop 2"], "its stop waits");
        (desk, me)
    };
    // a person comes while the entry rests
    let (mut desk, me) = begin(320);
    by_hand(&mut desk, true, 6);
    pass(&mut desk, 3_000);
    assert_eq!(
        shown(&desk, &me),
        ["stop 2"],
        "the entry is off and its stop with it; the stop for what the bot holds is whole"
    );
    assert!(told(&mut desk, &me, "resized").is_empty());
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
    // the entry fills, then a person comes and the bot closes 2 of its 5
    let (mut desk, me) = begin(321);
    desk.quote(9.4);
    pass(&mut desk, 1_000);
    assert_eq!(
        shown(&desk, &me),
        ["stop 2", "stop 3"],
        "armed with the fill"
    );
    desk.quote(10.0);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "2", true, 5);
    assert_eq!(shown(&desk, &me), ["stop 3"]);
    assert_eq!(triggers(&desk, &me), ["8.5"], "the farthest gave way");
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
    // the exchange's group over the whole position is not passed
    let (mut desk, me) = begin(322);
    let whole =
        json!({ "type": "order", "grouping": "positionTpsl", "orders": [stop(&desk, "2", 9)] });
    let refused = desk.act(&me, whole);
    let why = status(&refused)["error"].as_str().unwrap_or("").to_string();
    assert!(why.contains("`positionTpsl` is not passed"), "{refused}");
    assert_eq!(shown(&desk, &me), ["entry 3", "stop 2"]);
}

/// With nobody else on the market the bot's two stops are left as they are: the exchange fills no more than the
/// position.
#[test]
fn with_nobody_else_there_a_second_stop_of_the_bot_is_left_alone() {
    let (mut desk, me, _) = four_left_of_six(318, false);
    let nearer = vec![stop_at(&desk, "8.5", "4", 5)];
    rest(&mut desk, &me, nearer);
    pass(&mut desk, 8_000);
    assert_eq!(shown(&desk, &me), ["stop 4", "stop 6", "target 6"]);
    assert!(told(&mut desk, &me, "resized").is_empty());
}

/// Each time the bot closes a part, its orders follow; the order id of the very first answer still finds the stop.
#[test]
fn the_orders_follow_what_is_left_each_time_the_bot_closes_a_part() {
    let (mut desk, me, oids) = four_left_of_six(307, true);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    take(&mut desk, &me, false, "2", true, 6);
    assert_eq!(shown(&desk, &me), ["stop 2", "target 2"]);
    assert_eq!(told(&mut desk, &me, "resized").len(), 4);
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oids[0] }] });
    let gone = desk.act(&me, cancel);
    assert_eq!(status(&gone), "success", "{gone}");
    assert_eq!(shown(&desk, &me), ["target 2"]);
    // the bot closes the rest: the target is a leftover and is taken off
    take(&mut desk, &me, false, "2", true, 7);
    pass(&mut desk, 3_000);
    assert!(shown(&desk, &me).is_empty());
    assert_eq!(held(&desk), Decimal::from(6));
}

/// Beside a person a bid of the bot keeps nothing for its stop: the desk takes the bid off when the person comes (a
/// bot opens nothing beside somebody else), and the stop and the target are as large as what the bot holds.
#[test]
fn beside_a_person_the_stop_is_as_large_as_what_the_bot_holds_whatever_it_bid_for() {
    // the bot's 6 with a stop and a target over all 6, and its bid for 2 more; then a person buys 6 beside it
    let me = bot(308);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "6", false, 1);
    let entry = desk.limit(true, "9.5", "2", "Alo", &cloid(8));
    let all = vec![stop(&desk, "6", 2), target(&desk, "6", 3), entry];
    rest(&mut desk, &me, all);
    assert_eq!(shown(&desk, &me), ["entry 2", "stop 6", "target 6"]);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "2", true, 4);
    pass(&mut desk, 500);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    // the price falls through the stop: the bot's 4 are sold, the person's 6 stay
    desk.quote(7.5);
    pass(&mut desk, 3_000);
    assert_eq!(held(&desk), Decimal::from(6));
}

/// A short: the bot's buy stop over 6 beside the 6 a person is short, with 4 of the bot's left.
#[test]
fn a_buy_stop_of_a_short_is_made_smaller_as_well() {
    let me = bot(309);
    let mut desk = desk(&me);
    take(&mut desk, &me, false, "6", false, 1);
    let mut cover = desk.limit(true, "13", "6", "Gtc", &cloid(2));
    cover["r"] = json!(true);
    cover["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "12", "tpsl": "sl" } });
    rest(&mut desk, &me, vec![cover]);
    by_hand(&mut desk, false, 6);
    take(&mut desk, &me, true, "2", true, 4);
    assert_eq!(held(&desk), Decimal::from(-10));
    assert_eq!(shown(&desk, &me), ["stop 4"]);
    desk.quote(12.5);
    pass(&mut desk, 3_000);
    assert_eq!(held(&desk), Decimal::from(-6), "the person's short stays");
}

// ---- the audit's scenarios against the first form of this rule (each order by itself, two seconds after a close) ----
// In each a person holds 6 beside the bot; the statement is the audit's: the person's 6 are there after the price went
// through the bot's orders. What the exchange holds of the bot before that is stated as well.

/// The bot's long of `sz` and these orders of it, then the 6 of a person.
fn beside_a_person(id: u32, sz: &str, orders: Vec<fn(&Paper) -> Value>) -> (Paper, BotGrant) {
    let me = bot(id);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, sz, false, 1);
    let orders: Vec<Value> = orders.iter().map(|order| order(&desk)).collect();
    rest(&mut desk, &me, orders);
    by_hand(&mut desk, true, 6);
    (desk, me)
}

/// The price goes through the stops (or, `up`, through the targets): what the account holds then.
fn after_the_price(desk: &mut Paper, up: bool) -> Decimal {
    desk.quote(if up { 12.5 } else { 7.5 });
    pass(desk, 3_000);
    held(desk)
}

#[test]
fn audit_b0_one_stop_over_six_and_four_left() {
    let (mut desk, me) = beside_a_person(340, "6", vec![|d| stop(d, "6", 2)]);
    take(&mut desk, &me, false, "2", true, 4);
    assert_eq!(shown(&desk, &me), ["stop 4"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B1: an entry of the bot far under the stop. The desk takes it off when the person comes.
#[test]
fn audit_b1_an_entry_far_under_the_stop_keeps_nothing_for_it() {
    let me = bot(341);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "6", false, 1);
    let entry = desk.limit(true, "6", "2", "Alo", &cloid(8));
    let orders = vec![stop(&desk, "6", 2), entry];
    rest(&mut desk, &me, orders);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "2", true, 4);
    // the desk is taking the bid off (a bot opens nothing beside somebody else); with it gone, no two seconds more
    pass(&mut desk, 500);
    assert_eq!(shown(&desk, &me), ["stop 4"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B2: two stops of 3, neither larger than the 4 that are left; together 6.
#[test]
fn audit_b2_two_stops_that_are_each_no_larger_than_what_is_left() {
    let orders: Vec<fn(&Paper) -> Value> = vec![|d| stop(d, "3", 2), |d| stop(d, "3", 3)];
    let (mut desk, me) = beside_a_person(342, "6", orders);
    take(&mut desk, &me, false, "2", true, 4);
    assert_eq!(shown(&desk, &me), ["stop 1", "stop 3"]);
    let events = told(&mut desk, &me, "resized");
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(
        events[0]["was"]["cloid"],
        cloid(2),
        "of two at one price the older: {events:?}"
    );
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B3: a stop of 4, then 2 more bought with a stop of 2; the bot closes 3.
#[test]
fn audit_b3_a_stop_for_each_part_of_the_position() {
    let me = bot(343);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let first = vec![stop(&desk, "4", 2)];
    rest(&mut desk, &me, first);
    take(&mut desk, &me, true, "2", false, 3);
    let second = vec![stop(&desk, "2", 5)];
    rest(&mut desk, &me, second);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "3", true, 4);
    assert_eq!(shown(&desk, &me), ["stop 1", "stop 2"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B4: the price goes through the stop half a second after the bot closed a part.
#[test]
fn audit_b4_the_price_comes_half_a_second_after_the_close() {
    let (mut desk, me) = beside_a_person(344, "6", vec![|d| stop(d, "6", 2)]);
    take(&mut desk, &me, false, "2", true, 4);
    pass(&mut desk, 500);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B4, harder: no look of the desk's clock at all between the bot's close and the price.
#[test]
fn the_price_comes_with_no_tick_between_the_close_and_it() {
    let (mut desk, me) = beside_a_person(354, "6", vec![|d| stop(d, "6", 2)]);
    take(&mut desk, &me, false, "2", true, 4);
    desk.quote(7.5);
    assert_eq!(held(&desk), Decimal::from(6));
}

/// B5: the desk's change is counted by the bot's limit of orders a minute, and the bot is at it.
#[test]
fn audit_b5_a_bot_at_its_limit_of_orders_a_minute() {
    let mut me = bot(345);
    me.limits.max_orders_min = 3;
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "6", false, 1);
    let orders = vec![stop(&desk, "6", 2)];
    rest(&mut desk, &me, orders);
    by_hand(&mut desk, true, 6);
    take(&mut desk, &me, false, "2", true, 4);
    pass(&mut desk, 4_000);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B6: the stop was too large before anybody else was there; the person comes later.
#[test]
fn audit_b6_a_person_who_comes_after_the_stop_grew_too_large() {
    let me = bot(346);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "6", false, 1);
    let orders = vec![stop(&desk, "6", 2)];
    rest(&mut desk, &me, orders);
    take(&mut desk, &me, false, "2", true, 4);
    pass(&mut desk, 3_000);
    assert_eq!(shown(&desk, &me), ["stop 6"], "alone it is left as it is");
    by_hand(&mut desk, true, 6);
    assert_eq!(
        shown(&desk, &me),
        ["stop 4"],
        "with the person's trade, at once"
    );
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B7: a person stops the bot and keeps its stops.
#[test]
fn audit_b7_a_stop_kept_by_a_persons_stop_of_the_bot() {
    let (mut desk, me) = beside_a_person(347, "6", vec![|d| stop(d, "6", 2)]);
    take(&mut desk, &me, false, "2", true, 4);
    desk.act(
        &me,
        json!({ "type": "kerfStop", "flatten": false, "keep_reduce_only": true }),
    );
    pass(&mut desk, 6_000);
    assert_eq!(shown(&desk, &me), ["stop 4"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B8: the target takes what was left, and the price comes straight back down through the stop.
#[test]
fn audit_b8_after_the_target_the_stop_sells_nothing() {
    let orders: Vec<fn(&Paper) -> Value> = vec![|d| stop(d, "6", 2), |d| target(d, "6", 3)];
    let (mut desk, me) = beside_a_person(348, "6", orders);
    take(&mut desk, &me, false, "2", true, 4);
    assert_eq!(shown(&desk, &me), ["stop 4", "target 4"]);
    desk.quote(12.5);
    pass(&mut desk, 300);
    assert_eq!(held(&desk), Decimal::from(6), "the target sold the bot's 4");
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B9: half a coin is left, less than the exchange's smallest order.
#[test]
fn audit_b9_a_remainder_too_small_for_an_order_of_its_own() {
    let (mut desk, me) = beside_a_person(349, "6", vec![|d| stop(d, "6", 2)]);
    let mut close = desk.limit(false, "5", "5.5", "Ioc", &cloid(4));
    close["r"] = json!(true);
    let closed = desk.act(&me, place(close));
    assert!(status(&closed).get("filled").is_some(), "{closed}");
    assert_eq!(shown(&desk, &me), ["stop 0.5"]);
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B10: two stops over all 6 and no close at all.
#[test]
fn audit_b10_two_whole_stops() {
    let orders: Vec<fn(&Paper) -> Value> = vec![|d| stop(d, "6", 2), |d| stop(d, "6", 3)];
    let (mut desk, me) = beside_a_person(350, "6", orders);
    assert_eq!(
        shown(&desk, &me),
        ["stop 6"],
        "with the person's trade one is taken off"
    );
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B11: a ladder of three stops of 2, and 2 left.
#[test]
fn audit_b11_a_ladder_of_stops() {
    let orders: Vec<fn(&Paper) -> Value> = vec![
        |d| stop_at(d, "8.5", "2", 2),
        |d| stop_at(d, "8", "2", 3),
        |d| stop_at(d, "7.5", "2", 5),
    ];
    let (mut desk, me) = beside_a_person(351, "6", orders);
    take(&mut desk, &me, false, "4", true, 4);
    assert_eq!(shown(&desk, &me), ["stop 2"]);
    let stops = desk.core.bot_exit_orders(me.id, &[]);
    assert_eq!(
        stops[0].trigger_px.as_deref(),
        Some("8.5"),
        "the nearest to the price is the one that stays"
    );
    let gone = told(&mut desk, &me, "resized");
    assert_eq!(gone.len(), 2, "{gone:?}");
    assert!(
        gone.iter().all(|e| e["sz"] == "0" && e["canceled"] == true),
        "{gone:?}"
    );
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// In a ladder the nearest stop fires first, and the bot holds less by what it sold: the stops farther off are still
/// for what is left, and stay. (The fill of a stop is no reason to take the next one off.)
#[test]
fn when_the_nearest_stop_of_a_ladder_fills_the_others_stay() {
    let orders: Vec<fn(&Paper) -> Value> = vec![
        |d| stop_at(d, "9", "2", 2),
        |d| stop_at(d, "8", "2", 3),
        |d| stop_at(d, "7.5", "2", 5),
    ];
    let (mut desk, me) = beside_a_person(355, "6", orders);
    desk.quote(8.8);
    pass(&mut desk, 3_000);
    assert_eq!(
        held(&desk),
        Decimal::from(10),
        "the stop at 9 sold 2 of the bot's 6"
    );
    assert_eq!(shown(&desk, &me), ["stop 2", "stop 2"]);
    assert!(told(&mut desk, &me, "resized").is_empty());
    assert_eq!(after_the_price(&mut desk, false), Decimal::from(6));
}

/// B12: two targets of 3, and 4 left.
#[test]
fn audit_b12_two_targets() {
    let orders: Vec<fn(&Paper) -> Value> = vec![|d| target(d, "3", 2), |d| target(d, "3", 3)];
    let (mut desk, me) = beside_a_person(352, "6", orders);
    take(&mut desk, &me, false, "2", true, 4);
    assert_eq!(shown(&desk, &me), ["target 1", "target 3"]);
    assert_eq!(after_the_price(&mut desk, true), Decimal::from(6));
}

/// The stops and the targets are counted apart: a stop over all the bot holds and a target over all of it both stay.
#[test]
fn a_stop_and_a_target_over_all_the_bot_holds_both_stay() {
    let orders: Vec<fn(&Paper) -> Value> = vec![|d| stop(d, "6", 2), |d| target(d, "6", 3)];
    let (mut desk, me) = beside_a_person(353, "6", orders);
    pass(&mut desk, 6_000);
    assert_eq!(shown(&desk, &me), ["stop 6", "target 6"]);
    assert!(told(&mut desk, &me, "resized").is_empty());
}

// ---- LIVE, on the mock exchange ----

fn sized(buy: bool, px: &str, sz: &str, tif: &str, reduce: bool, n: usize) -> Value {
    let mut order = live_order(buy, px, tif, reduce, n);
    order["s"] = json!(sz);
    order
}

/// The bot's 0.03 ETH with its stop at 1900 and its target at 2200 over all of it; the bot closes 0.01 of its own.
/// Alone on the market its orders stay as they are. The order ids of the stop and of the target.
async fn two_left_of_three(stage: &Stage, desk: &LiveDesk, me: &BotGrant) -> Vec<u64> {
    let long = act(
        desk,
        me,
        place(sized(true, "2100", "0.03", "Ioc", false, 1)),
    )
    .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    let mut stop = sized(false, "1800", "0.03", "Gtc", true, 2);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "1900", "tpsl": "sl" } });
    let target = sized(false, "2200", "0.03", "Gtc", true, 3);
    let both = json!({ "type": "order", "orders": [stop, target], "grouping": "na" });
    let both = act(desk, me, both).await;
    let oid = |at: usize| both["response"]["data"]["statuses"][at]["resting"]["oid"].as_u64();
    let oids: Vec<u64> = (0..2)
        .map(|at| oid(at).unwrap_or_else(|| panic!("{both}")))
        .collect();
    let part = act(
        desk,
        me,
        place(sized(false, "1900", "0.01", "Ioc", true, 4)),
    )
    .await;
    assert!(status(&part).get("filled").is_some(), "{part}");
    assert_eq!(stage.mock.position("ETH"), d("0.02"));
    oids
}

/// A person buys 0.05 ETH from another app: from this trade on the bot's orders are counted.
fn a_person_buys(stage: &Stage) {
    stage.mock.order_from_elsewhere("ETH", true, "2100", "0.05");
}

/// The bot's orders the exchange holds, in words.
fn sizes(mock: &MockExchange) -> Vec<String> {
    let mut all: Vec<String> = mock
        .orders()
        .iter()
        .map(|o| match o.trigger_px {
            Some(_) => format!("stop {}", o.sz.normalize()),
            None => format!("target {}", o.sz.normalize()),
        })
        .collect();
    all.sort();
    all
}

async fn live_told(desk: &LiveDesk, me: &BotGrant, event: &str) -> Vec<Value> {
    let request = ApiRequest::BotInfo {
        grant: me.clone(),
        body: json!({ "type": "kerfState", "kerfGateway": true }),
    };
    let state = desk.handle.request(request).await.unwrap();
    let events = state["events"].as_array().cloned().unwrap_or_default();
    events.into_iter().filter(|e| e["event"] == event).collect()
}

/// The `batchModify` requests the exchange has seen.
fn modifies(mock: &MockExchange) -> usize {
    let all = mock.requests();
    all.iter()
        .filter(|r| r.action["type"] == "batchModify")
        .count()
}

/// Waits until the exchange holds exactly these orders of the bot.
async fn until_sizes(mock: &MockExchange, wanted: &[&str], limit_s: u64) {
    for _ in 0..limit_s * 5 {
        if sizes(mock) == wanted {
            return;
        }
        pause(200).await;
    }
    panic!("the exchange holds {:?}, not {wanted:?}", sizes(mock));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_stop_larger_than_what_the_bot_has_left_does_not_sell_what_a_person_holds() {
    let stage = Stage::new().await;
    let me = live_bot(311);
    let desk = stage.desk(&me).await;
    two_left_of_three(&stage, &desk, &me).await;
    a_person_buys(&stage);
    pause(5_000).await;
    assert_eq!(stage.mock.position("ETH"), d("0.07"));
    let resting = sizes(&stage.mock);
    // the price falls through the stop
    stage
        .mock
        .set_book("ETH", &[("1850", "5")], &[("1852", "5")]);
    pause(1_500).await;
    assert_eq!(
        stage.mock.position("ETH"),
        d("0.05"),
        "the person held 0.05 ETH and the bot 0.02; before the price fell the exchange held of the bot: {resting:?}"
    );
    assert_eq!(resting, ["stop 0.02", "target 0.02"]);
    let events = live_told(&desk, &me, "resized").await;
    assert_eq!(events.len(), 2, "{events:?}");
    for event in &events {
        assert_eq!(event["sz"], "0.02", "{event}");
        assert_eq!(event["was"]["sz"], "0.03", "{event}");
        assert!(event["oid"].as_u64().is_some(), "{event}");
    }
    assert_eq!(modifies(&stage.mock), 2, "one change for each order");
    super::mock_chaos_tests::stop(desk).await;
}

/// The smaller orders answer to the order ids and the client ids the bot has, also after KERF is started again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_an_order_made_smaller_answers_to_the_ids_the_bot_knows_after_a_restart() {
    let stage = Stage::new().await;
    let me = live_bot(312);
    let mut first = stage.desk(&me).await;
    let oids = two_left_of_three(&stage, &first, &me).await;
    a_person_buys(&stage);
    until_sizes(&stage.mock, &["stop 0.02", "target 0.02"], 15).await;
    first.handle.shutdown().await;
    let desk = stage.desk(&me).await;
    pause(2_000).await;
    // by the order id from before
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": super::core_bot_asks_tests::ASSET, "o": oids[0] }] });
    let gone = act(&desk, &me, cancel).await;
    assert_eq!(status(&gone), "success", "{gone}");
    until_sizes(&stage.mock, &["target 0.02"], 5).await;
    // by the bot's client id
    let cancel = json!({ "type": "cancelByCloid",
        "cancels": [{ "asset": super::core_bot_asks_tests::ASSET, "cloid": cloid(3) }] });
    let gone = act(&desk, &me, cancel).await;
    assert_eq!(status(&gone), "success", "{gone}");
    until_sizes(&stage.mock, &[], 5).await;
    super::mock_chaos_tests::stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_with_nobody_else_on_the_market_the_orders_stay_as_they_are() {
    let stage = Stage::new().await;
    let me = live_bot(313);
    let desk = stage.desk(&me).await;
    two_left_of_three(&stage, &desk, &me).await;
    pause(6_000).await;
    assert_eq!(sizes(&stage.mock), ["stop 0.03", "target 0.03"]);
    assert_eq!(modifies(&stage.mock), 0);
    assert!(live_told(&desk, &me, "resized").await.is_empty());
    assert!(live_told(&desk, &me, "resize_failed").await.is_empty());
    stage
        .mock
        .set_book("ETH", &[("1850", "5")], &[("1852", "5")]);
    pause(1_500).await;
    assert_eq!(stage.mock.position("ETH"), Decimal::ZERO);
    super::mock_chaos_tests::stop(desk).await;
}

/// The answer to a change is lost, and the exchange has made it: the desk waits, finds the smaller order and sends
/// nothing a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_change_whose_answer_is_lost_is_not_sent_twice() {
    let stage = Stage::new().await;
    let me = live_bot(314);
    let desk = stage.desk(&me).await;
    two_left_of_three(&stage, &desk, &me).await;
    // the next request is the first of the two changes: it is applied, and its answer is a 502
    stage.mock.fail_exchange(502, 1, true);
    a_person_buys(&stage);
    until_sizes(&stage.mock, &["stop 0.02", "target 0.02"], 20).await;
    for _ in 0..100 {
        if live_told(&desk, &me, "resized").await.len() == 2 {
            break;
        }
        pause(200).await;
    }
    pause(3_000).await;
    assert_eq!(live_told(&desk, &me, "resized").await.len(), 2);
    assert!(live_told(&desk, &me, "resize_failed").await.is_empty());
    assert_eq!(
        modifies(&stage.mock),
        2,
        "one request for each order, none again"
    );
    assert_eq!(sizes(&stage.mock), ["stop 0.02", "target 0.02"]);
    super::mock_chaos_tests::stop(desk).await;
}

/// The answer to a change is lost, and the exchange never had it: the desk asks what became of it, sends nothing a
/// second time while it does not know, and then says that the order is as it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_change_that_never_arrived_is_told_and_the_order_stays() {
    let stage = Stage::new().await;
    let me = live_bot(315);
    let desk = stage.desk(&me).await;
    two_left_of_three(&stage, &desk, &me).await;
    stage.mock.fail_exchange(502, 1, false);
    a_person_buys(&stage);
    let mut failed = Vec::new();
    for _ in 0..300 {
        failed = live_told(&desk, &me, "resize_failed").await;
        if !failed.is_empty() {
            break;
        }
        assert!(
            modifies(&stage.mock) <= 2,
            "no second request while the first is in doubt"
        );
        pause(200).await;
    }
    assert_eq!(failed.len(), 1, "{failed:?}");
    let event = &failed[0];
    assert_eq!(event["order"]["sz"], "0.03", "{event}");
    assert_eq!(event["sz"], "0.02", "{event}");
    assert!(
        event["error"].as_str().unwrap().contains("no answer came"),
        "{event}"
    );
    assert_eq!(modifies(&stage.mock), 2);
    let now = sizes(&stage.mock);
    assert_eq!(now.len(), 2, "nothing is taken off: {now:?}");
    assert_eq!(
        now.iter().filter(|o| o.ends_with("0.03")).count(),
        1,
        "{now:?}"
    );
    assert_eq!(live_told(&desk, &me, "resized").await.len(), 1);
    // and the person is told
    let said = |s: &Value| {
        let alerts = super::mock_chaos_tests::critical_alerts(s);
        alerts
            .iter()
            .any(|a| a.contains("could not make it smaller"))
    };
    desk.state_where("the alert of an order that stays too large", said)
        .await;
    super::mock_chaos_tests::stop(desk).await;
}

/// The exchange refuses the change of the stop: the stop stays as it is - what the bot holds keeps its stop - and the
/// bot and the person are told why. The target is made smaller all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_change_the_exchange_refuses_leaves_the_stop_and_is_told() {
    let stage = Stage::new().await;
    let me = live_bot(316);
    let desk = stage.desk(&me).await;
    two_left_of_three(&stage, &desk, &me).await;
    stage
        .mock
        .refuse("ETH", Some("Trigger"), "Too many open orders. asset=1", 1);
    a_person_buys(&stage);
    until_sizes(&stage.mock, &["stop 0.03", "target 0.02"], 15).await;
    pause(4_000).await;
    assert_eq!(sizes(&stage.mock), ["stop 0.03", "target 0.02"]);
    assert_eq!(
        modifies(&stage.mock),
        2,
        "the refused one is not sent again at once"
    );
    let failed = live_told(&desk, &me, "resize_failed").await;
    assert_eq!(failed.len(), 1, "{failed:?}");
    let event = &failed[0];
    assert_eq!(event["order"]["isTrigger"], true, "{event}");
    assert_eq!(event["order"]["cloid"], cloid(2), "{event}");
    assert!(
        event["error"]
            .as_str()
            .unwrap()
            .contains("Too many open orders"),
        "{event}"
    );
    assert!(
        event["why"].as_str().unwrap().contains("left it as it is"),
        "{event}"
    );
    assert_eq!(live_told(&desk, &me, "resized").await.len(), 1);
    // and the person is told, with the exchange's words
    let said = |s: &Value| {
        let alerts = super::mock_chaos_tests::critical_alerts(s);
        let mut told = alerts.iter();
        told.any(|a| a.contains("could not make it smaller") && a.contains("Too many open orders"))
    };
    desk.state_where("the alert of an order that stays too large", said)
        .await;
    super::mock_chaos_tests::stop(desk).await;
}

// ---- the bot turned its position round ----

/// A person buys on the bot's market, and the order that turns the bot's position round fills before the desk has taken it
/// off. The account stays long, so the exchange keeps the stop of the bot's long, and that has nothing of the bot's to
/// close: it would sell what the person holds.
#[test]
fn the_stop_of_a_position_the_bot_turned_round_does_not_sell_what_a_person_holds() {
    let me = bot(371);
    let mut desk = desk(&me);
    take(&mut desk, &me, true, "4", false, 1);
    let turns = desk.limit(false, "10.5", "6", "Alo", &cloid(4));
    let all = vec![stop(&desk, "4", 2), target(&desk, "4", 3), turns];
    rest(&mut desk, &me, all);
    desk.core.bots.refuse_cancels = 1;
    by_hand(&mut desk, true, 10);
    desk.quote(11.0);
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(desk.core.bot_v(me.id, &desk.coin), Decimal::from(-2));
    settle(&mut desk);
    assert_eq!(
        held(&desk),
        Decimal::from(8),
        "the person's 10 and the bot's short 2"
    );
    let left = shown(&desk, &me);
    after_the_price(&mut desk, false);
    assert_eq!(
        held(&desk),
        Decimal::from(8),
        "there was of the bot: {left:?}"
    );
    assert_eq!(left, Vec::<String>::new());
    assert_eq!(told(&mut desk, &me, "resized").len(), 2, "the bot is told");
}

/// LIVE: the exchange has answered that the smaller stop rests, and its stream is late. The stop it replaced is not
/// counted beside it, and no second change goes out.
#[test]
fn live_an_answered_change_is_not_made_twice_while_the_stream_is_late() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let me = BotGrant {
        mode: crate::bots::BotMode::Live,
        ..bot(372)
    };
    core.bots.watch.roster.lock().unwrap().push(me.clone());
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    core.bots.accounts.book.open(me.id, &coin, t / 86_400_000);
    core.bots
        .net
        .insert((me.id, coin.clone()), Decimal::from(4));
    let view = |oid: u64, trigger: &str, sz: &str| {
        let mine = hl_engines::make_cloid(0, BOT_LEG, (u64::from(me.id) << 48) | oid);
        OrderView {
            oid,
            is_buy: false,
            px: trigger.into(),
            sz: sz.into(),
            orig_sz: sz.into(),
            owner: "bot".into(),
            reduce_only: true,
            t_ms: t,
            trigger_px: Some(trigger.into()),
            tpsl: Some("sl".into()),
            cloid: Some(mine),
            coin: coin.clone(),
        }
    };
    for order in [view(1, "8", "6"), view(2, "7", "1")] {
        core.live_orders.insert(order.oid, order);
    }
    let first = core.live_orders.values().find(|o| o.oid == 1).cloned();
    core.bot_oversize_to(&me, &first.unwrap(), Decimal::from(3), t);
    let req_id = core.bots.waiting().pop().expect("the change is on its way");
    while rx.try_recv().is_ok() {}
    core.on_exec_done(ExecDone {
        owner: Owner::Manual,
        req_id,
        result: ExecResult::Resting { oid: 9 },
        timing: Timing::default(),
        kind: "modify",
        coin: coin.clone(),
        detail: String::new(),
    });
    let mut rests: Vec<(u64, String)> = core
        .bot_exit_orders(me.id, &[])
        .into_iter()
        .map(|o| (o.oid, o.sz))
        .collect();
    rests.sort();
    assert_eq!(rests, [(2, "1".to_string()), (9, "3".to_string())]);
    core.bot_oversize_look(t + 200);
    assert!(core.bots.waiting().is_empty(), "nothing more goes out");
}

// ---- LIVE: what a closed position leaves over the limits (`core_bot_excess.rs`) ----

/// Short 0.02 ETH with a stop over it, and a bid of 0.04 that turns the position round: at a limit of $50 the bot may.
async fn turning(desk: &LiveDesk, me: &BotGrant) {
    let short = place(sized(false, "1900", "0.02", "Ioc", false, 1));
    let short = act(desk, me, short).await;
    assert!(status(&short).get("filled").is_some(), "{short}");
    pause(1_500).await;
    let mut stop = sized(true, "2200", "0.02", "Gtc", true, 2);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "2100", "tpsl": "sl" } });
    let bid = sized(true, "1950", "0.04", "Gtc", false, 3);
    let both = json!({ "type": "order", "orders": [stop, bid], "grouping": "na" });
    let both = act(desk, me, both).await;
    for at in 0..2 {
        let one = &both["response"]["data"]["statuses"][at];
        assert!(one.get("resting").is_some(), "{both}");
    }
}

fn turner(id: u32) -> BotGrant {
    let mut me = live_bot(id);
    // (at 2110 the bid of 0.04 alone is $84)
    me.limits.max_position_usd = 50.0;
    me
}

/// The stop closes the short: the bid that would have turned it round is taken off, once, and the bot hears why.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_stop_that_closes_the_position_takes_off_the_order_that_turned_it_round() {
    let stage = Stage::new().await;
    let me = turner(318);
    let desk = stage.desk(&me).await;
    turning(&desk, &me).await;
    pause(2_000).await;
    assert_eq!(stage.mock.orders().len(), 2, "nothing is over yet");
    stage
        .mock
        .set_book("ETH", &[("2108", "5")], &[("2110", "5")]);
    until_sizes(&stage.mock, &[], 10).await;
    assert_eq!(stage.mock.position("ETH"), Decimal::ZERO);
    pause(1_000).await;
    let told = live_told(&desk, &me, "taken_off").await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["orders"].as_array().unwrap().len(), 1, "{told:?}");
    super::mock_chaos_tests::stop(desk).await;
}

/// The same when the stop fires while KERF is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_position_closed_while_kerf_was_closed_leaves_nothing_over_the_limit() {
    let stage = Stage::new().await;
    let me = turner(319);
    let mut first = stage.desk(&me).await;
    turning(&first, &me).await;
    pause(1_000).await;
    first.handle.shutdown().await;
    stage
        .mock
        .set_book("ETH", &[("2108", "5")], &[("2110", "5")]);
    pause(500).await;
    assert_eq!(stage.mock.position("ETH"), Decimal::ZERO);
    assert_eq!(sizes(&stage.mock), ["target 0.04"]);
    let desk = stage.desk(&me).await;
    until_sizes(&stage.mock, &[], 20).await;
    assert_eq!(live_told(&desk, &me, "taken_off").await.len(), 1);
    super::mock_chaos_tests::stop(desk).await;
}
