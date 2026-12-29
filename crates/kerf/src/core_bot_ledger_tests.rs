// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A market is one bot's: what it is told is its own, a trade by hand stops it there, its money adds up to the cent, and its
//! daily loss stops it until a person lets it go on - over a restart as well.

use super::bot_wall_desk::{Fills, Wanted};
use super::core_bot_asks_tests::{grant, place, status, Paper};
use super::*;
use crate::bot_ledger::DAY_MS;
use crate::bot_wall::{Leave, Limits};
use crate::bots::{BotGrant, BotMode};

fn bot(id: u32, coins: &[&str]) -> BotGrant {
    BotGrant {
        coins: coins.iter().map(|c| c.to_string()).collect(),
        limits: Limits {
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Paper)
    }
}

/// A desk that knows these bots.
fn desk(bots: &[&BotGrant]) -> Paper {
    let desk = Paper::new();
    let mut roster = desk.core.bots.watch.roster.lock().unwrap();
    roster.extend(bots.iter().map(|b| (*b).clone()));
    drop(roster);
    desk
}

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xB000 + n)
}

fn by_hand(desk: &mut Paper, buy: bool, sz: i64) {
    let (coin, size) = (desk.coin.clone(), Decimal::from(sz));
    desk.core
        .send_ioc_capped_req(Owner::Manual, &coin, buy, size, false, 1_000.0, None)
        .unwrap();
    pump(&mut desk.core, &mut desk.rx);
}

fn trade(desk: &mut Paper, bot: &BotGrant, buy: bool, sz: &str, reduce: bool) -> Value {
    let px = if buy { "20" } else { "5" };
    let mut order = desk.limit(buy, px, sz, "Ioc", &cloid(1));
    order["r"] = json!(reduce);
    desk.act(bot, place(order))
}

fn szi(desk: &mut Paper, bot: &BotGrant) -> String {
    let state = desk.ask(bot, json!({ "type": "clearinghouseState", "user": "" }));
    let state = state.unwrap();
    let held = &state["assetPositions"][0]["position"]["szi"];
    held.as_str().unwrap_or("none").to_string()
}

fn error(answer: &Value) -> String {
    status(answer)["error"].as_str().unwrap_or("").to_string()
}

#[test]
fn a_trade_by_hand_on_a_bots_market_stops_the_bot_there_and_is_not_told_as_its_own() {
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "4", false);
    desk.act(&me, place(desk.limit(true, "9.5", "3", "Alo", &cloid(2))));
    let mut stop = desk.limit(false, "8", "4", "Gtc", &cloid(3));
    (stop["r"], stop["t"]) = (
        json!(true),
        json!({ "trigger": { "isMarket": true, "triggerPx": "8", "tpsl": "sl" } }),
    );
    assert!(error(&desk.act(&me, place(stop))).is_empty());
    by_hand(&mut desk, true, 6);
    assert_eq!(desk.core.position_of(&desk.coin), Decimal::from(10));
    // the bot sees its 4; the order that would open is gone, its stop is there
    assert_eq!(szi(&mut desk, &me), "4");
    let open = desk
        .ask(&me, json!({ "type": "frontendOpenOrders", "user": "" }))
        .unwrap();
    assert_eq!(open.as_array().unwrap().len(), 1, "{open}");
    assert_eq!(open[0]["reduceOnly"], true, "{open}");
    let held = error(&trade(&mut desk, &me, true, "2", false));
    assert!(
        held.starts_with("limit outside: ") && held.contains(" 6 "),
        "{held}"
    );
    // a bot that closes more than its own would close the person's
    let held = error(&trade(&mut desk, &me, false, "5", true));
    assert!(held.starts_with("limit reduce_only: "), "{held}");
    assert!(error(&trade(&mut desk, &me, false, "4", true)).is_empty());
    assert_eq!(szi(&mut desk, &me), "none");
    let held = error(&trade(&mut desk, &me, false, "1", true));
    assert!(held.starts_with("limit reduce_only: "), "{held}");
    assert_eq!(desk.core.position_of(&desk.coin), Decimal::from(6));
    // a person's word does not make the position the bot's
    let told = desk.core.bot_resume(1).unwrap();
    assert_eq!(told["still_outside"][0]["outside"], "6", "{told}");
    assert!(error(&trade(&mut desk, &me, true, "2", false)).starts_with("limit outside"));
    // the person closes theirs: the bot goes on by itself
    by_hand(&mut desk, false, 6);
    assert_eq!(error(&trade(&mut desk, &me, true, "2", false)), "");
}

