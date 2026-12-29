// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! CANCEL ALL and FLATTEN ALL say "clean", "flat" or "dust" only of what is known, and take off what
//! they have seen: an answer to an older press, a dex that does not answer, an order still on its way
//! at the press, a close that could not be sent, this machine's clock (`core_panic.rs`,
//! `core_flatten.rs`).

use super::super::mock_chaos_tests::{
    critical_alerts, d, desk_on, flatten_state, long_position, maker, ready, stop, until,
};
use super::super::mock_exchange_tests::LiveDesk;
use super::super::regression_tests::{
    account_update, critical, ioc_filled, iocs_out, position_view,
};
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_DEX, HIP3_STANDARD_COIN, PERP_COIN};

type Rx = mpsc::UnboundedReceiver<CoreMsg>;

/// A LIVE core of an account with two dexes, no network behind it: a market of Hyperliquid's own
/// perps and one of `xyz`, both with a book around 10.
fn live_desk() -> (Core, Rx, String, String) {
    let (mut core, rx, _ui) = offline_core(8);
    core.universe.dexs = [("", "Hyperliquid", 0), ("xyz", "XYZ", 1)]
        .into_iter()
        .map(|(name, full_name, index)| hip3::DexInfo {
            name: name.into(),
            full_name: full_name.into(),
            deployer: None,
            index,
            loaded: true,
        })
        .collect();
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

/// A look of the running sweep, asked now, that found `orders`.
fn asked(core: &Core, orders: Vec<OrderView>) -> PanicSnapshot {
    let sweep = core.panic.sweep.as_ref().unwrap();
    PanicSnapshot {
        epoch: sweep.epoch,
        requested_ms: now_ms(),
        orders: Some(orders),
        unread: Vec::new(),
        unanswered: core.panic_unanswered(sweep.started_ms),
        whole: true,
        last: true,
    }
}

fn look(core: &mut Core, orders: Vec<OrderView>) {
    let snapshot = asked(core, orders);
    core.on_panic_sweep(snapshot);
}

fn verify(core: &Core) -> Value {
    core.panic.view()["verify"].clone()
}

/// Two presses of CANCEL ALL. The look of the first one is answered after the second press: it was
/// asked before it, so it says nothing of it, and it does not end the wait for the second's own look.
#[test]
fn an_answer_asked_before_the_second_press_does_not_end_its_check() {
    let (mut core, _rx, main, _) = live_desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    let old = asked(&core, Vec::new());
    core.on_api(ApiRequest::CancelAll).unwrap();
    core.panic.sweep.as_mut().unwrap().inflight = true;
    core.on_panic_sweep(old);
    assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    assert!(core.panic.sweep.as_ref().unwrap().inflight);
    // the second press's own look finds what is left
    let now = now_ms();
    look(&mut core, vec![resting(&main, 71, now)]);
    assert_eq!(verify(&core)["canceled"], 1, "{}", verify(&core));
}

/// An order that left the desk before the press and has no answer yet (a move, a batch, a trigger, a
/// single limit) may reach the book after the look that found nothing: not clean until it is answered.
#[test]
fn an_order_without_an_answer_at_the_press_is_not_a_clean_book() {
    let (mut core, _rx, main, _) = live_desk();
    let sent = now_ms();
    let asked = (Owner::Manual, 880_001);
    core.placing_more
        .insert(asked, (None, vec![resting(&main, 0, sent)]));
    core.on_api(ApiRequest::CancelAll).unwrap();
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    // answered: it rests, and the next look finds it
    core.placed_more_answer(asked, &ExecResult::Resting { oid: 72 });
    look(&mut core, vec![resting(&main, 72, sent)]);
    assert_eq!(verify(&core)["canceled"], 1, "{}", verify(&core));
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// What a request that places more than a single limit order looks like on its way: `opens` orders in
/// it are canceled by CANCEL ALL, whatever else it holds.
fn on_its_way(coin: &str, asset: u32) -> Vec<(ExecCmd, usize)> {
    let coin = coin.to_string();
    let leg = |leg| make_cloid(0, 1, leg);
    let (px, sz) = (Decimal::from(9), Decimal::from(5));
    let bid = |n| hl_engines::BatchOrder {
        is_buy: true,
        px,
        sz,
        tif: Tif::Gtc,
        reduce_only: false,
        cloid: leg(n),
    };
    let trigger = |req_id, reduce_only: bool| ExecCmd::PlaceTrigger {
        req_id,
        coin: coin.clone(),
        asset,
        is_buy: !reduce_only,
        trigger_px: px,
        limit_px: px,
        sz,
        tpsl: Tpsl::Sl,
        reduce_only,
        cloid: leg(req_id),
    };
    let moved = |req_id, reduce_only: bool| ExecCmd::ModifyTrigger {
        req_id,
        coin: coin.clone(),
        asset,
        oid: 40 + req_id,
        is_buy: !reduce_only,
        trigger_px: px,
        limit_px: px,
        sz,
        tpsl: Tpsl::Sl,
        reduce_only,
        cloid: leg(req_id),
    };
    vec![
        (
            ExecCmd::Place {
                req_id: 1,
                coin: coin.clone(),
                asset,
                is_buy: true,
                px,
                sz,
                tif: Tif::Gtc,
                reduce_only: false,
                cloid: leg(1),
            },
            1,
        ),
        (
            ExecCmd::Modify {
                req_id: 2,
                coin: coin.clone(),
                asset,
                oid: 42,
                is_buy: true,
                px,
                sz,
                tif: Tif::Gtc,
                reduce_only: false,
                cloid: leg(2),
            },
            1,
        ),
        (
            ExecCmd::PlaceBatch {
                req_id: 3,
                coin: coin.clone(),
                asset,
                orders: vec![bid(31), bid(32), bid(33)],
            },
            3,
        ),
        (
            ExecCmd::PlaceTpsl {
                req_id: 4,
                coin: coin.clone(),
                asset,
                entry: bid(41),
                children: vec![hl_engines::TpslChild {
                    is_buy: false,
                    trigger_px: Decimal::from(8),
                    limit_px: Decimal::from(8),
                    sz,
                    tpsl: Tpsl::Sl,
                    cloid: leg(42),
                }],
            },
            1,
        ),
        // a stop-entry opens a position, a stop protects one
        (trigger(5, false), 1),
        (moved(6, false), 1),
        (trigger(7, true), 0),
        (moved(8, true), 0),
    ]
}

/// An answer that says every order of the request rests.
fn all_rest(cmd: &ExecCmd) -> ExecResult {
    let rests = |oid| ExecResult::Resting { oid };
    match cmd {
        ExecCmd::PlaceBatch { orders, .. } => {
            ExecResult::Batch((0..orders.len() as u64).map(|at| rests(900 + at)).collect())
        }
        // the exchange holds the stop until the entry fills: it has no id yet
        ExecCmd::PlaceTpsl { .. } => ExecResult::Batch(vec![rests(900), rests(0)]),
        _ => rests(900),
    }
}

/// The connection broke before the exchange's answer to this request came.
fn lose_answer(core: &mut Core, cmd: &ExecCmd) {
    let lost = ExecResult::Rejected {
        kind: RejectKind::Transport,
        message: "error sending request".into(),
    };
    let asked = (Owner::Manual, cmd.req_id());
    core.placed_answer(asked, &lost);
    core.placed_more_answer(asked, &lost);
}

fn canceled_on_arrival(core: &Core) -> usize {
    let told = core.exec_log.iter();
    told.filter(|row| row.detail.contains("canceled on arrival"))
        .count()
}

/// Every kind of request that places an order, caught by CANCEL ALL before its answer: the check waits
/// for it and each of its orders is canceled when the exchange says it rests. The stop of a position is
/// neither waited for nor canceled. An answer that comes twice cancels once.
#[test]
fn whatever_is_on_its_way_at_the_press_is_canceled_when_it_rests() {
    let kinds = on_its_way("", 0).len();
    for at in 0..kinds {
        let (mut core, _rx, main, _) = live_desk();
        let asset = core.universe.get(&main).unwrap().asset_id;
        let (cmd, opens) = on_its_way(&main, asset).remove(at);
        let (kind, asked) = (cmd.kind(), (Owner::Manual, cmd.req_id()));
        core.note_placing(Owner::Manual, &cmd);
        core.note_placing_more(Owner::Manual, &cmd);
        core.on_api(ApiRequest::CancelAll).unwrap();
        look(&mut core, Vec::new());
        let waits = if opens > 0 { "checking" } else { "clean" };
        assert_eq!(verify(&core)["state"], waits, "{kind} {at}");
        for _ in 0..2 {
            core.placed_answer(asked, &all_rest(&cmd));
            core.placed_more_answer(asked, &all_rest(&cmd));
            assert_eq!(canceled_on_arrival(&core), opens, "{kind} {at}");
        }
        assert!(core.cancel_on_rest.is_empty(), "{kind} {at}");
        if opens > 0 {
            look(&mut core, Vec::new());
        }
        assert_eq!(verify(&core)["state"], "clean", "{kind} {at}");
    }
}

/// The answer to what was on its way at the press is lost: nobody knows whether it rests, so the book is
/// not called clean. It turns out to rest, later than any order of before the press would: each order is
/// canceled once, and again by the look that still finds it.
#[test]
fn what_a_lost_answer_leaves_on_the_book_is_canceled() {
    for at in 0..6 {
        let (mut core, _rx, main, _) = live_desk();
        let asset = core.universe.get(&main).unwrap().asset_id;
        let (cmd, opens) = on_its_way(&main, asset).remove(at);
        let kind = cmd.kind();
        core.note_placing(Owner::Manual, &cmd);
        core.note_placing_more(Owner::Manual, &cmd);
        let more = core.placing_more.values().flat_map(|(_, orders)| orders);
        let sent: Vec<OrderView> = core.placing.values().chain(more).cloned().collect();
        core.on_api(ApiRequest::CancelAll).unwrap();
        lose_answer(&mut core, &cmd);
        core.caught_tick(now_ms());
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "checking", "{kind} {at}");
        for (oid, mut order) in (900..).zip(sent) {
            (order.oid, order.t_ms) = (oid, now_ms() + 3_000);
            core.live_orders.insert(oid, order);
        }
        for _ in 0..2 {
            core.caught_tick(now_ms());
            assert_eq!(canceled_on_arrival(&core), opens, "{kind} {at}");
        }
        let rest = core.live_orders.values().cloned().collect();
        look(&mut core, rest);
        assert_eq!(verify(&core)["canceled"], opens, "{kind} {at}");
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{kind} {at}");
    }
}

/// An order whose answer was lost and that never shows: the check ends after its eight seconds and says
/// that it does not know. Half a minute later a press is not held by it any more.
#[test]
fn a_lost_answer_that_nothing_follows_ends_the_check_unverified() {
    let (mut core, _rx, main, _) = live_desk();
    let asset = core.universe.get(&main).unwrap().asset_id;
    let (cmd, _) = on_its_way(&main, asset).remove(0);
    core.note_placing(Owner::Manual, &cmd);
    core.on_api(ApiRequest::CancelAll).unwrap();
    lose_answer(&mut core, &cmd);
    core.panic.sweep.as_mut().unwrap().started_ms -= SWEEP_CEILING_MS;
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "unverified", "{}", verify(&core));
    core.caught_tick(now_ms() + 31_000);
    core.on_api(ApiRequest::CancelAll).unwrap();
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The answer to an order caught on its way takes five looks to come. The looks that only waited for it
/// do not count against the book: the check stays until the order that rests then is off.
#[test]
fn an_order_that_rests_late_has_the_looks_it_needs_to_go() {
    let (mut core, _rx, main, _) = live_desk();
    let asset = core.universe.get(&main).unwrap().asset_id;
    let (cmd, _) = on_its_way(&main, asset).remove(0);
    core.note_placing(Owner::Manual, &cmd);
    let mut order = core.placing.values().next().unwrap().clone();
    core.on_api(ApiRequest::CancelAll).unwrap();
    for _ in 0..5 {
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    }
    core.placed_answer((Owner::Manual, cmd.req_id()), &all_rest(&cmd));
    (order.oid, order.t_ms) = (900, now_ms() + 3_000);
    for _ in 0..2 {
        look(&mut core, vec![order.clone()]);
        assert_eq!(verify(&core)["state"], "retrying", "{}", verify(&core));
    }
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// One order of a batch is refused and one fills at once: only the third is there to cancel. An entry
/// that filled at once is a position, and its stop is the exchange's to place: nothing is canceled.
#[test]
fn only_what_rests_of_a_batch_is_canceled_on_arrival() {
    let filled = || ExecResult::Filled {
        oid: 901,
        total_sz: Decimal::from(5),
        avg_px: Decimal::from(9),
    };
    let rests = |oid| ExecResult::Resting { oid };
    let batch = vec![ExecResult::rejected("no margin"), filled(), rests(902)];
    for (at, answer, canceled) in [(2, batch, 1), (3, vec![filled(), rests(0)], 0)] {
        let (mut core, _rx, main, _) = live_desk();
        let asset = core.universe.get(&main).unwrap().asset_id;
        let (cmd, _) = on_its_way(&main, asset).remove(at);
        core.note_placing_more(Owner::Manual, &cmd);
        core.on_api(ApiRequest::CancelAll).unwrap();
        let answer = ExecResult::Batch(answer);
        core.placed_more_answer((Owner::Manual, cmd.req_id()), &answer);
        assert_eq!(canceled_on_arrival(&core), canceled, "{}", cmd.kind());
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
    }
}

/// A second CANCEL ALL, a FLATTEN ALL and a CANCEL MARKET pressed while an entry with its stop is still
/// on its way: it is canceled when it rests, once. FLATTEN ALL alone takes it off too.
#[test]
fn other_presses_while_an_entry_is_on_its_way_lose_nothing() {
    let market = |coin: &str| ApiRequest::CancelMarket { coin: coin.into() };
    let flatten = || ApiRequest::FlattenAll { sell_spot: None };
    for at in 0..4 {
        let (mut core, _rx, main, _) = live_desk();
        let presses = match at {
            0 => vec![ApiRequest::CancelAll, ApiRequest::CancelAll],
            1 => vec![ApiRequest::CancelAll, flatten()],
            2 => vec![ApiRequest::CancelAll, market(&main)],
            _ => vec![flatten()],
        };
        let asset = core.universe.get(&main).unwrap().asset_id;
        let (cmd, _) = on_its_way(&main, asset).remove(3);
        core.note_placing_more(Owner::Manual, &cmd);
        for press in presses {
            core.on_api(press).unwrap();
        }
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "checking", "{at}");
        core.placed_more_answer((Owner::Manual, cmd.req_id()), &all_rest(&cmd));
        assert_eq!(canceled_on_arrival(&core), 1, "{at}");
        look(&mut core, Vec::new());
        assert_eq!(verify(&core)["state"], "clean", "{at}");
    }
}

/// This machine's clock is five seconds behind the exchange's, and the desk knows it. An order of
/// another app placed two seconds before the press carries the exchange's time, "after" the press:
/// it is still one the button was meant to take off.
#[test]
fn an_order_from_before_the_press_counts_when_this_clock_is_behind() {
    let (mut core, _rx, main, _) = live_desk();
    core.clock_skew_ms = Some(-5_000);
    core.on_api(ApiRequest::CancelAll).unwrap();
    let on_exchange = now_ms() + 5_000 - 2_000;
    look(&mut core, vec![resting(&main, 73, on_exchange)]);
    assert_eq!(verify(&core)["state"], "retrying", "{}", verify(&core));
    assert_eq!(verify(&core)["canceled"], 1);
}

/// A switch of account, network or mode ends this desk. While a press is still at work it waits (a
/// switch of account leaves the desk running in the background): the closes and the check would
/// end without a word.
#[test]
fn a_switch_waits_for_a_press_that_is_still_at_work() {
    let (mut core, _rx, main, _) = live_desk();
    let blockers = |core: &mut Core| {
        let count = core.on_api(ApiRequest::ActiveCount).unwrap();
        count["blockers"].to_string()
    };
    assert_eq!(blockers(&mut core), "[]");
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(
        blockers(&mut core).contains("CANCEL ALL still at work"),
        "{}",
        blockers(&mut core)
    );
    look(&mut core, Vec::new());
    assert_eq!(blockers(&mut core), "[]", "checked: nothing holds it up");
    spent_run(&mut core, now_ms(), &[&main]);
    assert!(blockers(&mut core).contains("FLATTEN ALL still at work"));
    // the simulator's desk takes nothing real with it
    core.exec_mode = ExecMode::Paper;
    assert_eq!(blockers(&mut core), "[]");
}

/// A run whose closing rounds are spent, as `flatten_tick` finds it.
fn spent_run(core: &mut Core, started_ms: u64, closed: &[&str]) {
    let closing = closed.iter().map(|coin| (coin.to_string(), started_ms));
    core.flatten = Some(Flatten {
        started_ms,
        sweeps: vec![started_ms + 1_000],
        held: HashSet::new(),
        looked_ms: started_ms,
        closing: closing.collect(),
        unanswered: HashMap::new(),
        sends: 2,
        refunded: 0,
        refused_429: 0,
        caps_bps: vec![300.0; 2],
        anchors: HashMap::new(),
        step: 2,
        reason: "FLATTEN ALL",
        first_done: true,
        flat_ms: None,
        dust: HashSet::new(),
        unread_asked_ms: started_ms,
        stale_from_ms: started_ms,
        found: Vec::new(),
    });
}

/// Four dollars are left on Hyperliquid's own perps, and `xyz` has not answered since the press. The
/// run does not end as "dust": it waits for `xyz`, and closes the position the answer shows.
#[test]
fn dust_does_not_end_a_run_that_has_not_read_a_dex() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 5_000;
    spent_run(&mut core, t0, &[&main]);
    let dust = vec![position_view(&main, "0.4")];
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        dust.clone(),
        &[""],
        false,
    )));
    core.flatten_tick(t0 + 1_000);
    assert!(
        core.flatten.is_some(),
        "over with xyz unread: {:?}",
        core.flat.last
    );
    core.flatten_tick(t0 + 2_100);
    let said = |core: &Core| {
        let dust = core.alerts.iter().filter(|a| a.message.contains("DUST"));
        dust.count()
    };
    assert_eq!(said(&core), 1, "the dust is told of once");
    core.handle(CoreMsg::Account(account_update(
        t0 + 2_500,
        vec![position_view(&hip, "20")],
        &["xyz"],
        false,
    )));
    core.flatten_tick(t0 + 3_200);
    core.flatten_tick(t0 + 4_300);
    let closes = iocs_out(&mut core, &mut rx);
    assert!(
        closes.iter().any(|done| done.coin == hip),
        "the position on xyz is not closed: {:?}",
        core.flat.last
    );
}

