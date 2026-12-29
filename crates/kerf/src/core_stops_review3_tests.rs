// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A fourth reading of the stops, on the desk: the reports told in the engine's `bracket_review3_tests.rs` as the desk
//! meets them (the numbers are the same), a fill that the account shows before the open orders of a start are read, and
//! Cover all pressed right after another stop was taken off. A test that is `ignore`d with "red:" shows what is open.

use super::mock_chaos_tests::{
    critical_alerts, d, desk_on, maker, ready, shown_position, start_maker, stop_at, until,
};
use super::mock_exchange_tests::LiveDesk;
use super::regression_tests::{account_update, position_view};
use super::*;
use crate::mock_exchange::MockExchange;
use hl_core::ws::{BasicOrder, OrderUpdate};
use hl_engines::position_protector::{ProtectConfig, ProtectMode};
use hl_engines::reverse::{LEG_CLOSE, LEG_OPEN};

type Inbox = mpsc::UnboundedReceiver<CoreMsg>;

/// `size` on the side of the position, as the exchange writes it.
fn signed(is_long: bool, size: &str) -> String {
    let sign = if is_long { "" } else { "-" };
    format!("{sign}{size}")
}

/// A Live desk with no exchange behind it, the first market at 10, and a position of `size` that the account has shown.
fn live(is_long: bool, size: &str) -> (Core, Inbox, String) {
    let (mut core, rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, &signed(is_long, size))];
    let dex = hip3::split_coin(&coin).0.to_string();
    core.dex_seq.insert(dex, 1);
    (core, rx, coin)
}

