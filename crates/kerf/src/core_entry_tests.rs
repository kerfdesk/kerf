// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tests of the conditional entries on the desk core (paper mode, no network): arming, the cross
//! and its confirmation, the one capped order, the exchange stop on what filled, the kill
//! switches, the dead man's switch, the HIP-3 Guard, stale data, restarts, and a randomized run.

use super::*;
use crate::standing::StandingStore;
use hl_engines::breakout::{EntryState, TriggerMode};
use std::path::PathBuf;

/// A paper desk whose first market trades at 10.00 with a live book and mark. A cross is
/// confirmed by two readings with no time between them, so the tests need no sleeps; a test
/// thread that the machine stalls for seconds is not taken for a desk that slept.
fn desk() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String) {
    let (mut core, rx, _ui) = offline_core(4);
    core.entries.confirm = (2, 0);
    core.entries.settle_ms = 0;
    let coin = core.universe.markets[0].coin.clone();
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    (core, rx, coin)
}

fn mark(core: &mut Core, coin: &str, px: f64) {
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

/// A book around `mid`: asks from one cent above, a cent apart, 8 to 15 units each.
fn book(core: &mut Core, coin: &str, mid: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, mid, 3)));
}

fn params(coin: &str, is_buy: bool, level: f64) -> EntryParams {
    EntryParams {
        coin: coin.to_string(),
        is_buy,
        level,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style: EntryStyle::Ioc,
        trigger: hl_engines::breakout::TriggerMode::Local,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: None,
        protect: None,
    }
}

fn stop_pct(pct: f64) -> Option<BracketConfig> {
    Some(BracketConfig {
        stop_pct: Some(pct),
        ..BracketConfig::default()
    })
}

/// The settle time after a pause is over: the moment the desk came back is moved by it into the past. A test that sleeps
/// a short one out instead has it run out in its middle on a slow machine.
fn settled(core: &mut Core) {
    let settle_ms = core.entries.settle_ms;
    core.entries.woke_ms = core.entries.woke_ms.map(|at| at - settle_ms);
}

fn arm(core: &mut Core, params: EntryParams) -> u32 {
    core.on_api(ApiRequest::EntryStart(params))
        .unwrap_or_else(|e| panic!("the entry was refused: {e}"))["id"]
        .as_u64()
        .unwrap() as u32
}

/// The mark goes through to `px` and stays there for two readings (the book stays where it is).
fn cross(core: &mut Core, coin: &str, px: f64) {
    mark(core, coin, px);
    mark(core, coin, px);
}

fn state(core: &Core, id: u32) -> EntryState {
    core.entries.map[&id].state()
}

fn reason(core: &Core, id: u32) -> String {
    core.entries.map[&id].reason().to_string()
}

/// Orders the entry handed to the execution layer, as the execution log has them.
fn orders_of(core: &Core, id: u32) -> usize {
    let owner = Owner::Entry(id).label();
    core.exec_log
        .iter()
        .filter(|e| e.owner == owner && matches!(e.kind, "ioc" | "place"))
        .count()
}

fn log_has(core: &Core, id: u32, result: &str) -> bool {
    let owner = Owner::Entry(id).label();
    core.exec_log
        .iter()
        .any(|e| e.owner == owner && e.kind == "entry" && e.result == result)
}

fn alerted(core: &Core, level: AlertLevel, text: &str) -> bool {
    core.alerts
        .iter()
        .any(|a| a.level == level && a.message.contains(text))
}

fn stops_of(core: &Core, coin: &str, tpsl: Tpsl) -> Vec<(Decimal, bool)> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == tpsl)
        .map(|t| (t.sz, t.is_buy))
        .collect()
}

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-entry-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn saved(core: &Core) -> Vec<Value> {
    core.standing
        .get::<Vec<Value>>(entries::SECTION)
        .unwrap_or_default()
}

#[test]
fn entry_fires_once_and_arms_its_stop() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        tp_pct: Some(5.0),
        ..BracketConfig::default()
    });
    let started = core.on_api(ApiRequest::EntryStart(request)).unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(
        (
            started["level"].as_str(),
            started["limit_px"].as_str(),
            started["size"].as_str(),
            started["trigger"].as_str()
        ),
        (
            Some("10.05"),
            Some("10.070"),
            Some("19.9"),
            Some("mark price")
        ),
        "{started}"
    );
    // armed: nothing on the exchange, not a working engine, but its market is followed and the
    // entry is on disk
    assert_eq!(state(&core, id), EntryState::Waiting);
    assert_eq!(
        core.paper.orders().count() + core.paper.triggers().count(),
        0
    );
    assert_eq!(core.active_engine_count(), 0);
    assert!(core.followed_markets().contains(&coin));
    assert_eq!(saved(&core).len(), 1);
    assert!(log_has(&core, id, "armed"));

    // below the level nothing happens, however often
    for _ in 0..5 {
        mark(&mut core, &coin, 10.04);
        core.on_tick();
    }
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );

    // the mark crosses with offers at 10.05, 10.06 and 10.07 in the book: one IOC capped at
    // 10.070 takes its 19.9
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    assert_eq!(state(&core, id), EntryState::Fired);
    assert!(
        saved(&core)[0]["fired_ms"].as_u64().is_some(),
        "the cross is on disk before the order is answered"
    );
    assert_eq!(core.active_engine_count(), 1, "its order is in flight");
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.paper.position(&coin), d("19.9"));
    assert_eq!(core.entries.map[&id].filled(), d("19.9"));
    let fill_px = core.paper.positions()[&coin].entry_px;
    assert!(fill_px <= 10.07 + 1e-9, "filled at {fill_px}, cap 10.07");
    // the stop and the take-profit rest for exactly what filled
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("19.9"), false)]);
    assert_eq!(stops_of(&core, &coin, Tpsl::Tp), vec![(d("19.9"), false)]);
    assert!(saved(&core).is_empty(), "a finished entry is not kept");

    // the price falls back and crosses again: the entry is done
    cross(&mut core, &coin, 10.0);
    cross(&mut core, &coin, 10.2);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.paper.position(&coin), d("19.9"));
    assert!(log_has(&core, id, "fired") && log_has(&core, id, "filled"));
    assert!(alerted(
        &core,
        AlertLevel::Info,
        "the price crossed 10.05 up"
    ));

    // the journal line of the task, and the list
    let lines = core.entries_finished(now_ms());
    let line = lines[0].1.clone().expect("a finished entry has a line");
    assert_eq!(line.kind, crate::journal::TaskKind::Entry);
    assert_eq!(serde_json::to_value(&line).unwrap()["kind"], json!("entry"));
    assert!(
        line.volume_usd > 199.0 && line.volume_usd < 201.0,
        "{line:?}"
    );
    core.on_api(ApiRequest::Dismiss { id }).unwrap();
    assert!(core.entries.map.is_empty());
    assert!(
        core.brackets.get(&id).is_some_and(|b| b.is_active()),
        "its stop outlives it"
    );
}

#[test]
fn partial_fill_is_protected_and_not_chased() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    // 27 units are offered up to the cap of 10.070; the entry asks for 199
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    let snapshot = core.entries.map[&id].snapshot();
    assert!(snapshot.partial, "{snapshot:?}");
    assert_eq!(snapshot.filled_sz, "27");
    assert!(
        snapshot
            .reason
            .contains("the rest found nothing within the cap and is not chased"),
        "{}",
        snapshot.reason
    );
    assert_eq!(core.paper.position(&coin), d("27"));
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("27"), false)]);
    // nothing rests and nothing more is sent, whatever the market offers afterwards
    book(&mut core, &coin, 10.0);
    cross(&mut core, &coin, 10.3);
    for _ in 0..3 {
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    assert_eq!(core.paper.orders().count(), 0);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.paper.position(&coin), d("27"));
}

#[test]
fn one_tick_through_the_level_does_not_fire() {
    let (mut core, mut rx, coin) = desk();
    // the confirmation rule as shipped: two readings in a row, 300 ms apart or more
    core.entries.confirm = EntryDesk::default().confirm;
    assert_eq!(core.entries.confirm, (2, 300));
    let id = arm(&mut core, params(&coin, true, 10.05));
    book(&mut core, &coin, 10.04);
    // a spike and back
    mark(&mut core, &coin, 10.3);
    std::thread::sleep(Duration::from_millis(320));
    mark(&mut core, &coin, 10.0);
    std::thread::sleep(Duration::from_millis(320));
    // two frames of one burst
    mark(&mut core, &coin, 10.06);
    mark(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );
    assert_eq!(core.entries.map[&id].snapshot().confirm, (2, 2));
    // still there a third of a second later: confirmed
    std::thread::sleep(Duration::from_millis(320));
    mark(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert_eq!(orders_of(&core, id), 1);
}

#[test]
fn kill_switches_stop_waiting_entries() {
    let (mut core, mut rx, coin) = desk();
    let other = core.universe.markets[2].coin.clone();
    let price = core.universe.markets[2].ctx.unwrap().mark_px;
    book(&mut core, &other, price);
    mark(&mut core, &other, price);
    let level = (price * 1.005 * 100.0).round() / 100.0;

    // CANCEL ALL
    let first = arm(&mut core, params(&coin, true, 10.05));
    let second = arm(&mut core, params(&other, true, level));
    let summary = core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(summary["engines"], json!(2));
    for id in [first, second] {
        assert_eq!(
            (state(&core, id), reason(&core, id).as_str()),
            (EntryState::Canceled, "stopped by CANCEL ALL / FLATTEN ALL")
        );
    }
    assert!(saved(&core).is_empty());
    assert!(
        !core.brackets.contains_key(&first),
        "nothing of a canceled entry stays"
    );
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    cross(&mut core, &other, level * 1.001);
    pump(&mut core, &mut rx);
    assert_eq!(orders_of(&core, first) + orders_of(&core, second), 0);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);

    // cancel one market: the other market's entry keeps waiting
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    mark(&mut core, &other, price);
    let here = arm(&mut core, params(&coin, true, 10.05));
    let there = arm(&mut core, params(&other, true, level));
    let summary = core
        .on_api(ApiRequest::CancelMarket { coin: coin.clone() })
        .unwrap();
    assert_eq!(summary["engines"], json!(1));
    assert_eq!(
        (state(&core, here), state(&core, there)),
        (EntryState::Canceled, EntryState::Waiting)
    );

    // FLATTEN ALL: the waiting entry is dropped, what another entry filled is closed with
    // everything else
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let filled = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), d("19.9"));
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    assert_eq!(state(&core, there), EntryState::Canceled);
    assert_eq!(state(&core, filled), EntryState::Filled);
    std::thread::sleep(Duration::from_millis(1_300));
    book(&mut core, &coin, 10.04);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    cross(&mut core, &other, level * 1.001);
    pump(&mut core, &mut rx);
    assert_eq!(orders_of(&core, there), 0);
}

