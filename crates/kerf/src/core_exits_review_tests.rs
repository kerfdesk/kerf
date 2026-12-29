// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second look at the waits CANCEL ALL and FLATTEN ALL got in `core_exits_tests.rs`: what bounds each
//! of them, what they wait for that will never come, and what they take off that is not theirs.

use super::super::core_bot_asks_tests::{grant, Live, ASSET};
use super::super::mock_chaos_tests::{desk_on, stop};
use super::super::regression_tests::{account_update, iocs_out, position_view};
use super::*;
use crate::bots::BotMode;
use crate::mock_exchange::{MockExchange, HIP3_DEX, HIP3_STANDARD_COIN};

type Rx = mpsc::UnboundedReceiver<CoreMsg>;

fn dex(name: &str, index: u32) -> hip3::DexInfo {
    hip3::DexInfo {
        name: name.into(),
        full_name: name.into(),
        deployer: None,
        index,
        loaded: true,
    }
}

/// A LIVE core with no network behind it: a market of Hyperliquid's own perps, one of `xyz`.
fn live_desk() -> (Core, Rx, String, String) {
    let (mut core, rx, _ui) = offline_core(8);
    core.universe.dexs = vec![dex("", 0), dex("xyz", 1)];
    let on = |core: &Core, dex: &str| {
        let found = core.universe.markets.iter().find(|m| m.dex == dex);
        found.map(|m| m.coin.clone()).unwrap()
    };
    let (main, hip) = (on(&core, ""), on(&core, "xyz"));
    for coin in [&main, &hip] {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
    }
    core.exec_mode = ExecMode::Live;
    core.user = Some(Address([7; 20]));
    (core, rx, main, hip)
}

fn resting(coin: &str, oid: u64, t_ms: u64) -> OrderView {
    OrderView {
        coin: coin.to_string(),
        oid,
        is_buy: true,
        px: "9.9".into(),
        sz: "5".into(),
        orig_sz: "5".into(),
        owner: "external".into(),
        reduce_only: false,
        t_ms,
        trigger_px: None,
        tpsl: None,
        cloid: None,
    }
}

/// The running sweep's next look, answered in full with `orders`.
fn look(core: &mut Core, orders: Vec<OrderView>) {
    let sweep = core.panic.sweep.as_ref().expect("a sweep");
    let snapshot = PanicSnapshot {
        epoch: sweep.epoch,
        requested_ms: now_ms(),
        orders: Some(orders),
        unread: Vec::new(),
        unanswered: core.panic_unanswered(sweep.started_ms),
        whole: true,
        last: true,
    };
    core.on_panic_sweep(snapshot);
}

fn verify(core: &Core) -> Value {
    core.panic.view()["verify"].clone()
}

/// A run whose closing rounds went to `closed` and are spent.
fn spent_run(core: &mut Core, started_ms: u64, closed: &[&str], caps_bps: Vec<f64>) {
    core.flatten = Some(Flatten {
        started_ms,
        sweeps: vec![started_ms + 1_000],
        held: HashSet::new(),
        looked_ms: started_ms,
        closing: closed.iter().map(|c| (c.to_string(), started_ms)).collect(),
        unanswered: HashMap::new(),
        sends: caps_bps.len() as u32,
        refunded: 0,
        refused_429: 0,
        step: caps_bps.len(),
        caps_bps,
        anchors: HashMap::new(),
        reason: "FLATTEN ALL",
        first_done: true,
        flat_ms: None,
        dust: HashSet::new(),
        unread_asked_ms: started_ms,
        stale_from_ms: started_ms,
        found: Vec::new(),
    });
}

fn read(core: &mut Core, at: u64, positions: Vec<PositionView>, dexs: &[&str]) {
    core.handle(CoreMsg::Account(account_update(
        at,
        positions,
        dexs,
        dexs.len() > 1,
    )));
}

fn said(core: &Core, word: &str) -> usize {
    let told = core.alerts.iter().filter(|a| a.message.contains(word));
    told.count()
}

/// A bid the rate guard holds back, as a click during the exchange's push-back is.
fn held_bid(core: &mut Core, coin: &str) {
    core.limiter.on_rate_limited(now_ms());
    let asset = core.universe.get(coin).unwrap().asset_id;
    for req_id in [770_001, 770_002] {
        core.exec(
            Owner::Manual,
            ExecCmd::Place {
                req_id,
                coin: coin.to_string(),
                asset,
                is_buy: true,
                px: Decimal::from(9),
                sz: Decimal::from(5),
                tif: Tif::Gtc,
                reduce_only: false,
                cloid: make_cloid(0, 1, req_id),
            },
        );
    }
}