/// (LEDGER 34) A person stopped a bot and then traded on its market themselves (a proposal they confirmed): the desk
/// raised the critical alarm "a trade on ... that is not this bot's. The bot opens nothing there until you let it go
/// on." The bot was stopped already, by that person. It is a note now; what the bot may do after it is the same.
#[test]
fn a_persons_trade_on_the_market_of_a_bot_they_stopped_is_a_note_and_no_alarm() {
    let said = |desk: &Paper, level: AlertLevel| -> Vec<String> {
        let alerts = desk.core.alerts.iter();
        let alerts = alerts.filter(|a| a.level == level && a.message.contains("not this bot's"));
        alerts.map(|a| a.message.clone()).collect()
    };
    // a bot at work: the alarm, as before
    let me = bot(1, &[]);
    let mut at_work = desk(&[&me]);
    trade(&mut at_work, &me, true, "4", false);
    by_hand(&mut at_work, true, 6);
    assert_eq!(said(&at_work, AlertLevel::Critical).len(), 1);
    assert_eq!(said(&at_work, AlertLevel::Info).len(), 0);
    // a bot a person stopped, with a position of its own and with none
    for holds in [true, false] {
        let mut desk = desk(&[&me]);
        trade(&mut desk, &me, true, "4", false);
        if !holds {
            assert!(error(&trade(&mut desk, &me, false, "4", true)).is_empty());
        }
        let (reply, mut out) = tokio::sync::oneshot::channel();
        let stop = json!({ "type": "kerfStop", "flatten": false, "keep_reduce_only": true });
        desk.core.bot_action(me.clone(), stop, 0.0, reply);
        let t = now_ms();
        for step in 0..20 {
            desk.core.bot_tick(t + step * 300);
            pump(&mut desk.core, &mut desk.rx);
        }
        let stopped = out.try_recv().expect("the stop is over").unwrap();
        assert_eq!(stopped["status"], "ok", "{stopped}");
        assert!(error(&trade(&mut desk, &me, true, "2", false)).starts_with("limit stopped"));
        by_hand(&mut desk, true, 6);
        let alarms = said(&desk, AlertLevel::Critical);
        println!("PPV_REACHED a person's trade on the market of a bot they stopped (holds {holds}): alarms {alarms:?}");
        assert!(alarms.is_empty(), "{alarms:?}");
        let notes = said(&desk, AlertLevel::Info);
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(
            notes[0].contains("The bot is stopped; once resumed, it opens nothing on"),
            "{notes:?}"
        );
        // the count is the same: the six are not the bot's, and it is told so when a person resumes it
        let own = if holds { "4" } else { "none" };
        assert_eq!(szi(&mut desk, &me), own);
        let told = desk.core.bot_resume(1).unwrap();
        assert_eq!(told["still_outside"][0]["outside"], "6", "{told}");
        assert!(error(&trade(&mut desk, &me, true, "2", false)).starts_with("limit outside"));
        by_hand(&mut desk, false, 6);
        assert_eq!(error(&trade(&mut desk, &me, true, "2", false)), "");
    }
}

/// Two closing orders in one request, a person's 6 beside the bot's 4: the first closes the bot's, the second is held. A
/// stop and a target, each as large as the position, both go.
#[test]
fn a_bot_beside_a_person_closes_its_own_once_and_keeps_its_stop_and_its_target() {
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "4", false);
    by_hand(&mut desk, true, 6);
    let reducing = |desk: &Paper, px: &str, tif: &str, n| {
        let mut order = desk.limit(false, px, "4", tif, &cloid(n));
        order["r"] = json!(true);
        order
    };
    let mut stop = reducing(&desk, "8", "Gtc", 3);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "8", "tpsl": "sl" } });
    let target = reducing(&desk, "12", "Gtc", 4);
    let both = json!({ "type": "order", "orders": [stop, target], "grouping": "na" });
    let both = desk.act(&me, both)["response"]["data"]["statuses"].clone();
    for status in both.as_array().unwrap() {
        assert!(status.get("resting").is_some(), "{both}");
    }
    let (one, two) = (
        reducing(&desk, "9", "Ioc", 5),
        reducing(&desk, "9", "Ioc", 6),
    );
    let twice = json!({ "type": "order", "orders": [one, two], "grouping": "na" });
    let twice = desk.act(&me, twice)["response"]["data"]["statuses"].clone();
    assert!(twice[0].get("filled").is_some(), "{twice}");
    let held = twice[1]["error"].as_str().unwrap_or_default();
    assert!(
        held.starts_with("limit reduce_only: ") && held.contains("4 more is being closed already"),
        "{twice}"
    );
    assert_eq!(desk.core.position_of(&desk.coin), Decimal::from(6));
    assert_eq!(szi(&mut desk, &me), "none");
}

#[test]
fn a_bots_position_closed_by_hand_is_gone_for_the_bot_and_it_waits_for_a_person() {
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "4", false);
    by_hand(&mut desk, false, 4);
    assert_eq!(szi(&mut desk, &me), "none");
    let held = error(&trade(&mut desk, &me, true, "2", false));
    assert!(held.contains("a person lets it go on"), "{held}");
    desk.core.bot_resume(1).unwrap();
    assert_eq!(error(&trade(&mut desk, &me, true, "2", false)), "");
    assert_eq!(szi(&mut desk, &me), "2");
}

#[test]
fn what_the_account_held_before_the_bot_came_is_not_the_bots() {
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    by_hand(&mut desk, true, 3);
    assert_eq!(szi(&mut desk, &me), "none");
    assert!(error(&trade(&mut desk, &me, false, "3", true)).starts_with("limit reduce_only"));
    assert!(error(&trade(&mut desk, &me, true, "3", false)).starts_with("limit outside"));
}

#[test]
fn the_money_of_the_bots_and_of_the_person_is_the_money_of_the_account() {
    let mut desk = Paper::new();
    let second = desk.core.universe.markets[1].coin.clone();
    let asset = desk.core.universe.markets[1].asset_id;
    let (one, two) = (bot(1, &[&desk.coin]), bot(2, &[&second]));
    desk.core
        .bots
        .watch
        .roster
        .lock()
        .unwrap()
        .extend([one.clone(), two.clone()]);
    // another bot's market is refused, whatever its token says
    let mut wide = bot(3, &[]);
    wide.name = "late".into();
    let roster = desk.core.bots.watch.roster.clone();
    roster.lock().unwrap().push(wide.clone());
    assert!(error(&trade(&mut desk, &wide, true, "2", false)).contains("belongs to bot1"));
    roster.lock().unwrap().pop();
    let quote = |desk: &mut Paper, px: f64| {
        desk.quote(px);
        let book = synthetic_book(&second, px * 2.0, 3);
        desk.core.on_ws(WsEvent::Book(book));
        pump(&mut desk.core, &mut desk.rx);
    };
    for step in 0..40u32 {
        quote(&mut desk, 10.0 + f64::from(step * 7 % 11) / 20.0);
        trade(&mut desk, &one, step % 3 != 1, "3.5", false);
        let buy = step % 2 == 0;
        let px = if buy { "40" } else { "5" };
        let mut order = desk.limit(buy, px, "1.5", "Ioc", &cloid(9));
        order["a"] = json!(asset);
        desk.act(&two, place(order));
    }
    assert_eq!(
        desk.ask(&one, json!({ "type": "userFills", "user": "" }))
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter(|f| f["coin"] != desk.coin.as_str())
            .count(),
        0
    );
    let sum = |v: Value, field: &str| -> f64 {
        let rows = v.as_array().unwrap().clone();
        rows.iter()
            .map(|r| {
                let x = &r[field];
                x.as_f64()
                    .unwrap_or_else(|| x.as_str().unwrap().parse().unwrap())
            })
            .sum()
    };
    let (mut pnl, mut fees) = (0.0, 0.0);
    for b in [&one, &two] {
        let rows = desk.ask(b, json!({ "type": "userFills", "user": "" }));
        let receipts = desk.ask(b, json!({ "type": "kerfReceipts" }));
        let of_rows = sum(rows.unwrap(), "fee");
        assert!((of_rows - sum(receipts.unwrap(), "fee_usd")).abs() < 1e-4);
        let day = desk.ask(b, json!({ "type": "kerfLimits" })).unwrap()["day"].clone();
        assert!((day["fee_usd"].as_f64().unwrap() - of_rows).abs() < 1e-4);
        pnl += day["pnl_usd"].as_f64().unwrap();
        fees += of_rows;
    }
    let book = desk.core.paper.positions();
    let of_desk: f64 = book.values().map(|p| p.fees).sum();
    assert!((of_desk - fees).abs() < 1e-4, "{of_desk} {fees}");
    let made: f64 = book
        .iter()
        .map(|(coin, p)| {
            let mark = desk.core.bot_mark(coin);
            p.realized_pnl - p.fees + p.funding + (mark - p.entry_px) * to_f64(p.szi)
        })
        .sum();
    assert!((made - pnl).abs() < 0.005, "{made} {pnl}");
}

