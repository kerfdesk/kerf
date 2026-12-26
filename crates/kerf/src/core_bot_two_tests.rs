// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Two bots with no list of markets (owner 23.12: the second "Get the address" was refused, as no list was every
//! market). No list is every market that is not named for another bot; of two such bots a market is the one's that is
//! on it - a position, an order resting or on its way, an engine at work - and it is free when that bot has left it.
//! A list that names a market is ahead of a bot with no list. PAPER on the desk's core, LIVE on the mock exchange
//! over a restart of the desk.

use super::core_bot_asks_tests::{grant, place, status, Paper};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};

fn bot(id: u32, name: &str, coins: &[&str]) -> BotGrant {
    BotGrant {
        name: name.into(),
        coins: coins.iter().map(|c| c.to_string()).collect(),
        limits: Limits {
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Paper)
    }
}

/// A PAPER desk with two markets that trade at 10, and these bots on its list.
struct Two {
    desk: Paper,
    /// the second market: (coin, asset)
    other: (String, u32),
    next: usize,
}

impl Two {
    fn new(bots: &[&BotGrant]) -> Two {
        let mut desk = Paper::new();
        let other = desk.second_market();
        let mut two = Two {
            desk,
            other,
            next: 0,
        };
        for bot in bots {
            two.knows(bot);
        }
        two
    }

    fn knows(&mut self, bot: &BotGrant) {
        let mut roster = self.desk.core.bots.watch.roster.lock().unwrap();
        roster.push(bot.clone());
    }

    /// An order of 2 on the first market (`second`: on the other one).
    fn order(&mut self, second: bool, buy: bool, tif: &str, reduce: bool) -> Value {
        self.next += 1;
        let px = match (tif, buy) {
            ("Ioc", true) => "20",
            ("Ioc", false) => "5",
            (_, true) => "9.5",
            (_, false) => "10.5",
        };
        let cloid = format!("0x{:032x}", 0x7B07_0000usize + self.next);
        let mut order = self.desk.limit(buy, px, "2", tif, &cloid);
        order["r"] = json!(reduce);
        if second {
            order["a"] = json!(self.other.1);
        }
        order
    }

    /// The bot sends an order of 2; what the desk said of it ("" when it went).
    fn send(&mut self, who: &BotGrant, second: bool, buy: bool, tif: &str, reduce: bool) -> String {
        let order = self.order(second, buy, tif, reduce);
        let answer = self.desk.act(who, place(order));
        status(&answer)["error"].as_str().unwrap_or("").to_string()
    }

    fn cancel_all(&mut self, who: &BotGrant) {
        let orders = self.desk.core.bot_exit_orders(who.id, &[]);
        for o in orders {
            let asset = if o.coin == self.other.0 {
                self.other.1
            } else {
                self.desk.asset
            };
            let cancel = json!({ "type": "cancel", "cancels": [{ "a": asset, "o": o.oid }] });
            self.desk.act(who, cancel);
        }
    }
}

const RIGHT_NOW: &str = "right now: a market is one bot's at a time";

#[test]
fn two_bots_with_no_list_trade_beside_each_other_and_a_market_is_the_ones_that_is_on_it() {
    let (doge, grid) = (bot(1, "ema-doge", &[]), bot(2, "grid", &[]));
    let mut two = Two::new(&[&doge, &grid]);
    let first = two.desk.core.display_name(&two.desk.coin.clone());
    // both go to work, each on a market of its own
    let a = two.send(&doge, false, true, "Ioc", false);
    let b = two.send(&grid, true, true, "Ioc", false);
    println!("PPV_REACHED two bots, one market each: {a:?} and {b:?}");
    assert_eq!(
        (a.as_str(), b.as_str()),
        ("", ""),
        "each of the two bots opened on its market"
    );
    // the market of the one is not the other's while it is on it, and the words say whose it is
    let taken = two.send(&grid, false, true, "Ioc", false);
    assert!(
        taken.starts_with(&format!("limit markets: {first} is ema-doge's right now")),
        "{taken}"
    );
    let taken = two.send(&doge, true, false, "Ioc", false);
    assert!(taken.contains("is grid's right now"), "{taken}");
    assert_eq!(
        two.desk.core.bot_v(grid.id, &two.desk.coin.clone()),
        Decimal::ZERO
    );
    // it left: the market is free, and the first to trade there has it
    assert_eq!(
        two.send(&doge, false, false, "Ioc", true),
        "",
        "the bot closes its own"
    );
    assert_eq!(
        two.send(&grid, false, true, "Ioc", false),
        "",
        "a market nobody is on is free"
    );
    let taken = two.send(&doge, false, true, "Ioc", false);
    assert!(taken.contains("is grid's right now"), "{taken}");
}