/// A click the rate guard was holding is dropped by CANCEL ALL: it never left this machine. The
/// check has nothing to wait for, and the book is clean.
#[test]
fn a_held_click_dropped_by_the_press_is_not_waited_for() {
    let (mut core, mut rx, main, _) = live_desk();
    held_bid(&mut core, &main);
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
    assert!(!core.deferred.is_empty(), "nothing is held");
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(core.deferred.is_empty(), "the press drops what is held");
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The same with an order being moved on the chart: the move is held and dropped, the order itself
/// still rests where it was and is canceled like any other.
#[test]
fn a_held_move_dropped_by_the_press_is_not_waited_for() {
    let (mut core, mut rx, main, _) = live_desk();
    core.limiter.on_rate_limited(now_ms());
    let asset = core.universe.get(&main).unwrap().asset_id;
    // (the guard lets the first one through and holds the second)
    for req_id in [770_003, 770_004] {
        core.exec(
            Owner::Manual,
            ExecCmd::Modify {
                req_id,
                coin: main.clone(),
                asset,
                oid: 41,
                is_buy: true,
                px: Decimal::from(9),
                sz: Decimal::from(5),
                tif: Tif::Gtc,
                reduce_only: false,
                cloid: make_cloid(0, 1, req_id),
            },
        );
    }
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
    assert!(!core.deferred.is_empty(), "nothing is held");
    assert!(!core.placing_more.is_empty(), "the move is not noted");
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(core.deferred.is_empty(), "the press drops what is held");
    look(&mut core, vec![resting(&main, 41, now_ms() - 60_000)]);
    assert_eq!(verify(&core)["canceled"], 1, "{}", verify(&core));
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The same dropped click, and CANCEL ALL pressed again ten minutes later with nothing on the book.
#[test]
fn a_dropped_click_does_not_spoil_the_presses_after_it() {
    let (mut core, mut rx, main, _) = live_desk();
    held_bid(&mut core, &main);
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(core.deferred.is_empty(), "the press drops what is held");
    core.panic.sweep = None;
    for order in core.placing.values_mut() {
        order.t_ms -= 600_000;
    }
    core.on_api(ApiRequest::CancelAll).unwrap();
    look(&mut core, Vec::new());
    if let Some(sweep) = core.panic.sweep.as_mut() {
        sweep.started_ms -= SWEEP_CEILING_MS;
        look(&mut core, Vec::new());
    }
    println!("MEASURE {}", verify(&core));
    let told = core.alerts.back().map(|a| a.message.clone());
    assert_eq!(verify(&core)["state"], "clean", "{told:?}");
}

/// An order whose answer never comes holds the check for eight seconds and no longer; the switch of
/// network is free after it.
#[test]
fn an_order_never_answered_holds_the_check_for_eight_seconds() {
    let (mut core, _rx, main, _) = live_desk();
    let sent = now_ms();
    core.placing_more
        .insert((Owner::Manual, 1), (None, vec![resting(&main, 0, sent)]));
    core.on_api(ApiRequest::CancelAll).unwrap();
    for _ in 0..40 {
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    }
    let sweep = core.panic.sweep.as_mut().unwrap();
    sweep.started_ms -= SWEEP_CEILING_MS;
    let order = core.placing_more.values_mut().next().unwrap();
    order.1[0].t_ms -= SWEEP_CEILING_MS;
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "unverified", "{}", verify(&core));
    assert_eq!(core.panic_blockers(), None);
}

/// A protective stop on its way is not the press's to take off, and is not waited for. An entry sent
/// after the press is not either.
#[test]
fn a_stop_on_its_way_and_an_order_after_the_press_are_not_waited_for() {
    let (mut core, _rx, main, _) = live_desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
    let mut protective = resting(&main, 0, pressed - 5);
    (protective.reduce_only, protective.trigger_px) = (true, Some("9".into()));
    let after = resting(&main, 0, pressed + 1);
    core.placing_more
        .insert((Owner::Manual, 1), (None, vec![protective, after]));
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The answer to an order comes while a look is on its way: that look may have read the book from
/// before the order, so it is not the clean one. The next is.
#[test]
fn a_look_asked_before_the_answer_is_not_the_clean_one() {
    let (mut core, _rx, main, _) = live_desk();
    let asked = (Owner::Manual, 1);
    core.placing_more
        .insert(asked, (None, vec![resting(&main, 0, now_ms())]));
    core.on_api(ApiRequest::CancelAll).unwrap();
    let sweep = core.panic.sweep.as_ref().unwrap();
    let early = PanicSnapshot {
        epoch: sweep.epoch,
        requested_ms: now_ms(),
        orders: Some(Vec::new()),
        unread: Vec::new(),
        unanswered: core.panic_unanswered(sweep.started_ms),
        whole: true,
        last: true,
    };
    core.placed_more_answer(asked, &ExecResult::rejected("no margin"));
    core.on_panic_sweep(early);
    assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// An order the person places three seconds after the press, on the exchange's clock, while this
/// machine's clock is `skew` ms ahead of it (negative: behind). It is not the press's to cancel.
fn placed_after_the_press(skew: i64) -> Value {
    let (mut core, _rx, main, _) = live_desk();
    core.clock_skew_ms = Some(skew);
    core.on_api(ApiRequest::CancelAll).unwrap();
    let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
    let on_exchange = pressed.saturating_add_signed(3_000 - skew);
    look(&mut core, vec![resting(&main, 80, on_exchange)]);
    verify(&core)
}

#[test]
fn an_order_after_the_press_stays_when_this_clock_is_right_or_behind() {
    for skew in [0, -500, -5_000, -60_000] {
        let check = placed_after_the_press(skew);
        assert_eq!(check["state"], "clean", "skew {skew}: {check}");
    }
}

#[test]
fn an_order_after_the_press_stays_when_this_clock_is_ahead() {
    for skew in [5_000, 60_000] {
        let check = placed_after_the_press(skew);
        assert_eq!(check["state"], "clean", "skew {skew}: {check}");
    }
}

/// The other side of the same clock: an order from two seconds before the press is still the
/// button's to take off, by the exchange's clock and in the simulator by this machine's.
#[test]
fn an_order_from_before_the_press_goes_whatever_the_clock_says() {
    for (mode, skew) in [
        (ExecMode::Live, 5_000_i64),
        (ExecMode::Live, -5_000),
        (ExecMode::Paper, 5_000),
        (ExecMode::Paper, -5_000),
    ] {
        let (mut core, _rx, main, _) = live_desk();
        core.exec_mode = mode;
        core.clock_skew_ms = Some(skew);
        core.on_api(ApiRequest::CancelAll).unwrap();
        let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
        let by_its_clock = match mode {
            ExecMode::Live => pressed.saturating_add_signed(-skew),
            ExecMode::Paper => pressed,
        };
        look(&mut core, vec![resting(&main, 81, by_its_clock - 2_000)]);
        assert_eq!(
            verify(&core)["canceled"],
            1,
            "skew {skew}: {}",
            verify(&core)
        );
    }
}

/// The clock is read once, at the start. This machine's was five seconds ahead then and has been
/// synchronized since (NTP); the frames of the books show it. An order of another program from two
/// seconds before the press is the button's to take off, one from three seconds after it is not.
#[test]
fn a_clock_set_right_after_the_start_does_not_move_the_press() {
    for (placed, canceled) in [(-2_000_i64, 1), (3_000, 0)] {
        let (mut core, _rx, main, _) = live_desk();
        core.clock_skew_ms = Some(5_000);
        core.expiry.sample(now_ms(), now_ms());
        core.on_api(ApiRequest::CancelAll).unwrap();
        let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
        let at = pressed.saturating_add_signed(placed);
        look(&mut core, vec![resting(&main, 82, at)]);
        let check = verify(&core);
        assert_eq!(check["canceled"], canceled, "placed {placed}: {check}");
    }
}

/// This machine's clock is a minute ahead at the press and set right before the look: the press is
/// timed by the reading of its own moment, not by the one of the look.
#[test]
fn a_clock_set_right_during_the_check_does_not_move_the_press() {
    let (mut core, _rx, main, _) = live_desk();
    core.clock_skew_ms = Some(60_000);
    core.expiry.sample(now_ms() - 60_000, now_ms());
    core.on_api(ApiRequest::CancelAll).unwrap();
    let pressed = core.panic.sweep.as_ref().unwrap().started_ms - 60_000;
    core.expiry.sample(now_ms(), now_ms());
    look(&mut core, vec![resting(&main, 83, pressed + 3_000)]);
    assert_eq!(verify(&core)["canceled"], 0, "{}", verify(&core));
}

/// One HIP-3 dex takes the read and never answers it (a node that hangs, not one that refuses). What
/// the others hold is canceled at once all the same, and the check ends after its eight seconds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dex_that_hangs_does_not_hold_the_cancels_of_the_others() {
    let (mock, desk): (MockExchange, _) = desk_on(&["ETH", HIP3_STANDARD_COIN]).await;
    mock.resting_from_elsewhere(HIP3_STANDARD_COIN, true, "90", "0.5");
    desk.state_where("the order on the HIP-3 dex", |s| {
        let orders = s["orders"].as_array();
        orders.is_some_and(|all| all.iter().any(|o| o["coin"] == HIP3_STANDARD_COIN))
    })
    .await;
    mock.mute_dex(HIP3_DEX, true);
    let from = std::time::Instant::now();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    mock.resting_from_elsewhere("ETH", true, "1900", "0.1");
    let mut took = None;
    while from.elapsed() < Duration::from_secs(11) {
        if mock.open_orders() == 0 {
            took = Some(from.elapsed());
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let done = desk
        .state_where("the check has ended", |s| {
            s["panic"]["verify"]["state"] == "unverified"
        })
        .await;
    let check = done["panic"]["verify"].clone();
    println!("MEASURE canceled after {took:?}, check {check}");
    assert_eq!(check["canceled"], 1, "{check}");
    mock.mute_dex(HIP3_DEX, false);
    stop(desk).await;
    assert!(
        took.is_some(),
        "an order rests 11 s after the press: {check}"
    );
}

/// Dust on two dexes while a third stays silent. The reads of the two come in turns, each puts its
/// own dex first: the same dust in another order is not new, and is told of once.
#[test]
fn the_same_dust_read_in_another_order_is_told_of_once() {
    let (mut core, _rx, main, hip) = live_desk();
    let mut third = core.universe.get(&hip).cloned().unwrap();
    (third.dex, third.coin) = ("abc".into(), "abc:SOAK9".into());
    core.universe.markets.push(third);
    core.universe.dexs.push(dex("abc", 2));
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main, &hip], vec![300.0; 2]);
    let (on_main, on_hip) = (position_view(&main, "0.4"), position_view(&hip, "0.3"));
    read(
        &mut core,
        t0 + 500,
        vec![on_main.clone(), on_hip.clone()],
        &["", "xyz"],
    );
    for at in 1..=10 {
        core.flatten_tick(t0 + at * 1_000 + 100);
        let (row, on) = match at % 2 {
            0 => (on_main.clone(), ""),
            _ => (on_hip.clone(), "xyz"),
        };
        read(&mut core, t0 + at * 1_000 + 500, vec![row], &[on]);
    }
    assert!(core.flatten.is_some(), "it waits for abc");
    assert_eq!(said(&core, "DUST"), 1);
}

/// A position is left at the first verdict and `xyz` is unread. `xyz` answers before the run's last
/// scheduled sweep, with nothing on it, and what was left is closed by hand: the account is read and
/// flat, and the run's word of it is not "unverified".
#[test]
fn a_dex_read_before_the_run_ends_is_not_called_unread() {
    let (mut core, _rx, main, _) = live_desk();
    let t0 = now_ms() - 20_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    core.flatten.as_mut().unwrap().sweeps = vec![t0 + 1_000, t0 + 5_000];
    read(&mut core, t0 + 500, vec![position_view(&main, "40")], &[""]);
    core.flatten_tick(t0 + 1_000);
    assert!(core.flatten.is_some(), "a sweep is still to come");
    read(&mut core, t0 + 3_000, Vec::new(), &["", "xyz"]);
    core.flatten_tick(t0 + 5_000);
    let last = core.flat.last.clone().expect("the run is over");
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(said(&core, "is read now: no position there"), 1);
    assert!(core.flat.unread_dexs.is_empty() && core.flat.unread_ms.is_none());
}

/// Positions that show up only after the rounds, on two markets, and stay whatever is sent: a market
/// gets two late closes at most, then the run ends by itself and names both.
#[test]
fn late_rounds_are_two_for_a_market_at_most_and_end() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 120_000;
    spent_run(&mut core, t0, &[], vec![300.0; 2]);
    let held = [position_view(&main, "20"), position_view(&hip, "20")];
    let mut sent = HashMap::<String, u32>::new();
    for at in 1..100 {
        // the second market shows up while the first one's rounds go out
        let shown = if at < 3 { &held[..1] } else { &held[..] };
        read(&mut core, t0 + at * 1_000 - 1, shown.to_vec(), &["", "xyz"]);
        core.flatten_tick(t0 + at * 1_000);
        for mut close in iocs_out(&mut core, &mut rx) {
            *sent.entry(close.coin.clone()).or_default() += 1;
            close.result = ExecResult::rejected("could not immediately match");
            core.handle(CoreMsg::Exec(close));
        }
        if core.flatten.is_none() {
            break;
        }
    }
    let last = core.flat.last.clone().expect("the run never ends");
    println!("MEASURE closes {sent:?}, last {last}");
    assert_eq!(last["state"], "residual", "{last}");
    assert!(sent.values().all(|n| *n <= 2), "{sent:?}");
    assert!(sent.contains_key(&main), "{sent:?}");
    assert_eq!(said(&core, "RESIDUAL POSITION REMAINS"), 1);
}

/// A position without any price, found after the rounds: nothing can be sent, the run does not look
/// for ever, says it once and does not call it dust.
#[test]
fn a_late_position_without_a_price_does_not_keep_the_run_open() {
    let (mut core, mut rx, main, hip) = live_desk();
    core.books.remove(&hip);
    core.mids.remove(&hip);
    for market in &mut core.universe.markets {
        market.ctx = None;
    }
    let mut unpriced = position_view(&hip, "20");
    unpriced.mark_px = None;
    let t0 = now_ms() - 90_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let mut ticks = 0;
    for at in 1..60 {
        read(
            &mut core,
            t0 + at * 1_000 - 1,
            vec![unpriced.clone()],
            &["", "xyz"],
        );
        core.flatten_tick(t0 + at * 1_000);
        ticks = at;
        if core.flatten.is_none() {
            break;
        }
    }
    let closes = iocs_out(&mut core, &mut rx).len();
    println!("MEASURE over after {ticks} s, {closes} closes");
    assert!(ticks <= 5, "still open after {ticks} s");
    assert_eq!(core.flat.last.as_ref().unwrap()["state"], "residual");
    assert_eq!(said(&core, "RESIDUAL POSITION REMAINS"), 1);
    assert_eq!(said(&core, "DUST"), 0);
}

/// Dust and a dex that never answers: the run is over after its twenty seconds, FORCE FLATTEN and a
/// switch of network are free.
#[test]
fn a_silent_dex_holds_a_run_with_dust_for_twenty_seconds_at_most() {
    let (mut core, _rx, main, _) = live_desk();
    let t0 = now_ms() - 60_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    read(
        &mut core,
        t0 + 500,
        vec![position_view(&main, "0.4")],
        &[""],
    );
    let mut over = None;
    for at in 1..60 {
        core.flatten_tick(t0 + at * 1_000);
        if core.flatten.is_none() {
            over = Some(at);
            break;
        }
    }
    println!("MEASURE over after {over:?} s");
    assert!(over.is_some_and(|at| at <= 21), "{over:?}");
    assert_eq!(core.panic_blockers(), None);
}

/// `Escalating IOC` goes 2 %, 5 %, 10 %. A position found after those rounds starts from the first of
/// them like any other, not from the widest.
#[test]
fn a_late_position_does_not_start_at_the_widest_cap() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 10_000;
    spent_run(&mut core, t0, &[&main], vec![200.0, 500.0, 1_000.0]);
    read(
        &mut core,
        t0 + 500,
        vec![position_view(&hip, "20")],
        &["", "xyz"],
    );
    core.flatten_tick(t0 + 1_000);
    core.flatten_tick(t0 + 2_000);
    let closes = iocs_out(&mut core, &mut rx);
    let first = closes.first().map(|c| c.detail.clone()).expect("a close");
    println!("MEASURE first close: {first}");
    let caps = &core.flatten.as_ref().unwrap().caps_bps;
    assert_eq!(caps[3..], [200.0, 500.0, 1_000.0]);
    let limit = first
        .split_whitespace()
        .filter_map(|word| word.trim_start_matches(['@', '$']).parse::<f64>().ok())
        .find(|px| (8.0..10.5).contains(px))
        .unwrap_or_else(|| panic!("no price in {first:?}"));
    assert!(limit >= 9.7, "2 % below the touch is 9.8, sent at {limit}");
}