#[test]
fn the_daily_loss_stops_the_bot_until_a_person_lets_it_go_on() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    me.limits.day_loss = Leave::Close;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "20", false);
    desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(2))));
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    assert!(!desk.core.bots.accounts.book.stop_of(1).stopped);
    // 20 at about 10, now 8.9: -22; then 8.6: -28
    desk.quote(8.9);
    desk.core.bot_watch(t + 2_000);
    assert!(!desk.core.bots.accounts.book.stop_of(1).stopped);
    desk.quote(8.6);
    desk.core.bot_watch(t + 3_000);
    assert!(desk.core.bots.accounts.book.stop_of(1).stopped);
    for step in 0..40 {
        desk.core.bot_tick(t + 3_000 + step * 500);
        pump(&mut desk.core, &mut desk.rx);
    }
    assert_eq!(szi(&mut desk, &me), "none");
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 0);
    let held = error(&trade(&mut desk, &me, true, "2", false));
    assert!(held.starts_with("limit day_loss: "), "{held}");
    // a new day does not let it go on; a person does, and from there it has its 25 again
    desk.core.bot_watch(t + DAY_MS);
    assert!(desk.core.bots.accounts.book.stop_of(1).stopped);
    desk.core.bot_resume(1).unwrap();
    desk.core.bots.watch.looked_ms = 0;
    desk.core.bot_watch(t + 60_000);
    assert!(!desk.core.bots.accounts.book.stop_of(1).stopped);
}

/// A token whose limits say `day_loss: "stay"` (the docs name cancel and close; a file or a request can say stay):
/// the bot was stopped by the loss of its day and its resting buy stayed in the book, to open after the stop.
#[test]
fn a_bot_stopped_by_the_days_loss_leaves_no_order_that_opens_whatever_its_token_says() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    me.limits.day_loss = Leave::Stay;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "20", false);
    desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(2))));
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    desk.quote(8.6);
    desk.core.bot_watch(t + 3_000);
    assert!(desk.core.bots.accounts.book.stop_of(1).stopped);
    for step in 0..40 {
        desk.core.bot_tick(t + 3_000 + step * 500);
        pump(&mut desk.core, &mut desk.rx);
    }
    assert_eq!(
        desk.core.bot_exit_orders(1, &[]).len(),
        0,
        "the entry that rested is off the book"
    );
    assert_eq!(
        szi(&mut desk, &me),
        "20",
        "the position stays: the token did not say close"
    );
}

/// The new day began with the desk's look at the bots, once a second: an order that came before it was refused by the
/// daily loss limit, with "no price of a market" for a reason, though the price was there.
#[test]
fn the_first_order_after_midnight_is_judged_by_the_new_day_before_the_desk_has_looked() {
    // held over midnight, or bought right after it on a market the bot had closed the day before
    for held_over in [true, false] {
        let mut me = bot(1, &[]);
        me.limits.max_day_loss_usd = 25.0;
        let mut desk = desk(&[&me]);
        let coin = desk.coin.clone();
        trade(&mut desk, &me, true, "20", false);
        if !held_over {
            trade(&mut desk, &me, false, "20", true);
        }
        let row = desk.core.bots.accounts.book.row(1, &coin).unwrap();
        assert_eq!(row.v.is_zero(), !held_over, "{}", row.v);
        let day = row.day;
        let midnight = (day + 1) * DAY_MS;
        if !held_over {
            let twenty = Decimal::from(20);
            let book = &mut desk.core.bots.accounts.book;
            book.fill(1, &coin, midnight, twenty, Decimal::from(10), 0.0);
        }
        desk.core.mark_ms.insert(coin.clone(), midnight); // the clock of this test is ahead of the desk's
        let kind = json!({ "limit": { "tif": "Gtc" } });
        let wanted = Wanted {
            coin: &coin,
            spot: false,
            is_buy: true,
            sz: Decimal::ONE,
            px: Decimal::from(9),
            kind: &kind,
        };
        let said = desk.core.bot_wall_check(&me, &wanted, midnight + 1);
        assert_eq!(said, Ok(()), "held over midnight: {held_over}");
        let row = desk.core.bots.accounts.book.row(1, &coin).unwrap();
        assert_eq!(row.day, day + 1);
        // and the loss of the new day is watched from there: 20 at about 10, now 8.6
        desk.quote(8.6);
        desk.core.mark_ms.insert(coin.clone(), midnight + 2);
        let said = desk.core.bot_wall_check(&me, &wanted, midnight + 2);
        let held = said.expect_err("28 of 25 lost");
        assert!(held.starts_with("limit day_loss: "), "{held}");
        assert!(held.contains("reached its daily loss limit"), "{held}");
    }
}

