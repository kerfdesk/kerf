// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.1.4 tests of the core alone (paper, no exchange): which orders are emergency closes, the
//! beacon of the trading socket, and FLATTEN ALL on a carry held outside a pair.

use super::flatten_desk::FlattenConfig;
use super::panic_desk::{bbo_to_drop, BEACON_COIN};
use super::*;
use hl_core::hip3::{FeeRates, Market, MarketKind};

pub(super) fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// An offline paper core whose first perp (`SOAK0`, mid 10) has a spot pair `@1` trading its
/// token at about the same price, linked to it for Cash & Carry.
pub(super) fn carry_core() -> (Core, mpsc::UnboundedReceiver<CoreMsg>) {
    let (mut core, rx, _ui) = offline_core(4);
    let spot = Market {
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
        ctx: Some(AssetCtx::spot(10.02, Some(10.02), 2_000_000.0, 10.0)),
        oi_cap_usd: None,
    };
    core.universe.add_spot(vec![spot]);
    core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("SOAK0", 10.0, 3)));
    core.universe.link_carry();
    assert_eq!(
        core.universe.get("@1").unwrap().carry_perp.as_deref(),
        Some("SOAK0"),
        "the spot pair is linked to its perp"
    );
    (core, rx)
}

/// Delivers what the core sent itself.
fn run(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
}

pub(super) fn ioc(core: &mut Core, coin: &str, is_buy: bool, px: &str, sz: &str) {
    let req_id = core.next_manual_req();
    let asset = core.universe.get(coin).unwrap().asset_id;
    core.exec(
        Owner::Manual,
        ExecCmd::Place {
            req_id,
            coin: coin.into(),
            asset,
            is_buy,
            px: dec(px),
            sz: dec(sz),
            tif: Tif::Ioc,
            reduce_only: false,
            cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
        },
    );
}

/// 20 tokens bought on spot (19.986 after the fee in tokens) and `short` of the perp sold: a
/// carry nobody registered as a pair.
pub(super) fn carry_by_hand(short: &str) -> (Core, mpsc::UnboundedReceiver<CoreMsg>) {
    let (mut core, mut rx) = carry_core();
    ioc(&mut core, "@1", true, "10.2", "20");
    ioc(&mut core, "SOAK0", false, "9.8", short);
    run(&mut core, &mut rx);
    assert_eq!(core.paper.position("SOAK0"), -dec(short));
    assert_eq!(core.paper.spot_token("@1").total, dec("19.986"));
    (core, rx)
}

/// Runs a FLATTEN ALL to its end: its rounds, the answers, the verdict.
pub(super) fn finish_flatten(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    let start = now_ms();
    for step in 0..40u64 {
        run(core, rx);
        if core.flatten.is_none() {
            return;
        }
        core.flatten_tick(start + step * 700);
    }
    run(core, rx);
    panic!("FLATTEN ALL did not end: {:?}", core.flat.last);
}

pub(super) fn sells_of(core: &Core, coin: &str) -> Vec<String> {
    core.exec_log
        .iter()
        .filter(|e| e.coin == coin && e.kind == "ioc" && e.detail.starts_with("SELL"))
        .map(|e| e.detail.clone())
        .collect()
}