/// What the desk sent since the last look; everything else is handled.
fn sent(core: &mut Core, rx: &mut Inbox) -> Vec<ExecDone> {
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

fn at_px(px: f64) -> BracketConfig {
    BracketConfig {
        stop_px: Some(px),
        ..BracketConfig::default()
    }
}

/// A stop at `px` that rests: on the whole of the position, or on a part of it that a task bought or sold.
fn resting(core: &mut Core, rx: &mut Inbox, id: u32, px: f64, size: &str, whole: bool) -> Cloid {
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    let is_long = px < 10.0;
    let (bracket, commands) = if whole {
        Bracket::for_position(id, spec, is_long, at_px(px), d(size), 10.0, now_ms())
    } else {
        let mut bracket = Bracket::new(id, spec, is_long, at_px(px));
        let commands = bracket.on_task_fill(is_long, d(size), d("10"), now_ms());
        (bracket, commands)
    };
    core.brackets.insert(id, bracket);
    core.next_engine_id = core.next_engine_id.max(id + 1);
    core.run_cmds(Owner::Bracket(id), commands);
    let placed = sent(core, rx).pop().unwrap();
    let oid = 500 + u64::from(id);
    answer(core, placed, ExecResult::Resting { oid });
    assert!(core.brackets[&id].sl_armed());
    *core.brackets[&id].claimed_cloids().last().unwrap()
}

/// The exchange took the order off because the position closed (or it says so).
fn taken_off_by_exchange(core: &mut Core, coin: &str, cloid: Cloid, oid: u64) {
    let order = BasicOrder {
        coin: coin.to_string(),
        side: "A".into(),
        limit_px: d("8.8"),
        sz: d("3"),
        oid,
        timestamp: now_ms(),
        orig_sz: d("3"),
        cloid: Some(cloid.to_hex()),
        reduce_only: true,
    };
    core.on_ws(WsEvent::OrderUpdates(vec![OrderUpdate {
        order,
        status: "reduceOnlyCanceled".into(),
        status_timestamp: now_ms(),
    }]));
}

/// An answer to a read of the account asked for `asked_ms` from now, of a state the exchange made `state_ms` from now.
fn shown(core: &mut Core, coin: &str, size: &str, asked_ms: u64, state_ms: u64) -> u64 {
    let dex = hip3::split_coin(coin).0.to_string();
    let positions = match size {
        "0" => Vec::new(),
        size => vec![position_view(coin, size)],
    };
    let now = now_ms();
    let mut update = account_update(now + asked_ms, positions, &[&dex], true);
    update.state_ms = HashMap::from([(dex, now + state_ms)]);
    core.handle(CoreMsg::Account(update));
    now + state_ms
}

fn orders_in(done: &[ExecDone]) -> Vec<String> {
    let trigger = |o: &&ExecDone| o.kind == "trigger";
    done.iter()
        .filter(trigger)
        .map(|o| o.detail.clone())
        .collect()
}

/// A fill on the market of these desks, the position before it included as the exchange tells it.
fn filled(core: &mut Core, coin: &str, start: &str, sz: &str, is_buy: bool, tid: u64) {
    filled_by(core, coin, start, sz, is_buy, tid, None);
}

/// [`filled`] by the order `cloid`.
fn filled_by(
    core: &mut Core,
    coin: &str,
    start: &str,
    sz: &str,
    is_buy: bool,
    tid: u64,
    cloid: Option<Cloid>,
) {
    filled_at(core, coin, start, sz, is_buy, tid, cloid, now_ms());
}

/// [`filled_by`], stamped `time_ms` by the exchange.
#[allow(clippy::too_many_arguments)]
fn filled_at(
    core: &mut Core,
    coin: &str,
    start: &str,
    sz: &str,
    is_buy: bool,
    tid: u64,
    cloid: Option<Cloid>,
    time_ms: u64,
) {
    core.incoming_start_position = Some(d(start));
    core.route_fill(Fill {
        coin: coin.to_string(),
        oid: tid,
        cloid,
        tid,
        px: d("10"),
        sz: d(sz),
        is_buy,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms,
    });
    core.incoming_start_position = None;
}

fn cover(core: &mut Core, coin: &str, cfg: Option<BracketConfig>) -> Result<Value, String> {
    let coin = coin.to_string();
    core.on_api(ApiRequest::PositionStopCover { coin, cfg })
}

// ---- the reports, on the desk ----

/// Report 1. The exchange takes the stop off, and the account, read after that, shows the position open. How long it
/// stands without a stop: five seconds, the desk's wait for a read that would show it closed.
#[test]
fn r01_a_stop_taken_off_an_open_position_is_back_in_five_seconds() {
    let (mut core, mut rx, coin) = live(true, "3");
    let cloid = resting(&mut core, &mut rx, 41, 9.8, "3", true);
    // (the entry of the account as well, so that the read after the removal says nothing new)
    shown(&mut core, &coin, "3", 1, 1);
    taken_off_by_exchange(&mut core, &coin, cloid, 541);
    core.on_tick();
    assert_eq!(orders_in(&sent(&mut core, &mut rx)).len(), 0);
    shown(&mut core, &coin, "3", 2, 2);
    assert_eq!(core.brackets[&41].snapshot().status, "flat");
    let from = now_ms();
    let stop = core.brackets.get_mut(&41).unwrap();
    let back = (0..40_000)
        .step_by(100)
        .find(|after| !stop.on_tick(from + after).is_empty());
    println!("back after {back:?} ms");
    assert!(back.is_some_and(|ms| ms <= 6_000), "{back:?}");
}

/// Report 3. The task bought 3, 1.5 was closed and bought back by hand, and Cover all is pressed at once: the fills
/// reached the stop, so it covers all 3.
#[test]
fn r03_cover_all_after_a_part_was_bought_back_covers_all_on_live() {
    for is_long in [true, false] {
        let (mut core, mut rx, coin) = live(is_long, "3");
        let px = if is_long { 9.8 } else { 10.2 };
        resting(&mut core, &mut rx, 41, px, "3", false);
        filled(&mut core, &coin, &signed(is_long, "3"), "1.5", !is_long, 1);
        for step in 0..2 {
            let after = now_ms() + 1_200 * (step + 1);
            let commands = core.brackets.get_mut(&41).unwrap().on_tick(after);
            core.run_cmds(Owner::Bracket(41), commands);
            for (oid, done) in sent(&mut core, &mut rx).into_iter().enumerate() {
                let result = if done.kind == "trigger" {
                    let oid = 600 + oid as u64;
                    ExecResult::Resting { oid }
                } else {
                    ExecResult::Canceled
                };
                answer(&mut core, done, result);
            }
        }
        filled(&mut core, &coin, &signed(is_long, "1.5"), "1.5", is_long, 2);
        cover(&mut core, &coin, None).unwrap();
        let stop = core.brackets.get_mut(&41).unwrap();
        let commands = stop.on_tick(now_ms() + 5_000);
        core.run_cmds(Owner::Bracket(41), commands);
        let out = orders_in(&sent(&mut core, &mut rx));
        assert!(
            out.len() == 1 && out[0].contains(" 3 "),
            "long {is_long}: {out:?}"
        );
    }
}

/// Report 4. The position is read closed, the stop's cancel is on its way, and an answer to a later question comes with an
/// earlier state of the account, the long still in it.
#[test]
#[ignore = "red: a later answer with an earlier state places the stop of a closed position again"]
fn r04_a_later_answer_with_an_earlier_state_places_no_stop() {
    let (mut core, mut rx, coin) = live(true, "3");
    resting(&mut core, &mut rx, 41, 9.8, "3", true);
    shown(&mut core, &coin, "3", 1, 1);
    shown(&mut core, &coin, "0", 3_000, 3_000);
    let cancel = sent(&mut core, &mut rx);
    assert_eq!(orders_in(&cancel).len(), 0);
    shown(&mut core, &coin, "3", 4_000, 2_000);
    let out = orders_in(&sent(&mut core, &mut rx));
    assert_eq!(out.len(), 0, "sent for a position read closed: {out:?}");
}

/// Report 8. The exchange took one order of the stop off, the account is not read yet, and the cancel of the other order
/// is refused. The desk says once a second that the account is still waited for.
#[test]
fn r08_the_desk_keeps_the_wait_for_the_account_when_a_cancel_is_refused() {
    let (mut core, mut rx, coin) = live(true, "3");
    resting(&mut core, &mut rx, 41, 9.8, "3", true);
    let commands = core
        .brackets
        .get_mut(&41)
        .unwrap()
        .set_config(at_px(9.5), now_ms());
    core.run_cmds(Owner::Bracket(41), commands);
    let placed = sent(&mut core, &mut rx).pop().unwrap();
    answer(&mut core, placed, ExecResult::Resting { oid: 602 });
    let cancel = sent(&mut core, &mut rx).pop().unwrap();
    let new = core.brackets[&41].resting_cloids()[0];
    let began = now_ms();
    taken_off_by_exchange(&mut core, &coin, new, 602);
    answer(
        &mut core,
        cancel,
        ExecResult::rejected("too many requests, rate limited"),
    );
    // (what the second's housekeeping of the desk does, on a clock of the test's own)
    let mut placed = None;
    for after in (0..20_000).step_by(100) {
        let now = began + after;
        if after % 1_000 == 0 {
            core.removed_stops_tick(now);
        }
        let commands = core.brackets.get_mut(&41).unwrap().on_tick(now);
        if commands
            .iter()
            .any(|c| matches!(c, ExecCmd::PlaceTrigger { .. }))
        {
            placed.get_or_insert(after);
        }
    }
    assert_eq!(placed, None, "a stop goes out before the account is read");
}

/// Report 11. A session ended while it moved a stop from 9.8 to 9.5, and the first read of the open orders names both
/// orders. One stop is made of them, at the newer price, and the older order is taken off.
#[test]
fn r11_two_orders_of_one_stop_become_one_at_the_newer_price() {
    for newer_first in [false, true] {
        let (mut core, mut rx, coin) = live(true, "3");
        let other = hl_engines::current_cloid_session() ^ 1;
        let named = |number: u64| hl_engines::make_cloid_tagged(5, bracket::LEG_SL, number, other);
        let first = named(1);
        let mark = first.0.iter().fold(0x811C_9DC5_u32, |h, b| {
            (h ^ u32::from(*b)).wrapping_mul(0x0100_0193)
        });
        let second = named(u64::from(mark) << 32 | 2);
        let t_ms = core.started_ms - 5_000;
        let mut orders = vec![
            listed(&coin, 601, first, "9.8", "3", t_ms),
            listed(&coin, 602, second, "9.5", "3", t_ms + 1_000),
        ];
        if newer_first {
            orders.reverse();
        }
        read(&mut core, orders, 0);
        core.on_tick();
        let levels: Vec<Option<f64>> = core.brackets.values().map(|b| b.config().stop_px).collect();
        assert_eq!(levels, [Some(9.5)]);
        let out = sent(&mut core, &mut rx);
        assert_eq!(orders_in(&out).len(), 0);
        let off: Vec<&str> = out.iter().map(|o| o.detail.as_str()).collect();
        assert!(
            off.len() == 1 && (off[0].contains("601") || off[0].contains(&first.to_hex())),
            "{off:?}"
        );
    }
}

fn listed(coin: &str, oid: u64, cloid: Cloid, trigger: &str, sz: &str, t_ms: u64) -> OrderView {
    OrderView {
        oid,
        coin: coin.to_string(),
        is_buy: d(trigger) > d("10"),
        px: "9".into(),
        sz: sz.into(),
        orig_sz: sz.into(),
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

// ---- a fill before the open orders of a start are read ----

/// The last session left a stop of `size` on a position of 3. In the first seconds of this one a fill makes it 4, a read of
/// the account shows it if `told`, and then the open orders come. Whether the stop is for all, and its size.
fn started(is_long: bool, size: &str, told: bool, coin_at: usize) -> (bool, Decimal) {
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[coin_at].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    shown(&mut core, &coin, &signed(is_long, "3"), 0, 0);
    filled(&mut core, &coin, &signed(is_long, "3"), "1", is_long, 1);
    if told {
        shown(&mut core, &coin, &signed(is_long, "4"), 2, 2);
    }
    let other = hl_engines::current_cloid_session() ^ 1;
    let cloid = hl_engines::make_cloid_tagged(5, bracket::LEG_SL, 1, other);
    let px = if is_long { "9.8" } else { "10.2" };
    let order = listed(&coin, 601, cloid, px, size, core.started_ms - 5_000);
    read(&mut core, vec![order], 5);
    assert_eq!(core.brackets.len(), 1);
    let stop = core.brackets.values().next().unwrap();
    (stop.follows_account(), stop.position())
}

/// The stop of the last session was for all 3. The account is not read again before the open orders: covered.
#[test]
fn a_fill_heard_before_the_first_read_of_the_orders_is_covered() {
    for is_long in [true, false] {
        for coin_at in [0, 7] {
            assert_eq!(started(is_long, "3", false, coin_at), (true, d("4")));
            assert_eq!(started(is_long, "2", false, coin_at), (false, d("2")));
        }
    }
}

/// The same, and a read of the account shows the 4 first. The stop was for all of the position, and still is.
#[test]
#[ignore = "red: a stop that was for all 3 is taken for a stop on a part and stays at 3 of 4"]
fn a_fill_that_the_account_shows_before_the_first_read_of_the_orders_is_covered() {
    let mut seen = Vec::new();
    for is_long in [true, false] {
        for coin_at in [0, 7] {
            assert_eq!(started(is_long, "2", true, coin_at), (false, d("2")));
            seen.push(started(is_long, "3", true, coin_at));
        }
    }
    let all = (true, d("4"));
    assert_eq!(seen, [all; 4], "(for all of it, size) of a stop that was");
}

/// An account whose long of 0.05 ETH has a stop of an earlier session on all of it, and a desk that starts while the
/// open orders cannot be read. 0.03 is bought elsewhere, the account shows 0.08, and then the open orders are read.
async fn bought_during_a_start() -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let dir = std::env::temp_dir().join(format!(
        "kerf-stops-review3-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let desk = |agent: Wallet| LiveDesk::start_in(&mock, user, agent, dir.clone());
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    let mut first = desk(agent);
    ready(&mock, &first, &["ETH"]).await;
    let holds = |s: &Value, size: &str| shown_position(s, "ETH") == d(size);
    first.state_where("the long", |s| holds(s, "0.05")).await;
    ask(&first, set_stop(3.0)).await;
    stops_become(&mock, &["0.05"], 5).await;
    first.handle.shutdown().await;
    mock.fail_info("frontendOpenOrders", None, 503, 100_000);
    let second = desk(Wallet::from_hex(&key).unwrap());
    second.state_where("the long", |s| holds(s, "0.05")).await;
    mock.order_from_elsewhere("ETH", true, "2100", "0.03");
    second.state_where("the add", |s| holds(s, "0.08")).await;
    // the state of the account behind the fill as well
    tokio::time::sleep(Duration::from_secs(4)).await;
    mock.heal_info();
    let taken = |s: &Value| s["stops"].as_array().is_some_and(|b| b.len() == 1);
    second.state_where("the stop taken over", taken).await;
    (mock, second)
}

async fn ask(desk: &LiveDesk, request: ApiRequest) -> Value {
    let asked = format!("{request:?}");
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| panic!("{asked} refused: {e}"))
}

fn set_stop(pct: f64) -> ApiRequest {
    ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_at(pct).unwrap(),
    }
}

/// The sizes of the stops of ETH that rest on the exchange.
fn sizes(mock: &MockExchange) -> Vec<Decimal> {
    let orders = mock.orders();
    let stops = orders
        .iter()
        .filter(|o| o.coin == "ETH" && o.trigger_px.is_some());
    let mut all: Vec<Decimal> = stops.map(|o| o.sz).collect();
    all.sort();
    all
}

async fn stops_become(mock: &MockExchange, wanted: &[&str], secs: u64) {
    let wanted: Vec<Decimal> = wanted.iter().map(|s| d(s)).collect();
    let began = Instant::now();
    while sizes(mock) != wanted {
        assert!(
            began.elapsed() < Duration::from_secs(secs),
            "the position is {}, the stops are of {:?} and not of {wanted:?} after {secs} s",
            mock.position("ETH"),
            sizes(mock)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// That start on the mock exchange, as it goes: the stop that was for all of the position is for all of it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: 0.05 of 0.08 stays covered after the start"]
async fn a_stop_for_all_of_it_covers_what_is_bought_during_a_start() {
    let (mock, desk) = bought_during_a_start().await;
    println!("critical: {:?}", critical_alerts(&desk.state()));
    stops_become(&mock, &["0.08"], 10).await;
}

/// What the person has of it when it does not: the desk calls the stop a part's, which the row, the ticket and the screen
/// of a stopped desk show as "0.05 of 0.08" with Cover all, and Cover all makes it 0.08.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_left_on_a_part_by_a_start_is_told_and_cover_all_makes_it_whole() {
    let (mock, desk) = bought_during_a_start().await;
    let state = desk.state();
    assert_eq!(state["stops"][0]["position_stop"], json!(false), "{state}");
    let order = |s: &Value| {
        let orders = s["orders"].as_array().cloned().unwrap_or_default();
        orders
            .iter()
            .any(|o| o["tpsl"] == "sl" && o["sz"] == "0.05")
    };
    desk.state_where("its order on the page", order).await;
    let request = ApiRequest::PositionStopCover {
        coin: "ETH".into(),
        cfg: None,
    };
    ready(&mock, &desk, &["ETH"]).await;
    let done = ask(&desk, request).await;
    assert_eq!(done["covered"], json!(true));
    stops_become(&mock, &["0.08"], 5).await;
}

// ---- a stop that is being taken off ----

/// A paper desk with a long of 20 bought by hand and one of 5 a Smart Maker bought with a stop of its own; with `whole`
/// a stop on the position as well, set before that.
fn paper(whole: bool, own: BracketConfig) -> (Core, Inbox, String) {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let quote = |core: &mut Core| {
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    };
    quote(&mut core);
    core.send_ioc(Owner::Manual, &coin, true, d("20"), false)
        .unwrap();
    pump(&mut core, &mut rx);
    if whole {
        let request = ApiRequest::PositionStop {
            coin: coin.clone(),
            cfg: stop_at(3.0).unwrap(),
        };
        core.on_api(request).unwrap();
        settle(&mut core, &mut rx);
    }
    task_with_a_stop(&mut core, &mut rx, &coin, own, 1);
    assert_eq!(core.paper.position(&coin), d("25"));
    (core, rx, coin)
}

/// A Smart Maker buys $50 (5 at 10) with a stop of its own.
fn task_with_a_stop(core: &mut Core, rx: &mut Inbox, coin: &str, own: BracketConfig, tid: u64) {
    let mut params = maker(coin, true, 5.0);
    params.exchange_stop = Some(own);
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(core, rx);
    core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
        coin: coin.to_string(),
        side: "A".into(),
        px: d("9.9"),
        sz: d("100000"),
        time: now_ms(),
        tid,
        users: None,
    }]));
    pump(core, rx);
    settle(core, rx);
}

