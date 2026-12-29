// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tests of the panic epoch, the sweep and the feed watchdog (see `core_panic.rs`).

use super::*;
use tokio::sync::oneshot::error::TryRecvError;

fn chase_params(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

/// A paper desk with a live-looking book on its first market (about 10).
fn desk() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String) {
    let (mut core, rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    (core, rx, coin)
}

fn start_chase(core: &mut Core, coin: &str) -> u32 {
    core.on_api(ApiRequest::ChaseStart(chase_params(coin, 300.0)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32
}

fn place(core: &Core, coin: &str, reduce_only: bool, tif: Tif) -> ExecCmd {
    ExecCmd::Place {
        req_id: 990_001,
        coin: coin.to_string(),
        asset: core.universe.get(coin).unwrap().asset_id,
        is_buy: true,
        px: Decimal::new(99, 1),
        sz: Decimal::new(5, 0),
        tif,
        reduce_only,
        cloid: make_cloid(1, 0, 990_001),
    }
}

/// A request sent the way the API layer sends a stamped one; the core's answer.
fn stamped(core: &mut Core, epoch: u64, inner: ApiRequest) -> Result<Value, String> {
    let (reply, mut response) = oneshot::channel();
    core.handle(CoreMsg::Api(
        ApiRequest::Stamped {
            epoch,
            inner: Box::new(inner),
        },
        reply,
    ));
    match response.try_recv() {
        Ok(answer) => answer,
        Err(TryRecvError::Empty) => panic!("the core kept the reply"),
        Err(TryRecvError::Closed) => panic!("the core dropped the reply"),
    }
}

fn resting(core: &Core, coin: &str) -> usize {
    core.paper.orders().filter(|o| o.coin == coin).count()
}

#[test]
fn the_epoch_only_grows_and_cancel_all_reports_it() {
    let (mut core, mut rx, _coin) = desk();
    assert_eq!(core.panic.epoch(), 0);
    let first = core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(first["epoch"], 1);
    let second = core
        .on_api(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .unwrap();
    assert_eq!(second["epoch"], 2);
    pump(&mut core, &mut rx);
    let view = core.panic.view();
    assert_eq!(view["epoch"], 2);
    assert_eq!(view["last"], "FLATTEN ALL");
}

/// An engine that existed when the switch was pressed places nothing that could add exposure;
/// what takes risk off, a pair's hedge, a click and an engine started afterwards are not held.
#[test]
fn an_engine_from_before_the_switch_adds_nothing() {
    let (mut core, mut rx, coin) = desk();
    let old = start_chase(&mut core, &coin);
    pump(&mut core, &mut rx);
    let open = place(&core, &coin, false, Tif::Alo);
    assert_eq!(
        core.panic_barrier(Owner::Chase(old), &open),
        None,
        "no switch pressed yet"
    );
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);

    let refused = core.panic_barrier(Owner::Chase(old), &open).unwrap();
    assert!(refused.starts_with(PANIC_BARRIER), "{refused}");
    assert!(refused.contains("CANCEL ALL"), "{refused}");
    for owner in [
        Owner::Ladder(old),
        Owner::Router(old),
        Owner::Twap(old),
        Owner::Entry(old),
        Owner::Iceberg(old),
        Owner::Reverse(old),
    ] {
        assert!(core.panic_barrier(owner, &open).is_some(), "{owner:?}");
    }
    // what reduces risk always passes
    let close = place(&core, &coin, true, Tif::Ioc);
    assert_eq!(core.panic_barrier(Owner::Chase(old), &close), None);
    let cancel = ExecCmd::Cancel {
        req_id: 1,
        coin: coin.clone(),
        asset: 0,
        oid: 7,
    };
    assert_eq!(core.panic_barrier(Owner::Chase(old), &cancel), None);
    // a pair that is not opening (none here) hedges and closes; a click is the person's
    let hedge = place(&core, &coin, false, Tif::Ioc);
    assert_eq!(core.panic_barrier(Owner::Pair(old), &hedge), None);
    assert_eq!(core.panic_barrier(Owner::Pair(old), &open), None);
    assert_eq!(core.panic_barrier(Owner::Manual, &open), None);
    assert_eq!(core.panic_barrier(Owner::Guard, &open), None);
    assert_eq!(core.panic.view()["dropped"], 7);

    // the command really is stopped where orders are sent: nothing reaches the book
    let before = resting(&core, &coin);
    core.exec(Owner::Chase(old), open.clone());
    pump(&mut core, &mut rx);
    assert_eq!(resting(&core, &coin), before);

    // an engine started after the switch belongs to the new epoch
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    let new = start_chase(&mut core, &coin);
    assert!(new > old);
    assert_eq!(core.panic_barrier(Owner::Chase(new), &open), None);
    pump(&mut core, &mut rx);
    assert!(resting(&core, &coin) > before, "the new Smart Maker quotes");
}

/// A request the automation API admitted before the switch and delivered after it starts nothing.
/// The same request stamped with the current epoch runs; one that only reduces risk always runs.
#[test]
fn a_request_from_before_the_switch_opens_nothing() {
    let (mut core, mut rx, coin) = desk();
    let admitted = core.panic.epoch();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));

    let refused = stamped(
        &mut core,
        admitted,
        ApiRequest::ChaseStart(chase_params(&coin, 300.0)),
    )
    .unwrap_err();
    assert!(refused.starts_with(PANIC_BARRIER), "{refused}");
    assert!(core.chases.values().all(|c| c.is_terminal()));
    assert_eq!(resting(&core, &coin), 0);
    // wrapped as the API wraps it: the same
    let refused = stamped(
        &mut core,
        admitted,
        ApiRequest::Ext {
            label: "bot".into(),
            cap_usd: 10_000.0,
            inner: Box::new(ApiRequest::ChaseStart(chase_params(&coin, 300.0))),
            source: None,
        },
    )
    .unwrap_err();
    assert!(refused.starts_with(PANIC_BARRIER), "{refused}");
    assert_eq!(core.panic.view()["dropped"], 2);
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.result.starts_with(PANIC_BARRIER)),
        "the drop is in the execution log"
    );

    // what takes risk off is never dropped, whatever its epoch
    assert!(stamped(&mut core, admitted, ApiRequest::CancelAll).is_ok());
    // decided in the epoch in force: runs
    let now_epoch = core.panic.epoch();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    let started = stamped(
        &mut core,
        now_epoch,
        ApiRequest::ChaseStart(chase_params(&coin, 300.0)),
    );
    assert!(started.is_ok(), "{started:?}");
}