#[test]
fn kill_switch_with_the_order_in_flight() {
    // an IOC whose answer has not come back: what it filled stays, and it is protected
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    assert_eq!(state(&core, id), EntryState::Fired);
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(state(&core, id), EntryState::Fired, "nothing to pull yet");
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("19.9"), false)]);

    // a limit whose remainder would rest: it is pulled as soon as the exchange says it rests
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    assert_eq!(state(&core, id), EntryState::Fired);
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert!(
        reason(&core, id).ends_with("stopped by CANCEL ALL / FLATTEN ALL"),
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.paper.orders().count(), 0, "nothing of it rests");
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.entries_working(), 0);
}

#[test]
fn resting_remainder_is_canceled_after_its_time() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    request.rest_s = Some(1.0);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    // 27 taken at once, the rest rests at the capped price - a price from the level, not the mark
    assert_eq!(state(&core, id), EntryState::Resting);
    let resting: Vec<_> = core.paper.orders().cloned().collect();
    assert_eq!(resting.len(), 1);
    assert_eq!((resting[0].px, resting[0].sz), (d("10.07"), d("172")));
    assert_eq!(
        parse_cloid(&resting[0].cloid).map(|c| c.0),
        Some(id),
        "the order is the entry's"
    );
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("27"), false)]);
    assert_eq!(core.active_engine_count(), 1);
    assert_eq!(core.entries_resting().len(), 1);
    // the mark running away does not move it
    cross(&mut core, &coin, 10.4);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.orders().next().map(|o| o.px), Some(d("10.07")));

    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert!(
        reason(&core, id).ends_with("the rest was canceled after 1 s"),
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.paper.orders().count(), 0);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.active_engine_count(), 0);
}

#[test]
fn orders_table_cancel_pulls_the_resting_entry() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    let oid = core.paper.orders().next().unwrap().oid;
    let answer = core
        .on_api(ApiRequest::CancelOrder {
            coin: coin.clone(),
            oid,
        })
        .unwrap();
    assert_eq!(answer["routed"], json!(format!("entry#{id} stopped")));
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert!(reason(&core, id).ends_with("canceled by the user"));
    assert_eq!(core.paper.orders().count(), 0);

    // and the entry's own cancel on a waiting one
    let waiting = arm(&mut core, params(&coin, false, 9.9));
    core.on_api(ApiRequest::EntryCancel { id: waiting })
        .unwrap();
    assert_eq!(
        (state(&core, waiting), reason(&core, waiting).as_str()),
        (EntryState::Canceled, "canceled by the user")
    );
    assert_eq!(
        core.on_api(ApiRequest::EntryCancel { id: waiting })
            .unwrap_err(),
        "this entry is already finished"
    );
    assert_eq!(
        core.on_api(ApiRequest::EntryCancel { id: 9_999 })
            .unwrap_err(),
        "no such entry"
    );
}

#[test]
fn dead_mans_switch_drops_waiting_entries() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    // a waiting entry has nothing on the exchange: it does not arm the switch
    core.dms.enabled = true;
    core.on_tick();
    assert_eq!(core.dms.armed_until, None);

    // the deadline has just passed (the desk hung): readings do not count
    core.dms.armed_until = Some(now_ms() - 500);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );
    assert_eq!(
        core.entries.map[&id].snapshot().held.as_deref(),
        Some("the dead man's switch deadline has passed")
    );

    // the switch has fired: nothing waits any longer, and nothing fires afterwards
    core.dms.armed_until = Some(now_ms() - 5_000);
    core.on_tick();
    assert_eq!(
        (state(&core, id), reason(&core, id).as_str()),
        (
            EntryState::Canceled,
            "the dead man's switch fired while the desk was not responding"
        )
    );
    assert!(alerted(
        &core,
        AlertLevel::Critical,
        "dead man's switch: 1 conditional entry dropped"
    ));
    cross(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(orders_of(&core, id), 0);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    assert!(saved(&core).is_empty());
}

#[test]
fn guard_trip_refuses_the_cross() {
    // tripped at the cross: no order, and the reason
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    core.run_guard(vec![GuardCmd::SetReduceOnly {
        coin: coin.clone(),
        on: true,
    }]);
    mark(&mut core, &coin, 10.0);
    assert_eq!(
        core.entries.map[&id].snapshot().refusal.as_deref(),
        Some("HIP-3 Guard has SOAK0 in reduce-only mode")
    );
    assert_eq!(
        state(&core, id),
        EntryState::Waiting,
        "a trip alone ends nothing"
    );
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Failed);
    assert_eq!(
        reason(&core, id),
        "the price crossed 10.05 but the entry was not sent: HIP-3 Guard has SOAK0 in reduce-only mode"
    );
    assert_eq!(orders_of(&core, id), 0);
    assert!(alerted(
        &core,
        AlertLevel::Critical,
        "was not sent: HIP-3 Guard"
    ));
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    // and no new entry is armed on a reduce-only market
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    assert_eq!(
        core.on_api(ApiRequest::EntryStart(params(&coin, true, 10.05)))
            .unwrap_err(),
        "HIP-3 Guard has this market in reduce-only mode"
    );

    // a pause that is over before the cross changes nothing
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    core.run_guard(vec![GuardCmd::CancelOrders { coin: coin.clone() }]);
    mark(&mut core, &coin, 10.02);
    assert_eq!(
        core.entries.map[&id].snapshot().refusal.as_deref(),
        Some("HIP-3 Guard has paused SOAK0")
    );
    core.run_guard(vec![GuardCmd::Resume { coin: coin.clone() }]);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);

    // tripped with the remainder resting: it is pulled, what filled keeps its stop
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Resting);
    core.run_guard(vec![GuardCmd::SetReduceOnly {
        coin: coin.clone(),
        on: true,
    }]);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert!(
        reason(&core, id)
            .ends_with("the HIP-3 Guard paused the market: the resting order was pulled"),
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.paper.orders().count(), 0);
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("27"), false)]);

    // tripped with the order in flight
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    assert_eq!(state(&core, id), EntryState::Fired);
    core.run_guard(vec![GuardCmd::CancelOrders { coin: coin.clone() }]);
    pump(&mut core, &mut rx);
    assert!(core.entries.map[&id].is_terminal());
    assert_eq!(core.paper.orders().count(), 0);
    assert_eq!(orders_of(&core, id), 1);
}

#[test]
fn stale_data_holds_the_cross() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    mark(&mut core, &coin, 10.06);
    assert_eq!(core.entries.map[&id].snapshot().confirm.0, 1);
    // the feed dies with one reading counted
    let now = now_ms();
    core.book_rx.insert(coin.clone(), now - 20_000);
    core.ctx_rx.remove(&coin);
    core.refresh_stale(now);
    for _ in 0..4 {
        // whatever still trickles in is not trusted
        core.entries_on_mark(&coin, 10.9, now_ms());
        core.on_tick();
    }
    pump(&mut core, &mut rx);
    let snapshot = core.entries.map[&id].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.confirm.0),
        (EntryState::Waiting, 0)
    );
    assert!(
        snapshot
            .held
            .as_deref()
            .is_some_and(|h| h.starts_with("market data is stale")),
        "{:?}",
        snapshot.held
    );
    assert_eq!(orders_of(&core, id), 0);

    // data is back with the market far through the level: the entry fires on two fresh readings,
    // priced from its level - and takes nothing, because nothing is offered within the cap
    book(&mut core, &coin, 10.9);
    cross(&mut core, &coin, 10.9);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Unfilled);
    assert_eq!(
        reason(&core, id),
        "nothing to take within the cap (10.070): not chased"
    );
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    let order = core
        .exec_log
        .iter()
        .find(|e| e.owner == Owner::Entry(id).label() && e.kind == "ioc")
        .unwrap();
    assert!(order.detail.contains("@ 10.070 Ioc"), "{}", order.detail);
}

#[test]
fn rate_guard_holds_the_cross() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    // the exchange pushed back a moment ago
    core.limiter.on_rate_limited(now_ms());
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );
    assert!(core.entries.map[&id]
        .snapshot()
        .held
        .is_some_and(|h| h.starts_with(RATE_GUARD)));
    // once the push-back is over the cross is counted afresh
    std::thread::sleep(Duration::from_millis(1_050));
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
}

#[test]
fn account_being_verified_holds_the_cross() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, params(&coin, true, 10.05));
    core.exec_mode = ExecMode::Live;
    core.account_role = AccountRole::Unknown;
    core.fills_snapshot_seen = true;
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );
    assert_eq!(
        core.entries.map[&id].snapshot().held.as_deref(),
        Some("verifying the account with Hyperliquid")
    );
}