/// The answers are handled, and a second later the resizes that waited for it.
fn settle(core: &mut Core, rx: &mut Inbox) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(core, rx);
}

/// (price, size) of the stops that rest on the paper exchange, lowest first.
fn paper_stops(core: &Core, coin: &str) -> Vec<(Decimal, Decimal)> {
    let mut out: Vec<(Decimal, Decimal)> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| (t.trigger_px, t.sz))
        .collect();
    out.sort();
    out
}

/// The x of a stop's order (a line of the chart, a row of the orders). The exchange's answer is not handled yet.
fn take_off(core: &mut Core, coin: &str, trigger: Decimal) {
    let order = core
        .orders_view()
        .into_iter()
        .find(|o| o.trigger_px.as_deref().map(d) == Some(trigger))
        .unwrap();
    let coin = coin.to_string();
    let request = ApiRequest::CancelOrder {
        coin,
        oid: order.oid,
    };
    let done = core.on_api(request).unwrap();
    assert!(done.to_string().contains("disarmed"), "{done}");
}

/// A stop on the whole position and one of a task on its part. The first is taken off, and Cover all is pressed before the
/// answer to that cancel is in: the stop that stays covers all of it, or the press says that it did not.
#[test]
fn cover_all_does_not_count_a_stop_that_is_being_taken_off() {
    let (mut core, mut rx, coin) = paper(true, stop_at(5.0).unwrap());
    let before = paper_stops(&core, &coin);
    assert_eq!(before.len(), 2, "{before:?}");
    let of_all = before.iter().find(|s| s.1 == d("25")).unwrap().0;
    take_off(&mut core, &coin, of_all);
    let said = cover(&mut core, &coin, None);
    settle(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    let left = paper_stops(&core, &coin);
    let covered: Decimal = left.iter().map(|s| s.1).sum();
    assert!(
        covered == d("25") || said.is_err(),
        "25 is held, the stops are {left:?}, and Cover all said {said:?}"
    );
}

/// Two tasks with a stop each on their part of the long. The one of the first task is taken off, and Move stop (which
/// covers the whole position, as its form says) is pressed before the answer to that cancel is in.
#[test]
fn move_stop_does_not_go_to_a_stop_that_is_being_taken_off() {
    let (mut core, mut rx, coin) = paper(false, stop_at(5.0).unwrap());
    task_with_a_stop(&mut core, &mut rx, &coin, stop_at(3.0).unwrap(), 2);
    assert_eq!(core.paper.position(&coin), d("30"));
    let before = paper_stops(&core, &coin);
    assert_eq!(before.len(), 2, "{before:?}");
    take_off(&mut core, &coin, before[0].0);
    let said = cover(&mut core, &coin, Some(at_px(9.5)));
    settle(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    let left = paper_stops(&core, &coin);
    assert_eq!(
        left,
        [(d("9.5"), d("30"))],
        "30 is held, and Move stop said {said:?}"
    );
}

/// The only stop there is, on a part, is taken off, and Cover all is pressed before the answer to that cancel is in. It
/// says that there is no stop to widen, as it does a moment later, or it leaves one on all of the position.
#[test]
fn cover_all_right_after_the_only_stop_was_taken_off_does_not_call_it_covered() {
    for own in [at_px(9.5), stop_at(5.0).unwrap()] {
        let (mut core, mut rx, coin) = paper(false, own);
        let before = paper_stops(&core, &coin);
        take_off(&mut core, &coin, before[0].0);
        let said = cover(&mut core, &coin, None);
        settle(&mut core, &mut rx);
        settle(&mut core, &mut rx);
        let left = paper_stops(&core, &coin);
        let covered: Decimal = left.iter().map(|s| s.1).sum();
        assert!(
            covered == d("25") || said.is_err(),
            "25 is held, the stops are {left:?}, and Cover all said {said:?}"
        );
    }
}

/// The first of the three on Live with the exchange's own pace: a program takes the one stop off and sends Cover all right
/// after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cover_all_right_behind_a_removal_covers_all_on_live() {
    let (mock, desk, of_all) = stops_on_live(true).await;
    let taken = ApiRequest::CancelOrder {
        coin: "ETH".into(),
        oid: of_all,
    };
    // (the exchange answers the cancel in a quarter of a second, as it does from far away)
    mock.delay_answers(250);
    ask(&desk, taken).await;
    let covered = ApiRequest::PositionStopCover {
        coin: "ETH".into(),
        cfg: None,
    };
    let said = desk.handle.request(covered).await;
    mock.delay_answers(0);
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert!(
        said.is_err() || sizes(&mock) == [d("0.1")],
        "the position is {}, the stops 8 s later are of {:?}, and Cover all said {said:?}",
        mock.position("ETH"),
        sizes(&mock)
    );
}

/// A long of 0.1 on Live with a stop of a task 5 % away on its 0.05, and one 3 % away on all of it if `of_all`. The order
/// of the larger one.
async fn stops_on_live(of_all: bool) -> (MockExchange, LiveDesk, u64) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    mock.set_book(
        "ETH",
        &[("1999.9", "5"), ("1999", "5000")],
        &[("2000.1", "5")],
    );
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    if of_all {
        ask(&desk, set_stop(3.0)).await;
        stops_become(&mock, &["0.05"], 5).await;
    }
    let mut params = maker("ETH", true, 0.05);
    params.exchange_stop = stop_at(5.0);
    start_maker(&desk, params).await;
    until("the entry", || {
        mock.orders()
            .iter()
            .any(|o| o.trigger_px.is_none() && o.px == d("1999.9"))
    })
    .await;
    mock.taker("ETH", false, "1999.9", "6");
    let all = ["0.05", "0.1"];
    stops_become(&mock, if of_all { &all } else { &all[..1] }, 8).await;
    let orders = mock.orders();
    let stops = orders.iter().filter(|o| o.trigger_px.is_some());
    let order = stops.max_by_key(|o| o.sz).unwrap().oid;
    desk.state_where("the order on the page", |s| on_page(s, order))
        .await;
    (mock, desk, order)
}