/// The computer slept over 00:00 UTC, or had no connection all night. The price of 00:00 comes with the hour's candles,
/// maybe before the first new mark of the market: the mark of the evening before against it is no loss of the day.
#[test]
fn after_a_night_asleep_the_loss_of_the_day_waits_for_a_mark_of_the_day() {
    // woken in the first minute of the day, and hours into it
    for late in [20_000, 3 * 3_600_000] {
        let mut me = bot(1, &[]);
        me.limits.max_day_loss_usd = 25.0;
        me.limits.day_loss = Leave::Close;
        let mut desk = desk(&[&me]);
        let coin = desk.coin.clone();
        trade(&mut desk, &me, true, "20", false);
        let midnight = (desk.core.bots.accounts.book.row(1, &coin).unwrap().day + 1) * DAY_MS;
        let woke = midnight + late;
        desk.core
            .mark_ms
            .insert(coin.clone(), midnight - 5 * 3_600_000);

        // nothing has come yet: the evening's 10 is not the price of 00:00
        desk.core.bot_day_begin(woke);
        let begun = |desk: &Paper| {
            desk.core.bots.accounts.book.row(1, &coin).unwrap().day * DAY_MS == midnight
        };
        assert!(
            !begun(&desk),
            "{late}: the evening's mark was taken for the one of 00:00 UTC"
        );
        // it was 12 at 00:00 UTC; the last mark is still the evening's
        let candle = Candle {
            t: midnight,
            o: 12.0,
            h: 12.2,
            l: 11.9,
            c: 12.1,
            v: 1.0,
            n: 1,
        };
        let key = (coin.clone(), Interval::H1);
        desk.core
            .candle_cache
            .insert(key, (woke, Arc::new(vec![candle])));
        desk.core.bot_day_begin(woke + 1_000);
        assert!(begun(&desk), "{late}");
        desk.core.bot_day_loss_look(&me, woke + 1_000);
        let stopped = |desk: &Paper| desk.core.bots.accounts.book.stop_of(1).stopped;
        assert!(!stopped(&desk), "{late}: stopped by $40 nobody lost");
        assert_eq!(desk.core.bot_day_pnl(1, woke + 1_000), None);
        assert!(
            desk.core.bots.watch.blind.contains_key(&1),
            "{late}: it opens nothing meanwhile"
        );

        // the first mark of the day: 2 up since 00:00 UTC; then 1.6 a coin down, $32 of the 25
        desk.quote(12.1);
        desk.core.mark_ms.insert(coin.clone(), woke + 2_000);
        desk.core.bot_day_loss_look(&me, woke + 2_000);
        assert!(!stopped(&desk), "{late}");
        assert!(!desk.core.bots.watch.blind.contains_key(&1), "{late}");
        let made = desk.core.bot_day_pnl(1, woke + 2_000).unwrap();
        assert!((made - 2.0).abs() < 1e-6, "{late}: {made}");
        desk.quote(10.4);
        desk.core.mark_ms.insert(coin.clone(), woke + 3_000);
        desk.core.bot_day_loss_look(&me, woke + 3_000);
        assert!(stopped(&desk), "{late}: the limit is watched again");
    }
}

#[test]
fn a_position_whose_loss_of_the_day_cannot_be_told_opens_nothing_and_a_person_is_told() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "20", false);
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    // the market's prices are gone: no mark, no book, no mid
    let coin = desk.coin.clone();
    desk.core.books.remove(&coin);
    desk.core.mids.remove(&coin);
    for m in desk
        .core
        .universe
        .markets
        .iter_mut()
        .filter(|m| m.coin == coin)
    {
        m.ctx = None;
    }
    desk.core.bots.watch.looked_ms = 0;
    desk.core.bot_watch(t + 2_000);
    // (with no book the order waits for one first, then it is judged as it is)
    let order = desk.limit(true, "10.1", "2", "Ioc", &format!("0x{:032x}", 902));
    let (reply, mut answer) = oneshot::channel();
    desk.core.bot_action(me.clone(), place(order), 0.0, reply);
    pump(&mut desk.core, &mut desk.rx);
    assert!(answer.try_recv().is_err(), "it waits for a book");
    desk.core.bots.parked[0].until_ms = 0; // none came in all the time it waits
    desk.core.bot_tick(now_ms());
    pump(&mut desk.core, &mut desk.rx);
    let held = error(&answer.try_recv().expect("answered").expect("an answer"));
    assert!(held.starts_with("limit day_loss: "), "{held}");
    let told = |desk: &Paper| {
        desk.core
            .alerts
            .iter()
            .filter(|a| {
                a.level == AlertLevel::Critical
                    && a.message.contains("cannot tell its loss of today")
            })
            .count()
    };
    assert_eq!(
        told(&desk),
        0,
        "not at once: a price may come back within seconds"
    );
    for step in 1..=3 {
        desk.core.bots.watch.looked_ms = 0;
        desk.core.bot_watch(t + 2_000 + step * 40_000);
    }
    assert_eq!(told(&desk), 1, "told once");
}

#[test]
fn a_capital_of_its_own_is_the_account_value_a_bot_is_told() {
    let mut me = bot(1, &[]);
    me.limits.capital_usd = 500.0;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "10", false);
    desk.quote(11.0);
    let state = desk.ask(&me, json!({ "type": "clearinghouseState", "user": "" }));
    let told = state.unwrap()["marginSummary"]["accountValue"]
        .as_str()
        .unwrap()
        .parse::<f64>()
        .unwrap();
    // 10 bought at about 10, now 11
    assert!((509.0..510.5).contains(&told), "{told}");
}

