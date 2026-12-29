// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A third reading of the stops: orders that land late, seen by a re-sync and by the stop itself, and a press that waits
//! while the person changes his mind.

use super::mock_chaos_tests::{shown_position, stop_at as stop_pct, until};
use super::mock_exchange_tests::LiveDesk;
use super::regression_tests::position_view;
use super::*;
use crate::mock_exchange::MockExchange;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// What the desk sent since the last look; everything else is handled.
fn sent(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> Vec<ExecDone> {
    let mut out = Vec::new();
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(done) => out.push(done),
            other => core.handle(other),
        }
    }
    out
}

fn answer(core: &mut Core, mut done: ExecDone, result: ExecResult) {
    done.result = result;
    core.handle(CoreMsg::Exec(done));
}

fn listed(coin: &str, oid: u64, cloid: Cloid, trigger: &str, t_ms: u64) -> OrderView {
    OrderView {
        oid,
        coin: coin.to_string(),
        is_buy: false,
        px: "9".into(),
        sz: "3".into(),
        orig_sz: "3".into(),
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        reduce_only: true,
        t_ms,
        trigger_px: Some(trigger.into()),
        tpsl: Some("sl".into()),
        cloid: Some(cloid),
    }
}

/// The open orders as the exchange tells them `in_ms` from now.
fn read(core: &mut Core, orders: Vec<OrderView>, in_ms: u64) {
    let expected = core.engines_resting();
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "the connection is back",
        requested_ms: now_ms() + in_ms,
        expected,
        orders: Some(orders),
        fills: Some(Vec::new()),
    });
}

fn stop_at(core: &mut Core, id: u32, px: f64) {
    let cfg = BracketConfig {
        stop_px: Some(px),
        ..BracketConfig::default()
    };
    let bracket = core.brackets.get_mut(&id).unwrap();
    let commands = bracket.set_config(cfg, now_ms());
    core.run_cmds(Owner::Bracket(id), commands);
}

/// The newest order of the stop.
fn newest(core: &Core, id: u32) -> Cloid {
    let all = core.brackets[&id].claimed_cloids();
    *all.last().unwrap()
}

/// The exchange says twice that it has no such order.
fn denied(core: &mut Core, cloid: Cloid) {
    core.on_tick();
    for after_ms in [3_000, 6_000] {
        core.exchange_says(cloid, after_ms, json!({ "status": "unknownOid" }));
    }
}

/// A long of 3 with its stop at 9.8 is moved to 9.5: the answer is lost, the exchange denies the order, and it lands
/// after all, unheard (the connection was down). The first read of the open orders after that names both stops. The
/// stop takes the late one for its own and takes off the one before it; the re-sync must not take off the late one.
#[test]
fn a_late_stop_named_by_a_read_does_not_cost_both() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "3")];
    let cfg = BracketConfig {
        stop_px: Some(9.8),
        ..BracketConfig::default()
    };
    let spec = core.market_spec(&coin).unwrap();
    core.brackets.insert(41, Bracket::new(41, spec, true, cfg));
    core.next_engine_id = 42;
    core.route_fill(Fill {
        coin: coin.clone(),
        oid: 9,
        cloid: Some(make_cloid(41, 0, 1)),
        tid: 9_001,
        px: d("10"),
        sz: d("3"),
        is_buy: true,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    });
    let first = newest(&core, 41);
    let placed = sent(&mut core, &mut rx).pop().unwrap();
    answer(&mut core, placed, ExecResult::Resting { oid: 501 });
    assert!(core.brackets[&41].sl_armed());

    stop_at(&mut core, 41, 9.5);
    let late = newest(&core, 41);
    let placed = sent(&mut core, &mut rx).pop().unwrap();
    answer(&mut core, placed, ExecResult::transport("timed out"));
    denied(&mut core, late);
    for next in sent(&mut core, &mut rx) {
        assert_eq!(next.kind, "trigger", "{}", next.detail);
        answer(&mut core, next, ExecResult::transport("timed out"));
    }

    let at = core.started_ms;
    let both = vec![
        listed(&coin, 501, first, "9.8", at),
        listed(&coin, 502, late, "9.5", at + 1),
    ];
    read(&mut core, both, 10_000);
    core.on_tick();
    let off: Vec<String> = sent(&mut core, &mut rx)
        .into_iter()
        .filter(|done| done.kind.starts_with("cancel"))
        .map(|done| format!("{} by {}", done.detail, done.owner.label()))
        .collect();
    let gone = |oid: u64, cloid: Cloid| {
        let names = [format!("oid {oid} "), cloid.to_hex()];
        off.iter()
            .any(|o| names.iter().any(|name| o.contains(name.as_str())))
    };
    assert!(
        !(gone(501, first) && gone(502, late)),
        "both stops of the long are taken off: {off:?}"
    );
}