fn on_page(state: &Value, oid: u64) -> bool {
    let orders = state["orders"].as_array().cloned().unwrap_or_default();
    orders.iter().any(|o| o["oid"] == oid)
}

/// An order of a stop on the exchange, and what it closes.
type Rests = Vec<(Cloid, Decimal)>;

/// An order the exchange does not take off, and how it refuses.
type Kept = Option<(Cloid, RejectKind)>;

/// The exchange takes every order of a stop and every cancel, but not a cancel of `kept`, which it refuses. How many
/// times it did.
fn exchange(core: &mut Core, rx: &mut Inbox, rests: &mut Rests, kept: Kept) -> usize {
    let mut refused = 0;
    for _ in 0..5 {
        for done in sent(core, rx) {
            let Owner::Bracket(id) = done.owner else {
                continue;
            };
            let on_exchange: Vec<Cloid> = rests.iter().map(|r| r.0).collect();
            let result = if done.kind == "trigger" {
                let sz = d(done.detail.split(' ').nth(2).unwrap());
                let cloid = *core.brackets[&id].claimed_cloids().last().unwrap();
                rests.push((cloid, sz));
                let oid = 700 + rests.len() as u64;
                ExecResult::Resting { oid }
            } else {
                // (a stop here has one order being taken off at a time)
                let resting = core.brackets[&id].resting_cloids();
                let mut claimed = core.brackets[&id].claimed_cloids();
                claimed.retain(|c| on_exchange.contains(c) && !resting.contains(c));
                assert_eq!(claimed.len(), 1, "{}", done.detail);
                if let Some((_, kind)) = kept.filter(|k| k.0 == claimed[0]) {
                    refused += 1;
                    let message = "Internal error".to_string();
                    ExecResult::Rejected { kind, message }
                } else {
                    rests.retain(|r| r.0 != claimed[0]);
                    ExecResult::Canceled
                }
            };
            answer(core, done, result);
        }
    }
    refused
}

fn tick_stop(core: &mut Core, id: u32, now: u64) {
    let commands = core.brackets.get_mut(&id).unwrap().on_tick(now);
    core.run_cmds(Owner::Bracket(id), commands);
}