/// The press's own answer comes after a third press: only the last press's look counts, and there is
/// one verdict for the three.
#[test]
fn three_presses_have_one_check() {
    let (mut core, _rx, main, _) = live_desk();
    let mut old = Vec::new();
    for _ in 0..3 {
        core.on_api(ApiRequest::CancelAll).unwrap();
        old.push(core.panic.sweep.as_ref().unwrap().epoch);
    }
    for epoch in old.into_iter().take(2) {
        core.on_panic_sweep(PanicSnapshot {
            epoch,
            requested_ms: now_ms(),
            orders: Some(vec![resting(&main, 5, now_ms())]),
            unread: Vec::new(),
            unanswered: Vec::new(),
            whole: true,
            last: true,
        });
    }
    let sweep = core.panic.sweep.as_ref().unwrap();
    assert_eq!((sweep.rounds, sweep.canceled), (0, 0));
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
    assert!(core.panic.sweep.is_none());
}

/// A run that has closed `main` and waits for `abc`, which never answers. Each second the two other
/// dexes are read: `held(second)` is what they show. Back: the seconds of the closes sent.
fn waiting_run(
    core: &mut Core,
    rx: &mut Rx,
    main: &str,
    held: impl Fn(u64) -> Vec<PositionView>,
) -> Vec<u64> {
    let mut third = core.universe.markets[0].clone();
    (third.dex, third.coin) = ("abc".into(), "abc:SOAK9".into());
    core.universe.markets.push(third);
    core.universe.dexs.push(dex("abc", 2));
    let t0 = now_ms() - 40_000;
    spent_run(core, t0, &[main], vec![300.0; 2]);
    let mut closes = Vec::new();
    for at in 1..=30 {
        read(core, t0 + at * 1_000 - 100, held(at), &["", "xyz"]);
        core.flatten_tick(t0 + at * 1_000);
        closes.extend(iocs_out(core, rx).iter().map(|_| at));
        if core.flatten.is_none() {
            break;
        }
    }
    println!("MEASURE closes at {closes:?}, last {:?}", core.flat.last);
    closes
}