/// The last session ended in the middle of a move, and the node that answers first has only the older order of the two.
/// The next read names both: they are one stop, and one of them goes.
#[test]
fn the_other_order_of_a_move_named_by_the_second_read_is_no_second_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "3")];
    let dex = hip3::split_coin(&coin).0.to_string();
    core.dex_seq.insert(dex, 1);
    // the two orders of one stop, as a session makes them
    let spec = core.market_spec(&coin).unwrap();
    let cfg = |px: f64| BracketConfig {
        stop_px: Some(px),
        ..BracketConfig::default()
    };
    let mut theirs = Bracket::new(5, spec, true, cfg(9.8));
    let placing = theirs.on_task_fill(true, d("3"), d("10"), 0);
    let [ExecCmd::PlaceTrigger { req_id, cloid, .. }] = placing[..] else {
        panic!("{placing:?}")
    };
    theirs.on_exec_result(
        req_id,
        ExecResult::Resting { oid: 601 },
        Timing::default(),
        1,
    );
    let moving = theirs.set_config(cfg(9.5), 2);
    let [ExecCmd::PlaceTrigger { cloid: moved, .. }] = moving[..] else {
        panic!("{moving:?}")
    };
    let other = hl_engines::current_cloid_session() ^ 1;
    let tagged = |cloid: Cloid| {
        let (engine, leg, number) = parse_cloid(&cloid).unwrap();
        hl_engines::make_cloid_tagged(engine, leg, number, other)
    };
    // the mark is made of the first order as that session named it
    assert_ne!(cloid, moved);
    let hash = tagged(cloid).0.iter().fold(0x811C_9DC5_u32, |h, b| {
        (h ^ u32::from(*b)).wrapping_mul(0x0100_0193)
    });
    let second = hl_engines::make_cloid_tagged(
        5,
        bracket::LEG_SL,
        (u64::from(hash) << 32) | (parse_cloid(&moved).unwrap().2 & 0xFFFF_FFFF),
        other,
    );
    let t_ms = core.started_ms - 5_000;
    let old = listed(&coin, 601, tagged(cloid), "9.8", t_ms);
    let new = listed(&coin, 602, second, "9.5", t_ms + 1_000);
    assert_eq!(
        bracket::unfinished_moves(&[(tagged(cloid), t_ms), (second, t_ms + 1_000)]),
        [(second, vec![tagged(cloid)])]
    );
    read(&mut core, vec![old.clone()], 0);
    read(&mut core, vec![old, new], 10_000);
    core.on_tick();
    let off = sent(&mut core, &mut rx);
    let off = off.iter().filter(|o| o.kind.starts_with("cancel")).count();
    let stands: Vec<String> = core
        .brackets
        .values()
        .map(|b| format!("{:?}", b.config().stop_px))
        .collect();
    assert!(
        core.brackets.len() == 1 || off == 1,
        "one stop has become {} for good, at {stands:?}, {off} taken off",
        core.brackets.len()
    );
}