/// Which orders are emergency closes (and so go out without the builder code from their first
/// attempt): every close while a FLATTEN ALL runs, a guard's close, an exchange stop-loss.
/// Nothing that opens, and no planned close.
#[test]
fn emergency_closes_are_named_exactly() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let asset = core.universe.markets[0].asset_id;
    let place = |reduce_only: bool| ExecCmd::Place {
        req_id: 1,
        coin: coin.clone(),
        asset,
        is_buy: false,
        px: dec("9.9"),
        sz: dec("5"),
        tif: Tif::Ioc,
        reduce_only,
        cloid: make_cloid(0, 9, 1),
    };
    let trigger = |tpsl: Tpsl, reduce_only: bool| ExecCmd::PlaceTrigger {
        req_id: 2,
        coin: coin.clone(),
        asset,
        is_buy: false,
        trigger_px: dec("9"),
        limit_px: dec("8"),
        sz: dec("5"),
        tpsl,
        reduce_only,
        cloid: make_cloid(0, 9, 2),
    };
    // no run: a close from the position's row, a chase exit, a take-profit are planned orders
    assert!(!core.emergency_close(Owner::Manual, &place(true)));
    assert!(!core.emergency_close(Owner::Chase(1), &place(true)));
    assert!(!core.emergency_close(Owner::Bracket(1), &trigger(Tpsl::Tp, true)));
    // a stop-entry is no stop-loss of a position
    assert!(!core.emergency_close(Owner::Entry(1), &trigger(Tpsl::Sl, false)));
    // the exchange stop-loss and the guard's protective close: always
    assert!(core.emergency_close(Owner::Bracket(1), &trigger(Tpsl::Sl, true)));
    assert!(core.emergency_close(Owner::Guard, &place(true)));

    // what loses the code is decided on the action itself: only what cannot add exposure
    let closing = core.build_action(Owner::Manual, &place(true)).unwrap();
    let opening = core.build_action(Owner::Manual, &place(false)).unwrap();
    // a taker close carries no code since 1.3: there is nothing to take off it
    assert!(matches!(closing, Action::Order { builder: None, .. }));
    assert_eq!(hl_core::builder::emergency_without_builder(&closing), None);
    // the one close that carries it is an algorithm's post-only close (a passive exit)
    let passive = |reduce_only: bool| ExecCmd::Place {
        req_id: 3,
        coin: coin.clone(),
        asset,
        is_buy: false,
        px: dec("10.1"),
        sz: dec("5"),
        tif: Tif::Alo,
        reduce_only,
        cloid: make_cloid(1, 0, 3),
    };
    // a TWAP's: the other algorithms carry no code to strip
    let passive_close = core.build_action(Owner::Twap(1), &passive(true)).unwrap();
    let passive_open = core.build_action(Owner::Twap(1), &passive(false)).unwrap();
    if core.builder.is_active() {
        let bare = hl_core::builder::emergency_without_builder(&passive_close).expect("a close");
        assert!(matches!(bare, Action::Order { builder: None, .. }));
        assert!(matches!(
            passive_close,
            Action::Order {
                builder: Some(_),
                ..
            }
        ));
    }
    assert_eq!(
        hl_core::builder::emergency_without_builder(&passive_open),
        None
    );
    assert_eq!(hl_core::builder::emergency_without_builder(&opening), None);
    assert!(hl_core::builder::closes_only(&closing));
    assert!(!hl_core::builder::closes_only(&opening));

    // while FLATTEN ALL runs every order is judged an emergency (and only closes are stripped)
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    assert!(core.flatten.is_some());
    assert!(core.emergency_close(Owner::Manual, &place(true)));
    assert!(core.emergency_close(Owner::Pair(3), &place(true)));
    assert!(!core.emergency_close(Owner::Bracket(1), &trigger(Tpsl::Tp, true)));
}

/// The telemetry of a finished run lists one cap per round sent: one round, one cap.
#[test]
fn a_finished_run_lists_one_cap_per_round_sent() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    ioc(&mut core, &coin, true, "10.2", "5");
    run(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), dec("5"));
    core.flatten_api(Some(FlattenConfig {
        mode: None,
        slippage_cap_pct: Some(1.0),
        unwind_spot: None,
    }))
    .unwrap();
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    finish_flatten(&mut core, &mut rx);
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["rounds_sent"], 1, "{last}");
    assert_eq!(last["caps_pct"], json!([1.0]), "{last}");
    assert_eq!(last["state"], "flat");
    assert!(core.paper.position(&coin).is_zero());
    // the policy still names both rounds it may take
    assert_eq!(core.flatten_view(now_ms())["caps_pct"], json!([1.0, 1.0]));

    // nothing open: no round, no cap
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    finish_flatten(&mut core, &mut rx);
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["rounds_sent"], 0, "{last}");
    assert_eq!(last["caps_pct"], json!([]), "{last}");
}