/// FLATTEN ALL has closed what it found and waits for a silent dex (up to 20 s). `xyz` was read after
/// the press and was empty; ten seconds later the person buys there by hand. That position is not
/// from before the press: it stays, the run goes on waiting, and its last word says what it is.
#[test]
fn a_position_opened_after_the_press_is_not_closed_by_the_waiting_run() {
    let (mut core, mut rx, main, hip) = live_desk();
    let (new, dust) = (position_view(&hip, "20"), position_view(&main, "0.4"));
    let closes = waiting_run(&mut core, &mut rx, &main, |at| match at {
        0..=9 => vec![dust.clone()],
        _ => vec![dust.clone(), new.clone()],
    });
    assert!(closes.is_empty(), "{closes:?}");
    let last = core.flat.last.clone().expect("the run is over");
    assert_eq!(last["state"], "residual", "{last}");
    assert!(last["took_ms"].as_u64().unwrap() >= 20_000, "{last}");
    assert_eq!(last["unread_dexs"], json!(["abc"]));
    assert_eq!(said(&core, "OPENED AFTER THE PRESS"), 1);
    assert_eq!(said(&core, "DUST"), 1);
    assert_eq!(said(&core, "UNVERIFIED"), 1);
    assert_eq!(said(&core, "RESIDUAL POSITION REMAINS"), 0);
}

/// Three seconds after the press the position may be one the first read of its dex was too early for,
/// and while an order from before the press may still fill it may be of that order. It is closed.
#[test]
fn a_position_that_may_be_from_before_the_press_is_closed() {
    for (from, orders_left) in [(3, false), (10, true)] {
        let (mut core, mut rx, main, hip) = live_desk();
        if orders_left {
            core.panic.checked = Some(HashMap::new());
        }
        let closes = waiting_run(&mut core, &mut rx, &main, |at| match at >= from {
            true => vec![position_view(&hip, "20")],
            false => Vec::new(),
        });
        assert!(!closes.is_empty(), "a position from second {from} is left");
        assert_eq!(said(&core, "OPENED AFTER THE PRESS"), 0);
    }
}