/// The same, and `xyz` never answers: the run ends as unverified and names it, not as "dust".
#[test]
fn dust_with_a_dex_that_stays_silent_ends_unverified() {
    let (mut core, _rx, main, _) = live_desk();
    let t0 = now_ms() - 40_000;
    spent_run(&mut core, t0, &[&main]);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        vec![position_view(&main, "0.4")],
        &[""],
        false,
    )));
    for at in 1..30 {
        core.flatten_tick(t0 + at * 1_000);
    }
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["state"], "unverified", "{last}");
    assert_eq!(last["unread_dexs"], json!(["xyz"]), "{last}");
    assert_eq!(critical(&core, "the xyz dex").len(), 1);
}

/// A position that is left on one dex while another has not answered: the run ends at once, so that
/// FORCE FLATTEN can be pressed, and says of the unread dex that it is unknown.
#[test]
fn a_residual_does_not_hide_the_dex_that_was_not_read() {
    let (mut core, _rx, main, _) = live_desk();
    let t0 = now_ms() - 5_000;
    spent_run(&mut core, t0, &[&main]);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        vec![position_view(&main, "40")],
        &[""],
        false,
    )));
    core.flatten_tick(t0 + 1_000);
    let last = core.flat.last.clone().expect("over, FORCE FLATTEN is free");
    assert_eq!(last["state"], "residual", "{last}");
    assert_eq!(last["unread_dexs"], json!(["xyz"]), "{last}");
    assert_eq!(critical(&core, "the xyz dex").len(), 1);
}