#[test]
fn max_risk_is_checked_at_the_cross() {
    let (mut core, mut rx, coin) = desk();
    // a sell that fades a cross up, sized from a $5 risk and a 2 % stop
    let mut request = params(&coin, false, 10.05);
    request.cross = Some(Cross::Up);
    request.usd = None;
    request.risk_usd = Some(5.0);
    request.exchange_stop = stop_pct(2.0);
    let preview = core
        .on_api(ApiRequest::EntryPreview(request.clone()))
        .unwrap();
    // (the way in and the stop's way out both take: the taker fee, no builder code)
    assert_eq!(preview["size"].as_str(), Some("23.79"), "{preview}");
    assert_eq!(preview["natural"], json!(false));
    let loss = preview["loss_at_stop_usd"].as_f64().unwrap();
    assert!(loss > 4.9 && loss <= 5.0, "{loss}");
    assert!(core.entries.map.is_empty(), "a preview arms nothing");
    let id = arm(&mut core, request.clone());

    // the mark gaps far above the level: the same size would now lose more than $5 at its stop
    book(&mut core, &coin, 11.5);
    cross(&mut core, &coin, 11.5);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Failed);
    assert_eq!(
        reason(&core, id),
        "the price crossed 10.05 but the entry was not sent: Max Risk - the loss at the stop would now be $5.72, above the $5.00 limit"
    );
    assert_eq!(orders_of(&core, id), 0);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);

    // a cross at the level passes the same check
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    let id = arm(&mut core, request.clone());
    book(&mut core, &coin, 10.06);
    cross(&mut core, &coin, 10.05);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.paper.position(&coin), d("-23.79"));
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("23.79"), true)]);

    // Max Risk without a stop has nothing to measure
    request.exchange_stop = None;
    assert!(core
        .on_api(ApiRequest::EntryStart(request))
        .unwrap_err()
        .starts_with("Max Risk sizes the entry from its exchange stop"));
}

#[test]
fn level_can_be_moved_while_waiting() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.usd = None;
    request.risk_usd = Some(5.0);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    let size = core.entries.map[&id].config().total_sz;
    let moved = core
        .on_api(ApiRequest::EntryMove { id, level: 10.5049 })
        .unwrap();
    assert_eq!(moved["level"].as_str(), Some("10.505"), "on the price grid");
    assert_eq!(moved["limit_px"].as_str(), Some("10.526"));
    let resized = core.entries.map[&id].config().total_sz;
    assert!(
        resized < size,
        "a higher entry is a smaller size for the same risk"
    );
    assert_eq!(saved(&core)[0]["level"], json!("10.505"));
    // not across the price, and not to nonsense
    assert!(core
        .on_api(ApiRequest::EntryMove { id, level: 9.9 })
        .unwrap_err()
        .contains("already at or above the level"));
    assert_eq!(
        core.on_api(ApiRequest::EntryMove {
            id,
            level: f64::NAN
        })
        .unwrap_err(),
        "enter a trigger level above zero"
    );
    assert_eq!(
        core.on_api(ApiRequest::EntryMove {
            id: 77,
            level: 11.0
        })
        .unwrap_err(),
        "no such entry"
    );
    // the old level no longer fires, the new one does
    book(&mut core, &coin, 10.2);
    cross(&mut core, &coin, 10.2);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Waiting);
    book(&mut core, &coin, 10.5);
    cross(&mut core, &coin, 10.51);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(
        core.on_api(ApiRequest::EntryMove { id, level: 11.0 })
            .unwrap_err(),
        "only a waiting entry can be moved"
    );
}

#[test]
fn entry_refusals() {
    let (mut core, _rx, coin) = desk();
    let refused = |core: &mut Core, change: &dyn Fn(&mut EntryParams)| {
        let mut request = params(&coin, true, 10.05);
        change(&mut request);
        core.on_api(ApiRequest::EntryStart(request)).unwrap_err()
    };
    assert_eq!(
        refused(&mut core, &|p| p.coin = "NOPE".into()),
        "unknown market NOPE"
    );
    assert_eq!(
        refused(&mut core, &|p| p.level = 0.0),
        "enter a trigger level above zero"
    );
    assert_eq!(
        refused(&mut core, &|p| p.level = 9.9),
        "the price (10) is already at or above the level (9.9): a cross-up entry is armed from below its level"
    );
    assert_eq!(
        refused(&mut core, &|p| p.is_buy = false),
        "the price (10) is already at or below the level (10.05): a cross-down entry is armed from above its level"
    );
    assert_eq!(refused(&mut core, &|p| p.usd = None), "enter a size");
    assert_eq!(
        refused(&mut core, &|p| p.usd = Some(5.0)),
        "order must be worth at least $10"
    );
    assert_eq!(
        refused(&mut core, &|p| p.cap_bps = Some(0.0)),
        "the slippage cap must be between 1 and 500 bps"
    );
    assert_eq!(
        refused(&mut core, &|p| {
            p.style = EntryStyle::Limit;
            p.rest_s = Some(0.2);
        }),
        "the resting time must be between 1 second and 24 hours"
    );
    assert_eq!(
        refused(&mut core, &|p| p.rest_s = Some(f64::NAN)),
        "the resting time must be a number of seconds"
    );
    assert_eq!(
        refused(&mut core, &|p| p.expires_in_s = Some(0.0)),
        "the expiry must be at least one second from now"
    );
    assert!(
        refused(&mut core, &|p| p.exchange_stop = Some(BracketConfig {
            stop_px: Some(10.2),
            ..BracketConfig::default()
        }))
        .contains("a long's stop must be below the price")
    );
    assert!(core.entries.map.is_empty() && core.brackets.is_empty());
    assert!(saved(&core).is_empty());

    // no mark from the stream yet
    let quiet = core.universe.markets[2].coin.clone();
    let price = core.universe.markets[2].ctx.unwrap().mark_px;
    book(&mut core, &quiet, price);
    assert_eq!(
        core.on_api(ApiRequest::EntryStart(params(&quiet, true, price * 1.01)))
            .unwrap_err(),
        format!("no live mark price for {quiet} yet - select the market and retry in a moment")
    );
    // stale market data
    let now = now_ms();
    core.book_rx.insert(coin.clone(), now - 20_000);
    core.ctx_rx.remove(&coin);
    core.refresh_stale(now);
    assert!(refused(&mut core, &|_| {}).contains("market data is stale"));
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);

    // at most sixteen at once
    for step in 0..16 {
        arm(
            &mut core,
            params(&coin, true, 10.05 + f64::from(step) * 0.01),
        );
    }
    assert_eq!(
        refused(&mut core, &|_| {}),
        "at most 16 entries can wait at once - cancel one first"
    );
    assert_eq!(core.entries_open(), 16);
    // a switch of account, network or mode would stop watching them
    let active = core.on_api(ApiRequest::ActiveCount).unwrap();
    assert_eq!(
        active["active"],
        json!(0),
        "nothing of them is on the exchange"
    );
    assert_eq!(active["blockers"], json!(["16 conditional entries"]));
}

#[test]
fn expired_entry_is_dropped() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.expires_in_s = Some(1.0);
    let id = arm(&mut core, request);
    core.on_tick();
    assert_eq!(state(&core, id), EntryState::Waiting);
    std::thread::sleep(Duration::from_millis(1_050));
    // the level is crossed, but too late
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), reason(&core, id).as_str()),
        (
            EntryState::Expired,
            "expired: the level was not crossed in time"
        )
    );
    assert_eq!(orders_of(&core, id), 0);
    assert!(saved(&core).is_empty());
}

#[test]
fn shutdown_keeps_waiting_entries() {
    let (mut core, mut rx, coin) = desk();
    let waiting = arm(&mut core, params(&coin, false, 9.9));
    let mut request = params(&coin, true, 10.05);
    request.usd = Some(2_000.0);
    request.style = EntryStyle::Limit;
    let working = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, working), EntryState::Resting);
    core.on_api(ApiRequest::StopAll).unwrap();
    pump(&mut core, &mut rx);
    // nothing of the desk rests after the exit; the waiting entry is still armed and on disk
    assert_eq!(core.paper.orders().count(), 0);
    assert!(core.entries.map[&working].is_terminal());
    assert_eq!(state(&core, waiting), EntryState::Waiting);
    let active = core.on_api(ApiRequest::ActiveCount).unwrap();
    assert_eq!(
        active["active"],
        json!(0),
        "the shutdown does not wait for it"
    );
    let on_disk = saved(&core);
    assert_eq!(on_disk.len(), 1);
    assert_eq!(on_disk[0]["level"], json!("9.9"));
}

#[test]
fn reconnect_while_firing_sends_one_order() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    assert_eq!(state(&core, id), EntryState::Fired);
    // the connection drops and comes back with the order's answer still on its way
    core.on_ws(WsEvent::Disconnected("reset".into()));
    for _ in 0..3 {
        core.entries_on_mark(&coin, 10.06, now_ms());
        core.on_tick();
    }
    core.on_ws(WsEvent::Connected);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    cross(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.paper.position(&coin), d("19.9"));
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("19.9"), false)]);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(orders_of(&core, id), 1);
}

/// A second desk on the same folder: what a restart finds.
fn restarted(path: &std::path::Path) -> (Core, mpsc::UnboundedReceiver<CoreMsg>) {
    let (mut core, rx, _ui) = offline_core(4);
    core.entries.confirm = (2, 0);
    core.entries.settle_ms = 0;
    core.standing = StandingStore::open(path.to_path_buf());
    core.restore_entries(now_ms());
    (core, rx)
}

