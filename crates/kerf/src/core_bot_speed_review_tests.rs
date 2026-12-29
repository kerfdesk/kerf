// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! How long the desk's one loop is busy with a hundred bots, each with ten orders in a second. A measurement to be read
//! beside the same one on another version, not a check: it depends on the machine.

use super::super::core_bot_asks_tests::grant;
use super::*;

#[test]
#[ignore = "a measurement: run it alone, beside the same one on another version"]
fn a_hundred_bots_with_ten_orders_a_second() {
    const BOTS: usize = 100;
    // (the walks that check the sums are not what is measured)
    crate::bot_wall::tests::WALK_TOO.set(false);
    let (mut core, mut rx, _ui) = offline_core(BOTS);
    core.bots.feed = broadcast::channel(16).0;
    let markets: Vec<(String, u32)> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.asset_id))
        .collect();
    let books = |core: &mut Core| {
        for (coin, _) in &markets {
            core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
        }
    };
    let bots: Vec<BotGrant> = (0..BOTS)
        .map(|n| {
            let mut bot = grant(n as u32 + 1, BotMode::Paper);
            bot.coins = vec![markets[n].0.clone()];
            bot.limits.max_total_usd = 1e9;
            bot
        })
        .collect();
    core.bots
        .watch
        .roster
        .lock()
        .unwrap()
        .extend(bots.iter().cloned());
    books(&mut core);
    pump(&mut core, &mut rx);
    let (mut sent, mut answered, mut waited) = (0u64, 0u64, 0u64);
    let mut order = |core: &mut Core, n: usize, px: &str| {
        sent += 1;
        let (reply, answer) = oneshot::channel();
        let action = json!({ "type": "order", "grouping": "na", "orders": [{ "a": markets[n].1, "b": true, "p": px, "s": "2",
            "r": false, "c": format!("0x{sent:032x}"), "t": { "limit": { "tif": "Alo" } } }] });
        core.bot_action(bots[n].clone(), action, 0.0, reply);
        (answer, format!("0x{sent:032x}"))
    };
    let t = now_ms();
    let (mut whole, mut ticks, mut most) = (Duration::ZERO, Duration::ZERO, Duration::ZERO);
    for second in 1..=5u64 {
        books(&mut core);
        pump(&mut core, &mut rx);
        let mut known = Vec::new();
        for _ in 0..10 {
            for (n, (coin, _)) in markets.iter().enumerate() {
                let from = std::time::Instant::now();
                let (mut answer, cloid) = order(&mut core, n, "9.9");
                pump(&mut core, &mut rx);
                let took = from.elapsed();
                (whole, most) = (whole + took, most.max(took));
                let told = match answer.try_recv() {
                    Ok(told) => told,
                    Err(_) => {
                        // (the desk dropped a book nobody watched: the order waits for it, and that is not measured)
                        waited += 1;
                        core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
                        core.bot_tick(now_ms());
                        pump(&mut core, &mut rx);
                        answer.try_recv().expect("answered with its book")
                    }
                };
                let told = told.unwrap().to_string();
                answered += u64::from(told.contains("resting"));
                known.push((n, cloid));
            }
            let from = std::time::Instant::now();
            core.bot_tick(t + second * 1_000 + 100);
            pump(&mut core, &mut rx);
            ticks += from.elapsed();
        }
        // half of them are taken off: 500 more rest after each second
        for (n, cloid) in known.into_iter().take(500) {
            let (reply, _answer) = oneshot::channel();
            let action = json!({ "type": "cancelByCloid", "cancels": [{ "asset": markets[n].1, "cloid": cloid }] });
            core.bot_action(bots[n].clone(), action, 0.0, reply);
            pump(&mut core, &mut rx);
        }
        println!(
            "second {second}: 1000 orders {:?}, longest {:?}, ten ticks {:?}, resting {}, waited for a book {waited}",
            whole,
            most,
            ticks,
            core.orders_view().len()
        );
        (whole, ticks, most) = Default::default();
    }
    assert_eq!(answered, sent, "every order rests");
}