/// The close went to a position on `xyz` and `xyz` has not answered since: one alert says so and
/// names the dex, not one for the position and another for the dex.
#[test]
fn a_dex_whose_position_is_unverified_is_named_once() {
    let (mut core, _rx, _, hip) = live_desk();
    let t0 = now_ms() - 40_000;
    core.handle(CoreMsg::Account(account_update(
        t0 - 1_000,
        vec![position_view(&hip, "20")],
        &["", "xyz"],
        true,
    )));
    spent_run(&mut core, t0, &[&hip]);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        vec![],
        &[""],
        false,
    )));
    for at in 1..30 {
        core.flatten_tick(t0 + at * 1_000);
    }
    assert!(core.flatten.is_none(), "the run is over");
    let row = core.flat.residual[0].clone();
    assert_eq!((row.coin == hip, row.confirmed), (true, false), "{row:?}");
    let told = critical(&core, "UNVERIFIED");
    assert_eq!(told.len(), 1, "{:?}", core.alerts);
    assert_eq!(critical(&core, "the xyz dex").len(), 1);
}

/// The rounds went to one market, and the position on `xyz` shows up only after them. It is closed
/// like any other, not called a residual the book did not take.
#[test]
fn a_position_found_after_the_rounds_gets_rounds_of_its_own() {
    let (mut core, mut rx, main, hip) = live_desk();
    let t0 = now_ms() - 10_000;
    spent_run(&mut core, t0, &[&main]);
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        vec![position_view(&hip, "20")],
        &["", "xyz"],
        true,
    )));
    core.flatten_tick(t0 + 1_000);
    core.flatten_tick(t0 + 2_000);
    let mut closes = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(closes.as_slice(), [done] if done.coin == hip && done.detail.starts_with("SELL 20 ")),
        "no close of it was sent: {:?}",
        core.flat.last
    );
    ioc_filled(&mut core, closes.remove(0), "20", "9.99");
    core.handle(CoreMsg::Account(account_update(
        now_ms(),
        Vec::new(),
        &["", "xyz"],
        true,
    )));
    for at in 0..4 {
        core.flatten_tick(now_ms() + at * 1_000);
    }
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["state"], "flat", "{last}");
    assert!(critical(&core, "RESIDUAL").is_empty());
}