/// The start-up check in LIVE says what goes on after a restart: a Conditional Entry that waited is armed again, all else
/// is off. It used to say "every engine is off" beside an entry that could open a position.
#[test]
fn the_start_up_check_names_the_entries_that_are_armed_again() {
    for (waiting, words) in [
        (0, "was resumed: every engine is off (1 saved task(s)"),
        (
            1,
            "was resumed, except a waiting Conditional Entry, which is armed again (1 saved task(s)",
        ),
        (
            2,
            "was resumed, except 2 waiting Conditional Entries, which are armed again (1 saved task(s)",
        ),
    ] {
        let dir = temp_dir("start-up");
        let path = crate::standing::standing_file(&dir, "mainnet", true, None);
        let (mut core, _rx, coin) = desk();
        core.standing = StandingStore::open(path.clone());
        for n in 0..waiting {
            arm(&mut core, params(&coin, true, 10.05 + f64::from(n) / 100.0));
        }
        // one that fired just before the desk went down: shown as interrupted, never armed again
        let fired = arm(&mut core, params(&coin, false, 9.95));
        book(&mut core, &coin, 9.96);
        cross(&mut core, &coin, 9.94);
        assert_eq!(state(&core, fired), EntryState::Fired);
        drop(core);

        let (mut core, _rx) = restarted(&path);
        core.exec_mode = ExecMode::Live;
        core.user = Some(Address([7; 20]));
        core.handle(CoreMsg::Account(super::regression_tests::account_update(
            now_ms(),
            vec![super::regression_tests::position_view(&coin, "20")],
            &["", "xyz"],
            true,
        )));
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "test",
            requested_ms: now_ms(),
            expected: Vec::new(),
            orders: Some(Vec::new()),
            fills: Some(Vec::new()),
        });
        // the offline core never makes the check: it is made as on a desk that can ask the exchange
        core.offline = false;
        core.startup_check(now_ms());
        core.offline = true;
        let told = core.startup.clone().unwrap();
        assert_eq!(told["entries_waiting"], json!(waiting), "{told}");
        assert_eq!(told["interrupted"], json!(1), "{told}");
        let said = core
            .exec_log
            .iter()
            .find(|row| row.detail.contains("START-UP CHECK"))
            .map(|row| row.detail.clone())
            .unwrap();
        assert!(said.contains(words), "{said}");
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[test]
fn restart_rearms_misses_and_never_refires() {
    let dir = temp_dir("restart");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, _rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    let (second, third) = (
        core.universe.markets[2].coin.clone(),
        core.universe.markets[1].coin.clone(),
    );
    let price = |core: &Core, coin: &str| core.universe.get(coin).unwrap().ctx.unwrap().mark_px;
    let (second_px, third_px) = (price(&core, &second), price(&core, &third));
    for (coin, px) in [(&second, second_px), (&third, third_px)] {
        book(&mut core, coin, px);
        mark(&mut core, coin, px);
    }
    let level = |px: f64| (px * 1.005 * 100.0).round() / 100.0;
    // one that will still be below its level, one whose level is crossed while the desk is off,
    // one that expires meanwhile, and one that fires just before the desk goes down
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let kept = arm(&mut core, request);
    let missed = arm(&mut core, params(&second, true, level(second_px)));
    let mut request = params(&third, true, level(third_px));
    request.expires_in_s = Some(1.0);
    let expired = arm(&mut core, request);
    let fired = arm(&mut core, params(&coin, false, 9.95));
    book(&mut core, &coin, 9.96);
    cross(&mut core, &coin, 9.94);
    assert_eq!(state(&core, fired), EntryState::Fired);
    // the desk dies here: the order's answer never reaches it
    let on_disk = saved(&core);
    assert_eq!(on_disk.len(), 4);
    assert_eq!(
        on_disk
            .iter()
            .filter(|record| record["fired_ms"].as_u64().is_some())
            .count(),
        1
    );
    drop(core);
    std::thread::sleep(Duration::from_millis(1_050));

    let (mut core, mut rx) = restarted(&path);
    assert_eq!(core.entries.map.len(), 4);
    let by_old = |core: &Core, old: u32| -> u32 {
        // the entries come back in the order they were saved, under new ids
        let position = [kept, missed, expired, fired]
            .iter()
            .position(|id| *id == old)
            .unwrap();
        *core.entries.map.keys().nth(position).unwrap()
    };
    let (kept, missed, expired, fired) = (
        by_old(&core, kept),
        by_old(&core, missed),
        by_old(&core, expired),
        by_old(&core, fired),
    );
    // the one that had fired is never armed again, and says what to check
    assert_eq!(state(&core, fired), EntryState::Interrupted);
    assert!(alerted(
        &core,
        AlertLevel::Critical,
        "fired before the restart"
    ));
    assert_eq!(state(&core, expired), EntryState::Expired);
    assert_eq!(
        reason(&core, expired),
        "expired while the desk was not running"
    );
    // the other two wait for a live price, and their markets are followed for it
    for id in [kept, missed] {
        assert_eq!(state(&core, id), EntryState::Waiting);
        assert!(core.entries.map[&id].snapshot().restored);
    }
    assert!(core.followed_markets().contains(&second));
    assert_eq!(saved(&core).len(), 2);

    // the first live prices: one market is where it was, the other is through the level
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.01);
    book(&mut core, &second, level(second_px) * 1.01);
    mark(&mut core, &second, level(second_px) * 1.01);
    mark(&mut core, &second, level(second_px) * 1.01);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, kept), EntryState::Waiting);
    assert!(!core.entries.map[&kept].snapshot().restored);
    assert!(log_has(&core, kept, "rearmed"));
    assert_eq!(state(&core, missed), EntryState::Missed);
    assert!(reason(&core, missed).starts_with("missed while offline"));
    assert!(log_has(&core, missed, "missed"));
    assert!(alerted(&core, AlertLevel::Critical, "missed while offline"));
    assert_eq!(saved(&core).len(), 1);

    // nothing but the entry that is armed again ever sends an order
    for _ in 0..3 {
        cross(&mut core, &second, level(second_px) * 1.02);
        cross(&mut core, &coin, 9.9);
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    assert_eq!(
        orders_of(&core, missed) + orders_of(&core, expired) + orders_of(&core, fired),
        0
    );
    assert_eq!(core.paper.position(&second), Decimal::ZERO);
    // it fires like a new one, with its stop
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, kept), EntryState::Filled);
    assert_eq!(orders_of(&core, kept), 1);
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("19.9"), false)]);
    assert!(saved(&core).is_empty());

    // a third start finds nothing to arm
    drop(core);
    let (core, _rx) = restarted(&path);
    assert!(core.entries.map.is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn unreadable_saved_entries_are_reported() {
    let dir = temp_dir("unreadable");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, _rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    arm(&mut core, params(&coin, true, 10.05));
    let mut records = saved(&core);
    records.push(json!({ "id": 9, "coin": coin, "level": "not a number" }));
    let mut gone = records[0].clone();
    gone["coin"] = json!("DELISTED");
    records.push(gone);
    core.standing.set(entries::SECTION, &records).unwrap();
    drop(core);

    let (core, _rx) = restarted(&path);
    assert_eq!(core.entries.map.len(), 1, "the readable one is back");
    assert!(alerted(
        &core,
        AlertLevel::Critical,
        "1 saved conditional entry could not be read back and was dropped"
    ));
    assert!(alerted(
        &core,
        AlertLevel::Critical,
        "on DELISTED: the market is not listed any more - dropped"
    ));
    assert_eq!(saved(&core).len(), 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn unsaved_cross_is_not_sent() {
    let dir = temp_dir("unsaved");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    let id = arm(&mut core, params(&coin, true, 10.05));
    // the folder goes away under the desk: nothing can be written any more
    std::fs::remove_dir_all(&dir).unwrap();
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Failed);
    assert!(
        reason(&core, id).starts_with("the entry was not sent: its state could not be saved"),
        "{}",
        reason(&core, id)
    );
    assert_eq!(orders_of(&core, id), 0);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
    // and an entry that cannot be saved is not armed in the first place
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    let error = core
        .on_api(ApiRequest::EntryStart(params(&coin, true, 10.05)))
        .unwrap_err();
    assert!(
        error.contains("it would be lost on a restart, so it was not armed"),
        "{error}"
    );
    assert_eq!(core.entries_open(), 0);
}

#[test]
fn spot_entry_watches_the_book() {
    use hl_core::hip3::{FeeRates, Market, MarketKind};
    let (mut core, mut rx, _coin) = desk();
    core.universe.add_spot(vec![Market {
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
        ctx: Some(AssetCtx::spot(10.0, Some(10.0), 2_000_000.0, 10.0)),
        oi_cap_usd: None,
    }]);
    book(&mut core, "@1", 10.0);
    // no stop on spot, and no sell of tokens the wallet does not hold
    let mut request = params("@1", true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    assert_eq!(
        core.spot_refusal(&ApiRequest::EntryStart(request.clone())),
        Some("an exchange stop is not available on a spot market (SOAK0/USDC)".to_string())
    );
    assert!(core
        .on_api(ApiRequest::EntryStart(request))
        .unwrap_err()
        .contains("an exchange stop is not available on a spot market"));
    let mut request = params("@1", true, 10.05);
    request.protect = Some(trailing());
    assert_eq!(
        core.spot_refusal(&ApiRequest::EntryStart(request)),
        Some("a stop protector is not available on a spot market (SOAK0/USDC)".to_string())
    );
    assert_eq!(
        core.on_api(ApiRequest::EntryStart(params("@1", false, 9.95)))
            .unwrap_err(),
        "SOAK0/USDC: 0 SOAK0 free and this entry sells 20.1 - there is no short on spot"
    );

    // a buy: the book's mid is what crosses, twice in a row
    let started = core
        .on_api(ApiRequest::EntryStart(params("@1", true, 10.05)))
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(started["trigger"].as_str(), Some("book mid"));
    // a perp-style mark for the pair's coin is not its trigger
    core.entries_on_mark("@1", 11.0, now_ms());
    core.entries_on_mark("@1", 11.0, now_ms());
    assert_eq!(state(&core, id), EntryState::Waiting);
    book(&mut core, "@1", 10.055);
    assert_eq!(
        state(&core, id),
        EntryState::Waiting,
        "one book is one reading"
    );
    book(&mut core, "@1", 10.055);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(orders_of(&core, id), 1);
    let held = core.paper.spot_token("@1").available();
    assert!(
        held > d("7") && held <= d("19.9"),
        "{held} bought within the cap"
    );

    // a sell of what is held is armed
    book(&mut core, "@1", 10.0);
    let mut request = params("@1", false, 9.95);
    request.usd = None;
    request.size = Some(5.0);
    let sell = arm(&mut core, request);
    assert_eq!(state(&core, sell), EntryState::Waiting);
}

#[test]
fn sleep_does_not_fire_a_stale_cross() {
    let (mut core, mut rx, coin) = desk();
    // the confirmation rule as shipped, and a settle time no machine is slow enough to sit out
    core.entries.confirm = EntryDesk::default().confirm;
    core.entries.settle_ms = 60_000;
    let id = arm(&mut core, params(&coin, true, 10.05));
    book(&mut core, &coin, 10.04);
    core.on_tick();
    // the last mark before the machine sleeps is through the level
    mark(&mut core, &coin, 10.06);
    assert_eq!(core.entries.map[&id].snapshot().confirm.0, 1);
    // two hours without a tick; what the socket buffered arrives first, through the level
    core.entries.last_tick_ms = Some(now_ms() - 2 * 3_600_000);
    mark(&mut core, &coin, 10.06);
    mark(&mut core, &coin, 10.06);
    // long enough for a cross by the rule, were these readings counted
    std::thread::sleep(Duration::from_millis(320));
    mark(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    let snapshot = core.entries.map[&id].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.confirm.0),
        (EntryState::Waiting, 0)
    );
    assert_eq!(
        snapshot.held.as_deref(),
        Some("the desk was not running for a while: the price is read afresh")
    );
    let paused = |detail: &str| {
        (7_200..7_260).any(|s| detail.starts_with(&format!("the desk did not run for {s} s")))
    };
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == "entry" && paused(&e.detail)));
    assert_eq!(orders_of(&core, id), 0);
    // nor is a new entry armed on such a price
    assert!(core
        .on_api(ApiRequest::EntryStart(params(&coin, true, 10.2)))
        .unwrap_err()
        .starts_with("the desk has just come back from a pause"));

    // fresh data, back below the level: nothing is left of the cross
    settled(&mut core);
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.02);
    core.on_tick();
    let snapshot = core.entries.map[&id].snapshot();
    assert_eq!((snapshot.held, snapshot.confirm.0), (None, 0));
    // fresh readings far through the level, beyond the 20 bps cap: one reading is no cross, two
    // by the rule are, and the IOC is priced from the level - it takes nothing and is not chased
    book(&mut core, &coin, 10.9);
    mark(&mut core, &coin, 10.9);
    assert_eq!(state(&core, id), EntryState::Waiting);
    std::thread::sleep(Duration::from_millis(320));
    mark(&mut core, &coin, 10.9);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Unfilled);
    assert_eq!(
        reason(&core, id),
        "nothing to take within the cap (10.070): not chased"
    );
    let order = core
        .exec_log
        .iter()
        .find(|e| e.owner == Owner::Entry(id).label() && e.kind == "ioc")
        .unwrap();
    assert!(order.detail.contains("@ 10.070 Ioc"), "{}", order.detail);
    assert_eq!(orders_of(&core, id), 1);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
}