#[test]
fn live_a_position_that_does_not_add_up_is_somebody_elses_only_after_a_fresh_read() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let me = BotGrant {
        mode: BotMode::Live,
        ..bot(1, &[&coin])
    };
    core.bots.watch.roster.lock().unwrap().push(me.clone());
    let t = now_ms();
    core.bots.accounts.book.open(1, &coin, t / DAY_MS);
    let mut held = super::regression_tests::position_view(&coin, "2");
    held.coin = coin.clone();
    core.live_positions = vec![held];
    // the desk has not read this dex since: nothing is said
    for s in 0..40 {
        core.bot_accounts_tick(std::slice::from_ref(&me), t + s * 1_000);
    }
    assert!(!core.bot_kept_off(1, &coin));
    core.dex_requested_ms
        .insert(hip3::split_coin(&coin).0.to_string(), t);
    for s in 40..60 {
        core.bot_accounts_tick(std::slice::from_ref(&me), t + s * 1_000);
    }
    assert!(core.bot_kept_off(1, &coin));
    assert_eq!(core.bot_outside_of(1, &coin), Decimal::from(2));
}

#[test]
fn live_a_first_order_on_a_dex_not_read_yet_waits_for_the_read_and_never_closes_somebody_elses_position(
) {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let me = BotGrant {
        mode: BotMode::Live,
        ..bot(1, &[&coin])
    };
    let mut held = super::regression_tests::position_view(&coin, "2");
    held.coin = coin.clone();
    core.live_positions = vec![held];
    let t = now_ms();
    let two = Decimal::from(2);
    // a person's long of 2, a dex the desk has not read: the bot's reduce-only sell of 2 waits
    let waits = core
        .bot_reduce_refusal(&me, &coin, false, two, Fills::AtOnce, t)
        .expect("not before the dex is read");
    assert!(waits.contains("still reading"), "{waits}");
    assert!(core.bots.accounts.book.row(1, &coin).is_none());
    // once read, the long is somebody else's: the bot holds none of it
    core.dex_requested_ms
        .insert(hip3::split_coin(&coin).0.to_string(), t);
    let refused = core
        .bot_reduce_refusal(&me, &coin, false, two, Fills::AtOnce, t + 1_000)
        .expect("not the bot's to close");
    assert!(refused.contains("not its own"), "{refused}");
    assert_eq!(core.bot_outside_of(1, &coin), two);
}

#[test]
fn an_exit_far_past_the_mark_goes_and_a_person_is_told_once_a_minute() {
    let mut me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "4", false);
    me.limits.max_price_bps = 50.0;
    desk.core.bots.watch.roster.lock().unwrap()[0] = me.clone();
    // a thin book: one lot near the mark, the rest 10% under it
    let coin = desk.coin.clone();
    let mark = desk.core.bot_mark(&coin);
    let level = |px: f64, sz: &str| hl_core::book::Level {
        px: format!("{px:.4}").parse().unwrap(),
        sz: sz.parse().unwrap(),
        n: 1,
    };
    let book = desk.core.books.get_mut(&coin).unwrap();
    book.bids = vec![level(mark * 0.9995, "1"), level(mark * 0.9, "10")];
    let told = |desk: &Paper| {
        desk.core
            .alerts
            .iter()
            .filter(|a| a.level == AlertLevel::Critical && a.message.contains("past the mark"))
            .count()
    };
    let gone = trade(&mut desk, &me, false, "2", true);
    assert!(!error(&gone).starts_with("limit"), "{gone}");
    assert_eq!(told(&desk), 1);
    // a small exit within the limit says nothing; another far one within the minute is not told again
    desk.core.books.get_mut(&coin).unwrap().bids =
        vec![level(mark * 0.9995, "1"), level(mark * 0.9, "10")];
    trade(&mut desk, &me, false, "1", true);
    trade(&mut desk, &me, false, "1", true);
    assert_eq!(told(&desk), 1);
}

#[test]
fn the_page_is_told_each_order_fill_and_refusal_as_it_happened_and_the_day_minute_by_minute() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    me.limits.max_position_usd = 50.0;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "2", false);
    let answer = trade(&mut desk, &me, true, "100", false);
    assert!(error(&answer).starts_with("limit "), "{answer}");
    desk.core.bot_watch(now_ms() + 1_000);
    let state = desk
        .ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let kinds: Vec<&str> = state["flow"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["order", "fill", "refusal"], "{state}");
    assert!(state["flow"][2]["rule"].is_string());
    assert_eq!(state["spark"].as_array().map(Vec::len), Some(1), "{state}");
    // the costs of the session in all, with the maker and taker parts inside: the Bots screen reads costs.maker and costs.taker
    let costs = &state["costs"];
    assert_eq!(costs["fills"], 1, "{costs}");
    let parts =
        costs["maker"]["fills"].as_u64().unwrap() + costs["taker"]["fills"].as_u64().unwrap();
    assert_eq!(parts, 1, "{costs}");
}

#[test]
fn a_person_stops_a_bot_and_it_opens_nothing_until_a_person_resumes_it() {
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(2))));
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
    let (reply, mut out) = tokio::sync::oneshot::channel();
    let stop = json!({ "type": "kerfStop", "flatten": false, "keep_reduce_only": true });
    desk.core.bot_action(me.clone(), stop, 0.0, reply);
    let t = now_ms();
    for step in 0..20 {
        desk.core.bot_tick(t + step * 300);
        pump(&mut desk.core, &mut desk.rx);
    }
    let stopped = out.try_recv().expect("the stop is over").unwrap();
    assert_eq!(stopped["status"], "ok", "{stopped}");
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 0);
    let held = error(&desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(3)))));
    assert!(
        held.starts_with("limit stopped: this bot was stopped by a person"),
        "{held}"
    );
    // the page's reads do not count as the bot's word; its own read does
    let before = desk.core.bot_last_heard(1);
    let state = desk
        .ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    assert_eq!(desk.core.bot_last_heard(1), before);
    assert_eq!(state["open_orders"], 0);
    assert!(
        state["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["event"] == "stopped"),
        "{state}"
    );
    let resumed = desk.act(&me, json!({ "type": "kerfResume" }));
    assert_eq!(resumed["ok"], true, "{resumed}");
    let again = desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(4))));
    assert!(error(&again).is_empty(), "{again}");
}