/// Nobody bids in the book of a long's market: no close can be priced, none is sent. The run does
/// not end "flat" with the position open.
#[test]
fn a_position_no_close_was_sent_for_is_not_flat() {
    for mode in [ExecMode::Live, ExecMode::Paper] {
        let (mut core, mut rx, main, _) = live_desk();
        if mode == ExecMode::Paper {
            core.exec_mode = ExecMode::Paper;
            core.user = None;
            core.send_ioc_capped_req(
                Owner::Manual,
                &main,
                true,
                Decimal::from(20),
                false,
                300.0,
                None,
            )
            .unwrap();
            while let Ok(message) = rx.try_recv() {
                core.handle(message);
            }
        } else {
            core.handle(CoreMsg::Account(account_update(
                now_ms(),
                vec![position_view(&main, "20")],
                &["", "xyz"],
                true,
            )));
        }
        assert_eq!(core.open_positions().len(), 1, "{mode:?}");
        let mut empty = synthetic_book(&main, 10.0, 4);
        empty.bids.clear();
        core.on_ws(WsEvent::Book(empty));
        core.on_api(ApiRequest::FlattenAll { sell_spot: None })
            .unwrap();
        let t0 = core.flatten.as_ref().unwrap().started_ms;
        if mode == ExecMode::Live {
            core.handle(CoreMsg::Account(account_update(
                t0 + 100,
                vec![position_view(&main, "20")],
                &["", "xyz"],
                true,
            )));
        }
        for at in [1, 1_200, 5_000, 6_000, 7_000, 8_000] {
            core.flatten_tick(t0 + at);
            assert!(iocs_out(&mut core, &mut rx).is_empty(), "{mode:?}");
        }
        let last = core.flat.last.clone().unwrap();
        assert_eq!(last["state"], "residual", "{mode:?}: {last}");
        assert_eq!(critical(&core, "RESIDUAL POSITION REMAINS").len(), 1);
    }
}