#[test]
fn clock_set_back_holds_the_readings() {
    let (mut core, mut rx, coin) = desk();
    core.entries.settle_ms = 60_000;
    let id = arm(&mut core, params(&coin, true, 10.05));
    core.on_tick();
    // the clock goes back an hour between two ticks
    core.entries.last_tick_ms = Some(now_ms() + 3_600_000);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, id), orders_of(&core, id)),
        (EntryState::Waiting, 0)
    );
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == "entry" && e.detail.starts_with("the clock was set back")));
    // the settle time on the new clock, not an hour: then the cross counts as usual
    settled(&mut core);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(orders_of(&core, id), 1);
}

/// A book and a mark at `px`, delivered, with the protectors told about the position.
fn market(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str, px: f64) {
    book(core, coin, px);
    mark(core, coin, px);
    pump(core, rx);
    core.protect_tick(now_ms());
}

fn sl_triggers(core: &Core, coin: &str) -> Vec<(Decimal, Decimal, u32)> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| {
            let owner = parse_cloid(&t.cloid).map_or(0, |c| c.0);
            (t.trigger_px, t.sz, owner)
        })
        .collect()
}

/// Protector settings as the browser sends them (any fields the settings gain keep their
/// defaults).
fn protection(settings: Value) -> ProtectConfig {
    serde_json::from_value(settings).expect("protector settings")
}

/// Trailing from +1 %, 0.5 % under the best mark.
fn trailing() -> ProtectConfig {
    protection(
        json!({ "mode": "trail", "activate_pct": 1.0, "trail_pct": 0.5, "min_step_bps": 20.0, "cooldown_ms": 3_000 }),
    )
}

#[test]
fn trailing_moves_the_entry_stop() {
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    request.protect = Some(trailing());
    let id = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Filled);
    let entry = core.entry_of(&coin).unwrap();
    // the position's one stop-loss: the entry's, for what filled, 2 % under the entry
    let first = sl_triggers(&core, &coin);
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!((first[0].1, first[0].2), (d("19.9"), id));
    assert!(
        (to_f64(first[0].0) - entry * 0.98).abs() < 0.011,
        "{first:?}"
    );
    // the trailing settings reach the position once that stop rests
    assert!(core.protectors.is_empty());
    core.on_tick();
    let protector = core
        .protectors
        .get(&coin)
        .expect("attached to the position");
    assert_eq!(protector.config().mode, trailing().mode);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == Owner::Entry(id).label()
            && e.kind == "protect"
            && e.result == "attached"));
    // +2 %: that same stop moves up to 0.5 % under the peak, and no second one appears
    market(&mut core, &mut rx, &coin, entry * 1.005);
    assert_eq!(sl_triggers(&core, &coin), first, "not active yet");
    market(&mut core, &mut rx, &coin, entry * 1.02);
    let trailed = sl_triggers(&core, &coin);
    assert_eq!(trailed.len(), 1, "{trailed:?}");
    assert_eq!((trailed[0].1, trailed[0].2), (d("19.9"), id));
    let wanted = entry * 1.02 * 0.995;
    assert!(
        trailed[0].0 > first[0].0 && (to_f64(trailed[0].0) - wanted).abs() < 0.011,
        "{trailed:?} vs {wanted}"
    );
    let stops: Vec<u32> = core
        .brackets
        .iter()
        .filter(|(_, b)| b.coin() == coin && b.is_active())
        .map(|(id, _)| *id)
        .collect();
    assert_eq!(stops, vec![id], "one exchange stop for the position");
    assert_eq!(
        core.brackets[&id].armed_trigger(Tpsl::Sl),
        Some(trailed[0].0)
    );
    // and a later tick does not attach it again
    core.on_tick();
    let attached = core
        .exec_log
        .iter()
        .filter(|e| e.owner == Owner::Entry(id).label() && e.kind == "protect")
        .count();
    assert_eq!(attached, 1);
}

#[test]
fn protection_needs_a_stop_and_keeps_another() {
    let (mut core, mut rx, coin) = desk();
    // without an exchange stop there is nothing to move
    let mut request = params(&coin, true, 10.05);
    request.protect = Some(trailing());
    assert_eq!(
        core.on_api(ApiRequest::EntryStart(request.clone()))
            .unwrap_err(),
        "Auto-BE / trailing moves the entry's exchange stop: attach a stop-loss to use it"
    );
    // settings the protector itself refuses
    request.exchange_stop = stop_pct(2.0);
    request.protect = Some(protection(
        json!({ "mode": "trail", "activate_pct": 1.0, "trail_pct": 60.0 }),
    ));
    assert_eq!(
        core.on_api(ApiRequest::EntryStart(request.clone()))
            .unwrap_err(),
        "the trailing distance must be between 0.05 and 50%"
    );
    assert!(core.entries.map.is_empty());
    // a position that already has a protector keeps it
    request.protect = Some(trailing());
    let id = arm(&mut core, request);
    assert_eq!(saved(&core)[0]["protect"]["mode"], json!("trail"));
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(protection(
            json!({ "mode": "auto_be", "trigger_pct": 0.8, "cooldown_ms": 3_000 }),
        )),
    })
    .unwrap();
    core.on_tick();
    assert!(matches!(
        core.protectors[&coin].config().mode,
        ProtectMode::AutoBe { .. }
    ));
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == Owner::Entry(id).label() && e.kind == "protect" && e.result == "kept"));
    assert_eq!(sl_triggers(&core, &coin).len(), 1);
}

#[test]
fn foreign_sections_are_left_alone() {
    let dir = temp_dir("foreign");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    // what another part of the desk keeps in the same file
    let theirs = json!({ "SOAK0": { "mode": "trail", "activate_pct": 1.0, "trail_pct": 0.5 } });
    core.standing.set("protect", &theirs).unwrap();
    let waiting = arm(&mut core, params(&coin, false, 9.9));
    let fired = arm(&mut core, params(&coin, true, 10.05));
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    assert_eq!(
        (state(&core, waiting), state(&core, fired)),
        (EntryState::Waiting, EntryState::Filled)
    );
    assert_eq!(core.standing.get::<Value>("protect"), Some(theirs.clone()));
    assert_eq!(saved(&core).len(), 1);
    drop(core);

    // a restart reads its own section back and writes it again under new ids
    let (mut core, _rx) = restarted(&path);
    assert_eq!(core.entries.map.len(), 1);
    assert_eq!(core.standing.get::<Value>("protect"), Some(theirs.clone()));
    // the last entry ends: only its own section goes
    let id = *core.entries.map.keys().next().unwrap();
    assert_eq!(saved(&core)[0]["id"], json!(id), "saved under its new id");
    assert_eq!(saved(&core)[0]["level"], json!("9.9"));
    book(&mut core, &coin, 10.0);
    mark(&mut core, &coin, 10.0);
    core.on_api(ApiRequest::EntryCancel { id }).unwrap();
    drop(core);
    let on_disk: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        on_disk,
        json!({ "schema_version": crate::schema::STANDING, "sections": { "protect": theirs } })
    );
    let (core, _rx) = restarted(&path);
    assert!(core.entries.map.is_empty());
    assert_eq!(core.standing.get::<Value>("protect"), Some(theirs));
    let _ = std::fs::remove_dir_all(dir);
}

/// An entry that fires hands its position to the trailing stop, and the two keep their settings
/// side by side in one standing file: each writes its own section through the core's one store,
/// neither drops the other's, and the position has one stop-loss on the exchange.
#[test]
fn entry_and_trail_share_one_file() {
    let dir = temp_dir("shared");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    let waiting = arm(&mut core, params(&coin, false, 9.9));
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    request.protect = Some(trailing());
    let fired = arm(&mut core, request);
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump(&mut core, &mut rx);
    core.on_tick();
    assert_eq!(state(&core, fired), EntryState::Filled);
    assert!(core.protectors.contains_key(&coin), "the trail took over");
    assert_eq!(sl_triggers(&core, &coin).len(), 1, "one stop-loss");

    let sections = |path: &std::path::Path| -> Value {
        let file: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(file["schema_version"], crate::schema::STANDING);
        file["sections"].clone()
    };
    let on_disk = sections(&path);
    let entries = on_disk["entries"]
        .as_array()
        .expect("the waiting entry is kept");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], json!(waiting));
    assert!(
        on_disk["protect"].to_string().contains(&coin),
        "the trail is kept next to it: {on_disk}"
    );
    // the entry that waits ends: its section goes, the trail's stays
    core.on_api(ApiRequest::EntryCancel { id: waiting })
        .unwrap();
    let on_disk = sections(&path);
    assert!(on_disk.get("entries").is_none(), "{on_disk}");
    assert!(on_disk["protect"].to_string().contains(&coin), "{on_disk}");
    let _ = std::fs::remove_dir_all(dir);
}