/// The other side of it: the exchange refuses to take the stop off, and it rests on. Cover all goes by the stop the
/// person kept. Until the cancel gets through both rest, 50 on a long of 25 (they only reduce, so 25 is closed, not
/// more); it is sent again by itself, and then one stop for 25 is left.
#[test]
fn a_removal_the_exchange_refuses_does_not_count_and_goes_out_again() {
    use RejectKind::{Blocked, Other, RateLimited, Transport};
    let kinds = [Other, RateLimited, Transport, Blocked];
    for (alone, kind) in kinds.iter().flat_map(|k| [(false, *k), (true, *k)]) {
        let (mut core, mut rx, coin) = live(true, "25");
        let removed = resting(&mut core, &mut rx, 41, 9.8, "25", true);
        let mut rests = vec![(removed, d("25"))];
        if !alone {
            let own = resting(&mut core, &mut rx, 42, 9.5, "5", false);
            rests.push((own, d("5")));
        }
        let commands = core.brackets.get_mut(&41).unwrap().disarm(now_ms());
        core.run_cmds(Owner::Bracket(41), commands);
        let refusal = Some((removed, kind));
        let refused = exchange(&mut core, &mut rx, &mut rests, refusal);
        assert_eq!((refused, rests[0].0), (1, removed), "{kind:?}");
        let told = core.mcp_risk().unwrap()["positions"][0]["exchange_stop"].clone();
        let kept = if alone { Value::Null } else { json!("5") };
        assert_eq!(told["position"], kept, "what an agent is told: {told}");
        let said = cover(&mut core, &coin, None);
        if alone {
            // the one that rests is no stop of the position any more: a new one is set, not that one moved
            let why = said.unwrap_err();
            assert!(why.contains("no exchange stop to widen"), "{why}");
            let set = cover(&mut core, &coin, Some(at_px(9.5))).unwrap();
            assert_ne!(set["id"], json!(41), "{set}");
        } else {
            let said = said.unwrap();
            assert_eq!((&said["id"], &said["covered"]), (&json!(42), &json!(true)));
        }
        // a stop grows a second after it was asked to
        let from = now_ms();
        let mut ids: Vec<u32> = core.brackets.keys().copied().collect();
        ids.retain(|id| *id != 41);
        for id in ids {
            tick_stop(&mut core, id, from + 2_000);
        }
        exchange(&mut core, &mut rx, &mut rests, refusal);
        let sizes: Vec<Decimal> = rests.iter().map(|r| r.1).collect();
        assert_eq!(sizes, [d("25"), d("25")], "the refused one and the new one");
        // asked again every second and a half, for as long as it is refused
        for (step, kept) in [(1, refusal), (2, refusal), (3, None)] {
            let ids: Vec<u32> = core.brackets.keys().copied().collect();
            for id in ids {
                tick_stop(&mut core, id, from + step * 10_000);
            }
            let refused = exchange(&mut core, &mut rx, &mut rests, kept);
            let asked = usize::from(kept.is_some());
            assert_eq!(refused, asked, "round {step}, {kind:?}");
        }
        assert_eq!(rests.len(), 1, "{rests:?}");
        assert_eq!(rests[0].1, d("25"));
        let trigger = |b: &Bracket| b.armed_trigger(Tpsl::Sl);
        let armed: Vec<Decimal> = core.brackets.values().filter_map(trigger).collect();
        assert_eq!(armed, [d("9.5")]);
    }
}

/// BE while the exchange refuses to take a stop off: the stop that was kept goes to breakeven at its own size (a new one,
/// for all of the long, when there is no other), and the removed one goes.
#[test]
fn breakeven_behind_a_refused_removal_moves_only_the_stop_that_was_kept() {
    for alone in [false, true] {
        let (mut core, mut rx, coin) = live(true, "25");
        let removed = resting(&mut core, &mut rx, 41, 9.8, "25", true);
        let mut rests = vec![(removed, d("25"))];
        if !alone {
            let own = resting(&mut core, &mut rx, 42, 9.5, "5", false);
            rests.push((own, d("5")));
        }
        let commands = core.brackets.get_mut(&41).unwrap().disarm(now_ms());
        core.run_cmds(Owner::Bracket(41), commands);
        let refusal = Some((removed, RejectKind::RateLimited));
        let refused = exchange(&mut core, &mut rx, &mut rests, refusal);
        assert_eq!((refused, rests[0].0), (1, removed));
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 11.0, 3)));
        core.on_api(ApiRequest::BreakevenStop { coin }).unwrap();
        let from = now_ms();
        for (step, kept) in [(1, refusal), (2, None), (3, None)] {
            let ids: Vec<u32> = core.brackets.keys().copied().collect();
            for id in ids {
                tick_stop(&mut core, id, from + step * 10_000);
            }
            exchange(&mut core, &mut rx, &mut rests, kept);
            let size = d(if alone { "25" } else { "5" });
            let there = rests.iter().any(|r| r.0 != removed && r.1 == size);
            assert!(there, "round {step}, alone {alone}: {rests:?}");
        }
        assert_eq!(rests.len(), 1, "alone {alone}: {rests:?}");
        let trigger = |b: &Bracket| b.armed_trigger(Tpsl::Sl);
        let armed: Vec<Decimal> = core.brackets.values().filter_map(trigger).collect();
        let level = |px: &Decimal| *px > d("10.01") && *px < d("10.1");
        assert!(armed.len() == 1 && level(&armed[0]), "{armed:?}");
    }
}

/// Takes the stop `oid` off while the exchange answers with `fault` (the HTTP status, how many requests, whether it
/// carries them out all the same), and waits until the desk has its answer.
async fn removal_refused(
    mock: &MockExchange,
    desk: &LiveDesk,
    oid: u64,
    fault: (u16, usize, bool),
) {
    let before = mock.requests().len();
    mock.fail_exchange(fault.0, fault.1, fault.2);
    let coin = "ETH".into();
    ask(desk, ApiRequest::CancelOrder { coin, oid }).await;
    let refused = || {
        mock.requests()[before..]
            .iter()
            .any(|r| r.status == fault.0)
    };
    until("the refusal", refused).await;
    let first = mock.requests()[before].clone();
    assert!(first.kind().starts_with("cancel"), "{first:?}");
    tokio::time::sleep(Duration::from_millis(200)).await;
}

/// The least that the stops of ETH on the exchange close together, looked at every 20 ms for `secs`.
async fn least_covered(mock: &MockExchange, secs: u64) -> Decimal {
    let mut least = d("1000");
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(secs) {
        least = least.min(sizes(mock).into_iter().sum());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    least
}

/// The exchange does not take the cancel of a stop: the address sent too much (429), the way to it is broken (502), or it
/// did take it and the answer was lost. The request behind it fails as well. Cover all, and Move stop, go by the stop
/// that is kept; at every moment something closes at least what the kept one did, and one stop for all is left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removal_refused_by_a_limit_or_lost_leaves_one_stop_for_all_on_live() {
    async fn one(fault: (u16, usize, bool), cfg: Option<BracketConfig>) {
        let (mock, desk, of_all) = stops_on_live(true).await;
        removal_refused(&mock, &desk, of_all, fault).await;
        let coin = "ETH".into();
        ask(&desk, ApiRequest::PositionStopCover { coin, cfg }).await;
        let least = least_covered(&mock, 12).await;
        let orders = mock.orders();
        let there = orders.iter().any(|o| o.oid == of_all);
        assert!(least >= d("0.05"), "{fault:?}: {least} at one moment");
        assert_eq!((sizes(&mock), there), (vec![d("0.1")], false), "{fault:?}");
    }
    let moved = stop_at(6.0);
    tokio::join!(
        one((429, 2, false), None),
        one((502, 2, false), None),
        one((502, 1, true), None),
        one((429, 2, false), moved.clone()),
        one((502, 2, false), moved),
    );
}