/// The same beside a market whose rest the exchange refused as under $10: the run does not end as
/// "dust" with the other position open.
#[test]
fn dust_does_not_hide_a_position_no_close_was_sent_for() {
    let (mut core, mut rx, main, hip) = live_desk();
    let mut empty = synthetic_book(&main, 10.0, 4);
    empty.bids.clear();
    core.on_ws(WsEvent::Book(empty));
    let t0 = now_ms() - 5_000;
    spent_run(&mut core, t0, &[&hip]);
    let run = core.flatten.as_mut().unwrap();
    (run.step, run.sends) = (1, 1);
    run.dust.insert(hip.clone());
    core.handle(CoreMsg::Account(account_update(
        t0 + 500,
        vec![position_view(&main, "20"), position_view(&hip, "0.4")],
        &["", "xyz"],
        true,
    )));
    core.flatten_tick(t0 + 1_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    let last = core.flat.last.clone().unwrap();
    assert_eq!(
        (&last["state"], &last["residual"]),
        (&json!("residual"), &json!(2))
    );
    assert_eq!(critical(&core, "RESIDUAL POSITION REMAINS").len(), 1);
}

/// A row the run left unread as dust turns out to be a position when the account is read: it stops
/// being called dust, and the desk says that it remains.
#[test]
fn dust_that_grew_is_a_position_that_remains() {
    let (mut core, _rx, main, _) = live_desk();
    let t0 = now_ms() - 20_000;
    spent_run(&mut core, t0, &[&main]);
    core.live_positions = vec![position_view(&main, "0.4")];
    core.flatten_verdict(vec![(main.clone(), d("0.4"), false)], t0 + 16_000);
    let done = core.flatten.take().unwrap();
    core.flatten_finished(done, t0 + 16_000);
    assert!(core.flat.residual[0].dust);
    core.state_dirty = false;
    core.handle(CoreMsg::Account(account_update(
        t0 + 17_000,
        vec![position_view(&main, "40")],
        &["", "xyz"],
        true,
    )));
    let row = &core.flat.residual[0];
    assert_eq!((row.szi.as_str(), row.confirmed), ("40", true));
    assert!(!row.dust, "$400 is called dust: {row:?}");
    assert_eq!(critical(&core, "RESIDUAL POSITION REMAINS").len(), 1);
    assert_ne!(core.flat.last.as_ref().unwrap()["state"], "dust");
    assert!(core.state_dirty);
}

/// A market whose price is 0 (nothing quoted, no mark): what a position there is worth is not known,
/// so it is no dust.
#[test]
fn a_position_without_a_price_is_not_dust() {
    let (mut core, _rx, main, _) = live_desk();
    core.books.remove(&main);
    core.mids.insert(main.clone(), 0.0);
    let t0 = now_ms() - 2_000;
    spent_run(&mut core, t0, &[&main]);
    core.live_positions = vec![position_view(&main, "500")];
    core.flatten_verdict(vec![(main.clone(), d("500"), true)], t0 + 1_000);
    let row = &core.flat.residual[0];
    assert!(!row.dust && row.usd.is_none(), "{row:?}");
    assert_eq!(critical(&core, "RESIDUAL POSITION REMAINS").len(), 1);
}

/// Where a row of the verdict can leave the desk's memory: only an answer of the exchange that is
/// newer than the one that showed the position takes it out. An overtaken answer does not, and
/// neither does one that could not read the dex.
#[test]
fn an_unverified_row_goes_only_with_a_newer_read_of_its_dex() {
    let (mut core, _rx, _, hip) = live_desk();
    let t0 = now_ms() - 30_000;
    core.handle(CoreMsg::Account(account_update(
        t0,
        vec![position_view(&hip, "20")],
        &["", "xyz"],
        true,
    )));
    spent_run(&mut core, t0 + 1_000, &[&hip]);
    core.flatten_verdict(vec![(hip.clone(), d("20"), false)], t0 + 17_000);
    core.flatten = None;
    for (asked, read) in [
        (t0 - 500, &["", "xyz"][..]),
        (t0 + 18_000, &[""][..]),
        (t0 + 19_000, &[][..]),
    ] {
        core.handle(CoreMsg::Account(account_update(
            asked,
            Vec::new(),
            read,
            false,
        )));
        core.flatten_watch(t0 + 20_000);
        assert_eq!(core.flat.residual.len(), 1, "asked at {asked}: {read:?}");
    }
    core.handle(CoreMsg::Account(account_update(
        t0 + 21_000,
        Vec::new(),
        &["", "xyz"],
        true,
    )));
    core.flatten_watch(t0 + 22_000);
    assert!(core.flat.residual.is_empty());
}

async fn verdict_of(desk: &LiveDesk, from: u64) -> Value {
    let done = desk
        .state_where("the check of the press has ended", |s| {
            let verify = &s["panic"]["verify"];
            verify["started_ms"].as_u64().is_some_and(|at| at >= from)
                && matches!(
                    verify["state"].as_str(),
                    Some("clean" | "leftovers" | "unverified")
                )
        })
        .await;
    println!("MEASURE verify = {}", done["panic"]["verify"]);
    done
}

/// An order of another client on the HIP-3 dex, as the desk shows it: the check of a press asks
/// that dex too.
async fn hip3_order(mock: &MockExchange, desk: &LiveDesk) {
    mock.resting_from_elsewhere(HIP3_STANDARD_COIN, true, "90", "0.5");
    desk.state_where("the order on the HIP-3 dex", |s| {
        let orders = s["orders"].as_array();
        orders.is_some_and(|all| all.iter().any(|o| o["coin"] == HIP3_STANDARD_COIN))
    })
    .await;
}

/// One HIP-3 dex does not answer. What the check read of the others is acted on at once: an order
/// that survived the press is canceled. The end is not "clean", and it names the dex.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_dex_does_not_hide_the_orders_of_the_others() {
    let (mock, desk) = desk_on(&["ETH", HIP3_STANDARD_COIN]).await;
    hip3_order(&mock, &desk).await;
    mock.fail_dex(HIP3_DEX, true);
    let from = now_ms();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    mock.resting_from_elsewhere("ETH", true, "1900", "0.1");
    let done = verdict_of(&desk, from).await;
    assert_eq!(mock.open_orders(), 0, "seen, and left on the book");
    let check = &done["panic"]["verify"];
    assert_eq!(check["state"], "unverified", "{check}");
    assert_eq!(check["canceled"], 1, "{check}");
    let told = critical_alerts(&done);
    assert!(
        told.iter()
            .any(|a| a.contains(&format!("the {HIP3_DEX} dex"))),
        "{told:?}"
    );
    stop(desk).await;
}