/// (L-16) KERF was started again: its PAPER account is new, and so is all the core remembered of its bots. What the
/// bots' file says of a bot comes with its grant. A bot a person stopped stays stopped in a core that never heard of
/// the stop, the page is told so (it reads who stopped a bot from the bot's events), and the file has the last word:
/// the core's Resume alone does not let the bot go on while the file still says "stopped".
#[test]
fn a_bot_a_person_stopped_is_stopped_in_a_core_that_never_heard_of_the_stop() {
    let mut me = bot(1, &[]);
    me.kept.by_person = true;
    let mut desk = desk(&[&me]);
    let held = error(&desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(1)))));
    assert!(
        held.starts_with("limit stopped: this bot was stopped by a person"),
        "{held}"
    );
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 0);
    let state = desk
        .ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let events = state["events"].as_array().unwrap();
    assert!(events.iter().any(|e| e["event"] == "stopped"), "{state}");
    // a person's Resume: the core first, then the file
    let resumed = desk.act(&me, json!({ "type": "kerfResume" }));
    assert_eq!(resumed["ok"], true, "{resumed}");
    let held = error(&desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(2)))));
    assert!(
        held.starts_with("limit stopped: "),
        "the file's word: {held}"
    );
    me.kept.by_person = false;
    *desk.core.bots.watch.roster.lock().unwrap() = vec![me.clone()];
    // the look of every second does not take the stop from the list again
    desk.core.bots.watch.looked_ms = 0;
    desk.core.bot_watch(now_ms() + 1_000);
    let again = desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(3))));
    assert!(error(&again).is_empty(), "{again}");
}

/// (L-16) A PAPER account starts anew with the process, and with it what a bot lost today: a restart of the desk gave
/// the bot its whole daily loss again. What it had lost comes with its grant from the bots' file, and the day goes on
/// from there: 20 lost before the restart and 6 after it are over a limit of 25.
#[test]
fn the_loss_of_the_day_goes_on_from_what_the_file_says_after_a_restart() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    me.kept.day = now_ms() / DAY_MS;
    me.kept.lost_usd = 20.0;
    let mut desk = desk(&[&me]);
    // 20 at about 10
    trade(&mut desk, &me, true, "20", false);
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    assert!(!desk.core.bots.accounts.book.stop_of(1).stopped);
    let told = desk
        .ask(&me, json!({ "type": "kerfLimits", "kerfGateway": true }))
        .unwrap();
    let lost = told["day"]["lost_usd"].as_f64().unwrap();
    assert!((20.0..21.0).contains(&lost), "{told}");
    // now 9.7: -6
    desk.quote(9.7);
    desk.core.bot_watch(t + 2_000);
    assert!(desk.core.bots.accounts.book.stop_of(1).stopped);
    let held = error(&trade(&mut desk, &me, true, "2", false));
    assert!(held.starts_with("limit day_loss: "), "{held}");
}

/// (L-16) What was lost yesterday is yesterday's; a bot its limit stopped stays stopped whatever the day, in a core
/// that has nothing of it, until a person lets it go on.
#[test]
fn yesterdays_loss_is_not_todays_and_a_stop_of_the_limit_stays_over_a_restart() {
    let mut me = bot(1, &[]);
    me.limits.max_day_loss_usd = 25.0;
    me.kept.day = now_ms() / DAY_MS - 1;
    me.kept.lost_usd = 20.0;
    let mut desk = desk(&[&me]);
    trade(&mut desk, &me, true, "20", false);
    let t = now_ms();
    desk.quote(9.7);
    desk.core.bot_watch(t + 1_000);
    assert!(!desk.core.bots.accounts.book.stop_of(1).stopped, "-6 of 25");
    let mut held = bot(2, &[]);
    held.limits.max_day_loss_usd = 25.0;
    held.kept.day = now_ms() / DAY_MS - 1;
    held.kept.day_loss = true;
    let mut other = self::desk(&[&held]);
    let refused = error(&trade(&mut other, &held, true, "2", false));
    assert!(refused.starts_with("limit day_loss: "), "{refused}");
    let told = other
        .ask(&held, json!({ "type": "kerfLimits", "kerfGateway": true }))
        .unwrap();
    assert_eq!(told["day"]["stopped"], true, "{told}");
}

/// A program tells a refusal by the rule it names, not by its words (KERF's sample bot does: `hl_compat/bot_sample`).
/// The answers here are the core's own, as a bot gets them: beside a person's position the rule is `outside`, after
/// a person's stop it is `stopped`, and an order that rests names none.
#[test]
fn the_answer_a_bot_gets_names_the_rule_that_held_its_order() {
    use crate::bot_wall::{rule_of, rules_in, Refusal, RULE_OUTSIDE, RULE_STOPPED};
    // the name is read back from any refusal as it is written
    let written =
        Refusal::new("max_position", "words: with a colon, and limit in them").to_string();
    assert_eq!(rule_of(&written), Some("max_position"));
    assert_eq!(rule_of("Order must have minimum value of $10."), None);
    assert_eq!(rule_of("limit of the exchange: too many"), None);

    // a person holds the market: the bot opens nothing beside them
    let me = bot(1, &[]);
    let mut desk = desk(&[&me]);
    let rests = desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(1))));
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    assert!(rules_in(&rests).is_empty(), "{rests}");
    by_hand(&mut desk, true, 6);
    let beside = desk.act(&me, place(desk.limit(true, "8", "3", "Alo", &cloid(2))));
    assert_eq!(rules_in(&beside), [RULE_OUTSIDE], "{beside}");

    // a person stops the bot: it opens nothing until a person resumes it
    let other = bot(2, &[]);
    let mut desk = self::desk(&[&other]);
    let (reply, mut out) = tokio::sync::oneshot::channel();
    let stop = json!({ "type": "kerfStop", "flatten": false, "keep_reduce_only": true });
    desk.core.bot_action(other.clone(), stop, 0.0, reply);
    let t = now_ms();
    for step in 0..20 {
        desk.core.bot_tick(t + step * 300);
        pump(&mut desk.core, &mut desk.rx);
    }
    let stopped = out.try_recv().expect("the stop is over").unwrap();
    assert_eq!(stopped["status"], "ok", "{stopped}");
    let held = desk.act(&other, place(desk.limit(true, "8", "3", "Alo", &cloid(3))));
    assert_eq!(rules_in(&held), [RULE_STOPPED], "{held}");
    // and that stop was a person's in the bot's events: only the desk's own stop names somebody else
    let state = desk
        .ask(&other, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let events = state["events"].as_array().cloned().unwrap_or_default();
    let by: Vec<&Value> = events
        .iter()
        .filter(|e| e["event"] == "stopped")
        .map(|e| &e["by"])
        .collect();
    assert_eq!(by, ["a person"], "{state}");
}