/// The same hundred bots with what bots do besides placing: each holds a position with stops at rest, and moves its
/// orders and takes them off. Every kind of request by itself, while more and more rests.
#[test]
#[ignore = "a measurement: run it alone, beside the same one on another version"]
fn a_hundred_bots_with_stops_that_move_and_cancel_their_orders() {
    const BOTS: usize = 100;
    crate::bot_wall::tests::WALK_TOO.set(false);
    let (mut core, mut rx, _ui) = offline_core(BOTS);
    core.bots.feed = broadcast::channel(16).0;
    let markets: Vec<(String, u32)> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.asset_id))
        .collect();
    // (the prices of the desk's made-up markets)
    let mid = |n: usize| (10.0 + 7.3 * n as f64).round();
    // (about $30 each, whatever the price)
    let size = |n: usize, of: f64| format!("{}", (of * (3_000.0 / mid(n)).ceil()).round() / 100.0);
    let books = |core: &mut Core| {
        for (n, (coin, _)) in markets.iter().enumerate() {
            core.on_ws(WsEvent::Book(synthetic_book(coin, mid(n), 3)));
        }
    };
    let bots: Vec<BotGrant> = (0..BOTS)
        .map(|n| {
            let mut bot = grant(n as u32 + 1, BotMode::Paper);
            bot.coins = vec![markets[n].0.clone()];
            bot.limits.max_total_usd = 1e9;
            bot
        })
        .collect();
    let roster = core.bots.watch.roster.clone();
    roster.lock().unwrap().extend(bots.iter().cloned());
    books(&mut core);
    pump(&mut core, &mut rx);
    let act = |core: &mut Core,
               rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
               n: usize,
               action: Value,
               word: &str| {
        let from = std::time::Instant::now();
        let (reply, mut answer) = oneshot::channel();
        core.bot_action(bots[n].clone(), action, 0.0, reply);
        pump(core, rx);
        let took = from.elapsed();
        let told = answer.try_recv().unwrap_or_else(|_| {
            // (it waits for a book nobody watched: that is not measured)
            core.on_ws(WsEvent::Book(synthetic_book(&markets[n].0, mid(n), 3)));
            core.bot_tick(now_ms());
            pump(core, rx);
            answer.try_recv().expect("answered with its book")
        });
        let told = told.unwrap().to_string();
        assert!(told.contains(word), "{word}: {told}");
        took
    };
    let limit = |n: usize, off: f64, of: f64, tif: &str, c: u64| {
        json!({ "a": markets[n].1, "b": true, "p": format!("{}", mid(n) + off), "s": size(n, of), "r": false, "c": format!("0x{c:032x}"),
            "t": { "limit": { "tif": tif } } })
    };
    let place = |order: Value| json!({ "type": "order", "grouping": "na", "orders": [order] });
    let mut sent = 0u64;
    for (n, (_, asset)) in markets.iter().enumerate() {
        sent += 1;
        let entry = place(limit(n, 1.0, 3.0, "Ioc", sent));
        act(&mut core, &mut rx, n, entry, "filled");
        for off in [3.0, 4.0, 5.0] {
            let px = format!("{}", mid(n) - off);
            let stop = json!({ "a": asset, "b": false, "p": px, "s": size(n, 1.0), "r": true,
                "t": { "trigger": { "isMarket": true, "triggerPx": px, "tpsl": "sl" } } });
            act(&mut core, &mut rx, n, place(stop), "resting");
        }
    }
    // (a moment ahead, so that every tick is a new look)
    let t = now_ms() + 20_000;
    for second in 1..=5u64 {
        books(&mut core);
        let mut known = Vec::new();
        let (mut placed, mut moved, mut off) = <(Duration, Duration, Duration)>::default();
        let mut ticks = Duration::ZERO;
        for round in 0..10 {
            for n in 0..BOTS {
                sent += 1;
                let order = place(limit(n, -1.0, 1.0, "Alo", sent));
                placed += act(&mut core, &mut rx, n, order, "resting");
                known.push((n, sent));
            }
            let from = std::time::Instant::now();
            core.bot_tick(t + second * 1_000 + round * 100);
            pump(&mut core, &mut rx);
            ticks += from.elapsed();
        }
        for (n, c) in &mut known {
            sent += 1;
            let was = format!("0x{:032x}", *c);
            let order = limit(*n, -2.0, 1.0, "Alo", sent);
            let modify = json!({ "type": "modify", "oid": was, "order": order });
            moved += act(&mut core, &mut rx, *n, modify, "ok");
            *c = sent;
        }
        for (n, c) in known.into_iter().take(500) {
            let cloid = format!("0x{c:032x}");
            let action = json!({ "type": "cancelByCloid", "cancels": [{ "asset": markets[n].1, "cloid": cloid }] });
            off += act(&mut core, &mut rx, n, action, "success");
        }
        println!(
            "second {second} with stops: 1000 orders {placed:?}, 1000 modifies {moved:?}, 500 cancels {off:?}, ten ticks {ticks:?}, resting {}",
            core.orders_view().len()
        );
    }
}