/// [`desk_on`] whose checks may take a minute instead of eight seconds. Four of the eight go by on a
/// dex that hangs, and on a busy machine the rest did not always do for the looks after it.
async fn desk_in_no_hurry(coins: &[&str]) -> (MockExchange, LiveDesk) {
    let (user, agent) = (Wallet::random().address(), Wallet::random());
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let id = hl_core::random_hex(4);
    let dir = std::env::temp_dir().join(format!("kerf-exits-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, |core| {
        core.panic.ceiling_ms = 60_000;
    });
    ready(&mock, &desk, coins).await;
    (mock, desk)
}

/// One HIP-3 dex takes the read and hangs, and holds an order that survived the press. The order of
/// the other dex is canceled meanwhile, once; when the dex answers again, a later look finds what is
/// there and takes it off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_a_hung_dex_holds_is_canceled_when_it_answers_again() {
    let (mock, desk) = desk_in_no_hurry(&["ETH", HIP3_STANDARD_COIN]).await;
    hip3_order(&mock, &desk).await;
    mock.mute_dex(HIP3_DEX, true);
    let from = now_ms();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    mock.resting_from_elsewhere("ETH", true, "1900", "0.1");
    mock.resting_from_elsewhere(HIP3_STANDARD_COIN, true, "89", "0.5");
    // the first look is over (four seconds), the check is not
    desk.state_where("a look has ended without the hung dex", |s| {
        let verify = &s["panic"]["verify"];
        verify["started_ms"].as_u64().is_some_and(|at| at >= from) && verify["rounds"] == 1
    })
    .await;
    assert_eq!(mock.open_orders(), 1, "the ETH order waited for the dex");
    mock.mute_dex(HIP3_DEX, false);
    let done = verdict_of(&desk, from).await;
    let check = &done["panic"]["verify"];
    assert_eq!(check["state"], "clean", "{check}");
    assert_eq!(check["canceled"], 2, "each of the two once: {check}");
    assert_eq!(mock.open_orders(), 0);
    stop(desk).await;
}