/// The two orders of a stop the last session was moving from 9.8 to 9.5 when it ended, the older one first.
fn unfinished_move(core: &Core, coin: &str) -> (OrderView, OrderView) {
    let other = hl_engines::current_cloid_session() ^ 1;
    let order = |number: u64| hl_engines::make_cloid_tagged(5, bracket::LEG_SL, number, other);
    let first = order(1);
    let mark = first.0.iter().fold(0x811C_9DC5_u32, |h, b| {
        (h ^ u32::from(*b)).wrapping_mul(0x0100_0193)
    });
    let second = order(u64::from(mark) << 32 | 2);
    let t_ms = core.started_ms - 5_000;
    let old = listed(coin, 601, first, "9.8", t_ms);
    (old, listed(coin, 602, second, "9.5", t_ms + 1_000))
}

/// The same, and the cancel of the last session got through between the two reads: the first names the older order alone,
/// the second the newer one alone. That one is the stop: it is not taken off, and no second one stands beside it.
#[test]
fn the_newer_order_of_a_move_named_alone_by_the_second_read_is_the_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "3")];
    core.dex_seq
        .insert(hip3::split_coin(&coin).0.to_string(), 1);
    let (old, new) = unfinished_move(&core, &coin);
    let second = new.cloid.unwrap();
    read(&mut core, vec![old.clone()], 0);
    assert_eq!(core.brackets.len(), 1);
    sent(&mut core, &mut rx);
    read(&mut core, vec![new.clone()], 10_000);
    core.on_tick();
    let off = taken_off(&mut core, &mut rx, &[old, new]);
    assert!(!off.contains(&602), "{off:?}");
    let stops: Vec<Option<f64>> = core.brackets.values().map(|b| b.config().stop_px).collect();
    assert_eq!(stops, [Some(9.5)]);
    assert!(newest(&core, *core.brackets.keys().next().unwrap()) == second);
}

/// A session was making the stop on 2 of a position of 3 larger when it ended: `newer` is the size of the order it had just
/// placed. The first read of the open orders names the order for 2 alone, the next one both. A fill makes the position 4,
/// before the first read or after it, and a state of the account may show it between the two (`shown`). Whether the stop is
/// for all of the position in the end, and its size.
fn made_larger(is_long: bool, fill_first: bool, shown: bool, newer: &str) -> (bool, Decimal) {
    let sign = if is_long { "" } else { "-" };
    let signed = |size: &str| format!("{sign}{size}");
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let dex = hip3::split_coin(&coin).0.to_string();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, &signed("3"))];
    core.dex_seq.insert(dex.clone(), 1);
    let (mut old, mut new) = unfinished_move(&core, &coin);
    for (order, size, short_px) in [(&mut old, "2", "10.2"), (&mut new, newer, "10.5")] {
        (order.sz, order.orig_sz) = (size.into(), size.into());
        order.is_buy = !is_long;
        if !is_long {
            order.trigger_px = Some(short_px.into());
        }
    }
    let added = |core: &mut Core| {
        core.incoming_start_position = Some(d(&signed("3")));
        core.route_fill(Fill {
            coin: coin.clone(),
            oid: 9,
            cloid: None,
            tid: 9,
            px: d("10"),
            sz: d("1"),
            is_buy: is_long,
            fee: Some(0.0),
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms: now_ms(),
        });
        core.incoming_start_position = None;
    };
    let of = |core: &Core| {
        assert_eq!(core.brackets.len(), 1);
        let stop = core.brackets.values().next().unwrap();
        (stop.follows_account(), stop.position())
    };
    if fill_first {
        added(&mut core);
    }
    read(&mut core, vec![old.clone()], 0);
    sent(&mut core, &mut rx);
    assert_eq!(of(&core), (false, d("2")));
    if !fill_first {
        added(&mut core);
    }
    if shown {
        assert!(core.position_by_fill(&coin).is_some());
        core.live_positions = vec![position_view(&coin, &signed("4"))];
        let at = now_ms() + 1;
        let stamps = HashMap::from([(dex.clone(), at)]);
        core.copy_note_state(&HashSet::from([dex]), &stamps, at);
        assert!(core.position_by_fill(&coin).is_none());
    }
    read(&mut core, vec![old, new], 10_000);
    of(&core)
}