/// The run's own close, and a node that is behind and shows the position once more: it is not a new
/// one.
#[test]
fn a_late_answer_does_not_make_a_closed_position_a_new_one() {
    let (mut core, mut rx, main, _) = live_desk();
    core.universe.dexs.truncate(1);
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let closing = &mut core.flatten.as_mut().unwrap().closing;
    closing.insert(main.clone(), t0 + 6_500);
    let held = vec![position_view(&main, "20")];
    read(&mut core, t0 + 6_000, held.clone(), &[""]);
    read(&mut core, t0 + 7_000, Vec::new(), &[""]);
    read(&mut core, t0 + 8_000, held, &[""]);
    core.flatten_tick(t0 + 9_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    assert_eq!(said(&core, "OPENED AFTER THE PRESS"), 0);
    assert_eq!(said(&core, "RESIDUAL POSITION REMAINS"), 1);
}

/// Where the check of the press found the book empty, a later position is not of an order from before
/// it; where it could not look, that is not known.
#[test]
fn the_check_says_where_no_older_order_is_left() {
    let (mut core, _rx, _, _) = live_desk();
    assert_eq!(core.panic.no_older_orders_since("xyz"), Some(0));
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(core.panic.no_older_orders_since("xyz"), None);
    let sweep = core.panic.sweep.as_mut().unwrap();
    sweep.asked = vec![String::new(), "xyz".into()];
    let half = PanicSnapshot {
        epoch: sweep.epoch,
        requested_ms: now_ms(),
        orders: Some(Vec::new()),
        unread: vec!["xyz".into()],
        unanswered: Vec::new(),
        whole: true,
        last: true,
    };
    core.on_panic_sweep(half);
    assert!(core.panic.no_older_orders_since("").is_some());
    assert_eq!(core.panic.no_older_orders_since("xyz"), None);
    look(&mut core, Vec::new());
    assert!(core.panic.no_older_orders_since("xyz").is_some());
}

// ---- a third look: the branch as it is to be merged ----

/// Two positions' worth of dexes: `main` stays open, `xyz` does not answer. The alert names both; what
/// `xyz` holds is said once it is read, though the run is long over.
#[test]
fn a_late_position_on_a_dex_left_unread_beside_a_residual_is_said() {
    let (mut core, _rx, main, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let left = position_view(&main, "40");
    read(&mut core, t0 + 500, vec![left.clone()], &[""]);
    core.flatten_tick(t0 + 1_000);
    assert!(core.flatten.is_none(), "FORCE FLATTEN has to be free");
    assert_eq!(said(&core, "a position there is UNKNOWN"), 1);
    core.flatten_unread_watch();
    assert_eq!(said(&core, "POSITION FOUND"), 0, "nothing was read yet");
    let both = vec![left, position_view(&hip, "20")];
    read(&mut core, t0 + 20_000, both, &["", "xyz"]);
    core.flatten_unread_watch();
    core.flatten_unread_watch();
    assert_eq!(said(&core, "POSITION FOUND after FLATTEN ALL"), 1);
    assert!(core.flat.unread_dexs.is_empty() && core.flat.unread_ms.is_none());
}

/// How often the late position is told of when the answer that shows it was asked for after the press
/// and before the run gave its verdict, and came after the verdict.
fn told_of_an_answer_on_its_way(beside_a_residual: bool) -> usize {
    let (mut core, _rx, main, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let left = match beside_a_residual {
        true => vec![position_view(&main, "40")],
        false => Vec::new(),
    };
    let mut over = 0;
    for at in 1..=30 {
        read(&mut core, t0 + at * 1_000 - 500, left.clone(), &[""]);
        core.flatten_tick(t0 + at * 1_000);
        if core.flatten.is_none() {
            over = t0 + at * 1_000;
            break;
        }
    }
    assert_eq!(core.flat.unread_dexs, vec!["xyz".to_string()]);
    let mut shown = left;
    shown.push(position_view(&hip, "20"));
    read(&mut core, over - 400, shown, &["", "xyz"]);
    core.flatten_unread_watch();
    println!(
        "MEASURE over after {} ms, still unknown {:?}",
        over - t0,
        core.flat.unread_dexs
    );
    said(&core, "POSITION FOUND after FLATTEN ALL")
}

/// The read was asked for after the press, so it is news of this FLATTEN ALL: the dex is not unknown any
/// more, and the position is said.
#[test]
fn an_answer_that_was_on_its_way_at_the_verdict_counts() {
    assert_eq!(told_of_an_answer_on_its_way(false), 1);
}

#[test]
fn an_answer_that_was_on_its_way_at_a_residual_counts() {
    assert_eq!(told_of_an_answer_on_its_way(true), 1);
}

/// A look that asks for nothing moves `stale_from_ms`. The answer asked for before that look, and here
/// after it, is taken all the same: the next look sees the position and the one after it closes it, as
/// for any position found late.
#[test]
fn an_answer_asked_before_the_last_look_is_not_stale() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let mut closes = Vec::new();
    for at in 1..=6 {
        core.flatten_tick(t0 + at * 1_000);
        let flatten = core.flatten.as_ref().expect("it waits for xyz");
        let (stale, asked) = (flatten.stale_from_ms, flatten.unread_asked_ms);
        println!(
            "MEASURE second {at}: stale from {}, asked {}",
            stale - t0,
            asked - t0
        );
        closes.extend(iocs_out(&mut core, &mut rx).iter().map(|_| at));
        if at == 3 {
            assert!(asked < stale, "this look has asked");
            let held = vec![position_view(&hip, "20")];
            read(&mut core, asked + 1, held, &["", "xyz"]);
        }
    }
    assert_eq!(closes.first(), Some(&5), "{closes:?}");
}

/// The first press's look is told in parts and at the end. Both come after the second press, which may
/// be FLATTEN ALL: neither cancels, counts or concludes anything for it.
#[test]
fn no_part_of_an_older_look_speaks_for_the_second_press() {
    for flatten in [false, true] {
        let (mut core, _rx, main, _) = live_desk();
        core.on_api(ApiRequest::CancelAll).unwrap();
        let (epoch, asked_ms) = {
            let sweep = core.panic.sweep.as_ref().unwrap();
            (sweep.epoch, sweep.started_ms)
        };
        let old = |orders: Vec<OrderView>, last: bool| PanicSnapshot {
            epoch,
            requested_ms: asked_ms,
            orders: Some(orders),
            unread: Vec::new(),
            unanswered: Vec::new(),
            whole: true,
            last,
        };
        let second = match flatten {
            true => ApiRequest::FlattenAll { sell_spot: None },
            false => ApiRequest::CancelAll,
        };
        core.on_api(second).unwrap();
        core.panic.sweep.as_mut().unwrap().inflight = true;
        core.on_panic_sweep(old(vec![resting(&main, 90, asked_ms)], false));
        core.on_panic_sweep(old(Vec::new(), true));
        let sweep = core.panic.sweep.as_ref().expect("the second check goes on");
        assert!(sweep.inflight && sweep.taken.is_empty() && sweep.rounds == 0);
        assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
        assert_eq!(core.panic.no_older_orders_since(""), None);
        look(&mut core, vec![resting(&main, 90, asked_ms)]);
        assert_eq!(verify(&core)["canceled"], 1, "{}", verify(&core));
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
    }
}

/// CANCEL ALL with the start's reading of the clock (`skew`, positive: this machine is ahead) and the
/// frames in `frames` (the exchange's stamp and this machine's time, both from the press). What becomes
/// of an order of another program placed `placed` ms from the press by the exchange's clock, which runs
/// `now_off` ms from this machine's at the press.
fn order_of_another(skew: i64, frames: &[(i64, i64)], now_off: i64, placed: i64) -> Value {
    let (mut core, _rx, main, _) = live_desk();
    core.clock_skew_ms = Some(skew);
    let now = now_ms();
    let at = |ms: i64| now.saturating_add_signed(ms);
    for (theirs, ours) in frames {
        core.expiry.sample(at(*theirs), at(*ours));
    }
    core.on_api(ApiRequest::CancelAll).unwrap();
    let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
    let on_exchange = pressed.saturating_add_signed(now_off + placed);
    look(&mut core, vec![resting(&main, 91, on_exchange)]);
    let check = verify(&core);
    println!("MEASURE skew {skew} frames {frames:?} placed {placed}: {check}");
    check
}

/// The market data has been silent for 20 s (the order stream with it, so the order is not known here),
/// and this clock, five seconds ahead at the start, has been set right since. The order is from two
/// seconds before the press.
#[test]
fn an_order_from_before_the_press_goes_when_the_frames_stopped() {
    let check = order_of_another(5_000, &[(-20_000, -20_000)], 0, -2_000);
    assert_eq!(check["canceled"], 1, "{check}");
}

/// This clock was a minute ahead and is set right a moment before the press: the last frame was seen "a
/// minute from now". It says nothing of the clock the press is timed by.
#[test]
fn a_frame_seen_before_the_clock_went_back_does_not_time_the_press() {
    let check = order_of_another(60_000, &[(-100, 59_900)], 0, -2_000);
    assert_eq!(check["canceled"], 1, "{check}");
}

/// Frames that spent three seconds on the way make the exchange look three seconds behind. With a right
/// reading of the start nothing moves; one frame that came in time is enough where that reading is old.
#[test]
fn frames_that_come_late_do_not_move_the_press() {
    let late: &[(i64, i64)] = &[(-3_400, -400), (-3_200, -200)];
    let one_in_time: &[(i64, i64)] = &[(-5_000, -5_000), (-3_400, -400), (-3_200, -200)];
    for (skew, frames) in [(0, late), (5_000, one_in_time)] {
        let before = order_of_another(skew, frames, 0, -2_000);
        assert_eq!(before["canceled"], 1, "{before}");
        let after = order_of_another(skew, frames, 0, 3_000);
        assert_eq!(after["canceled"], 0, "{after}");
        assert_eq!(after["state"], "clean", "{after}");
    }
}

/// Another program's order right after the press: inside the second and a half that covers the clocks it
/// goes with the rest, and the look after it is the clean one; later it stays and is not of the press.
#[test]
fn another_programs_order_right_after_the_press() {
    for (placed, canceled, state) in [
        (200, 1, "retrying"),
        (1_400, 1, "retrying"),
        (1_600, 0, "clean"),
    ] {
        let check = order_of_another(0, &[(-100, -100)], 0, placed);
        assert_eq!(check["canceled"], canceled, "placed {placed}: {check}");
        assert_eq!(check["state"], state, "placed {placed}: {check}");
    }
}

/// This clock jumps an hour forward between the press and the look: the eight seconds are "over" at
/// once. What the look finds is said to be left, never clean.
#[test]
fn a_clock_that_jumps_forward_during_the_check_does_not_end_it_clean() {
    const HOUR_MS: u64 = 3_600_000;
    let (mut core, _rx, main, _) = live_desk();
    core.clock_skew_ms = Some(0);
    core.on_api(ApiRequest::CancelAll).unwrap();
    let sweep = core.panic.sweep.as_mut().unwrap();
    // the press an hour ago by the clock as it is now, on the exchange a moment ago
    sweep.started_ms -= HOUR_MS;
    sweep.clock_ms = Some(HOUR_MS as i64);
    let pressed = sweep.started_ms + HOUR_MS;
    look(&mut core, vec![resting(&main, 92, pressed - 2_000)]);
    println!("MEASURE {}", verify(&core));
    assert_eq!(verify(&core)["state"], "leftovers", "{}", verify(&core));
    assert_eq!(said(&core, "still on the exchange"), 1);
}

/// What the first FLATTEN ALL left as opened after its press is closed by the second, as its alert says.
#[test]
fn a_second_flatten_all_closes_what_the_first_left_as_new() {
    let (mut core, mut rx, main, hip) = live_desk();
    let new = position_view(&hip, "20");
    let closes = waiting_run(&mut core, &mut rx, &main, |at| match at {
        0..=9 => Vec::new(),
        _ => vec![new.clone()],
    });
    assert!(closes.is_empty(), "{closes:?}");
    assert_eq!(said(&core, "OPENED AFTER THE PRESS"), 1);
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    let now = core.flatten.as_ref().unwrap().started_ms;
    for at in 0..4 {
        core.flatten_tick(now + at * 1_000);
    }
    let found = &core.flatten.as_ref().unwrap().found;
    assert!(found.iter().any(|(coin, _)| *coin == hip), "{found:?}");
    assert!(!iocs_out(&mut core, &mut rx).is_empty(), "nothing was sent");
}

/// `xyz` answers for the first time twelve seconds after the press and holds a position: nobody has seen
/// it without one, so it is from before the press as far as anybody knows, and it is closed.
#[test]
fn a_position_of_a_dex_first_read_late_is_closed() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main], vec![300.0; 2]);
    let mut closes = Vec::new();
    for at in 1..=14 {
        let (held, dexs): (_, &[&str]) = match at {
            0..=11 => (Vec::new(), &[""]),
            _ => (vec![position_view(&hip, "20")], &["", "xyz"]),
        };
        read(&mut core, t0 + at * 1_000 - 100, held, dexs);
        core.flatten_tick(t0 + at * 1_000);
        closes.extend(iocs_out(&mut core, &mut rx).iter().map(|_| at));
    }
    assert_eq!(closes.first(), Some(&13), "{closes:?}");
    assert_eq!(said(&core, "OPENED AFTER THE PRESS"), 0);
}