// ---- what a fill made, for the page's Orders in flight (owner 23.12) ----

/// The bot's `fill` pulses as the page reads them, oldest first.
fn fill_pulses(state: &Value) -> Vec<Value> {
    state["flow"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["kind"] == "fill")
        .cloned()
        .collect()
}

/// The pulses of the fills on one side, and what they made in all.
fn made(pulses: &[Value], buy: bool) -> (usize, f64) {
    let side: Vec<&Value> = pulses.iter().filter(|p| p["buy"] == buy).collect();
    let all = side.iter().filter_map(|p| p["pnl"].as_f64()).sum();
    (side.iter().filter(|p| p["pnl"].is_number()).count(), all)
}

/// What the journal says the account's fills on one side realized, less their fees: the fills that closed something
/// (a fill that only opened has a fee and no result, and tells the page nothing).
fn journal_made(desk: &Paper, buy: bool) -> f64 {
    desk.core
        .fill_journal
        .iter()
        .filter(|f| f.is_buy == buy && !f.hl.dir.starts_with("Open"))
        .map(|f| f.hl.closed_pnl - f.fee.unwrap_or(0.0))
        .sum()
}

/// PAPER. A fill that closed something of the bot's position tells the page what it made, after the fill's fee; a fill
/// that only opened tells nothing of it. With the bot alone on its market that is the account's own closed result.
#[test]
fn a_fill_that_closed_something_tells_what_it_made_after_its_fee() {
    let me = bot(71, &[]);
    let mut desk = desk(&[&me]);
    let state = |desk: &mut Paper| {
        desk.ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
            .unwrap()
    };
    let bought = desk.act(&me, place(desk.limit(true, "20", "4", "Ioc", &cloid(1))));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    let opened = fill_pulses(&state(&mut desk));
    assert!(!opened.is_empty(), "the buy is told");
    assert!(
        opened.iter().all(|p| p.get("pnl").is_none()),
        "a fill that opens has made nothing yet: {opened:?}"
    );

    // the price is a dollar higher: the sale of 3 of the 4 made about $3, less its fee
    desk.quote(11.0);
    let sold = desk.act(&me, place(desk.limit(false, "5", "3", "Ioc", &cloid(2))));
    assert!(status(&sold)["filled"].is_object(), "{sold}");
    let pulses = fill_pulses(&state(&mut desk));
    let (told, all) = made(&pulses, false);
    let want = journal_made(&desk, false);
    assert!(
        told >= 1,
        "the sale that closed says what it made: {pulses:?}"
    );
    assert!(want > 2.0 && want < 3.2, "the scenario: {want}");
    assert!(
        (all - want).abs() < 1e-4,
        "told {all}, the journal has {want}"
    );

    // through flat: 1 is closed and 2 are opened short; the fee of the whole fill is taken off what the 1 made
    let turned = desk.act(&me, place(desk.limit(false, "5", "3", "Ioc", &cloid(3))));
    assert!(status(&turned)["filled"].is_object(), "{turned}");
    let pulses = fill_pulses(&state(&mut desk));
    let (_, all) = made(&pulses, false);
    let want = journal_made(&desk, false);
    assert!(
        (all - want).abs() < 1e-4,
        "told {all}, the journal has {want}"
    );

    // a short closed higher is a loss, and it is told as one
    desk.quote(12.0);
    let covered = desk.act(&me, place(desk.limit(true, "20", "2", "Ioc", &cloid(4))));
    assert!(status(&covered)["filled"].is_object(), "{covered}");
    let pulses = fill_pulses(&state(&mut desk));
    let (told, all) = made(&pulses, true);
    assert!(told >= 1, "{pulses:?}");
    assert!(all < -1.5, "2 sold near 11 and bought back near 12: {all}");
    assert!((all - journal_made(&desk, true)).abs() < 1e-4, "{pulses:?}");
}

/// What the bot's fill made is the bot's own, not the account's. The bot buys 4 near 10; a person buys 6 more by hand
/// near 11, so the account's average entry is above the bot's. The bot then sells its 4 near 11: the account's closed
/// result of that fill is counted from the account's entry, the bot's from what the bot paid.
#[test]
fn a_fill_that_closed_the_bots_own_beside_a_person_tells_the_bots_result_not_the_accounts() {
    let me = bot(72, &[]);
    let mut desk = desk(&[&me]);
    let bought = desk.act(&me, place(desk.limit(true, "20", "4", "Ioc", &cloid(1))));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    desk.quote(11.0);
    by_hand(&mut desk, true, 6);
    let mut order = desk.limit(false, "5", "4", "Ioc", &cloid(2));
    order["r"] = json!(true);
    let sold = desk.act(&me, place(order));
    assert!(status(&sold)["filled"].is_object(), "{sold}");
    let row = desk.core.fill_journal.back().unwrap();
    let account = row.hl.closed_pnl - row.fee.unwrap_or(0.0);
    assert!(
        !row.is_buy && account > 0.8 && account < 2.4,
        "the scenario: the account closed 4 of 10 entered near 10.6, dir {} closed {}",
        row.hl.dir,
        row.hl.closed_pnl
    );
    let state = desk
        .ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let pulses = fill_pulses(&state);
    let (told, all) = made(&pulses, false);
    println!("PPV_REACHED told {told}, the bot made {all}, the account {account}");
    assert!(
        told >= 1,
        "the bot's sale closed the bot's own 4: {pulses:?}"
    );
    assert!(
        all > 3.0 && all < 4.2,
        "4 bought near 10 and sold near 11, less the fee: {all} (the account's fill says {account})"
    );
}