/// The order for 3 was for all there was, so the stop covers what the fill added too. The one for 2.5 was for a part, and
/// the stop stays on that part.
#[test]
fn a_stop_that_was_being_made_larger_covers_what_a_fill_added() {
    for (fill_first, shown) in [(true, false), (false, false), (true, true), (false, true)] {
        for is_long in [true, false] {
            let case = format!("long {is_long}, fill first {fill_first}, shown {shown}");
            let all = made_larger(is_long, fill_first, shown, "3");
            assert_eq!(all, (true, d("4")), "{case}");
            let part = made_larger(is_long, fill_first, shown, "2.5");
            assert_eq!(part, (false, d("2.5")), "{case}");
        }
    }
}

/// A stop on 3 of a position, the exchange has its order: the id of the stop, and the client id of the order.
fn stop_that_rests(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    id: u32,
    is_long: bool,
    px: f64,
) -> Cloid {
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    let cfg = BracketConfig {
        stop_px: Some(px),
        ..BracketConfig::default()
    };
    core.brackets
        .insert(id, Bracket::new(id, spec, is_long, cfg));
    core.next_engine_id = core.next_engine_id.max(id + 1);
    filled(core, id, 1, is_long);
    let placed = sent(core, rx).pop().unwrap();
    let oid = 500 + u64::from(id);
    answer(core, placed, ExecResult::Resting { oid });
    assert!(core.brackets[&id].sl_armed());
    newest(core, id)
}

/// The task of the stop bought or sold 3 at 10.
fn filled(core: &mut Core, id: u32, order: u64, is_buy: bool) {
    core.route_fill(Fill {
        coin: core.universe.markets[0].coin.clone(),
        oid: 9,
        cloid: Some(make_cloid(id, 0, order)),
        tid: 9_000 + u64::from(id) * 10 + order,
        px: d("10"),
        sz: d("3"),
        is_buy,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    });
}

/// The stop is moved to `px`, the answer is lost, and the exchange denies the order: its client id.
fn moved_and_denied(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    id: u32,
    px: f64,
) -> Cloid {
    stop_at(core, id, px);
    let late = newest(core, id);
    let placed = sent(core, rx).pop().unwrap();
    answer(core, placed, ExecResult::transport("timed out"));
    // (the desk looks for orders to ask about ten times a second: the look for each stop comes a second after another's)
    core.order_fates_tick(now_ms() + 1_000 * u64::from(id - 40));
    denied(core, late);
    for next in sent(core, rx) {
        assert_eq!(next.kind, "trigger", "{}", next.detail);
        answer(core, next, ExecResult::transport("timed out"));
    }
    late
}

/// Which of these orders the desk takes off now.
fn taken_off(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    orders: &[OrderView],
) -> Vec<u64> {
    let cancels: Vec<String> = sent(core, rx)
        .into_iter()
        .filter(|done| done.kind.starts_with("cancel"))
        .map(|done| format!("{} ", done.detail))
        .collect();
    let named = |o: &&OrderView| {
        let hex = o.cloid.map(|cloid| cloid.to_hex());
        cancels.iter().any(|c| {
            c.contains(&format!("oid {} ", o.oid)) || hex.as_ref().is_some_and(|h| c.contains(h))
        })
    };
    orders.iter().filter(named).map(|o| o.oid).collect()
}

/// Two tasks on one market, each with a stop on its part of the long, both moved, both new orders denied and resting
/// after all, and beside them a stop the person placed on the exchange's site. The read that names them all costs each
/// task its old order and nothing else.
#[test]
fn late_stops_of_two_tasks_and_a_stop_of_the_site_are_told_apart() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "6")];
    let old = [
        stop_that_rests(&mut core, &mut rx, 41, true, 9.8),
        stop_that_rests(&mut core, &mut rx, 42, true, 9.7),
    ];
    let late = [
        moved_and_denied(&mut core, &mut rx, 41, 9.5),
        moved_and_denied(&mut core, &mut rx, 42, 9.4),
    ];
    let at = core.started_ms;
    let mut site = listed(&coin, 700, old[0], "9.6", at);
    (site.cloid, site.owner) = (None, owner_of_cloid(None));
    let all = vec![
        listed(&coin, 541, old[0], "9.8", at),
        listed(&coin, 542, old[1], "9.7", at),
        listed(&coin, 601, late[0], "9.5", at + 1),
        listed(&coin, 602, late[1], "9.4", at + 1),
        site,
    ];
    read(&mut core, all.clone(), 10_000);
    core.on_tick();
    assert_eq!(taken_off(&mut core, &mut rx, &all), [541, 542]);
}