/// What the fuzzer found with seed 0xf1bbcdcb1829be45 (20,000 steps): a long entry with a stop and
/// a bigger short entry fire on the same reading, so the position nets through zero before the
/// long's fill is told to its stop. The stop is refused as it would increase a short, and the
/// bracket - as designed - finds nothing on its side to protect. A third entry then buys the
/// position back to the long side, and it asked for no stop. Nothing is missing: the long
/// position that is there belongs to the order that opened it. The fuzzer's check once took it for
/// the first entry's, whose fills the others had netted away.
#[test]
fn a_stop_is_not_owed_for_fills_that_other_orders_netted_away() {
    fuzz_tests::keep_fills(true);
    let (mut core, mut rx, coin) = desk();
    let mut long = params(&coin, true, 10.05);
    long.exchange_stop = stop_pct(2.0);
    let mut short = params(&coin, false, 10.056);
    short.cross = Some(Cross::Up);
    short.usd = Some(300.0);
    short.cap_bps = Some(80.0);
    let mut buy_back = params(&coin, true, 10.2);
    buy_back.usd = Some(600.0);
    buy_back.cap_bps = Some(80.0);
    let (long, short, buy_back) = (
        arm(&mut core, long),
        arm(&mut core, short),
        arm(&mut core, buy_back),
    );
    let mut watch = Watch::default();
    // the long fires and fills first; the short fires before anything is told of the long's fill
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.052);
    cross(&mut core, &coin, 10.06);
    pump_watching(&mut core, &mut rx, &mut watch);
    assert_eq!(
        state(&core, long),
        EntryState::Filled,
        "{}",
        reason(&core, long)
    );
    assert_eq!(
        state(&core, short),
        EntryState::Filled,
        "{}",
        reason(&core, short)
    );
    assert!(
        core.paper.position(&coin) < Decimal::ZERO,
        "the short was the bigger: {}",
        core.paper.position(&coin)
    );
    // the stop was refused as it would increase a short and was let go: nothing on its side
    assert!(!core.brackets[&long].is_active());
    assert_eq!(core.paper.triggers().count(), 0);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == Owner::Bracket(long).label()
            && e.kind == "stop"
            && e.detail.contains("closed meanwhile")));
    // the third entry takes the position back to the long side, without a stop of its own
    book(&mut core, &coin, 10.19);
    cross(&mut core, &coin, 10.21);
    pump_watching(&mut core, &mut rx, &mut watch);
    assert_eq!(
        state(&core, buy_back),
        EntryState::Filled,
        "{}",
        reason(&core, buy_back)
    );
    assert!(core.paper.position(&coin) > Decimal::ZERO);
    assert_eq!(
        core.paper.triggers().count(),
        0,
        "nobody asked for a stop here"
    );
    assert_eq!(watch.tape.position(&coin), core.paper.position(&coin));
    // the position is the third entry's; the first entry's long was netted away
    assert!(!watch.tape.holds(&coin, long));
    assert!(watch.tape.holds(&coin, buy_back));
    for id in [long, short, buy_back] {
        assert!(
            !stop_missing(&core, &watch.tape, &core.entries.map[&id]),
            "entry#{id}"
        );
    }

    // the check still bites: a position an entry built, with its stop gone and nobody told
    let (mut core, mut rx, coin) = desk();
    let mut request = params(&coin, true, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let id = arm(&mut core, request);
    let mut watch = Watch::default();
    book(&mut core, &coin, 10.04);
    cross(&mut core, &coin, 10.06);
    pump_watching(&mut core, &mut rx, &mut watch);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl).len(), 1);
    assert!(!stop_missing(&core, &watch.tape, &core.entries.map[&id]));
    core.brackets.remove(&id);
    core.alerts.clear();
    assert!(stop_missing(&core, &watch.tape, &core.entries.map[&id]));
    fuzz_tests::keep_fills(false);
}

/// Which fills make up the position a market holds now, in the order the paper exchange made them
/// (the core is told of some at once and of others through its queue, so its own books say nothing
/// of the order; the trade ids do, and `fuzz_tests::take_fills` has them). Positions net: a fill
/// against the position takes from it, and one that crosses zero opens a new position on the
/// other side. A stop protects the position its entry built (the bracket cancels itself once the
/// position is gone or flipped), so an entry is owed a stop only while its latest fill belongs to
/// the position as it stands: not when other orders took it to the other side and back.
#[derive(Default)]
struct Tape {
    net: HashMap<String, Decimal>,
    /// the fill that began the position's current stretch on its side (a fill from flat, or across
    /// zero), by its number
    since: HashMap<String, u64>,
    /// the latest fill of each entry's own order
    latest: HashMap<u32, u64>,
    count: u64,
}

impl Tape {
    fn note(&mut self, coin: &str, entry: Option<u32>, signed: Decimal) {
        let side = |d: Decimal| (d > Decimal::ZERO) as i8 - (d < Decimal::ZERO) as i8;
        self.count += 1;
        let net = self.net.entry(coin.to_string()).or_default();
        let before = side(*net);
        *net += signed;
        if side(*net) != before {
            self.since.insert(coin.to_string(), self.count);
        }
        if let Some(id) = entry {
            self.latest.insert(id, self.count);
        }
    }

    /// Takes in the fills the core has been given since the last call.
    fn absorb(&mut self, core: &Core) {
        for fill in fuzz_tests::take_fills() {
            // an entry's own order, not the exchange stop that carries its id
            let own = fill
                .cloid
                .as_ref()
                .and_then(parse_cloid)
                .filter(|(_, leg, _)| *leg != bracket::LEG_SL && *leg != bracket::LEG_TP)
                .map(|(id, _, _)| id)
                .filter(|id| core.entries.map.contains_key(id));
            let signed = if fill.is_buy { fill.sz } else { -fill.sz };
            self.note(&fill.coin, own, signed);
        }
    }

    fn position(&self, coin: &str) -> Decimal {
        self.net.get(coin).copied().unwrap_or_default()
    }

    /// Whether the entry's latest fill is part of the position `coin` holds now. A fill the tape
    /// has not seen counts as part of it: the check is then made rather than skipped.
    fn holds(&self, coin: &str, entry: u32) -> bool {
        match (self.latest.get(&entry), self.since.get(coin)) {
            (Some(fill), Some(since)) => fill >= since,
            _ => true,
        }
    }
}

/// A filled entry with a stop leaves no open position on its side without a managed stop (armed or
/// being armed), unless the user has been told why. One net position per market: a buy that only
/// reduced a short opened nothing to protect, and one whose fills other orders netted away - to
/// the other side of zero, and back with orders of their own - owns nothing of the position that
/// is there now (`Tape`).
fn stop_missing(core: &Core, tape: &Tape, entry: &BreakoutEntry) -> bool {
    if entry.config().bracket.is_none() || entry.filled().is_zero() {
        return false;
    }
    let position = core.paper.position(entry.coin());
    let on_its_side = !position.is_zero() && (position > Decimal::ZERO) == entry.config().is_buy;
    let owed = on_its_side && tape.holds(entry.coin(), entry.id());
    owed && !(core
        .brackets
        .values()
        .any(|b| b.coin() == entry.coin() && b.is_active() && b.is_long() == entry.config().is_buy)
        || core.alerts.iter().any(|a| a.message.contains("stop"))
        || core.flatten.is_some())
}

/// What a randomized run watches on the wire: every order of an entry and every fill of one.
#[derive(Default)]
struct Watch {
    orders: HashMap<u32, u32>,
    fills: u64,
    problems: Vec<String>,
    tape: Tape,
}

fn pump_watching(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, watch: &mut Watch) {
    while let Ok(message) = rx.try_recv() {
        match &message {
            CoreMsg::Exec(done) => {
                if let (Owner::Entry(id), "ioc" | "place" | "trigger") = (done.owner, done.kind) {
                    let count = watch.orders.entry(id).or_default();
                    *count += 1;
                    if *count > 1 {
                        watch
                            .problems
                            .push(format!("entry#{id} sent a second order: {}", done.detail));
                    }
                }
            }
            CoreMsg::PaperFill(fill) => {
                let owner = fill.cloid.as_ref().and_then(parse_cloid).map(|c| c.0);
                if let Some(entry) = owner.and_then(|id| core.entries.map.get(&id)) {
                    watch.fills += 1;
                    let cfg = entry.config();
                    let level = to_f64(cfg.level);
                    let px = to_f64(fill.px);
                    let beyond = if cfg.is_buy {
                        px > level * (1.0 + cfg.cap_bps / 10_000.0) + 1e-9
                    } else {
                        px < level * (1.0 - cfg.cap_bps / 10_000.0) - 1e-9
                    };
                    if beyond {
                        watch.problems.push(format!(
                            "entry#{} filled at {px}, beyond {} bps from {level}",
                            entry.id(),
                            cfg.cap_bps
                        ));
                    }
                }
            }
            _ => {}
        }
        core.handle(message);
    }
    watch.tape.absorb(core);
}