/// What came before the last answer of a look is canceled and concludes nothing. The end of the look
/// does not cancel the same order twice; the next look does when it still stands.
#[test]
fn a_part_of_a_look_cancels_and_concludes_nothing() {
    let (mut core, _rx, main, _) = live_desk();
    core.on_api(ApiRequest::CancelAll).unwrap();
    let order = resting(&main, 90, now_ms());
    let part = |core: &Core, orders: Vec<OrderView>| PanicSnapshot {
        unread: vec!["xyz".into()],
        last: false,
        ..asked(core, orders)
    };
    let nothing = part(&core, Vec::new());
    core.on_panic_sweep(nothing);
    assert_eq!(verify(&core)["state"], "checking", "{}", verify(&core));
    for _ in 0..3 {
        let found = part(&core, vec![order.clone()]);
        core.on_panic_sweep(found);
    }
    let check = verify(&core);
    assert_eq!(
        (&check["canceled"], &check["rounds"]),
        (&json!(1), &json!(0))
    );
    let whole = PanicSnapshot {
        unread: vec!["xyz".into()],
        ..asked(&core, vec![order.clone()])
    };
    core.on_panic_sweep(whole);
    let check = verify(&core);
    assert_eq!(
        (&check["canceled"], &check["rounds"]),
        (&json!(1), &json!(1))
    );
    look(&mut core, vec![order]);
    assert_eq!(verify(&core)["canceled"], 2, "it still stands");
    look(&mut core, Vec::new());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
}

/// The same with a dex that answers after two refusals: the check asks that dex again and ends clean.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_refused_with_429_is_asked_again_and_the_rest_is_canceled() {
    let (mock, desk) = desk_on(&["ETH", HIP3_STANDARD_COIN]).await;
    hip3_order(&mock, &desk).await;
    mock.fail_info("frontendOpenOrders", None, 429, 2);
    let from = now_ms();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    mock.resting_from_elsewhere("ETH", true, "1900", "0.1");
    let done = verdict_of(&desk, from).await;
    let check = &done["panic"]["verify"];
    assert_eq!(check["state"], "clean", "{check}");
    assert_eq!(check["canceled"], 1, "{check}");
    assert_eq!(mock.open_orders(), 0);
    stop(desk).await;
}