/// The long is closed and turned into a short with a stop of its own, and an order of the long's stop that the exchange
/// had denied rests after all. It protects nothing and goes; the stop of the short stays.
#[test]
fn a_late_stop_of_the_side_before_a_reversal_goes_and_the_new_stop_stays() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "3")];
    stop_that_rests(&mut core, &mut rx, 41, true, 9.8);
    let late = moved_and_denied(&mut core, &mut rx, 41, 9.5);
    core.live_positions = vec![position_view(&coin, "-3")];
    filled(&mut core, 41, 2, false);
    for done in sent(&mut core, &mut rx) {
        let gone = done.kind.starts_with("cancel");
        let lost = ExecResult::transport("timed out");
        answer(
            &mut core,
            done,
            if gone { ExecResult::Canceled } else { lost },
        );
    }
    let short = stop_that_rests(&mut core, &mut rx, 42, false, 10.4);
    let at = core.started_ms;
    let mut above = listed(&coin, 542, short, "10.4", at);
    above.is_buy = true;
    let both = vec![listed(&coin, 601, late, "9.5", at + 1), above];
    read(&mut core, both.clone(), 10_000);
    core.on_tick();
    assert_eq!(taken_off(&mut core, &mut rx, &both), [601]);
}

/// A long of 0.05 ETH and a desk that knows it and has not read the open orders: they are answered with 503.
async fn orders_not_read() -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    mock.fail_info("frontendOpenOrders", None, 503, 100_000);
    let desk = LiveDesk::start(&mock, user, agent);
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    (mock, desk)
}

fn set_stop(pct: f64) -> ApiRequest {
    ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_pct(pct).unwrap(),
    }
}

fn triggers(mock: &MockExchange) -> Vec<Decimal> {
    let orders = mock.orders();
    orders.iter().filter_map(|o| o.trigger_px).collect()
}

/// Set stop waits for the open orders, and the person closes the position instead. The close does not wait behind it,
/// and no stop is left over from the press before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_goes_past_a_set_stop_that_waits() {
    let (mock, desk) = orders_not_read().await;
    let change_of_mind = async {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let close = ApiRequest::ClosePosition {
            coin: "ETH".into(),
            fraction: 1.0,
            maker: false,
        };
        let began = Instant::now();
        desk.handle.request(close).await.unwrap();
        until("the position closed", || mock.position("ETH").is_zero()).await;
        let took = began.elapsed();
        mock.heal_info();
        took
    };
    let (stop, took) = tokio::join!(desk.handle.request(set_stop(5.0)), change_of_mind);
    assert!(took < Duration::from_secs(3), "{took:?}");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(stop.is_err(), "{stop:?}");
    assert_eq!(triggers(&mock), []);
}

/// Two different stops asked for while the open orders are read: one is left, the last one asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_two_set_stops_that_wait_the_last_one_stands() {
    let (mock, desk) = orders_not_read().await;
    let later = async {
        tokio::time::sleep(Duration::from_millis(700)).await;
        desk.handle.request(set_stop(10.0)).await
    };
    let heal = async {
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        mock.heal_info();
    };
    let (first, second, ()) = tokio::join!(desk.handle.request(set_stop(5.0)), later, heal);
    second.unwrap_or_else(|e| panic!("{e}, the first: {first:?}"));
    tokio::time::sleep(Duration::from_secs(4)).await;
    let left = triggers(&mock);
    assert!(
        left.len() == 1 && left[0] < d("1850"),
        "the stops are at {left:?}"
    );
}