/// The only stop, a task's on its part, with the same refusals: Move stop does not count on the order that is still there
/// and sets one for all. The removed one goes as asked, so none may rest until the new one is taken: up to a second of
/// that is between two answers, and a longer wait is said (the limit), the new stop shown as refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_only_stop_whose_removal_is_refused_gives_way_to_the_new_one_on_live() {
    async fn one(fault: (u16, usize, bool)) {
        let (mock, desk, order) = stops_on_live(false).await;
        removal_refused(&mock, &desk, order, fault).await;
        let state = desk.state();
        let rests = mock.orders().iter().any(|o| o.oid == order);
        assert!(
            !rests || on_page(&state, order),
            "{fault:?}: it rests and the page does not show it"
        );
        let coin = "ETH".into();
        let cfg = stop_at(5.0);
        ask(&desk, ApiRequest::PositionStopCover { coin, cfg }).await;
        let mut bare_ms = 0;
        let began = Instant::now();
        while began.elapsed() < Duration::from_secs(32) {
            let looked = Instant::now();
            tokio::time::sleep(Duration::from_millis(20)).await;
            if !sizes(&mock).is_empty() {
                continue;
            }
            bare_ms += looked.elapsed().as_millis();
            let state = desk.state();
            let said = critical_alerts(&state);
            let stops = state["stops"].as_array().cloned().unwrap_or_default();
            let armed = stops.iter().any(|s| s["status"] == "armed");
            assert!(
                bare_ms < 1_000 || (!armed && said.iter().any(|a| a.contains("429"))),
                "{fault:?}: no stop for {bare_ms} ms, the desk shows {stops:?} and says {said:?}"
            );
        }
        let there = mock.orders().iter().any(|o| o.oid == order);
        assert_eq!((sizes(&mock), there), (vec![d("0.1")], false), "{fault:?}");
    }
    tokio::join!(
        one((429, 2, false)),
        one((429, 5, false)),
        one((502, 2, false)),
        one((502, 6, false)),
        one((502, 1, true)),
    );
}

/// Reverse with the stop kept while the exchange does not take the removed one off: the short has the distance of the
/// stop the person kept, on all of it, and nothing of the long is left. Behind a rate limit it may stop short, never bare.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reverse_behind_a_refused_removal_leaves_only_the_new_stop_on_live() {
    async fn one(fault: (u16, usize, bool)) {
        let (mock, desk, of_all) = stops_on_live(true).await;
        removal_refused(&mock, &desk, of_all, fault).await;
        let request = ApiRequest::Reverse(ReverseParams {
            coin: "ETH".into(),
            slippage_bps: Some(100.0),
            keep_stop: true,
        });
        let started = ask(&desk, request).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        let orders = mock.orders();
        assert_eq!(started["stop_carried"], json!(true));
        let said = critical_alerts(&desk.state());
        let position = mock.position("ETH");
        // behind a rate limit the desk sends less for a moment, and how far the reverse gets hangs on the machine: it does
        // not begin, or it closes and does not open. Both are said. With no limit in the way it always goes through.
        if fault.0 == 429 && position.is_zero() {
            let word = said.iter().any(|a| a.contains("flat now"));
            assert!(word && orders.is_empty(), "{said:?} {orders:?}");
            return;
        }
        let [stop] = orders.as_slice() else {
            panic!("{fault:?}: {position} {orders:?} {said:?}");
        };
        let level = stop.trigger_px.unwrap();
        let there = (position, stop.is_buy, stop.sz);
        if fault.0 == 429 && position == d("0.1") {
            // nothing was closed: the long has the stop that was kept
            assert_eq!(there, (d("0.1"), false, d("0.05")), "{fault:?}");
            let word = said.iter().any(|a| a.contains("the position is as it was"));
            assert!(word && level == d("1899.9"), "{said:?} {stop:?}");
        } else {
            // (5 % above a price near 2000; the removed one was 3 % away)
            let near = level > d("2080") && level < d("2120");
            assert_eq!(there, (d("-0.1"), true, d("0.1")), "{fault:?}");
            assert!(near, "{stop:?}");
        }
    }
    tokio::join!(
        one((429, 1, false)),
        one((502, 1, false)),
        one((502, 1, true))
    );
}

/// The answers to both orders of a Reverse are in before the fills, as on a busy feed: the stop of the new side is set by
/// then, and the fills of the close, told after that, do not take it off. A trade that closes the new side does.
#[test]
fn the_new_stop_of_a_reverse_outlives_the_late_fills_of_its_close() {
    for was_long in [true, false] {
        let (mut core, mut rx, coin) = live(was_long, "10");
        let old_px = if was_long { 9.8 } else { 10.2 };
        resting(&mut core, &mut rx, 41, old_px, "10", true);
        let started = core
            .on_api(ApiRequest::Reverse(ReverseParams {
                coin: coin.clone(),
                slippage_bps: Some(100.0),
                keep_stop: true,
            }))
            .unwrap();
        let id = started["id"].as_u64().unwrap() as u32;
        for _ in 0..2 {
            let mut orders = sent(&mut core, &mut rx);
            assert_eq!(orders.len(), 1);
            let all = ExecResult::Filled {
                oid: 0,
                avg_px: d("10"),
                total_sz: d("10"),
            };
            answer(&mut core, orders.pop().unwrap(), all);
        }
        for (oid, order) in (600..).zip(sent(&mut core, &mut rx)) {
            answer(&mut core, order, ExecResult::Resting { oid });
        }
        let stops = |core: &Core| -> Vec<(bool, Decimal)> {
            // (a stop that let its position go waits for its cancel with nothing left to protect)
            let all = core.brackets.values().filter(|b| b.is_active());
            let guarding = all.filter(|b| !b.position().is_zero());
            guarding.map(|b| (b.is_long(), b.position())).collect()
        };
        assert!(stops(&core).contains(&(!was_long, d("10"))));
        // the close filled in two pieces, and nothing of it was told until now
        let told = [
            (LEG_CLOSE, signed(was_long, "10"), "6", 1),
            (LEG_CLOSE, signed(was_long, "4"), "4", 2),
            (LEG_OPEN, "0".into(), "10", 3),
        ];
        for (leg, start, size, tid) in told {
            let cloid = Some(hl_engines::make_cloid(id, leg, 1));
            filled_by(&mut core, &coin, &start, size, !was_long, tid, cloid);
            assert!(
                stops(&core).contains(&(!was_long, d("10"))),
                "reverse {id}: the fill {tid} took the stop off"
            );
        }
        assert_eq!(stops(&core), [(!was_long, d("10"))], "the old stop is gone");
        filled(
            &mut core,
            &coin,
            &signed(!was_long, "10"),
            "10",
            was_long,
            4,
        );
        assert_eq!(stops(&core), [], "nothing is left to protect");
    }
}

/// Reverse with the stop kept, both orders answered in full for `size` and none of their fills told: its number.
fn reversed(core: &mut Core, rx: &mut Inbox, coin: &str, size: &str) -> u32 {
    let request = ReverseParams {
        coin: coin.to_string(),
        slippage_bps: Some(100.0),
        keep_stop: true,
    };
    let started = core.on_api(ApiRequest::Reverse(request)).unwrap();
    assert_eq!(started["stop_carried"], true, "{started}");
    let mut oid = 600;
    for _ in 0..4 {
        for order in sent(core, rx) {
            oid += 1;
            let result = match order.kind {
                "ioc" => ExecResult::Filled {
                    oid: 0,
                    avg_px: d("10"),
                    total_sz: d(size),
                },
                "trigger" => ExecResult::Resting { oid },
                _ => ExecResult::Canceled,
            };
            answer(core, order, result);
        }
    }
    started["id"].as_u64().unwrap() as u32
}