/// Random sessions on the paper core: entries of every kind on three markets whose marks and
/// books wander through the levels, with single-tick spikes, stale stretches, reconnects, guard
/// trips, user cancels, the kill switches, a lapsed dead man's switch and restarts on the same
/// standing file, sleeps and clock changes. `KERF_FUZZ_SEEDS` runs more seeds,
/// `KERF_FUZZ_STEPS` longer ones, `KERF_FUZZ_SEED=<hex>` the one a failure names and
/// `KERF_FUZZ_FIRST=<n>` starts a long run at its n-th seed (to split it over processes). The
/// sessions run on the wall clock, so a replay takes the same steps but may time out at other
/// moments.
#[test]
fn random_entry_sessions_keep_their_invariants() {
    let seeds: u64 = std::env::var("KERF_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2);
    let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(6_000);
    let first: u64 = std::env::var("KERF_FUZZ_FIRST")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let only = std::env::var("KERF_FUZZ_SEED")
        .ok()
        .and_then(|v| u64::from_str_radix(v.trim_start_matches("0x"), 16).ok());
    let seeds: Vec<u64> = match only {
        Some(seed) => vec![seed],
        None => (first..first + seeds)
            .map(|n| 0xE27A_5EED ^ n.wrapping_mul(0x9E37_79B9_7F4A_7C15))
            .collect(),
    };
    let mut totals = (0u64, 0u64, 0u64);
    for &seed in &seeds {
        let run = entry_session(seed, steps);
        totals = (totals.0 + run.0, totals.1 + run.1, totals.2 + run.2);
    }
    let seeds = seeds.len();
    println!(
        "entry sessions: {seeds} seed(s) x {steps} steps, {} entries armed, {} orders, {} fills",
        totals.0, totals.1, totals.2
    );
    assert!(
        totals.1 > 0 && totals.2 > 0,
        "the run never fired: {totals:?}"
    );
}

/// The settle time after a sleep in the randomized runs: a few dozen steps.
const SETTLE_MS: u64 = 30;

fn entry_session(seed: u64, steps: u64) -> (u64, u64, u64) {
    let mut rng = seed;
    let mut next = move || {
        rng = rng.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = rng;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    };
    let dir = temp_dir("fuzz");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let open = |path: &std::path::Path| {
        let (mut core, rx, _ui) = offline_core(4);
        core.entries.confirm = (2, 0);
        core.entries.settle_ms = SETTLE_MS;
        core.standing = StandingStore::open(path.to_path_buf());
        core.restore_entries(now_ms());
        (core, rx)
    };
    let (mut core, mut rx) = open(&path);
    fuzz_tests::keep_fills(true);
    let coins: Vec<String> = core.universe.markets[..3]
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    let mut prices: Vec<f64> = core.universe.markets[..3]
        .iter()
        .map(|m| m.ctx.unwrap().mark_px)
        .collect();
    let mut watch = Watch::default();
    let mut armed = 0u64;
    let mut orders_before_restart = 0u64;
    // entries that must never send an order from now on (canceled, expired, refused, missed)
    let mut finished_unfired: HashSet<u32> = HashSet::new();
    let fail = |what: String| -> ! {
        panic!("entry session, seed {seed:#x}: {what}\n  rerun: KERF_FUZZ_SEED={seed:#x} KERF_FUZZ_STEPS={steps} cargo test -p kerf --lib random_entry_sessions")
    };
    for (coin, px) in coins.iter().zip(&prices) {
        book(&mut core, coin, *px);
        mark(&mut core, coin, *px);
    }
    for step in 0..steps {
        let pick = (next() % coins.len() as u64) as usize;
        let coin = coins[pick].clone();
        let roll = next() % 1_000;
        let unit = (next() >> 11) as f64 / (1u64 << 53) as f64;
        match roll {
            // the market moves; the book follows the mark, a little behind
            0..=599 => {
                prices[pick] *= 1.0 + (unit - 0.5) * 0.004;
                let px = (prices[pick] * 1_000.0).round() / 1_000.0;
                if next() % 4 != 0 {
                    book(&mut core, &coin, px);
                }
                mark(&mut core, &coin, px);
            }
            // one tick far through every level, taken back by the next reading
            600..=639 => {
                let spike = prices[pick] * if next() % 2 == 0 { 1.03 } else { 0.97 };
                mark(&mut core, &coin, spike);
                mark(&mut core, &coin, prices[pick]);
            }
            640..=759 => {
                let is_buy = next() % 2 == 0;
                let natural = next() % 4 != 0;
                let up = is_buy == natural;
                let away = 0.0008 + unit * 0.004;
                let level = prices[pick] * if up { 1.0 + away } else { 1.0 - away };
                let mut request = params(&coin, is_buy, level);
                request.cross = Some(if up { Cross::Up } else { Cross::Down });
                request.usd = Some(20.0 + (next() % 3_000) as f64);
                request.cap_bps = Some([1.0, 10.0, 20.0, 80.0][(next() % 4) as usize]);
                if next() % 2 == 0 {
                    request.style = EntryStyle::Limit;
                    request.rest_s = Some(1.0 + (next() % 3) as f64);
                }
                if next() % 3 == 0 {
                    request.expires_in_s = Some(1.0 + (next() % 2) as f64);
                }
                if request.style == EntryStyle::Ioc && next() % 4 == 0 {
                    request.trigger = TriggerMode::Exchange;
                }
                if next() % 2 == 0 {
                    request.exchange_stop = stop_pct(0.5 + unit * 3.0);
                    if next() % 3 == 0 {
                        request.usd = None;
                        request.risk_usd = Some(2.0 + (next() % 40) as f64);
                    }
                }
                if core.on_api(ApiRequest::EntryStart(request)).is_ok() {
                    armed += 1;
                }
            }
            760..=789 => {
                let ids: Vec<u32> = core.entries.map.keys().copied().collect();
                if let Some(id) = ids.get((next() % ids.len().max(1) as u64) as usize) {
                    let _ = core.on_api(ApiRequest::EntryCancel { id: *id });
                }
            }
            790..=809 => {
                let ids: Vec<u32> = core.entries.map.keys().copied().collect();
                if let Some(id) = ids.get((next() % ids.len().max(1) as u64) as usize) {
                    let level = prices[pick] * (1.0 + (unit - 0.5) * 0.01);
                    let _ = core.on_api(ApiRequest::EntryMove { id: *id, level });
                }
            }
            810..=819 => {
                core.on_api(ApiRequest::CancelAll).unwrap();
            }
            820..=824 => {
                core.on_api(ApiRequest::FlattenAll {
                    sell_spot: Some(false),
                })
                .unwrap();
            }
            825..=834 => {
                let _ = core.on_api(ApiRequest::CancelMarket { coin: coin.clone() });
            }
            // the feed of one market dies; a later book brings it back
            835..=854 => {
                let now = now_ms();
                core.book_rx.insert(coin.clone(), now - 20_000);
                core.ctx_rx.remove(&coin);
                core.refresh_stale(now);
            }
            855..=864 => {
                core.on_ws(WsEvent::Disconnected("reset".into()));
                core.on_ws(WsEvent::Connected);
            }
            865..=884 => {
                let command = match next() % 3 {
                    0 => GuardCmd::SetReduceOnly {
                        coin: coin.clone(),
                        on: true,
                    },
                    1 => GuardCmd::CancelOrders { coin: coin.clone() },
                    _ => GuardCmd::Resume { coin: coin.clone() },
                };
                core.run_guard(vec![command]);
            }
            885..=894 => {
                core.reduce_only.remove(&coin);
                core.run_guard(vec![GuardCmd::Resume { coin: coin.clone() }]);
            }
            // the desk hung past the dead man's switch deadline
            895..=899 => {
                core.dms.armed_until = Some(now_ms() - 5_000);
            }
            900..=909 => {
                let ids: Vec<u32> = core.entries.map.keys().copied().collect();
                for id in ids {
                    let _ = core.on_api(ApiRequest::Dismiss { id });
                }
            }
            // a restart on the same folder, with whatever was in flight lost
            910..=919 => {
                pump_watching(&mut core, &mut rx, &mut watch);
                let fired: usize = core
                    .entries
                    .map
                    .values()
                    .filter(|e| e.snapshot().fired_ms.is_some() && !e.is_terminal())
                    .count();
                orders_before_restart += watch.orders.values().map(|n| u64::from(*n)).sum::<u64>();
                watch.orders.clear();
                // the paper exchange of the new session starts empty
                watch.tape = Tape::default();
                finished_unfired.clear();
                let waiting_before = core.entries.map.values().filter(|e| e.is_waiting()).count();
                // exchange triggers on the paper exchange: they come back canceled, never placed again
                let followed = core
                    .entries
                    .map
                    .values()
                    .filter(|e| e.saved().is_some_and(|s| s.trigger_cloid.is_some()))
                    .count();
                drop(core);
                (core, rx) = open(&path);
                let interrupted = core
                    .entries
                    .map
                    .values()
                    .filter(|e| e.state() == EntryState::Interrupted)
                    .count();
                if interrupted != fired {
                    fail(format!(
                        "step {step}: {fired} entries had fired before the restart, {interrupted} came back as interrupted"
                    ));
                }
                let back = core.entries.map.len();
                if back != waiting_before + fired + followed {
                    fail(format!(
                        "step {step}: {waiting_before} waiting + {fired} fired + {followed} on the exchange before the restart, {back} after"
                    ));
                }
                let dropped = core
                    .entries
                    .map
                    .values()
                    .filter(|e| e.reason().contains("paper exchange, which starts empty"))
                    .count();
                if dropped != followed {
                    fail(format!(
                        "step {step}: {followed} exchange triggers before the restart, {dropped} said dropped after"
                    ));
                }
                for (coin, px) in coins.iter().zip(&prices) {
                    book(&mut core, coin, *px);
                }
            }
            // the machine sleeps for two hours (the next price or tick finds the gap), and the
            // prices are elsewhere when it wakes
            920..=924 => {
                std::thread::sleep(Duration::from_millis(2));
                core.entries.last_tick_ms = Some(now_ms() - 7_200_000);
                for price in prices.iter_mut() {
                    *price *= 1.0 + (unit - 0.5) * 0.04;
                }
            }
            // the clock is set back an hour
            925..=927 => {
                std::thread::sleep(Duration::from_millis(2));
                core.entries.last_tick_ms = Some(now_ms() + 3_600_000);
            }
            _ => core.on_tick(),
        }
        pump_watching(&mut core, &mut rx, &mut watch);
        if !watch.problems.is_empty() {
            fail(format!("step {step}: {}", watch.problems.join("; ")));
        }
        let woke = core.entries.woke_ms;
        for (id, entry) in &core.entries.map {
            // nothing fires on what arrives in the settle time after a sleep or a clock change
            // (an exchange trigger fires on the exchange's price, whatever the desk did)
            let fired = entry
                .snapshot()
                .fired_ms
                .filter(|_| entry.config().trigger == TriggerMode::Local);
            if let (Some(fired), Some(woke)) = (fired, woke) {
                if fired >= woke && fired < woke + SETTLE_MS {
                    fail(format!(
                        "step {step}: entry#{id} fired {} ms after the desk woke up",
                        fired - woke
                    ));
                }
            }
            let sent = watch.orders.get(id).copied().unwrap_or(0);
            // an entry that ended without firing, or came back from a restart already fired,
            // never sends anything
            let silent = matches!(
                entry.state(),
                EntryState::Canceled
                    | EntryState::Expired
                    | EntryState::Missed
                    | EntryState::Interrupted
            ) && entry.filled().is_zero();
            if silent && !entry.has_sent() {
                if sent > 0 {
                    fail(format!(
                        "step {step}: entry#{id} is {:?} and sent {sent} order(s)",
                        entry.state()
                    ));
                }
                finished_unfired.insert(*id);
            } else if finished_unfired.contains(id) && sent > 0 {
                fail(format!("step {step}: entry#{id} fired after it had ended"));
            }
            if entry.filled() > entry.config().total_sz {
                fail(format!("step {step}: entry#{id} filled more than its size"));
            }
            let position = core.paper.position(entry.coin());
            if watch.tape.position(entry.coin()) != position {
                fail(format!(
                    "step {step}: the fuzzer's tape holds {} {}, the paper exchange {position}",
                    watch.tape.position(entry.coin()),
                    entry.coin()
                ));
            }
            if stop_missing(&core, &watch.tape, entry) {
                fail(format!(
                    "step {step}: entry#{id} filled {} with a stop configured, and no stop is managed for it",
                    entry.filled()
                ));
            }
        }
        // what is on disk is exactly what still waits or works
        let on_disk = saved(&core).len();
        if on_disk != core.entries_open() {
            fail(format!(
                "step {step}: {on_disk} entries on disk, {} open",
                core.entries_open()
            ));
        }
    }
    fuzz_tests::keep_fills(false);
    let orders = orders_before_restart + watch.orders.values().map(|n| u64::from(*n)).sum::<u64>();
    let _ = std::fs::remove_dir_all(dir);
    (armed, orders, watch.fills)
}

fn exchange_params(coin: &str, level: f64) -> EntryParams {
    let mut request = params(coin, true, level);
    request.trigger = TriggerMode::Exchange;
    request
}

fn entry_view(core: &Core, id: u32) -> Value {
    core.entries_view()
        .into_iter()
        .find(|e| e["id"] == id)
        .unwrap_or(Value::Null)
}

/// Exchange trigger mode on paper: the stop-entry rests on the exchange from the moment it is
/// armed, the desk's own readings do not fire it, the book through the level does, and its fills
/// arm the exchange stop for what filled.
#[test]
fn exchange_trigger_rests_fires_and_arms_the_stop() {
    let (mut core, mut rx, coin) = desk();
    let mut request = exchange_params(&coin, 10.05);
    request.exchange_stop = stop_pct(2.0);
    let started = core.on_api(ApiRequest::EntryStart(request)).unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(started["trigger_mode"], json!("exchange"), "{started}");
    assert!(
        started["notice"]
            .as_str()
            .is_some_and(|n| n.contains("only while KERF runs")),
        "{started}"
    );
    assert_eq!(state(&core, id), EntryState::Armed);
    assert!(
        saved(&core)[0]["trigger_cloid"].is_string(),
        "its id is on disk before it is sent"
    );
    pump(&mut core, &mut rx);
    let resting: Vec<_> = core
        .paper
        .triggers()
        .map(|t| {
            (
                t.trigger_px,
                t.limit_px,
                t.sz,
                t.tpsl,
                t.is_buy,
                t.reduce_only,
            )
        })
        .collect();
    assert_eq!(
        resting,
        vec![(d("10.05"), d("10.07"), d("19.9"), Tpsl::Sl, true, false)]
    );
    let view = entry_view(&core, id);
    assert_eq!(
        (&view["state"], &view["on_exchange"], &view["trigger_mode"]),
        (&json!("armed"), &json!(true), &json!("exchange")),
        "{view}"
    );
    assert!(log_has(&core, id, "placed") && log_has(&core, id, "resting"));
    // the stop-entry is no local order and no working engine: a cancel of the market's orders
    // from the table does not count it, the desk's readings do not fire it
    assert_eq!(orders_of(&core, id), 0);
    cross(&mut core, &coin, 10.06);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(state(&core, id), EntryState::Armed);
    assert!(core.paper.position(&coin).is_zero());

    // the book goes through the level: the paper exchange fires it within its limit
    book(&mut core, &coin, 10.05);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    let filled = core.entries.map[&id].filled();
    assert!(filled > Decimal::ZERO);
    assert_eq!(core.paper.position(&coin), filled);
    assert!(core.paper.positions()[&coin].entry_px <= 10.07 + 1e-9);
    assert!(
        core.paper.triggers().all(|t| t.reduce_only),
        "the stop-entry is gone"
    );
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(filled, false)]);
    assert!(log_has(&core, id, "fired"));
    assert!(saved(&core).is_empty());
}