#[test]
fn an_order_that_rests_or_is_on_its_way_holds_the_market_as_a_position_does() {
    let (doge, grid) = (bot(1, "ema-doge", &[]), bot(2, "grid", &[]));
    let mut two = Two::new(&[&doge, &grid]);
    // a bid that rests, and nothing held
    assert_eq!(two.send(&doge, false, true, "Alo", false), "");
    let taken = two.send(&grid, false, true, "Ioc", false);
    assert!(taken.contains(RIGHT_NOW), "{taken}");
    two.cancel_all(&doge);
    assert_eq!(
        two.send(&grid, false, true, "Alo", false),
        "",
        "the bid is off: the market is free"
    );
    two.cancel_all(&grid);

    // the first orders of the two bots, one after the other with nothing in between: one of them has the market
    let (one, other) = (
        two.order(false, true, "Ioc", false),
        two.order(false, false, "Ioc", false),
    );
    let (reply_a, mut answer_a) = oneshot::channel();
    let (reply_b, mut answer_b) = oneshot::channel();
    two.desk
        .core
        .bot_action(doge.clone(), place(one), 0.0, reply_a);
    two.desk
        .core
        .bot_action(grid.clone(), place(other), 0.0, reply_b);
    pump(&mut two.desk.core, &mut two.desk.rx);
    let (a, b) = (
        answer_a.try_recv().unwrap().unwrap(),
        answer_b.try_recv().unwrap().unwrap(),
    );
    let coin = two.desk.coin.clone();
    let held = (
        two.desk.core.bot_v(doge.id, &coin),
        two.desk.core.bot_v(grid.id, &coin),
    );
    println!(
        "PPV_REACHED two first orders at once: {} and {}; the bots hold {held:?}",
        status(&a),
        status(&b)
    );
    assert_eq!(
        held,
        (Decimal::from(2), Decimal::ZERO),
        "the first one bought, the second sold nothing"
    );
    let said = status(&b)["error"].as_str().unwrap_or("");
    assert!(said.contains("is ema-doge's right now"), "{said}");
}

#[test]
fn a_list_that_names_a_market_is_ahead_of_a_bot_with_no_list() {
    let wide = bot(1, "wide", &[]);
    let mut two = Two::new(&[&wide]);
    let coin = two.desk.coin.clone();
    let named = bot(2, "named", &[&coin]);
    // the bot with no list is on the market when a list comes to name it
    assert_eq!(two.send(&wide, false, true, "Ioc", false), "");
    two.knows(&named);
    let taken = two.send(&named, false, true, "Ioc", false);
    assert!(
        taken.contains("is wide's right now"),
        "the named bot waits: {taken}"
    );
    let more = two.send(&wide, false, true, "Ioc", false);
    assert_eq!(
        more,
        format!("limit markets: {coin} belongs to named: a market is one bot's")
    );
    // it is never kept from closing what it holds, and then the market is the named bot's
    assert_eq!(two.send(&wide, false, false, "Ioc", true), "");
    assert_eq!(two.send(&named, false, true, "Ioc", false), "");
    let back = two.send(&wide, false, true, "Ioc", false);
    assert!(back.contains("is named's right now"), "{back}");
    // the other market is still the wide bot's, and not the named one's
    assert_eq!(two.send(&wide, true, true, "Ioc", false), "");
    let outside = two.send(&named, true, true, "Ioc", false);
    assert!(
        outside.contains("is not in the markets of this bot"),
        "{outside}"
    );
}