/// The person buys the market again that the run has closed and seen empty: a new position like any
/// other. One that was opened and closed again while the run waited is not spoken of.
#[test]
fn a_market_bought_again_is_new_and_a_position_that_went_is_not_told() {
    for (until, told, state) in [(30, 1, "residual"), (15, 0, "unverified")] {
        let (mut core, mut rx, main, _) = live_desk();
        let again = position_view(&main, "20");
        let closes = waiting_run(&mut core, &mut rx, &main, |at| match at {
            10.. if at <= until => vec![again.clone()],
            _ => Vec::new(),
        });
        assert!(closes.is_empty(), "{closes:?}");
        assert_eq!(said(&core, "OPENED AFTER THE PRESS"), told);
        let last = core.flat.last.clone().expect("the run is over");
        assert_eq!(last["state"], state, "{last}");
    }
}

/// FORCE FLATTEN cancels no order. A position that an order of the desk opens while it waits for a
/// silent dex is left and named; it is not lost sight of.
#[test]
fn force_flatten_names_the_position_an_older_order_opened() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    let mut third = core.universe.markets[0].clone();
    (third.dex, third.coin) = ("abc".into(), "abc:SOAK9".into());
    core.universe.markets.push(third);
    core.universe.dexs.push(dex("abc", 2));
    let older = resting(&hip, 93, t0 - 60_000);
    core.live_orders.insert(93, older);
    spent_run(&mut core, t0, &[&main], vec![1_000.0; 2]);
    core.flatten.as_mut().unwrap().reason = "FORCE FLATTEN";
    let mut closes = 0;
    for at in 1..=25 {
        let held = match at {
            0..=9 => Vec::new(),
            _ => vec![position_view(&hip, "20")],
        };
        read(&mut core, t0 + at * 1_000 - 100, held, &["", "xyz"]);
        core.flatten_tick(t0 + at * 1_000);
        closes += iocs_out(&mut core, &mut rx).len();
        if core.flatten.is_none() {
            break;
        }
    }
    println!("MEASURE closes {closes}, last {:?}", core.flat.last);
    assert!(
        closes > 0 || said(&core, "OPENED AFTER THE PRESS of FORCE FLATTEN") == 1,
        "neither closed nor named"
    );
}

/// The check while `cmd`, an entry that left the desk before the press, has no answer.
fn check_with_unanswered(core: &mut Core, cmd: &ExecCmd) -> Value {
    // as `exec` does when an order leaves
    core.note_placing(Owner::Manual, cmd);
    core.note_placing_more(Owner::Manual, cmd);
    core.on_api(ApiRequest::CancelAll).unwrap();
    look(core, Vec::new());
    println!("MEASURE {}: {}", cmd.kind(), verify(core));
    verify(core)
}

fn entry_of_a_bot() -> hl_engines::BatchOrder {
    hl_engines::BatchOrder {
        is_buy: true,
        px: Decimal::from(9),
        sz: Decimal::from(5),
        tif: Tif::Gtc,
        reduce_only: false,
        cloid: make_cloid(0, 1, 1),
    }
}

/// A bot's batch on its way at the press holds the check back.
#[test]
fn a_batch_on_its_way_is_waited_for() {
    let (mut core, _rx, main, _) = live_desk();
    let asset = core.universe.get(&main).unwrap().asset_id;
    let cmd = ExecCmd::PlaceBatch {
        req_id: 1,
        coin: main,
        asset,
        orders: vec![entry_of_a_bot()],
    };
    let check = check_with_unanswered(&mut core, &cmd);
    assert_eq!(check["state"], "checking", "{check}");
}

/// So does a bot's entry with its stop (Hyperliquid's `normalTpsl` group): it may rest after the look
/// that found nothing, and nobody would take it off after "clean".
#[test]
fn an_entry_with_its_stop_on_its_way_is_waited_for() {
    let (mut core, _rx, main, _) = live_desk();
    let asset = core.universe.get(&main).unwrap().asset_id;
    let cmd = ExecCmd::PlaceTpsl {
        req_id: 1,
        coin: main,
        asset,
        entry: entry_of_a_bot(),
        children: vec![hl_engines::TpslChild {
            is_buy: false,
            trigger_px: Decimal::from(8),
            limit_px: Decimal::from(8),
            sz: Decimal::from(5),
            tpsl: Tpsl::Sl,
            cloid: make_cloid(0, 1, 2),
        }],
    };
    let check = check_with_unanswered(&mut core, &cmd);
    assert_eq!(check["state"], "checking", "{check}");
}

/// The orders of the desk that nobody takes off after the check of a CANCEL ALL said "clean". A bot's
/// request left just before the press and reaches the exchange `arrives_ms` later, after the first
/// look (and so does a cancel, which is why the orders get ten seconds to go).
async fn resting_after_clean(grouping: &str, orders: Value, arrives_ms: u64) -> usize {
    let live = Live::start().await;
    let bot = grant(931, BotMode::Live);
    live.mock.delay_arrival(arrives_ms);
    let from = now_ms();
    let request = json!({ "type": "order", "grouping": grouping, "orders": orders });
    let press = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        live.desk.handle.request(ApiRequest::CancelAll).await
    };
    let (answer, pressed) = tokio::join!(live.act(&bot, request), press);
    pressed.unwrap();
    println!("MEASURE the bot is told {answer}");
    assert!(answer.to_string().contains("resting"), "{answer}");
    let done = (live.desk)
        .state_where("the check has ended", |s| {
            let verify = &s["panic"]["verify"];
            let ours = verify["started_ms"].as_u64().is_some_and(|at| at >= from);
            ours && ["clean", "leftovers", "unverified"]
                .contains(&verify["state"].as_str().unwrap_or(""))
        })
        .await;
    println!("MEASURE {grouping}: {}", done["panic"]["verify"]);
    assert_eq!(done["panic"]["verify"]["state"], "clean");
    // the bot has its answer: what rests is on the book by now
    let mut left = live.mock.open_orders();
    for _ in 0..200 {
        if left == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        left = live.mock.open_orders();
    }
    stop(live.desk).await;
    left
}