/// A frame of BTC's book on the trading socket is the beacon. On a desk that follows BTC for no
/// other reason it is counted and goes no further: no book, no mid, nothing for Crash Mode. On a
/// desk that follows BTC the same frame is also its book.
#[test]
fn a_beacon_frame_of_an_unfollowed_btc_stops_at_the_watchdog() {
    let (mut core, _rx, _ui) = offline_core(4);
    // a desk with sockets: what it has not subscribed to for a market's sake is the beacon alone
    // (a core without sockets is handed its markets directly and keeps every book: see below)
    core.offline = false;
    let frames = |core: &Core| {
        core.watchdog.view(now_ms(), &core.beacon)["beacon"]["frames"]
            .as_u64()
            .unwrap()
    };
    assert_eq!(frames(&core), 0);
    for step in 0..3 {
        core.on_ws(WsEvent::Book(synthetic_book(BEACON_COIN, 60_000.0, step)));
    }
    assert_eq!(frames(&core), 3);
    assert!(
        !core.books.contains_key(BEACON_COIN) && !core.book_rx.contains_key(BEACON_COIN),
        "the beacon is no followed market"
    );
    let view = core.watchdog.view(now_ms(), &core.beacon);
    assert_eq!(view["beacon"]["stream"], "bbo");
    assert_eq!(view["beacon"]["coin"], "BTC");
    assert_eq!(view["beacon"]["armed"], true);
    // another market's frame is not the beacon
    let other = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&other, 10.0, 1)));
    assert_eq!(frames(&core), 3);

    // followed for its own sake: the beacon counts it, and the desk keeps the book
    core.bbo_subs.insert(BEACON_COIN.to_string());
    core.on_ws(WsEvent::Book(synthetic_book(BEACON_COIN, 60_000.0, 4)));
    assert_eq!(frames(&core), 4);
    assert!(core.books.contains_key(BEACON_COIN));

    // a core without sockets (tests, benchmarks) subscribes to nothing: a BTC book handed to it
    // is a market of its own and is kept
    let (mut offline, _rx, _ui) = offline_core(4);
    offline.on_ws(WsEvent::Book(synthetic_book(BEACON_COIN, 60_000.0, 1)));
    assert!(offline.books.contains_key(BEACON_COIN));
}

/// The beacon's `bbo` subscription survives whatever the desk stops following.
#[test]
fn the_beacon_stream_is_never_unsubscribed() {
    let set = |coins: &[&str]| -> HashSet<String> { coins.iter().map(|c| c.to_string()).collect() };
    let mut dropped = bbo_to_drop(&set(&["BTC", "ETH", "HYPE"]), &set(&["HYPE"]));
    dropped.sort();
    assert_eq!(dropped, vec!["ETH".to_string()]);
    assert!(bbo_to_drop(&set(&["BTC"]), &set(&[])).is_empty());
    assert_eq!(BEACON_COIN, "BTC");
}

// FLATTEN ALL and spot held outside a pair: v1.2.0 never sells it (the run's own spot rounds are
// gone). The tests of the rule are in `core_v120_tests.rs`.

/// Found by the core fuzzer once the process was stalled for a few seconds (it had been there
/// since spot was added): a Smart Maker BUY on a spot pair marked reduce-only skipped the gates of
/// an entry (fresh market data, the Tilt Guard) as a close does, and then - spot has no
/// reduce-only orders, the engine drops the flag - went out as a plain buy on a market whose data
/// was down. It is refused. A reduce-only SELL on spot is a close (bounded by the tokens held)
/// and is still taken.
#[test]
fn a_reduce_only_buy_on_spot_is_refused_not_taken_for_a_close() {
    let (mut core, mut rx) = carry_core();
    let params = |is_buy: bool, reduce_only: bool| ChaseParams {
        coin: "@1".into(),
        is_buy,
        usd: Some(50.0),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        reduce_only,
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
    };
    // the market data connection is down: nothing may open here
    core.on_ws(WsEvent::Disconnected("drill".into()));
    run(&mut core, &mut rx);
    assert!(core.staleness("@1", now_ms()).is_some());
    let sent = core.exec_log.len();
    let plain = core
        .on_api(ApiRequest::ChaseStart(params(true, false)))
        .unwrap_err();
    assert!(plain.contains("stale"), "{plain}");
    let disguised = core
        .on_api(ApiRequest::ChaseStart(params(true, true)))
        .unwrap_err();
    assert!(
        disguised.contains("a spot buy cannot be reduce-only"),
        "{disguised}"
    );
    run(&mut core, &mut rx);
    assert!(core.chases.is_empty(), "no engine was started");
    assert_eq!(core.exec_log.len(), sent, "nothing was sent");
    assert!(core.paper.spot_token("@1").total.is_zero());

    // a reduce-only sell of tokens the wallet holds is a close: taken, also on stale data
    core.on_ws(WsEvent::Connected);
    core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 4)));
    ioc(&mut core, "@1", true, "10.2", "20");
    run(&mut core, &mut rx);
    core.on_ws(WsEvent::Disconnected("drill".into()));
    run(&mut core, &mut rx);
    let closing = core.on_api(ApiRequest::ChaseStart(params(false, true)));
    assert!(closing.is_ok(), "{closing:?}");
    // and on a perp a reduce-only buy is what it says: the close of a short, never refused here
    let perp = ChaseParams {
        coin: "SOAK0".into(),
        ..params(true, true)
    };
    let answer = core.on_api(ApiRequest::ChaseStart(perp));
    assert!(
        !answer
            .as_ref()
            .is_err_and(|e| e.contains("cannot be reduce-only")),
        "{answer:?}"
    );
}