/// A copied order decided before the follower's switch keeps the part that closes and loses the
/// part that opens.
#[test]
fn a_copied_order_from_before_the_switch_only_closes() {
    let (mut core, mut rx, coin) = desk();
    let decided_in = core.panic.epoch();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    let order = CopyOrderParams {
        coin: coin.clone(),
        is_buy: true,
        reduce_sz: 0.0,
        open_sz: 5.0,
        slippage_bps: 50.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "copy of 0xleader".into(),
    };
    let answer = stamped(&mut core, decided_in, ApiRequest::CopyOrder(order.clone())).unwrap();
    assert_eq!(answer["sent"].as_array().map(Vec::len), Some(0), "{answer}");
    assert!(
        answer["skipped"].to_string().contains(PANIC_BARRIER),
        "{answer}"
    );
    pump(&mut core, &mut rx);
    assert!(core.position_of(&coin).is_zero());
    // the same order decided after the switch opens
    let epoch = core.panic.epoch();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    let answer = stamped(&mut core, epoch, ApiRequest::CopyOrder(order)).unwrap();
    assert_eq!(answer["sent"].as_array().map(Vec::len), Some(1), "{answer}");
}

/// An Anti-Snipe action starts an epoch (a bot's intent from before the move is dropped) and does
/// not end its engines: they quote again when the hold is over.
#[test]
fn anti_snipe_starts_an_epoch_and_keeps_its_engines() {
    let (mut core, mut rx, coin) = desk();
    let id = start_chase(&mut core, &coin);
    pump(&mut core, &mut rx);
    let admitted = core.panic.epoch();
    core.snipe_pause(2, "BTC shock", now_ms()).unwrap();
    assert_eq!(core.panic.epoch(), admitted + 1);
    assert_eq!(core.panic.view()["last"], "Anti-Snipe");
    let open = place(&core, &coin, false, Tif::Alo);
    assert_eq!(
        core.panic_barrier(Owner::Chase(id), &open),
        None,
        "the hold is the engines' own pause, not the end of them"
    );
    assert!(core.panic.view()["verify"].is_null(), "no sweep for a hold");
    let refused = stamped(
        &mut core,
        admitted,
        ApiRequest::ChaseStart(chase_params(&coin, 300.0)),
    )
    .unwrap_err();
    assert!(refused.starts_with(PANIC_BARRIER), "{refused}");
}