#[test]
fn a_persons_trade_is_told_to_the_bot_that_is_on_the_market() {
    // the bot with the lower number is not on the market: before, a market was the first bot's that could trade it
    let (idle, busy) = (bot(1, "idle", &[]), bot(2, "busy", &[]));
    let mut two = Two::new(&[&idle, &busy]);
    assert_eq!(two.send(&busy, false, true, "Ioc", false), "");
    let coin = two.desk.coin.clone();
    two.desk
        .core
        .send_ioc_capped_req(
            Owner::Manual,
            &coin,
            true,
            Decimal::from(3),
            false,
            1_000.0,
            None,
        )
        .unwrap();
    pump(&mut two.desk.core, &mut two.desk.rx);
    let events = |two: &mut Two, who: &BotGrant| -> Vec<String> {
        let state = two
            .desk
            .ask(who, json!({ "type": "kerfState", "kerfGateway": true }));
        let events = state.unwrap()["events"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let names = events.iter().filter_map(|e| e["event"].as_str());
        names.map(str::to_string).collect()
    };
    let (of_busy, of_idle) = (events(&mut two, &busy), events(&mut two, &idle));
    println!("PPV_REACHED a person beside the busy bot: it was told {of_busy:?}, the idle one {of_idle:?}");
    assert!(of_busy.iter().any(|e| e == "outside"), "{of_busy:?}");
    assert!(!of_idle.iter().any(|e| e == "outside"), "{of_idle:?}");
    // beside a person a bot opens nothing, as before
    let held = two.send(&busy, false, true, "Ioc", false);
    assert!(held.starts_with("limit outside"), "{held}");
}

// ---- LIVE, on the mock exchange: the rule over a restart of the desk ----

/// (a newcomer on a running desk, 23.12) A bot that was made and has asked for nothing is not heard. The desk looks at
/// its bots once a second, and wrote the time of its first look as the bot's last request: 0.3 s after the address was
/// made the page said "Your bot is connected" and "on line", with no program started. A bot is heard when a request
/// of its own comes through its address.
#[test]
fn a_bot_is_heard_when_it_asks_and_not_when_the_desk_looks_at_it() {
    let doge = bot(1, "ema-doge", &[]);
    let mut two = Two::new(&[&doge]);
    let state = json!({ "type": "kerfState", "kerfGateway": true });
    let heard = |two: &mut Two| {
        two.desk.ask(&doge, state.clone()).expect("the page's read")["heard_ms"].clone()
    };
    let start = now_ms();
    for second in 1..=3 {
        two.desk.core.bot_watch(start + second * 1_000);
    }
    let before = heard(&mut two);
    println!("PPV_REACHED heard after the desk's own looks, with no request of the bot: {before}");
    assert_eq!(
        before,
        Value::Null,
        "nobody asked through the bot's address"
    );
    // the bot's first request
    let read =
        json!({ "type": "openOrders", "user": "0x0000000000000000000000000000000000000000" });
    two.desk.ask(&doge, read).expect("the bot's read");
    assert!(heard(&mut two).is_u64(), "heard once it asked");
}

/// (a newcomer on a running desk, 23.12) PAUSE BOTS and the bots of the gateway. What a bot has resting that opens
/// is taken off and what only closes stays with its position: the chip said "resting orders pulled" while a bot's
/// limit order stayed in the book, to fill under "BOTS PAUSED". And the order the pause holds back is the desk's own
/// refusal, counted with the bot's other refusals: it was in no count.
#[test]
fn pause_takes_a_bots_resting_entries_off_keeps_what_closes_and_counts_what_it_holds_back() {
    let doge = bot(1, "ema-doge", &[]);
    let mut two = Two::new(&[&doge]);
    // a position of 2, a resting sell that only closes it, and a resting buy that opens more
    assert_eq!(two.send(&doge, false, true, "Ioc", false), "");
    assert_eq!(two.send(&doge, false, false, "Gtc", true), "");
    assert_eq!(two.send(&doge, false, true, "Gtc", false), "");
    let rests = |two: &Two| -> Vec<(bool, bool)> {
        let orders = two.desk.core.bot_exit_orders(doge.id, &[]);
        let mut all: Vec<(bool, bool)> = orders.iter().map(|o| (o.is_buy, o.reduce_only)).collect();
        all.sort();
        all
    };
    assert_eq!(rests(&two), [(false, true), (true, false)]);
    let start = now_ms();
    two.desk.core.ext_pause(true, start);
    for step in 0..=40 {
        pump(&mut two.desk.core, &mut two.desk.rx);
        two.desk.core.bot_tick(start + step * 50);
    }
    pump(&mut two.desk.core, &mut two.desk.rx);
    println!(
        "PPV_REACHED resting after PAUSE BOTS (buy, reduce-only): {:?}",
        rests(&two)
    );
    assert_eq!(
        rests(&two),
        [(false, true)],
        "the order that opens is off the book, the one that closes stays"
    );
    let held = two.desk.core.bot_v(doge.id, &two.desk.coin);
    assert_eq!(held, Decimal::from(2), "the position stays");
    // a new order is held back, and that is counted
    let said = two.send(&doge, false, true, "Gtc", false);
    assert!(said.starts_with("bots_paused"), "{said}");
    let refused = two.desk.core.bots.wall.refusals(doge.id);
    println!("PPV_REACHED counted of the pause: {refused:?}");
    assert_eq!(refused.get("pause"), Some(&1), "{refused:?}");
    // what only closes still goes
    assert_eq!(two.send(&doge, false, false, "Ioc", true), "");
    // RESUME BOTS: the bot opens again
    two.desk.core.ext_pause(false, now_ms());
    assert_eq!(two.send(&doge, false, true, "Gtc", false), "");
}

mod live {
    use super::super::core_bot_asks_tests::{grant, place, status};
    use super::super::mock_chaos_tests::{d, ready};
    use super::super::mock_exchange_tests::LiveDesk;
    use super::super::*;
    use crate::bots::{BotGrant, BotMode};
    use crate::mock_exchange::MockExchange;

    const ASSET: u32 = 1;

    fn bot(id: u32, name: &str) -> BotGrant {
        BotGrant {
            name: name.into(),
            ..grant(id, BotMode::Live)
        }
    }

    fn order(buy: bool, tif: &str, reduce: bool, n: usize) -> Value {
        let px = match (tif, buy) {
            ("Ioc", true) => "2100",
            ("Ioc", false) => "1900",
            (_, true) => "1900",
            (_, false) => "2100",
        };
        let cloid = format!("0x{:032x}", 0x7B08_0000usize + n);
        place(
            json!({ "a": ASSET, "b": buy, "p": px, "s": "0.01", "r": reduce, "c": cloid, "t": { "limit": { "tif": tif } } }),
        )
    }

    async fn act(desk: &LiveDesk, who: &BotGrant, action: Value) -> Value {
        let request = ApiRequest::BotAction {
            grant: who.clone(),
            action,
            cap_usd: 10_000.0,
            request: None,
        };
        let answer = desk.handle.request(request).await;
        answer.unwrap_or_else(|e| json!({ "core_error": e }))
    }

    fn said(answer: &Value) -> String {
        let error = status(answer)["error"].as_str();
        error
            .or(answer["core_error"].as_str())
            .unwrap_or("")
            .to_string()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn live_two_bots_with_no_list_keep_their_markets_over_a_restart() {
        let (doge, grid) = (bot(1, "ema-doge"), bot(2, "grid"));
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let dir = std::env::temp_dir().join(format!(
            "kerf-two-bots-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let start = |agent: Wallet| {
            let known = [doge.clone(), grid.clone()];
            let tweak = move |core: &mut Core| core.bots.watch.roster.lock().unwrap().extend(known);
            LiveDesk::start_tweaked(&mock, user, agent, dir.clone(), tweak)
        };
        let mut first = start(agent);
        ready(&mock, &first, &["ETH"]).await;

        // the two first orders are sent together: one bot has the market, the other is told whose it is
        let (a, b) = tokio::join!(
            act(&first, &doge, order(true, "Ioc", false, 1)),
            act(&first, &grid, order(true, "Ioc", false, 2)),
        );
        let (said_a, said_b) = (said(&a), said(&b));
        println!("PPV_REACHED live, two first orders at once: {said_a:?} and {said_b:?}; the account holds {}", mock.position("ETH"));
        let (on, off, refusal) = match (said_a.is_empty(), said_b.is_empty()) {
            (true, false) => (&doge, &grid, said_b),
            (false, true) => (&grid, &doge, said_a),
            _ => panic!("one of the two has the market: {said_a:?} and {said_b:?}"),
        };
        assert!(
            refusal.contains(&format!("ETH is {}'s right now", on.name)),
            "{refusal}"
        );
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        assert_eq!(
            mock.position("ETH"),
            d("0.01"),
            "one order of 0.01 filled, not two"
        );

        // KERF stops and starts again on the same folder: the market is still the bot's that holds it
        first.handle.shutdown().await;
        let again = start(Wallet::from_hex(&key).unwrap());
        ready(&mock, &again, &["ETH"]).await;
        let after = said(&act(&again, off, order(true, "Ioc", false, 3)).await);
        println!("PPV_REACHED live, after the restart: {after:?}");
        assert!(
            after.contains(&format!("ETH is {}'s right now", on.name)),
            "{after}"
        );
        // the holder closes; the market is free, and the other one takes it
        let closed = said(&act(&again, on, order(false, "Ioc", true, 4)).await);
        assert_eq!(closed, "", "the bot closes its own after the restart");
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        let freed = said(&act(&again, off, order(true, "Ioc", false, 5)).await);
        assert_eq!(freed, "", "a market nobody is on is free");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