/// A bid of a bot below the market, and the stop of what it buys.
fn bid_and_stop() -> (Value, Value) {
    (
        json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false,
            "t": { "limit": { "tif": "Gtc" } } }),
        json!({ "a": ASSET, "b": false, "p": "1700", "s": "0.05", "r": true,
            "t": { "trigger": { "isMarket": true, "triggerPx": "1800", "tpsl": "sl" } } }),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_batch_of_a_bot_rests_after_clean() {
    let (bid, _) = bid_and_stop();
    let two = json!([bid.clone(), bid]);
    assert_eq!(resting_after_clean("na", two, 900).await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_entry_with_its_stop_rests_after_clean() {
    let (bid, protective) = bid_and_stop();
    let group = json!([bid, protective]);
    assert_eq!(resting_after_clean("normalTpsl", group, 900).await, 0);
}

/// The exchange dates an order by its arrival, so one that takes longer than the tolerance of the
/// clocks looks like one placed after the press. The orders of a bot's list leave one by one, and each
/// is canceled on arrival.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_late_batch_of_a_bot_rests_after_clean() {
    let (bid, _) = bid_and_stop();
    let two = json!([bid.clone(), bid]);
    assert_eq!(resting_after_clean("na", two, 3_000).await, 0);
}

/// An entry with its stop leaves whole. To wait for it is not enough: its date says "after the press".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_late_entry_with_its_stop_rests_after_clean() {
    let (bid, protective) = bid_and_stop();
    let group = json!([bid, protective]);
    assert_eq!(resting_after_clean("normalTpsl", group, 3_000).await, 0);
}

/// Looks at the exchange that `xyz` does not answer, then one it does: it shows an order from before
/// the press that no look has seen.
fn seen_first_by_the_last_look(silent_looks: u32, age_ms: u64) -> Value {
    let (mut core, _rx, _, hip) = live_desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    let pressed = core.panic.sweep.as_ref().unwrap().started_ms;
    for _ in 0..silent_looks {
        let sweep = core.panic.sweep.as_ref().expect("the check goes on");
        let snapshot = PanicSnapshot {
            epoch: sweep.epoch,
            requested_ms: now_ms(),
            orders: Some(Vec::new()),
            unread: vec!["xyz".into()],
            unanswered: Vec::new(),
            whole: true,
            last: true,
        };
        core.on_panic_sweep(snapshot);
    }
    let sweep = core.panic.sweep.as_mut().expect("the check goes on");
    sweep.started_ms -= age_ms;
    look(&mut core, vec![resting(&hip, 77, pressed - age_ms - 1_000)]);
    println!(
        "MEASURE {silent_looks} looks, {age_ms} ms: {}",
        verify(&core)
    );
    verify(&core)
}

/// An order the check sees for the first time is canceled, whichever look shows it.
#[test]
fn an_order_first_seen_by_the_sixth_look_is_canceled() {
    let check = seen_first_by_the_last_look(4, 0);
    assert_eq!(check["canceled"], 1, "control, the fifth look: {check}");
    let check = seen_first_by_the_last_look(5, 0);
    assert_eq!(check["canceled"], 1, "{check}");
}

/// The same when the time of the check is up.
#[test]
fn an_order_first_seen_when_the_time_is_up_is_canceled() {
    let check = seen_first_by_the_last_look(1, 8_020);
    assert_eq!(check["canceled"], 1, "{check}");
}

/// CANCEL MARKET drops the held clicks of its market only: the check of a later CANCEL ALL waits for no
/// dropped one, and the click of another market is still known as on its way.
#[test]
fn cancel_market_drops_the_held_clicks_of_its_market_only() {
    let (mut core, mut rx, main, hip) = live_desk();
    held_bid(&mut core, &main);
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
    let held = core.placing.len();
    assert!(held > 0 && !core.deferred.is_empty(), "nothing is held");
    core.drop_held_entries("CANCEL MARKET", Some(&hip));
    assert_eq!(core.placing.len(), held, "another market's click is gone");
    core.drop_held_entries("CANCEL MARKET", Some(&main));
    assert!(core.placing.is_empty() && core.deferred.is_empty());
    core.on_api(ApiRequest::CancelAll).unwrap();
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The exchange's word on an order of a bot: what is left of its 5 and why it is told of.
fn stream_word(coin: &str, order: &hl_engines::BatchOrder, left: u32, status: &str) -> WsEvent {
    let order = hl_core::ws::BasicOrder {
        coin: coin.to_string(),
        side: if order.is_buy { "B" } else { "A" }.into(),
        limit_px: order.px,
        sz: Decimal::from(left),
        oid: 900,
        timestamp: now_ms(),
        orig_sz: order.sz,
        cloid: Some(order.cloid.to_hex()),
        reduce_only: order.reduce_only,
    };
    WsEvent::OrderUpdates(vec![hl_core::ws::OrderUpdate {
        order,
        status: status.to_string(),
        status_timestamp: now_ms(),
    }])
}

/// `count` entries of bots, each a request of its own that CANCEL ALL catches on its way, and the
/// answers to all of them.
fn caught_entries(count: u32) -> (Core, Rx, String, Vec<hl_engines::BatchOrder>) {
    let (mut core, rx, main, _) = live_desk();
    let asset = core.universe.get(&main).unwrap().asset_id;
    let mut entries = Vec::new();
    for at in 0..count {
        let mut entry = entry_of_a_bot();
        entry.cloid = make_cloid(0, 1, 1_000 + u64::from(at));
        let cmd = ExecCmd::PlaceBatch {
            req_id: u64::from(at),
            coin: main.clone(),
            asset,
            orders: vec![entry.clone()],
        };
        core.note_placing_more(Owner::Manual, &cmd);
        entries.push(entry);
    }
    core.on_api(ApiRequest::CancelAll).unwrap();
    (core, rx, main, entries)
}

fn lose_answers(core: &mut Core, count: u32) {
    let lost = ExecResult::Rejected {
        kind: RejectKind::Transport,
        message: "error sending request".into(),
    };
    for at in 0..count {
        core.placed_more_answer((Owner::Manual, u64::from(at)), &lost);
    }
}

fn canceled_on_arrival(core: &Core) -> usize {
    let told = core.exec_log.iter();
    told.filter(|row| row.detail.contains("canceled on arrival"))
        .count()
}

/// The exchange's stream is faster than an answer that times out: it has said that the order is over
/// before the desk gives the answer up. Nothing is unknown then.
#[test]
#[ignore = "red: the order is looked for all the same and the check ends as not verified"]
fn an_order_known_to_be_over_is_not_looked_for_when_its_answer_is_lost() {
    for (left, status) in [(0, "filled"), (5, "canceled")] {
        let (mut core, _rx, main, entries) = caught_entries(1);
        core.panic.sweep.as_mut().unwrap().started_ms -= 8_020;
        core.on_ws(stream_word(&main, &entries[0], 5, "open"));
        core.on_ws(stream_word(&main, &entries[0], left, status));
        lose_answers(&mut core, 1);
        core.caught_tick(now_ms());
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{status}");
    }
}

/// The order whose answer was lost comes to rest a second after the check has given up: it is canceled.
/// What others placed in the meantime at the same price, and a stop, are not.
#[test]
fn an_order_that_rests_after_the_check_gave_up_is_canceled_and_no_other() {
    let (mut core, _rx, main, entries) = caught_entries(1);
    lose_answers(&mut core, 1);
    core.panic.sweep.as_mut().unwrap().started_ms -= 8_020;
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "unverified", "{}", verify(&core));
    let mut others = vec![resting(&main, 71, now_ms()), resting(&main, 72, now_ms())];
    others[1].reduce_only = true;
    others[1].trigger_px = Some("8".into());
    for order in others {
        core.live_orders.insert(order.oid, order);
    }
    core.caught_tick(now_ms() + 9_000);
    assert_eq!(canceled_on_arrival(&core), 0);
    core.on_ws(stream_word(&main, &entries[0], 5, "open"));
    core.caught_tick(now_ms() + 9_000);
    assert_eq!(canceled_on_arrival(&core), 1);
    let told = core.exec_log.iter();
    let of_it = told.filter(|row| row.detail.contains("order 900 rested after"));
    assert_eq!(of_it.count(), 1);
}