/// REPLAY. The same on a recording: the bot's bid fills from the tape's sells, and what it holds is sold into the tape's
/// bid at the price it was bought at. That made nothing but the fee, and the fee is what the page is told, as a loss.
#[test]
fn replay_a_fill_that_closed_something_tells_what_it_made_after_its_fee() {
    use crate::replay_tape::tests::{scratch, write_tape, Rec};
    let me = bot(73, &[]);
    let mut desk = desk(&[&me]);
    let start = now_ms() + 1_000 - crate::replay_tape::HOUR_MS;
    let file = scratch("made").join("t.kl2");
    let mut recs = vec![Rec::Book(
        start,
        vec![(999, 500), (998, 900)],
        vec![(1_001, 500), (1_002, 900)],
    )];
    for k in 1..40u64 {
        let t = start + k * 250;
        let sell = k % 3 != 0;
        recs.push(Rec::Trade(
            t,
            if sell { 999 } else { 1_001 },
            50 + (k as i64 % 4) * 10,
            !sell,
            100 + k,
        ));
        if k % 5 == 0 {
            recs.push(Rec::Book(
                t + 1,
                vec![(999, 400 + k as i64), (998, 900)],
                vec![(1_001, 500), (1_002, 900)],
            ));
        }
    }
    write_tape(&file, &desk.coin, start, (2, 2), &recs);
    let (tape, reader) = crate::replay_tape::open(&file, now_ms(), Default::default()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    tape.play(reader, &tx, &mut |_| {});
    let mut msgs = Vec::new();
    while let Ok(m) = rx.try_recv() {
        msgs.push(m);
    }
    let mut msgs = msgs.into_iter();
    desk.core.handle(msgs.next().unwrap());
    pump(&mut desk.core, &mut desk.rx);
    let placed = desk.act(&me, place(desk.limit(true, "9.99", "3", "Alo", &cloid(1))));
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    for m in msgs {
        desk.core.handle(m);
        pump(&mut desk.core, &mut desk.rx);
    }
    let coin = desk.coin.clone();
    let held = desk.core.position_of(&coin);
    assert!(held > Decimal::ZERO, "the bid filled from the tape's sells");
    let sold = desk.act(
        &me,
        place(desk.limit(
            false,
            "9.9",
            &held.normalize().to_string(),
            "Ioc",
            &cloid(2),
        )),
    );
    assert!(status(&sold)["filled"].is_object(), "{sold}");
    let state = desk
        .ask(&me, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let pulses = fill_pulses(&state);
    let (opened, _) = made(&pulses, true);
    assert_eq!(opened, 0, "the buys opened: {pulses:?}");
    let (told, all) = made(&pulses, false);
    let want = journal_made(&desk, false);
    assert!(told >= 1, "{pulses:?}");
    assert!(
        want < 0.0,
        "sold where it was bought: the fee is the loss, {want}"
    );
    assert!(
        (all - want).abs() < 1e-4,
        "told {all}, the journal has {want}"
    );
}

/// LIVE. The bot's bid at 1900 is taken, then its offer at 1905: the second fill tells the $0.25 it made less its fee,
/// which is what the exchange wrote in that fill (`closedPnl` less `fee`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_fill_that_closed_something_tells_what_it_made_after_its_fee() {
    use super::core_bot_asks_tests::{Live, ASSET};
    let live = Live::start().await;
    let me = grant(974, BotMode::Live);
    let order = |buy: bool, px: &str, n: usize| {
        json!({ "a": ASSET, "b": buy, "p": px, "s": "0.05", "r": false, "c": cloid(n),
            "t": { "limit": { "tif": "Alo" } } })
    };
    let pulses_at = |n: usize| {
        let (live, me) = (&live, &me);
        async move {
            let until = std::time::Instant::now() + Duration::from_secs(30);
            loop {
                let state = live
                    .ask(me, json!({ "type": "kerfState", "kerfGateway": true }))
                    .await
                    .unwrap();
                let pulses = fill_pulses(&state);
                if pulses.len() >= n {
                    return pulses;
                }
                assert!(
                    std::time::Instant::now() < until,
                    "no fill {n} in the flow: {state}"
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    };
    let bid = live.act(&me, place(order(true, "1900", 1))).await;
    assert!(status(&bid)["resting"].is_object(), "{bid}");
    live.mock
        .set_book("ETH", &[("1890", "5")], &[("1910", "5")]);
    live.mock.taker("ETH", false, "1900", "0.05");
    let pulses = pulses_at(1).await;
    assert!(
        pulses[0].get("pnl").is_none(),
        "the fill that opened: {pulses:?}"
    );

    let offer = live.act(&me, place(order(false, "1905", 2))).await;
    assert!(status(&offer)["resting"].is_object(), "{offer}");
    live.mock.taker("ETH", true, "1905", "0.05");
    let pulses = pulses_at(2).await;
    let pnl = pulses[1]["pnl"]
        .as_f64()
        .expect("the fill that closed says what it made");
    let own = live.ask(&me, json!({ "type": "userFills" })).await.unwrap();
    let sale = own
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["side"] == "A")
        .expect("the sale among the bot's fills");
    let number = |v: &Value| v.as_str().unwrap().parse::<f64>().unwrap();
    let (closed, fee) = (number(&sale["closedPnl"]), number(&sale["fee"]));
    assert!(
        (closed - 0.25).abs() < 1e-6,
        "the exchange's closed result: {sale}"
    );
    assert!(
        (pnl - (closed - fee)).abs() < 1e-6,
        "told {pnl}, the exchange wrote {closed} less {fee}"
    );
}