/// Other fills are late with those of a Reverse: a trade by hand between them, the old stop that fired for a part as it
/// was pressed, the fills of the Reverse before. None of them takes the stop of the new side off.
#[test]
fn other_fills_told_late_do_not_take_the_new_stop_of_a_reverse_off() {
    let guarding = |core: &Core| -> Vec<(bool, Decimal)> {
        let all = core.brackets.values().filter(|b| b.is_active());
        let guarding = all.filter(|b| !b.position().is_zero());
        guarding.map(|b| (b.is_long(), b.position())).collect()
    };
    let leg = |id, leg| Some(hl_engines::make_cloid(id, leg, 1));
    for was_long in [true, false] {
        let old_px = if was_long { 9.8 } else { 10.2 };
        // (who traded, the position before, the size, a buy)
        type Late = (Option<Cloid>, String, &'static str, bool);
        let tell = |core: &mut Core, coin: &str, late: Vec<Late>, at: u64| {
            for (tid, (cloid, start, size, is_buy)) in (at..).zip(late) {
                filled_at(core, coin, &start, size, is_buy, tid, cloid, at);
            }
        };

        let (mut core, mut rx, coin) = live(was_long, "10");
        resting(&mut core, &mut rx, 41, old_px, "10", true);
        let id = reversed(&mut core, &mut rx, &coin, "10");
        let late = vec![
            (leg(id, LEG_CLOSE), signed(was_long, "10"), "10", !was_long),
            (None, "0".into(), "1", was_long),
            (leg(id, LEG_OPEN), signed(was_long, "1"), "10", !was_long),
        ];
        tell(&mut core, &coin, late, now_ms());
        assert_eq!(guarding(&core), [(!was_long, d("9"))], "a trade by hand");

        let (mut core, mut rx, coin) = live(was_long, "10");
        let fired = resting(&mut core, &mut rx, 41, old_px, "10", true);
        let id = reversed(&mut core, &mut rx, &coin, "6");
        let late = vec![
            (Some(fired), signed(was_long, "10"), "4", !was_long),
            (leg(id, LEG_CLOSE), signed(was_long, "6"), "6", !was_long),
            (leg(id, LEG_OPEN), "0".into(), "6", !was_long),
        ];
        tell(&mut core, &coin, late, now_ms());
        assert_eq!(guarding(&core), [(!was_long, d("6"))], "the old stop fired");

        let (mut core, mut rx, coin) = live(was_long, "10");
        resting(&mut core, &mut rx, 41, old_px, "10", true);
        let first = reversed(&mut core, &mut rx, &coin, "10");
        let read = shown(&mut core, &coin, &signed(!was_long, "10"), 1, 500);
        let second = reversed(&mut core, &mut rx, &coin, "10");
        let late = vec![
            (
                leg(first, LEG_CLOSE),
                signed(was_long, "10"),
                "10",
                !was_long,
            ),
            (leg(first, LEG_OPEN), "0".into(), "10", !was_long),
        ];
        tell(&mut core, &coin, late, read - 250);
        let late = vec![
            (
                leg(second, LEG_CLOSE),
                signed(!was_long, "10"),
                "10",
                was_long,
            ),
            (leg(second, LEG_OPEN), "0".into(), "10", was_long),
        ];
        tell(&mut core, &coin, late, read + 50);
        assert_eq!(guarding(&core), [(was_long, d("10"))], "two reverses");
    }
}

/// The position is turned over by hand, in two pieces, and the account is read before their fills are told. A stop set on
/// the new side then outlives them, and still follows what is traded after it.
#[test]
fn a_stop_set_on_a_read_outlives_the_fills_from_before_that_read() {
    for was_long in [true, false] {
        for by_protector in [false, true] {
            let (mut core, mut rx, coin) = live(was_long, "10");
            let read = shown(&mut core, &coin, &signed(!was_long, "10"), 1, 0);
            let px = if was_long { 10.3 } else { 9.7 };
            if by_protector {
                core.tighten_stops(&coin, !was_long, px, "test", now_ms())
                    .unwrap();
            } else {
                let cfg = at_px(px);
                let coin = coin.clone();
                core.on_api(ApiRequest::PositionStop { coin, cfg }).unwrap();
            }
            for order in sent(&mut core, &mut rx) {
                answer(&mut core, order, ExecResult::Resting { oid: 700 });
            }
            let held = |core: &Core| -> Vec<Decimal> {
                let all = core.brackets.values().filter(|b| b.is_active());
                let guarding = all.filter(|b| !b.position().is_zero());
                guarding.map(|b| b.position()).collect()
            };
            let tell = |core: &mut Core, start: &str, size: &str, is_buy: bool, tid, at| {
                filled_at(core, &coin, start, size, is_buy, tid, None, at);
            };
            assert_eq!(held(&core), [d("10")]);
            let from = signed(was_long, "10");
            tell(&mut core, &from, "6", !was_long, 1, read - 60);
            assert_eq!(held(&core), [d("10")], "the first piece took it off");
            let from = signed(was_long, "4");
            tell(&mut core, &from, "14", !was_long, 2, read - 50);
            assert_eq!(held(&core), [d("10")]);
            let from = signed(!was_long, "10");
            tell(&mut core, &from, "4", was_long, 3, read + 50);
            assert_eq!(held(&core), [d("6")], "a part closed after the read");
            let from = signed(!was_long, "6");
            tell(&mut core, &from, "6", was_long, 4, read + 60);
            assert_eq!(held(&core), [], "nothing is left to protect");
        }
    }
}

/// The stop of a strategy is moved, and before the exchange has answered the person takes it off: they want the position
/// without it. The new order is refused because the price is past it by then. The position stays.
#[test]
#[ignore = "red: the desk closes the position by itself for a stop that the person took off"]
fn a_stop_taken_off_while_it_moves_does_not_close_the_position_when_it_is_refused() {
    let (mut core, mut rx, coin) = live(true, "25");
    let cloid = resting(&mut core, &mut rx, 41, 9.5, "25", true);
    // (a strategy's: it closes what it protects when the exchange refuses it past the price)
    core.brackets.get_mut(&41).unwrap().set_unattended();
    cover(&mut core, &coin, Some(at_px(9.9))).unwrap();
    let mut moving = sent(&mut core, &mut rx);
    assert_eq!(orders_in(&moving).len(), 1, "one order on its way");
    let order = listed(&coin, 541, cloid, "9.5", "25", now_ms());
    core.live_orders.insert(541, order);
    let request = ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: 541,
    };
    let done = core.on_api(request).unwrap();
    assert!(done.to_string().contains("disarmed"), "{done}");
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 9.8, 3)));
    let placed = moving.pop().unwrap();
    let refused = ExecResult::Rejected {
        kind: RejectKind::Other,
        message: "Invalid TP/SL price.".into(),
    };
    answer(&mut core, placed, refused);
    let after = sent(&mut core, &mut rx);
    let closes: Vec<String> = after
        .iter()
        .filter(|o| o.owner == Owner::Manual)
        .map(|o| format!("{} {}", o.kind, o.detail))
        .collect();
    assert_eq!(closes, Vec::<String>::new(), "sent for the stop taken off");
}

/// The take-profits that rest on the paper exchange.
fn paper_targets(core: &Core, coin: &str) -> Vec<(Decimal, Decimal)> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Tp)
        .map(|t| (t.trigger_px, t.sz))
        .collect()
}

/// BE right after a stop with a take-profit was taken off, alone or beside another stop: the take-profit went with its
/// stop and does not come back on the breakeven one.
#[test]
fn breakeven_does_not_bring_back_the_take_profit_of_a_stop_that_is_being_taken_off() {
    for beside_another in [false, true] {
        let own = BracketConfig {
            tp_pct: Some(30.0),
            ..stop_at(5.0).unwrap()
        };
        let (mut core, mut rx, coin) = paper(beside_another, own);
        assert_eq!(paper_targets(&core, &coin).len(), 1);
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 11.0, 3)));
        settle(&mut core, &mut rx);
        let lowest = paper_stops(&core, &coin)[0].0;
        take_off(&mut core, &coin, lowest);
        core.on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
            .unwrap();
        settle(&mut core, &mut rx);
        settle(&mut core, &mut rx);
        let left = paper_stops(&core, &coin);
        assert!(left.len() == 1 && left[0].1 == d("25"), "{left:?}");
        let targets = paper_targets(&core, &coin);
        assert_eq!(targets, [], "beside another stop: {beside_another}");
    }
}