/// CANCEL ALL puts the automation API on PAUSE BOTS when it is on, and leaves the switch alone
/// when it is off.
#[test]
fn the_switch_pauses_the_bots() {
    let (mut core, mut rx, _coin) = desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert!(!core.ext_flags.is_paused(), "API off: nothing to pause");

    let (mut core, mut rx, _coin) = desk();
    core.ext_flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert!(core.ext_flags.is_paused());
    assert!(core
        .alerts
        .iter()
        .any(|a| a.message.contains("RESUME BOTS")));
}

fn order(oid: u64, cloid: Option<Cloid>, t_ms: u64, trigger: bool, reduce_only: bool) -> OrderView {
    let hex = cloid.map(|c| c.to_hex());
    OrderView {
        oid,
        coin: "BTC".into(),
        is_buy: true,
        px: "100".into(),
        sz: "1".into(),
        orig_sz: "1".into(),
        owner: owner_of_cloid(hex.as_deref()),
        reduce_only,
        t_ms,
        trigger_px: trigger.then(|| "90".to_string()),
        tpsl: trigger.then(|| "sl".to_string()),
        cloid,
    }
}

/// What the sweep cancels again: everything the switch was meant to remove and nothing else.
#[test]
fn the_sweep_tells_survivors_from_what_stays() {
    let panic_ms = 1_000_000;
    let floor = 10;
    let orders = vec![
        // an engine's order from before the press
        order(1, Some(make_cloid(4, 0, 1)), panic_ms - 5_000, false, false),
        // the same engine's order renewed by a modify that landed after the cancel: its time is new
        order(
            2,
            Some(make_cloid(4, 0, 2)),
            panic_ms + 60_000,
            false,
            false,
        ),
        // a click from before the press, and another app's order from before it
        order(3, Some(make_cloid(0, 0, 3)), panic_ms - 100, false, false),
        order(4, None, panic_ms - 100, false, false),
        // an exchange stop, a take-profit rung of a stop: they protect the position and stay
        order(
            5,
            Some(make_cloid(4, bracket::LEG_SL, 5)),
            panic_ms - 9_000,
            true,
            true,
        ),
        order(
            6,
            Some(make_cloid(4, bracket::LEG_TP, 6)),
            panic_ms - 9_000,
            false,
            true,
        ),
        // placed by hand after the press, and by an engine of the new epoch
        order(
            7,
            Some(make_cloid(0, 0, 7)),
            panic_ms + 30_000,
            false,
            false,
        ),
        order(
            8,
            Some(make_cloid(12, 0, 8)),
            panic_ms + 30_000,
            false,
            false,
        ),
        // a stop-entry trigger (not reduce-only) from before the press would open a position
        order(9, Some(make_cloid(5, 0, 9)), panic_ms - 100, true, false),
    ];
    let mut left: Vec<u64> = panic_desk::sweep_leftovers(&orders, panic_ms, floor)
        .into_iter()
        .map(|(_, oid)| oid)
        .collect();
    left.sort_unstable();
    assert_eq!(left, vec![1, 2, 3, 4, 9]);
}

/// The sweep on the paper exchange: an order that is on the book after CANCEL ALL (it lost a race
/// the desk could not see) is canceled again, and the next look finds the book clean.
#[test]
fn the_sweep_cancels_a_survivor_and_verifies() {
    let (mut core, mut rx, coin) = desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.panic.view()["verify"]["state"], "checking");
    // an order that lands right after the press, as one in flight would
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.clone(),
        is_buy: true,
        px: 9.5,
        usd: 50.0,
        reduce_only: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(resting(&core, &coin), 1);

    std::thread::sleep(Duration::from_millis(750));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(resting(&core, &coin), 0, "canceled again by the sweep");
    let view = core.panic.view();
    assert_eq!(view["verify"]["state"], "retrying", "{view}");
    assert_eq!(view["verify"]["canceled"], 1);

    std::thread::sleep(Duration::from_millis(950));
    core.on_tick();
    pump(&mut core, &mut rx);
    let view = core.panic.view();
    assert_eq!(view["verify"]["state"], "clean", "{view}");
    assert_eq!(view["verify"]["rounds"], 2);
    assert_eq!(view["verify"]["left"], 0);
    assert!(core.exec_log.iter().any(|e| e.detail
        == "CANCEL ALL checked, simulated: 1 order(s) were canceled again, nothing of it is left"));
    assert!(
        !core
            .exec_log
            .iter()
            .any(|e| e.detail.contains("on the exchange") || e.detail.contains("REST")),
        "PAPER asked no exchange"
    );
}