/// A hundred bots have an entry on its way at the press and every answer is lost: one cancel for each
/// that rests, however often the desk looks, and none for those that do not.
#[test]
fn a_hundred_lost_answers_are_a_hundred_cancels_at_most() {
    let (mut core, _rx, main, entries) = caught_entries(100);
    lose_answers(&mut core, 100);
    let sweep = core.panic.sweep.as_ref().unwrap();
    assert_eq!(core.panic_unanswered(sweep.started_ms).len(), 1, "one dex");
    for (oid, entry) in (2_000..).zip(&entries).take(60) {
        let mut order = resting(&main, oid, now_ms() + 3_000);
        order.cloid = Some(entry.cloid);
        core.live_orders.insert(oid, order);
    }
    for tick in 0..50 {
        core.caught_tick(now_ms() + tick * 100);
    }
    assert_eq!(canceled_on_arrival(&core), 60);
}

/// One part of a group is refused. The stop: the entry rests without it and is canceled. The entry:
/// there is nothing to take off.
#[test]
fn a_group_refused_in_part_leaves_nothing_on_the_book() {
    let rests = || ExecResult::Resting { oid: 900 };
    let refused = || ExecResult::rejected("Invalid TP/SL price.");
    for (answer, canceled) in [
        (vec![rests(), refused()], 1),
        (vec![refused(), refused()], 0),
    ] {
        let (mut core, _rx, _, _) = caught_entries(1);
        let answer = ExecResult::Batch(answer);
        core.placed_more_answer((Owner::Manual, 0), &answer);
        assert_eq!(canceled_on_arrival(&core), canceled);
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
    }
}

fn wire(is_buy: bool, px: &str, sz: &str, tif: &str, reduce: bool) -> Value {
    json!({ "a": ASSET, "b": is_buy, "p": px, "s": sz, "r": reduce, "t": { "limit": { "tif": tif } } })
}

/// A stop of a long.
fn stop_wire(trigger: &str, sz: &str) -> Value {
    json!({ "a": ASSET, "b": false, "p": "1500", "s": sz, "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": trigger, "tpsl": "sl" } } })
}

fn order_of(orders: Vec<Value>, grouping: &str) -> Value {
    json!({ "type": "order", "grouping": grouping, "orders": orders })
}

/// The desk shows a position of `size` ETH (0: none).
async fn holds(live: &Live, size: &str) {
    let size: Decimal = size.parse().unwrap();
    assert_eq!(live.mock.position("ETH"), size);
    let shown = |s: &Value| {
        let all = s["positions"].as_array().cloned().unwrap_or_default();
        let of_eth = all.iter().find(|p| p["coin"] == "ETH").cloned();
        let szi = of_eth.map_or(Decimal::ZERO, |p| {
            let text = p["szi"].as_str().or(p["size"].as_str());
            text.and_then(|t| t.parse().ok()).unwrap_or_default()
        });
        szi == size
    };
    live.desk.state_where("the desk holds it", shown).await;
}

async fn press(live: &Live, request: ApiRequest) {
    live.desk.handle.request(request).await.unwrap();
}

/// Two seconds after the presses: the size of the stops on the exchange, and the stops KERF sent alone.
async fn stops_after(live: &Live) -> (Decimal, usize) {
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(live.mock.open_orders(), 0, "the entry is off");
    let orders = live.mock.orders().into_iter();
    let stops = orders.filter(|o| o.trigger_px.is_some()).map(|o| o.sz);
    let sent = live.sent("order").into_iter().filter(|r| {
        let orders = r["action"]["orders"].as_array();
        orders.is_some_and(|all| all.len() == 1 && all[0]["t"]["trigger"].is_object())
    });
    let (stops, sent) = (stops.sum(), sent.count());
    println!("MEASURE stops of {stops}, sent {sent}");
    (stops, sent)
}

fn size(text: &str) -> Decimal {
    text.parse().unwrap()
}

/// A position with its stop is open, and an entry with a stop of its own is on its way at the press: the
/// entry goes, the position keeps its stop, in whatever order the answers come.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_stop_of_an_open_position_stays_whatever_is_on_its_way() {
    for late_ms in [0, 2_000] {
        let live = Live::start().await;
        let bot = grant(943, BotMode::Live);
        live.mock
            .set_book("ETH", &[("1990", "5")], &[("2000", "5")]);
        let whole = vec![
            wire(true, "2000", "0.05", "Gtc", false),
            stop_wire("1900", "0.05"),
        ];
        live.act(&bot, order_of(whole, "normalTpsl")).await;
        holds(&live, "0.05").await;
        live.mock.delay_arrival(900);
        live.mock.late_order_updates(late_ms);
        let next = vec![
            wire(true, "1950", "0.05", "Gtc", false),
            stop_wire("1880", "0.05"),
        ];
        let pressed = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            press(&live, ApiRequest::CancelAll).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            press(&live, ApiRequest::CancelAll).await;
        };
        tokio::join!(live.act(&bot, order_of(next, "normalTpsl")), pressed);
        live.mock.delay_arrival(0);
        let (_, sent) = stops_after(&live).await;
        let of_position = Some(size("1900"));
        let mut orders = live.mock.orders().into_iter();
        let kept = orders.find(|o| o.trigger_px == of_position).map(|o| o.sz);
        assert_eq!((kept, sent), (Some(size("0.05")), 0), "late {late_ms}");
        stop(live.desk).await;
    }
}

/// The entry with a stop is on its way at the press, and takes 0.02 of its 0.1 as it arrives: the rest of
/// it goes, and the check says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_filled_in_part_as_it_arrives_is_taken_off() {
    let live = Live::start().await;
    let asks = [("2000", "0.02"), ("2010", "5")];
    live.mock.set_book("ETH", &[("1990", "5")], &asks);
    live.mock.delay_arrival(900);
    let group = vec![
        wire(true, "2000", "0.1", "Gtc", false),
        stop_wire("1900", "0.1"),
    ];
    let bot = grant(944, BotMode::Live);
    let pressed = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        press(&live, ApiRequest::CancelAll).await;
    };
    tokio::join!(live.act(&bot, order_of(group, "normalTpsl")), pressed);
    let over = |s: &Value| s["panic"]["verify"]["state"] == "clean";
    live.desk.state_where("the check is over", over).await;
    assert_eq!(live.mock.open_orders(), 0);
    assert_eq!(live.mock.position("ETH"), size("0.02"));
    stop(live.desk).await;
}