/// What an agent is told of the stops (`get_portfolio_risk`) right after one was taken off: the one that stays, and none when
/// there is no other.
#[test]
fn an_agent_is_not_shown_a_stop_that_is_being_taken_off() {
    let (mut core, _rx, coin) = paper(true, stop_at(5.0).unwrap());
    let before = paper_stops(&core, &coin);
    let shown = |core: &mut Core| core.mcp_risk().unwrap()["positions"][0]["exchange_stop"].clone();
    assert_eq!(shown(&mut core)["position"], json!("25"));
    let (of_task, of_all) = (before[0], before[1]);
    assert_eq!((of_task.1, of_all.1), (d("5"), d("25")));
    take_off(&mut core, &coin, of_all.0);
    let stop = shown(&mut core);
    assert_eq!(
        (&stop["position"], &stop["status"]),
        (&json!("5"), &json!("armed")),
        "{stop}"
    );
    take_off(&mut core, &coin, of_task.0);
    assert_eq!(shown(&mut core), Value::Null);
}

/// Reverse with the stop kept, right after a stop was taken off: the new side gets the distance of the one that stays,
/// and no stop when there is no other.
#[test]
fn a_reverse_does_not_carry_a_stop_that_is_being_taken_off() {
    for beside_another in [true, false] {
        let (mut core, mut rx, coin) = paper(beside_another, stop_at(5.0).unwrap());
        let highest = paper_stops(&core, &coin).last().unwrap().0;
        take_off(&mut core, &coin, highest);
        let request = ApiRequest::Reverse(ReverseParams {
            coin: coin.clone(),
            slippage_bps: Some(100.0),
            keep_stop: true,
        });
        let started = core.on_api(request).unwrap();
        for _ in 0..4 {
            pump(&mut core, &mut rx);
            core.on_tick();
        }
        settle(&mut core, &mut rx);
        assert_eq!(core.paper.position(&coin), d("-25"));
        let entry = core.entry_of(&coin).unwrap();
        let away: Vec<f64> = paper_stops(&core, &coin)
            .iter()
            .map(|s| (to_f64(s.0) / entry - 1.0) * 100.0)
            .collect();
        assert_eq!(
            started["stop_carried"],
            json!(beside_another),
            "the short has a stop at {away:?} %"
        );
        let right = match away.as_slice() {
            [pct] => beside_another && (pct - 5.0).abs() < 0.2,
            none => !beside_another && none.is_empty(),
        };
        assert!(
            right,
            "5 % kept: {beside_another}, the short has {away:?} %"
        );
    }
}

/// A trailing stop 1 % behind the price.
fn trail() -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 0.0,
            trail_pct: 0.0,
            min_step_bps: 20.0,
            trail_bps: Some(100.0),
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    }
}

/// The protector of a long moves its stop, and the exchange has just taken that stop off because the long was closed. The
/// account is not read yet. No stop goes out until it is.
#[test]
#[ignore = "red: the protector places the stop before the account is read"]
fn a_protector_places_no_stop_while_the_account_is_waited_for() {
    let (mut core, mut rx, coin) = live(true, "3");
    let cloid = resting(&mut core, &mut rx, 41, 9.0, "3", true);
    taken_off_by_exchange(&mut core, &coin, cloid, 541);
    core.protect(&coin, Some(trail()), now_ms()).unwrap();
    core.protect_on_mark(&coin, 10.0, now_ms());
    let out = orders_in(&sent(&mut core, &mut rx));
    assert_eq!(out.len(), 0, "sent before the account is read: {out:?}");
}

/// Two tasks with a stop each on 1 of a long of 3, and a protector that pulls the stops up. Together they close no more
/// than the 3.
#[test]
#[ignore = "red: stops for 4 rest on a long of 3"]
fn a_protector_that_grows_one_stop_leaves_no_more_than_the_position() {
    let (mut core, mut rx, coin) = live(true, "3");
    resting(&mut core, &mut rx, 41, 9.0, "1", false);
    resting(&mut core, &mut rx, 42, 9.1, "1", false);
    core.protect(&coin, Some(trail()), now_ms()).unwrap();
    core.protect_on_mark(&coin, 10.0, now_ms());
    let stops: Vec<(u32, Decimal)> = core
        .stops_of(&coin, true)
        .into_iter()
        .map(|id| (id, core.brackets[&id].position()))
        .collect();
    let all: Decimal = stops.iter().map(|s| s.1).sum();
    assert!(all <= d("3"), "3 is held, the stops are for {stops:?}");
}

/// Set stop was sent before FLATTEN ALL and is handled after it: it does not go out for a position that is being closed.
#[test]
#[ignore = "red: the stop goes out while the position is being closed"]
fn a_set_stop_from_before_flatten_all_is_not_sent_after_it() {
    let (mut core, mut rx, coin) = live(true, "3");
    let epoch = core.panic.epoch();
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    sent(&mut core, &mut rx);
    let request = ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: at_px(9.5),
    };
    let done = core
        .panic_stamp(epoch, request)
        .and_then(|(request, _)| core.on_api(request));
    let out = orders_in(&sent(&mut core, &mut rx));
    assert_eq!(out.len(), 0, "it said {done:?} and sent {out:?}");
}

// ---- refused, and in parts ----

/// Report 2 on the mock exchange. The larger stop is refused once, for a reason that passes, and nothing else changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: 0.05 of 0.08 stays covered, and the row of the position shows an armed stop on all of it"]
async fn r02_a_larger_stop_refused_once_goes_out_again_on_live() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    ask(&desk, set_stop(3.0)).await;
    stops_become(&mock, &["0.05"], 5).await;
    mock.refuse("ETH", None, "Invalid TP/SL price. asset=1", 1);
    let before = mock.requests().len();
    mock.order_from_elsewhere("ETH", true, "2100", "0.03");
    until("the larger one sent", || mock.requests().len() > before).await;
    tokio::time::sleep(Duration::from_secs(20)).await;
    let state = desk.state();
    let stop = &state["stops"][0];
    assert_eq!(
        sizes(&mock),
        [d("0.08")],
        "20 s after one refusal the position is {}, the page has the stop as {} (position stop: {}), critical: {:?}",
        mock.position("ETH"),
        stop["status"],
        stop["position_stop"],
        critical_alerts(&state)
    );
}

/// Report 5 on the mock exchange. A stop on 0.05 fires into a thin book and is filled at two prices at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: a second stop goes out for the rest between two fills of the first"]
async fn r05_a_stop_filled_at_two_prices_sends_nothing_more() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    ask(&desk, set_stop(3.0)).await;
    stops_become(&mock, &["0.05"], 5).await;
    let before = mock.requests().len();
    mock.set_book(
        "ETH",
        &[("1935", "0.02"), ("1934", "5"), ("1930", "5")],
        &[("1936", "5")],
    );
    mock.shock("ETH", "0");
    until("the long closed", || mock.position("ETH").is_zero()).await;
    tokio::time::sleep(Duration::from_secs(8)).await;
    let after: Vec<String> = mock.requests()[before..]
        .iter()
        .map(|r| r.action.to_string())
        .collect();
    assert_eq!(sizes(&mock), Vec::<Decimal>::new());
    assert!(after.is_empty(), "sent after the stop fired: {after:?}");
}