async fn one_click_bid(desk: &LiveDesk) {
    desk.handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
    desk.handle
        .request(ApiRequest::OneClickOrder {
            coin: PERP_COIN.into(),
            is_buy: true,
            px: 39.8,
            usd: 15.0,
            reduce_only: false,
        })
        .await
        .unwrap();
}

/// An order leaves the desk just before the press and reaches the exchange after the first look.
/// "Clean" is not said before it: once it is, nothing of the account appears on the book.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_on_its_way_at_the_press_is_waited_for() {
    for flatten in [false, true] {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        mock.delay_arrival(900);
        let from = now_ms();
        one_click_bid(&desk).await;
        let press = if flatten {
            ApiRequest::FlattenAll { sell_spot: None }
        } else {
            ApiRequest::CancelAll
        };
        desk.handle.request(press).await.unwrap();
        let done = verdict_of(&desk, from).await;
        assert_eq!(done["panic"]["verify"]["state"], "clean");
        for _ in 0..50 {
            assert_eq!(
                mock.open_orders(),
                0,
                "an order of the desk rests after its check said clean (flatten: {flatten})"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        stop(desk).await;
    }
}

/// The answer to an order on its way at the press is lost, and the order comes to rest three seconds
/// after the press: it is taken off, and "clean" is not said before that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_whose_answer_was_lost_at_the_press_does_not_stay() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.delay_arrival(3_000);
    mock.fail_exchange(502, 1, true);
    let from = now_ms();
    one_click_bid(&desk).await;
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    mock.delay_arrival(0);
    let done = verdict_of(&desk, from).await;
    for _ in 0..50 {
        let said = &done["panic"]["verify"];
        assert_eq!(
            mock.open_orders(),
            0,
            "an order rests after the check: {said}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(done["panic"]["verify"]["state"], "clean");
    stop(desk).await;
}

/// How FLATTEN ALL ended for a long of 0.05 ETH pressed twice, `apart` ms between the presses and
/// `way` ms on an order's way to the exchange.
async fn flattened_twice(apart: u64, way: u64, first: ApiRequest, second: ApiRequest) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    mock.delay_arrival(way);
    let from = now_ms();
    desk.handle.request(first).await.unwrap();
    tokio::time::sleep(Duration::from_millis(apart)).await;
    desk.handle.request(second).await.unwrap();
    until("the position is closed", || {
        mock.perp_positions().is_empty()
    })
    .await;
    println!("MEASURE closed after {} ms", now_ms() - from);
    let done = desk
        .state_where("the run has ended", |s| {
            flatten_state(s)["running"].is_null() && !flatten_state(s)["last"].is_null()
        })
        .await;
    println!("MEASURE last = {}", flatten_state(&done)["last"]);
    assert_eq!(flatten_state(&done)["last"]["state"], "flat");
    let done = verdict_of(&desk, from).await;
    assert_eq!(done["panic"]["verify"]["state"], "clean");
    // beside the line that announces the run, nothing is raised
    let mut raised = critical_alerts(&done);
    raised.retain(|a| !a.contains("orders canceled, closing every position"));
    assert_eq!(raised, Vec::<String>::new());
    assert!(mock.perp_positions().is_empty() && mock.open_orders() == 0);
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_pressed_twice_ends_flat() {
    let flat = || ApiRequest::FlattenAll { sell_spot: None };
    for (apart, way) in [(0, 0), (100, 250), (300, 250), (300, 600)] {
        flattened_twice(apart, way, flat(), flat()).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_and_flatten_all_pressed_together_end_flat() {
    let flat = || ApiRequest::FlattenAll { sell_spot: None };
    for (apart, way) in [(0, 0), (100, 250)] {
        flattened_twice(apart, way, flat(), ApiRequest::CancelAll).await;
        flattened_twice(apart, way, ApiRequest::CancelAll, flat()).await;
    }
}

/// PAPER: an order and a position of the simulator, both buttons and each pressed twice in one
/// instant. The check reads the simulated book: nothing of it is left.
#[test]
fn paper_presses_in_one_instant_end_clean_and_flat() {
    let (mut core, mut rx, main, _) = live_desk();
    core.exec_mode = ExecMode::Paper;
    core.user = None;
    let sz = Decimal::from(20);
    core.send_ioc_capped_req(Owner::Manual, &main, true, sz, false, 300.0, None)
        .unwrap();
    for press in [0, 1, 2, 3] {
        core.on_api(if press % 2 == 0 {
            ApiRequest::FlattenAll { sell_spot: None }
        } else {
            ApiRequest::CancelAll
        })
        .unwrap();
    }
    let t0 = now_ms();
    for at in [1, 250, 1_200, 5_100, 6_200] {
        core.panic_tick(t0 + at);
        core.flatten_tick(t0 + at);
        while let Ok(message) = rx.try_recv() {
            core.handle(message);
        }
    }
    assert!(core.open_positions().is_empty());
    assert_eq!(verify(&core)["state"], "clean", "{}", verify(&core));
    assert_eq!(core.flat.last.as_ref().unwrap()["state"], "flat");
}