/// A book that is already clean is verified on the first look, with nothing canceled.
#[test]
fn a_clean_book_is_verified_at_once() {
    let (mut core, mut rx, coin) = desk();
    start_chase(&mut core, &coin);
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(750));
    core.on_tick();
    pump(&mut core, &mut rx);
    let view = core.panic.view();
    assert_eq!(view["verify"]["state"], "clean", "{view}");
    assert_eq!(view["verify"]["canceled"], 0);
    assert_eq!(view["verify"]["rounds"], 1);
}

/// Six failed reads of the exchange: the switch is reported unverified, loudly.
#[test]
fn a_sweep_that_cannot_read_the_exchange_says_so() {
    let (mut core, mut rx, _coin) = desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    for _ in 0..6 {
        core.on_panic_sweep(PanicSnapshot {
            epoch: core.panic.epoch.load(AtomicOrdering::SeqCst),
            whole: true,
            requested_ms: now_ms(),
            orders: None,
            unread: vec![String::new()],
            unanswered: Vec::new(),
            last: true,
        });
    }
    let view = core.panic.view();
    assert_eq!(view["verify"]["state"], "unverified", "{view}");
    assert!(core
        .alerts
        .iter()
        .any(|a| a.level == AlertLevel::Critical && a.message.contains("could not be asked")));
}

/// A socket that is open and silent: live engines are held under STALE_FEED and stay held after
/// the reconnect until both REST reads asked for after it have answered.
#[test]
fn a_silent_feed_holds_live_engines_until_the_rest_resync() {
    let (mut core, _rx, coin) = desk();
    core.offline = false;
    core.exec_mode = ExecMode::Live;
    core.user = Some(Address([7u8; 20]));
    let t0 = now_ms();
    assert_eq!(core.staleness(&coin, t0), None);

    // five seconds without a message on a connected socket
    core.last_ws_rx_ms = t0 - 6_000;
    core.feed_watchdog(t0);
    assert_eq!(core.watchdog.trips, 1);
    assert!(core.watchdog.hold.is_some());
    assert!(
        core.gap_started_ms.is_some(),
        "the gap starts with the silence"
    );
    assert!(core
        .alerts
        .iter()
        .any(|a| a.level == AlertLevel::Critical && a.message.starts_with("STALE_FEED")));
    // the same silence is acted on once
    core.feed_watchdog(t0 + 100);
    assert_eq!(core.watchdog.trips, 1);

    // the socket comes back and the book is fresh again: still held
    // (offline from here on: the reads the reconnect asks for must not leave the test)
    core.offline = true;
    core.ws_connected = false;
    core.on_ws_event(WsEvent::Connected, t0 + 400);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    core.fills_snapshot_seen = true;
    let why = core.staleness(&coin, now_ms()).unwrap();
    assert!(why.starts_with("STALE_FEED"), "{why}");
    assert!(
        why.contains("open orders") && why.contains("account"),
        "{why}"
    );
    assert!(core.require_fresh(&coin, now_ms()).is_err());

    // an answer asked for before the reconnect proves nothing
    core.watchdog_synced(true, t0 + 300, t0 + 500);
    core.watchdog_synced(false, t0 + 300, t0 + 500);
    assert!(core.watchdog.hold.is_some());
    // the open orders, asked for after it: half
    core.watchdog_synced(true, t0 + 450, t0 + 600);
    let why = core.staleness(&coin, now_ms()).unwrap();
    assert!(
        !why.contains("open orders") && why.contains("account"),
        "{why}"
    );
    // the account too: released
    core.watchdog_synced(false, t0 + 450, t0 + 700);
    assert!(core.watchdog.hold.is_none());
    let view = core.watchdog.view(now_ms(), &core.beacon);
    assert_eq!(view["state"], "ok");
    assert_eq!(view["trips"], 1);
    assert!(view["last_recovery_ms"].as_u64().is_some());
}

/// Paper has nothing to re-read: the silent socket is dropped and opened again, the stale-data
/// guard holds the engines until books arrive, and no REST hold is set.
#[test]
fn a_silent_feed_on_paper_reconnects_without_a_rest_hold() {
    let (mut core, _rx, coin) = desk();
    core.offline = false;
    let t0 = now_ms();
    core.last_ws_rx_ms = t0 - 6_000;
    core.feed_watchdog(t0);
    assert_eq!(core.watchdog.trips, 1);
    assert!(core.watchdog.hold.is_none());
    assert!(core
        .staleness(&coin, t0)
        .unwrap()
        .contains("no market data"));
}