/// CANCEL ALL takes the stop-entry off the exchange: nothing opens when the price goes through.
#[test]
fn cancel_all_takes_the_exchange_trigger_off() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, exchange_params(&coin, 10.05));
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.triggers().count(), 1);
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.triggers().count(), 0);
    assert_eq!(state(&core, id), EntryState::Canceled);
    book(&mut core, &coin, 10.1);
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&coin).is_zero());
    assert!(saved(&core).is_empty());
}

/// A stop-entry is refused where no trigger order can rest, and with a resting limit.
#[test]
fn exchange_trigger_refusals() {
    let (mut core, _rx, coin) = desk();
    let mut request = exchange_params(&coin, 10.05);
    request.style = EntryStyle::Limit;
    let error = core.on_api(ApiRequest::EntryStart(request)).unwrap_err();
    assert!(error.contains("needs the local trigger"), "{error}");
    core.reduce_only.insert(coin.clone());
    let error = core
        .on_api(ApiRequest::EntryStart(exchange_params(&coin, 10.05)))
        .unwrap_err();
    assert!(error.contains("reduce-only"), "{error}");
    assert_eq!(core.paper.triggers().count(), 0);
}

/// The HIP-3 Guard pausing the market pulls a resting stop-entry.
#[test]
fn guard_pause_pulls_the_exchange_trigger() {
    let (mut core, mut rx, coin) = desk();
    let id = arm(&mut core, exchange_params(&coin, 10.05));
    pump(&mut core, &mut rx);
    core.run_guard(vec![GuardCmd::CancelOrders { coin: coin.clone() }]);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Canceled,
        "{}",
        reason(&core, id)
    );
    assert!(reason(&core, id).contains("its trigger was canceled"));
    assert_eq!(core.paper.triggers().count(), 0);
}

/// A restart on paper: the paper exchange starts empty, so the trigger it held is gone, and the
/// entry says so instead of following nothing.
#[test]
fn paper_restart_drops_the_exchange_trigger() {
    let dir = temp_dir("exchange-restart");
    let path = crate::standing::standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, coin) = desk();
    core.standing = StandingStore::open(path.clone());
    arm(&mut core, exchange_params(&coin, 10.05));
    pump(&mut core, &mut rx);
    drop(core);
    let (core, _rx) = restarted(&path);
    let entry = core
        .entries
        .map
        .values()
        .next()
        .expect("the entry comes back");
    assert_eq!(entry.state(), EntryState::Canceled);
    assert!(
        entry
            .reason()
            .contains("paper exchange, which starts empty"),
        "{}",
        entry.reason()
    );
    assert!(saved(&core).is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// A trigger an earlier session placed (another session tag in its client id), followed after
/// the restart: its fill reaches the entry and sizes the entry's stop, its final status ends it.
#[test]
fn followed_trigger_of_an_earlier_session_gets_its_fills() {
    let (mut core, mut rx, coin) = desk();
    // the position the trigger opened while the desk was away (the stop needs one to reduce)
    core.send_ioc(Owner::Manual, &coin, true, d("19.9"), false)
        .unwrap();
    pump(&mut core, &mut rx);
    let spec = core.market_spec(&coin).unwrap();
    let earlier = hl_engines::current_cloid_session().wrapping_add(1);
    let cloid = hl_engines::make_cloid_tagged(3, hl_engines::breakout::LEG_ORDER, 1, earlier);
    let mut cfg = EntryConfig::new(coin.clone(), true, Cross::Up, d("10.05"), d("19.9"));
    cfg.trigger = TriggerMode::Exchange;
    cfg.bracket = stop_pct(2.0);
    let saved_entry = SavedEntry {
        id: 3,
        cfg: cfg.clone(),
        created_ms: now_ms(),
        fired_ms: None,
        trigger_cloid: Some(cloid.to_hex()),
    };
    let id = 40;
    let entry = BreakoutEntry::restore(id, saved_entry, spec.clone(), now_ms());
    assert!(entry.is_armed());
    core.entries.map.insert(id, entry);
    core.brackets
        .insert(id, Bracket::new(id, spec, true, cfg.bracket.unwrap()));
    assert_eq!(core.entry_holding(&cloid), Some(id));
    assert!(core.keeps_earlier_trigger(&cloid));
    let fill = Fill {
        coin: coin.clone(),
        oid: 9,
        cloid: Some(cloid),
        tid: 777_001,
        px: d("10.06"),
        sz: d("19.9"),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    pump(&mut core, &mut rx);
    assert_eq!(
        state(&core, id),
        EntryState::Filled,
        "{}",
        reason(&core, id)
    );
    assert_eq!(core.entries.map[&id].filled(), d("19.9"));
    assert_eq!(stops_of(&core, &coin, Tpsl::Sl), vec![(d("19.9"), false)]);
    // a final of the old id still finds it (and changes nothing now)
    core.route_order_final(cloid, d("19.9"), now_ms());
    assert_eq!(state(&core, id), EntryState::Filled);
}
