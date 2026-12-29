// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tests of the routed tasks in the core: the Passive TWAP, split orders across deployers, the
//! venue advisor, position protectors, the `%` size buttons and "cancel this market".

use super::*;
use hl_core::ws::Trade;
use hl_engines::passive_twap::SliceMode;
use hl_engines::position_protector::{ProtectConfig, ProtectMode};

fn twap_params(coin: &str, usd: f64) -> TwapParams {
    TwapParams {
        far_px: None,
        leave_rest: false,
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        duration_min: 2.0,
        slice_interval_s: Some(10.0),
        randomize: false,
        price_guard: None,
        mode: SliceMode::StrictPassive,
        max_spread_bps: None,
        split: false,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        shield_enabled: Some(false),
        exchange_stop: None,
        adaptive: None,
    }
}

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

/// A seller sweeps `coin` down to `px`: every bid of ours at or above it fills.
fn sell_through(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    px: f64,
    tid: u64,
) {
    let trade = Trade {
        coin: coin.to_string(),
        side: "A".into(),
        px: px::from_f64(px).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid,
        users: None,
    };
    core.on_ws(WsEvent::Trades(vec![trade]));
    pump(core, rx);
}

/// Lets the settle windows of canceled orders pass.
fn settle(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(320));
    core.on_tick();
    pump(core, rx);
}

fn resting(core: &Core, coin: &str) -> Decimal {
    core.paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| o.sz)
        .sum()
}

fn stale(core: &mut Core, coin: &str) {
    let now = now_ms();
    core.book_rx.insert(coin.to_string(), now - 20_000);
    core.ctx_rx.remove(coin);
    core.refresh_stale(now);
}

#[test]
fn twap_places_fills_pauses_and_cancels() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = twap_params(&coin, 600.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        stop_px: None,
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    let certified = core.stats.certified;
    let started = core.on_api(ApiRequest::TwapStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(
        (
            started["slices"].as_u64(),
            started["slice_interval_ms"].as_u64()
        ),
        (Some(12), Some(10_000))
    );
    // the first slice rests: a twelfth of the size, post-only, through the certified fee path
    let order = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .cloned()
        .expect("the first slice rests");
    assert_eq!(order.sz, Decimal::from(5), "$600 at 10.00 in 12 slices");
    assert_eq!(parse_cloid(&order.cloid).map(|c| c.0), Some(id));
    assert!(core.stats.certified > certified);
    assert_eq!(core.active_engine_count(), 1);
    assert!(core.followed_markets().contains(&coin));

    // it fills: the fill reaches the TWAP and arms the exchange stop for exactly that size
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    assert_eq!(core.twaps[&id].filled(), Decimal::from(5));
    let stop = core
        .paper
        .triggers()
        .find(|t| t.coin == coin)
        .cloned()
        .expect("an exchange stop rests");
    assert_eq!((stop.sz, stop.is_buy), (Decimal::from(5), false));
    let savings = core.twaps[&id].savings();
    assert!(
        savings.filled_usd > 49.0 && savings.benchmark_usd > 0.0,
        "{savings:?}"
    );
    assert!(
        core.scorecard().passive_usd >= savings.benchmark_usd - 1e-9,
        "the scorecard counts it"
    );

    // stale market data: the schedule stands still and nothing rests
    core.twaps.get_mut(&id).unwrap().on_tick(now_ms());
    stale(&mut core, &coin);
    pump(&mut core, &mut rx);
    let snapshot = core.twaps[&id].snapshot();
    assert_eq!(
        (snapshot.phase, snapshot.pause_reason),
        ("paused", Some("paused"))
    );
    assert_eq!(resting(&core, &coin), Decimal::ZERO);
    assert!(
        core.paper.triggers().any(|t| t.coin == coin),
        "the exchange stop stays"
    );

    // cancel: the task ends, the stop keeps protecting the position
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 4)));
    core.on_api(ApiRequest::TwapCancel { id }).unwrap();
    settle(&mut core, &mut rx);
    assert!(
        core.twaps[&id].is_terminal(),
        "{}",
        core.twaps[&id].snapshot().phase
    );
    assert_eq!(
        (resting(&core, &coin), core.active_engine_count()),
        (Decimal::ZERO, 0)
    );
    assert!(core.paper.triggers().any(|t| t.coin == coin));
    let before = core.scorecard().passive_usd;
    core.on_api(ApiRequest::Dismiss { id }).unwrap();
    assert!(core.twaps.is_empty());
    assert!(
        (core.scorecard().passive_usd - before).abs() < 1e-9,
        "its savings stay in the session"
    );
}

#[test]
fn twap_refusals() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut start = |change: &dyn Fn(&mut TwapParams)| {
        let mut params = twap_params(&coin, 600.0);
        change(&mut params);
        core.on_api(ApiRequest::TwapStart(params)).unwrap_err()
    };
    assert!(start(&|p| p.duration_min = 0.5).contains("1 minute"));
    assert!(start(&|p| p.duration_min = f64::NAN).contains("duration"));
    assert!(start(&|p| p.slice_interval_s = Some(2.0)).contains("5 seconds"));
    assert!(start(&|p| p.usd = Some(5.0)).contains("at least $10"));
    assert!(start(&|p| p.usd = None).contains("enter a size"));
    assert!(start(&|p| p.price_guard = Some(-1.0)).contains("Price Guard"));
    assert!(start(&|p| p.max_spread_bps = Some(0.0)).contains("Max Spread"));
    assert!(start(&|p| p.coin = "NOPE".into()).contains("unknown market"));
    // a stop on the wrong side of the price
    assert!(start(&|p| p.exchange_stop = Some(BracketConfig {
        stop_pct: None,
        stop_px: Some(11.0),
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new()
    }))
    .contains("below the price"));
    // a single market has nobody to split with
    assert!(start(&|p| p.split = true).contains("no other deployer"));
    assert!(core.twaps.is_empty() && core.brackets.is_empty() && core.venue_owner.is_empty());

    // stale data, the guard's reduce-only mode and the extension cap refuse it like any entry
    core.reduce_only.insert(coin.clone());
    assert!(core
        .on_api(ApiRequest::TwapStart(twap_params(&coin, 600.0)))
        .unwrap_err()
        .contains("reduce-only"));
    core.reduce_only.clear();
    let capped = ApiRequest::Ext {
        label: "twap".into(),
        cap_usd: 500.0,
        inner: Box::new(ApiRequest::TwapStart(twap_params(&coin, 600.0))),
        source: None,
    };
    assert!(core.on_api(capped).unwrap_err().starts_with(EXT_CAP));
    stale(&mut core, &coin);
    assert!(core
        .on_api(ApiRequest::TwapStart(twap_params(&coin, 600.0)))
        .unwrap_err()
        .contains("stale"));
    assert!(core.twaps.is_empty());
}

#[test]
fn twap_preview_estimates_savings() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = twap_params(&coin, 6_000.0);
    params.slice_interval_s = None;
    params.duration_min = 30.0;
    let preview = core.on_api(ApiRequest::TwapPreview(params)).unwrap();
    assert_eq!(
        (
            preview["slices"].as_u64(),
            preview["slice_interval_ms"].as_u64()
        ),
        (Some(20), Some(90_000))
    );
    assert!((preview["slice_usd"].as_f64().unwrap() - 300.0).abs() < 1e-9);
    // half the spread plus the fee difference (taker 4.5, maker 1.5 + builder 0.5 bps), less what
    // resting orders pay while they wait
    let drift = hl_engines::estimate::passive_drift_bps(None);
    let bps = preview["est_saved_bps"].as_f64().unwrap();
    let market_cost =
        preview["taker_cost_bps"].as_f64().unwrap() - preview["passive_cost_bps"].as_f64().unwrap();
    assert!((bps - market_cost).abs() < 1e-9 && bps > 2.5, "{preview}");
    // a bid 10 bps under the mid, the fees of a passive fill, and the wait
    let passive = preview["passive_cost_bps"].as_f64().unwrap();
    assert!((passive - (2.0 - 10.0 + drift)).abs() < 0.01, "{preview}");
    assert!((preview["est_saved_usd"].as_f64().unwrap() - bps / 10_000.0 * 6_000.0).abs() < 1e-9);
    assert!(core.twaps.is_empty(), "a preview starts nothing");
}

/// Three HIP-3 listings named SOAK1: xyz (growth mode) and io trade the same contract, km quotes
/// it in another unit (ten times the price).
fn deployers() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(4);
    let mut markets = core.universe.markets.clone();
    let base = markets[1].clone();
    let listing = |dex: &str, index: u32| hip3::Market {
        coin: format!("{dex}:SOAK1"),
        dex: dex.into(),
        dex_index: index,
        asset_id: 100_000 + index * 10_000 + 1,
        growth_mode: false,
        fees: hip3::FeeRates {
            taker: 0.0009,
            maker: 0.0003,
        },
        ..base.clone()
    };
    markets.push(listing("io", 2));
    markets.push(listing("km", 3));
    core.universe = Universe::from_markets(markets);
    core.rebuild_radar();
    core.on_ws(WsEvent::Book(synthetic_book("xyz:SOAK1", 17.3, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.3, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("km:SOAK1", 173.0, 3)));
    (core, rx, ui)
}

#[test]
fn venue_advisor_compares_valid_deployers_only() {
    let (mut core, _rx, _ui) = deployers();
    let ask = |core: &mut Core, coin: &str| {
        core.on_api(ApiRequest::Venues {
            coin: coin.into(),
            is_buy: true,
            usd: 1_000.0,
            taker: false,
        })
        .unwrap()
    };
    // from io: xyz is in growth mode (0.3 against 3 bps maker; a person's Smart Maker carries no KERF fee)
    let view = ask(&mut core, "io:SOAK1");
    assert_eq!(
        (
            view["advice"]["coin"].as_str(),
            view["mismatched"].as_u64(),
            view["valid_venues"].as_u64()
        ),
        (Some("xyz:SOAK1"), Some(1), Some(2))
    );
    assert!(
        (view["advice"]["saves_bps"].as_f64().unwrap() - 2.7).abs() < 1e-6,
        "{view}"
    );
    assert!((view["advice"]["saves_usd"].as_f64().unwrap() - 0.27).abs() < 1e-6);
    assert_eq!(
        view["rows"].as_array().map(Vec::len),
        Some(2),
        "the other unit is not even listed"
    );
    assert_eq!(view["split"].as_bool(), Some(true));
    // from xyz there is nothing better
    assert!(ask(&mut core, "xyz:SOAK1")["advice"].is_null());
    // a stale book or a guard hold takes a deployer out
    stale(&mut core, "xyz:SOAK1");
    let view = ask(&mut core, "io:SOAK1");
    assert!(
        view["advice"].is_null()
            && view["valid_venues"].as_u64() == Some(1)
            && view["split"].as_bool() == Some(false),
        "{view}"
    );
    core.on_ws(WsEvent::Book(synthetic_book("xyz:SOAK1", 17.3, 4)));
    core.reduce_only.insert("xyz:SOAK1".into());
    assert!(ask(&mut core, "io:SOAK1")["advice"].is_null());
    // km alone: its "alternatives" are another unit
    core.reduce_only.clear();
    let view = ask(&mut core, "km:SOAK1");
    assert_eq!(
        (view["mismatched"].as_u64(), view["valid_venues"].as_u64()),
        (Some(2), Some(1))
    );
    assert!(core
        .on_api(ApiRequest::Venues {
            coin: "NOPE".into(),
            is_buy: true,
            usd: 1_000.0,
            taker: false,
        })
        .is_err());
    assert!(core
        .on_api(ApiRequest::Venues {
            coin: "io:SOAK1".into(),
            is_buy: true,
            usd: f64::NAN,
            taker: false,
        })
        .is_err());
}

#[test]
fn split_order_works_two_deployers_under_one_budget() {
    let (mut core, mut rx, _ui) = deployers();
    let mut params = chase_params("xyz:SOAK1", 2_000.0);
    params.split = true;
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        stop_px: None,
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    let started = core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(
        started["venues"],
        json!(["xyz:SOAK1", "io:SOAK1"]),
        "km trades another unit"
    );
    let total = core.routers[&id].budget();
    let (xyz, io) = (resting(&core, "xyz:SOAK1"), resting(&core, "io:SOAK1"));
    assert!(xyz > Decimal::ZERO && io > Decimal::ZERO && resting(&core, "km:SOAK1").is_zero());
    assert!(
        xyz + io <= total && total - (xyz + io) < Decimal::new(2, 2),
        "{xyz} + {io} of {total}"
    );
    // each venue trades under its own id, which leads back to the task and to its own stop
    let io_id = core
        .paper
        .orders()
        .find(|o| o.coin == "io:SOAK1")
        .and_then(|o| parse_cloid(&o.cloid))
        .map(|c| c.0)
        .unwrap();
    assert_ne!(io_id, id);
    assert_eq!(core.task_of_engine(io_id), Some(Owner::Router(id)));
    assert_eq!(
        core.brackets.keys().copied().collect::<Vec<_>>(),
        [id, io_id]
    );
    assert!(core.next_engine_id > io_id);

    // io fills: its own exchange stop arms, on io, for what io filled; xyz has none yet
    sell_through(&mut core, &mut rx, "io:SOAK1", 17.0, 1);
    let stops: Vec<(String, Decimal)> = core
        .paper
        .triggers()
        .map(|t| (t.coin.clone(), t.sz))
        .collect();
    assert_eq!(stops, [("io:SOAK1".to_string(), io)]);
    assert_eq!(core.routers[&id].filled(), io);
    assert!(core.routers[&id].filled() + resting(&core, "xyz:SOAK1") <= total);

    // xyz goes stale: its order is pulled, and after its late fills could have come, io takes over
    stale(&mut core, "xyz:SOAK1");
    pump(&mut core, &mut rx);
    assert_eq!(resting(&core, "xyz:SOAK1"), Decimal::ZERO);
    core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.3, 5)));
    settle(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.3, 6)));
    pump(&mut core, &mut rx);
    assert!(
        resting(&core, "io:SOAK1") > Decimal::ZERO,
        "io works what xyz gave back"
    );
    assert!(core.routers[&id].filled() + resting(&core, "io:SOAK1") <= total);

    // CANCEL ALL: both venues' orders go, the armed stop stays
    core.on_api(ApiRequest::CancelAll).unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.orders().count(), 0);
    assert!(core.routers[&id].is_terminal());
    assert_eq!(core.paper.triggers().count(), 1);
    assert!(core.paper.position("io:SOAK1") == io && core.paper.position("xyz:SOAK1").is_zero());
}

#[test]
fn split_refusals() {
    let (mut core, _rx, _ui) = deployers();
    let mut start = |change: &dyn Fn(&mut ChaseParams)| {
        let mut params = chase_params("xyz:SOAK1", 2_000.0);
        params.split = true;
        change(&mut params);
        core.on_api(ApiRequest::ChaseStart(params)).unwrap_err()
    };
    assert!(start(&|p| p.reduce_only = true).contains("reduce-only"));
    assert!(start(&|p| p.slice_usd = Some(100.0)).contains("iceberg"));
    // $20 cannot give two legs of $12
    assert!(start(&|p| p.usd = Some(20.0)).contains("no other deployer"));
    // km's only "alternatives" trade another unit
    assert!(start(&|p| p.coin = "km:SOAK1".into()).contains("no other deployer"));
    assert!(core.routers.is_empty() && core.venue_owner.is_empty() && core.brackets.is_empty());
}

/// A paper long of 20 on the first market at about 10.01.
fn long_position(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> String {
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(20), false)
        .unwrap();
    pump(core, rx);
    assert_eq!(core.paper.position(&coin), Decimal::from(20));
    coin
}

fn mark(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
    pump(core, rx);
    core.protect_tick(now_ms());
}

fn stop_px(core: &Core, coin: &str) -> Vec<Decimal> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin)
        .map(|t| t.trigger_px)
        .collect()
}

#[test]
fn auto_be_moves_the_exchange_stop_to_breakeven() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    let cfg = ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.8,
            offset_bps: None,
            trigger_bps: None,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    };
    let armed = core
        .on_api(ApiRequest::Protect {
            coin: coin.clone(),
            cfg: Some(cfg),
        })
        .unwrap();
    assert_eq!(
        (armed["badge"].as_str(), armed["state"].as_str()),
        (Some("BE ARMED"), Some("armed"))
    );
    assert!(core.followed_markets().contains(&coin));
    // below the trigger nothing happens
    mark(&mut core, &mut rx, &coin, entry * 1.005);
    assert!(stop_px(&core, &coin).is_empty());
    // past it: a real exchange stop at the entry plus the round-trip fees
    mark(&mut core, &mut rx, &coin, entry * 1.01);
    let stops = stop_px(&core, &coin);
    assert_eq!(stops.len(), 1);
    let fee = 0.00045;
    let breakeven = entry * (1.0 + fee) / (1.0 - fee);
    assert!(
        to_f64(stops[0]) >= breakeven && to_f64(stops[0]) - breakeven < 0.011,
        "{} vs {breakeven}",
        stops[0]
    );
    core.protect_tick(now_ms());
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.badge, snapshot.state, snapshot.moves),
        ("BE DONE", "done", 1)
    );
    // the price falls back: the stop stays where it is
    mark(&mut core, &mut rx, &coin, entry * 1.002);
    assert_eq!(stop_px(&core, &coin), stops);
    // the position closes: the protector goes with it
    core.on_api(ApiRequest::Flatten { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert!(core.protectors.is_empty());
}

#[test]
fn trailing_stop_only_ever_tightens() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    // a stop the user set first, 2 % below the entry
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let first = stop_px(&core, &coin);
    assert_eq!(first.len(), 1);
    let cfg = ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 1.0,
            trail_pct: 0.5,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    mark(&mut core, &mut rx, &coin, entry * 1.005);
    assert_eq!(stop_px(&core, &coin), first, "not active yet");
    // +2 %: the same stop moves up to 0.5 % under the peak (the new one first, then the old one goes)
    mark(&mut core, &mut rx, &coin, entry * 1.02);
    let trailed = stop_px(&core, &coin);
    assert_eq!(trailed.len(), 1, "{trailed:?}");
    let wanted = entry * 1.02 * 0.995;
    assert!(
        trailed[0] > first[0] && (to_f64(trailed[0]) - wanted).abs() < 0.011,
        "{} vs {wanted}",
        trailed[0]
    );
    core.protect_tick(now_ms());
    assert_eq!(core.protectors[&coin].snapshot().badge, "TRAILING");
    // the price retraces (not as far as the stop): nothing moves, least of all down
    for px in [entry * 1.018, entry * 1.017, entry * 1.02] {
        mark(&mut core, &mut rx, &coin, px);
        assert_eq!(stop_px(&core, &coin), trailed);
    }
    // half the position closed by hand: the stop follows the size, at the same price
    core.on_api(ApiRequest::ClosePosition {
        coin: coin.clone(),
        fraction: 0.5,
        maker: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(&mut core, &mut rx);
    let after: Vec<(Decimal, Decimal)> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin)
        .map(|t| (t.trigger_px, t.sz))
        .collect();
    assert_eq!(after, [(trailed[0], Decimal::from(10))]);
    // CANCEL ALL keeps the stop and the protection; removing the protection keeps the stop
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert!(core.protectors.contains_key(&coin) && stop_px(&core, &coin) == trailed);
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: None,
    })
    .unwrap();
    assert!(core.protectors.is_empty() && stop_px(&core, &coin) == trailed);
    assert!(core
        .on_api(ApiRequest::Protect {
            coin: coin.clone(),
            cfg: None
        })
        .is_err());
}

#[test]
fn trailing_waits_for_room_in_the_rate_budget() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    let cfg = ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 1.0,
            trail_pct: 0.5,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    // the address budget is nearly spent
    core.limiter.set_budget(9_990, 10_000);
    mark(&mut core, &mut rx, &coin, entry * 1.02);
    assert!(
        stop_px(&core, &coin).is_empty(),
        "no stop move without room for it"
    );
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!((snapshot.refused, snapshot.moves), (1, 0));
    assert!(
        snapshot.message.contains("rate guard"),
        "{}",
        snapshot.message
    );
}

#[test]
fn protect_refusals() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let cfg = ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.8,
            offset_bps: None,
            trigger_bps: None,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    };
    let flat = core.universe.markets[2].coin.clone();
    assert!(core
        .on_api(ApiRequest::Protect {
            coin: flat,
            cfg: Some(cfg)
        })
        .unwrap_err()
        .contains("no position"));
    let coin = long_position(&mut core, &mut rx);
    let bad = ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 1.0,
            trail_pct: 90.0,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    };
    assert!(core
        .on_api(ApiRequest::Protect {
            coin: coin.clone(),
            cfg: Some(bad)
        })
        .is_err());
    assert!(core.protectors.is_empty());
    // stale data: marks do not reach the protector
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    stale(&mut core, &coin);
    let entry = core.entry_of(&coin).unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: entry * 1.05,
            oracle_px: entry * 1.05,
            mid_px: Some(entry * 1.05),
            ..AssetCtx::default()
        },
    });
    core.book_rx.insert(coin.clone(), now_ms() - 20_000);
    core.ctx_rx.remove(&coin);
    pump(&mut core, &mut rx);
    assert!(core.paper.triggers().next().is_none());
}

/// v1.3.1 (LEDGER 9): PAPER with an address that holds nothing showed "EQUITY —" and "$0.00 free", and an order the paper account of $10,000
/// has the money for was refused on the page.
#[test]
fn a_paper_desk_with_an_empty_address_shows_the_paper_account() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.account_value = Some(0.0);
    core.withdrawable = Some(0.0);
    let (equity, free) = core.shown_money();
    assert!((equity.unwrap() - 10_000.0).abs() < 1e-6, "{equity:?}");
    assert_eq!(free, core.free_margin());
    assert!(free.unwrap() > 9_999.0, "{free:?}");
    // an address with money of its own shows its own, and one that is not read yet shows nothing
    core.account_value = Some(250.0);
    core.withdrawable = Some(200.0);
    assert_eq!(core.shown_money(), (Some(250.0), Some(200.0)));
    core.user = Some(Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap());
    core.account_value = None;
    core.withdrawable = None;
    assert_eq!(core.shown_money(), (None, None));
    // LIVE: an empty account is an empty account
    core.exec_mode = ExecMode::Live;
    core.account_value = Some(0.0);
    core.withdrawable = Some(0.0);
    assert_eq!(core.shown_money(), (Some(0.0), Some(0.0)));
}

/// The row of a PAPER position said "Mark" over the middle of the book: 47.811 beside the 47.834 of the market's header, and its P&L was
/// counted from it. It is the exchange's mark in the row, the P&L, the equity and the free margin, as Hyperliquid counts a live position.
#[test]
fn a_paper_position_is_valued_at_the_exchanges_mark() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    let row = |core: &Core| {
        let of_coin = core.positions_view().into_iter().find(|p| p.coin == coin);
        of_coin.expect("the position")
    };
    let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-9, "{a} {b}");
    // no mark has come yet: the middle of the book
    near(row(&core).mark_px.unwrap(), 10.0);
    let equity = core.shown_money().0.unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 10.2,
            oracle_px: 10.2,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        },
    });
    let p = row(&core);
    near(p.mark_px.unwrap(), 10.2);
    near(p.notional.unwrap(), 51.0);
    near(p.upnl.unwrap(), (10.2 - p.entry_px) * 5.0);
    near(core.shown_money().0.unwrap(), equity + 1.0);
    let margin = 51.0 / f64::from(p.leverage.unwrap());
    near(core.free_margin().unwrap(), equity + 1.0 - margin);
    // the mark stopped coming: an old one is not passed for the price of now
    core.ctx_rx.insert(coin.clone(), now_ms() - 60_000);
    near(row(&core).mark_px.unwrap(), 10.0);
}

/// v1.3.1 (LEDGER 29): "Cancel yours" at a price where a task works ends the task, and says which.
#[test]
fn a_level_cancelled_under_a_task_names_the_task_it_stopped() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = chase_params(&coin, 300.0);
    params.offset_ticks = 5;
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let order = core
        .orders_view()
        .into_iter()
        .find(|o| o.coin == coin && o.owner.starts_with("engine#"))
        .expect("the task's order rests");
    let done = core
        .on_api(ApiRequest::OneClickCancelLevel {
            coin,
            px: order.px.parse().unwrap(),
        })
        .unwrap();
    assert_eq!(done["canceled"], 1, "{done}");
    let stopped = done["stopped"][0].as_str().unwrap_or_default();
    assert!(
        stopped.starts_with("Smart Maker #") && stopped.ends_with(" stopped"),
        "{done}"
    );
}

#[test]
fn size_buttons_use_the_free_margin() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let size = |core: &mut Core, pct: f64| {
        core.on_api(ApiRequest::SizePct {
            coin: coin.clone(),
            pct,
            leg_b: None,
            beta: None,
        })
        .unwrap()
    };
    // paper: the $10,000 of the Equity tile, 10x cross by default
    let quarter = size(&mut core, 25.0);
    assert!(
        (quarter["usd"].as_f64().unwrap() - 23_750.0).abs() < 1e-6,
        "{quarter}"
    );
    assert_eq!(
        (quarter["leverage"].as_u64(), quarter["cross"].as_bool()),
        (Some(10), Some(true))
    );
    assert!(quarter["note"].as_str().unwrap().contains("10x cross"));
    // isolated at 3x: a third of the notional is locked as margin
    core.on_api(ApiRequest::SetLeverage {
        coin: coin.clone(),
        leverage: 3,
        cross: false,
    })
    .unwrap();
    let all = size(&mut core, 100.0);
    assert!(
        (all["usd"].as_f64().unwrap() - 28_500.0).abs() < 1e-6
            && all["note"].as_str().unwrap().contains("3x isolated"),
        "{all}"
    );
    // an open position takes its margin out of what is free
    let held = long_position(&mut core, &mut rx);
    assert_eq!(held, coin);
    let after = size(&mut core, 100.0)["available_usd"].as_f64().unwrap();
    assert!(
        after < 10_000.0 - 60.0 && after > 10_000.0 - 75.0,
        "20 at 10 with 3x margin: {after}"
    );
    // a pair: both legs' margin
    let leg_b = core.universe.markets[2].coin.clone();
    let pair = core
        .on_api(ApiRequest::SizePct {
            coin: coin.clone(),
            pct: 100.0,
            leg_b: Some(leg_b),
            beta: Some(1.0),
        })
        .unwrap();
    assert!(
        (pair["usd"].as_f64().unwrap() - after * 0.95 / (1.0 / 3.0 + 0.1)).abs() < 1e-6,
        "{pair}"
    );
    for pct in [0.0, 101.0, f64::NAN] {
        assert!(core
            .on_api(ApiRequest::SizePct {
                coin: coin.clone(),
                pct,
                leg_b: None,
                beta: None
            })
            .is_err());
    }
    // live without a balance yet: no guess
    core.exec_mode = ExecMode::Live;
    assert!(core
        .on_api(ApiRequest::SizePct {
            coin: coin.clone(),
            pct: 50.0,
            leg_b: None,
            beta: None
        })
        .unwrap_err()
        .contains("not known yet"));
    core.withdrawable = Some(2_000.0);
    core.leverage.clear();
    // live, the leverage not read from the exchange yet (v1.2.3): no size at a default
    let unread = size(&mut core, 50.0);
    assert!(
        unread["usd"].is_null() && unread["leverage_source"] == "unread",
        "{unread}"
    );
    // read: the share of the free margin at the account's own leverage
    core.leverage.insert(
        coin.clone(),
        LeverageSetting {
            value: 10,
            cross: true,
        },
    );
    core.leverage_known_ms.insert(coin.clone(), now_ms());
    let live = size(&mut core, 50.0);
    assert!(
        (live["usd"].as_f64().unwrap() - 9_500.0).abs() < 1e-6,
        "{live}"
    );
}

#[test]
fn cancel_market_leaves_stops_and_other_markets() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let other = core.universe.markets[2].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&other, 24.6, 3)));
    core.on_api(ApiRequest::ChaseStart(chase_params(&other, 300.0)))
        .unwrap();
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    core.on_api(ApiRequest::ChaseStart(chase_params(&coin, 300.0)))
        .unwrap();
    core.on_api(ApiRequest::TwapStart(twap_params(&coin, 600.0)))
        .unwrap();
    // a 1-click order of the user on the same market
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.clone(),
        is_buy: true,
        px: 9.9,
        usd: 50.0,
        reduce_only: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        (
            core.paper.orders().filter(|o| o.coin == coin).count(),
            core.paper.orders().filter(|o| o.coin == other).count()
        ),
        (3, 1)
    );
    let done = core
        .on_api(ApiRequest::CancelMarket { coin: coin.clone() })
        .unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(
        (done["engines"].as_u64(), done["orders"].as_u64()),
        (Some(2), Some(1))
    );
    assert_eq!(core.paper.orders().filter(|o| o.coin == coin).count(), 0);
    assert_eq!(
        core.paper.orders().filter(|o| o.coin == other).count(),
        1,
        "the other market keeps working"
    );
    assert_eq!(
        core.paper.triggers().filter(|t| t.coin == coin).count(),
        1,
        "the exchange stop stays"
    );
    assert_eq!(core.active_engine_count(), 1);
    assert!(core
        .on_api(ApiRequest::CancelMarket {
            coin: "NOPE".into()
        })
        .is_err());
}

#[test]
fn finished_tasks_are_capped() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    for _ in 0..MAX_FINISHED_ENGINES + 4 {
        let id = core
            .on_api(ApiRequest::TwapStart(twap_params(&coin, 600.0)))
            .unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        core.on_api(ApiRequest::TwapCancel { id }).unwrap();
    }
    settle(&mut core, &mut rx);
    assert!(core.twaps.values().all(|t| t.is_terminal()));
    core.prune_finished();
    assert_eq!(core.twaps.len(), MAX_FINISHED_ENGINES);
    assert!(core.venue_owner.is_empty());
}

/// A TWAP whose exchange stop-loss fired goes on buying; with a fixed stop price every later
/// slice is sold by the stop the moment it fills.
#[test]
fn twap_stops_after_its_stop_loss_fired() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = twap_params(&coin, 600.0);
    params.slice_interval_s = Some(5.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: None,
        stop_px: Some(9.8),
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    let id = core.on_api(ApiRequest::TwapStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    assert!(
        core.paper.position(&coin) > Decimal::ZERO && stop_px(&core, &coin).len() == 1,
        "the first slice filled and its stop rests"
    );
    // the market falls through the stop: it fires and closes what the TWAP bought
    for step in 0..3 {
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 9.6, 10 + step)));
        core.on_ws(WsEvent::AssetCtx {
            coin: coin.clone(),
            ctx: AssetCtx {
                mark_px: 9.6,
                oracle_px: 9.6,
                mid_px: Some(9.6),
                ..AssetCtx::default()
            },
        });
        pump(&mut core, &mut rx);
    }
    assert_eq!(core.paper.position(&coin), Decimal::ZERO, "stopped out");
    let journal = core.fill_journal.len();
    // the next 12 seconds of the schedule, the market staying under the stop price
    for round in 0..40u64 {
        std::thread::sleep(Duration::from_millis(300));
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 9.6, 20 + round)));
        core.on_tick();
        pump(&mut core, &mut rx);
        sell_through(&mut core, &mut rx, &coin, 9.5, 100 + round);
        pump(&mut core, &mut rx);
    }
    let later: Vec<(String, bool, f64)> = core
        .fill_journal
        .iter()
        .skip(journal)
        .map(|f| (f.owner.clone(), f.is_buy, f.sz))
        .collect();
    let bought = later.iter().filter(|f| f.1).count();
    let dumped = later
        .iter()
        .filter(|f| !f.1 && f.0.starts_with("stop#"))
        .count();
    assert!(
        later.is_empty(),
        "after its stop-loss fired the TWAP ({}) bought {bought} more slice(s) under the stop price and the stop sold {dumped} of them at once: {later:?}",
        core.twaps[&id].snapshot().phase
    );
}

/// A fixed stop price of a split order is checked against the first venue only and then used
/// on every venue.
#[test]
fn split_stop_price_is_checked_on_every_venue() {
    let (mut core, mut rx, _ui) = deployers();
    // io trades 1.7 % under xyz (the same contract by the 2 % rule)
    core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.0, 3)));
    let mut params = chase_params("xyz:SOAK1", 2_000.0);
    params.split = true;
    // below xyz (17.30), above io (17.00)
    params.exchange_stop = Some(BracketConfig {
        stop_pct: None,
        stop_px: Some(17.1),
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    let Ok(started) = core.on_api(ApiRequest::ChaseStart(params)) else {
        return;
    }; // refused: fine
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    assert_eq!(started["venues"], json!(["xyz:SOAK1", "io:SOAK1"]));
    sell_through(&mut core, &mut rx, "io:SOAK1", 16.9, 1);
    let bought = core.routers[&id].filled();
    assert!(bought > Decimal::ZERO, "io filled");
    for step in 0..3 {
        core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.0, 10 + step)));
        core.on_ws(WsEvent::AssetCtx {
            coin: "io:SOAK1".into(),
            ctx: AssetCtx {
                mark_px: 17.0,
                oracle_px: 17.0,
                mid_px: Some(17.0),
                ..AssetCtx::default()
            },
        });
        pump(&mut core, &mut rx);
    }
    assert_eq!(
        core.paper.position("io:SOAK1"),
        bought,
        "the stop at 17.1 sits above the market of io (17.0) and sold what io had just bought"
    );
}

/// Auto-BE reports BE DONE although only the part of the position a task built has a stop.
#[test]
fn auto_be_covers_the_whole_position() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx); // 20, no stop
                                                  // a Smart Maker adds 5 with its own exchange stop
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        stop_px: None,
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    settle(&mut core, &mut rx);
    let position = core.paper.position(&coin);
    assert_eq!(position, Decimal::from(25));
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let entry = core.entry_of(&coin).unwrap();
    let cfg = ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.8,
            offset_bps: None,
            trigger_bps: None,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    mark(&mut core, &mut rx, &coin, entry * 1.01);
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(1_100));
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    core.protect_tick(now_ms());
    let snapshot = core.protectors[&coin].snapshot();
    let protected: Decimal = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| t.sz)
        .sum();
    assert!(
        snapshot.badge == "BE DONE" && protected >= position,
        "badge {}, but only {protected} of {position} has a stop",
        snapshot.badge
    );
}

/// A tighter Set SL whose placement is still in flight is replaced by the looser stop the
/// protector proposes.
#[test]
fn protector_does_not_loosen_a_stop_in_flight() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(stop_px(&core, &coin).len(), 1);
    let cfg = ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 1.0,
            trail_pct: 0.5,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    // the market is 2 % up; the user tightens the stop by hand to 0.2 % under the price
    let top = entry * 1.02;
    core.on_ws(WsEvent::Book(synthetic_book(&coin, top, 3)));
    pump(&mut core, &mut rx);
    let tight = (top * 0.998 * 100.0).floor() / 100.0;
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: None,
            stop_px: Some(tight),
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    // its placement is not answered yet when the next mark reaches the protector (0.5 % trail)
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: top,
            oracle_px: top,
            mid_px: Some(top),
            ..AssetCtx::default()
        },
    });
    for _ in 0..4 {
        pump(&mut core, &mut rx);
        std::thread::sleep(Duration::from_millis(1_100));
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    let stops = stop_px(&core, &coin);
    assert!(
        !stops.is_empty() && stops.iter().all(|s| to_f64(*s) >= tight - 1e-9),
        "the stop the user set at {tight} was loosened: {stops:?}"
    );
}

/// The protector of a long stays on the row of the short the position flipped into, with its
/// TRAILING badge, although the short has no stop.
#[test]
fn protector_goes_when_the_position_flips() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    let cfg = ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 1.0,
            trail_pct: 0.5,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    mark(&mut core, &mut rx, &coin, entry * 1.02);
    assert_eq!(stop_px(&core, &coin).len(), 1, "trailing");
    // sold 40 at market: the long 20 is now a short 20
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(40), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::from(-20));
    for _ in 0..2 {
        std::thread::sleep(Duration::from_millis(1_050));
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    assert!(
        stop_px(&core, &coin).is_empty(),
        "the stop of the long is gone"
    );
    let left: Vec<(bool, &str, &str)> = core
        .protectors
        .values()
        .map(|p| p.snapshot())
        .map(|s| (s.is_long, s.badge, s.state))
        .collect();
    assert!(
        left.is_empty(),
        "the short has no stop, but its row still carries the protector of the long: {left:?}"
    );
}

/// Esc (cancel this market) pulls KERF's orders, not an order placed from another client.
#[test]
fn cancel_market_leaves_other_apps_orders() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    // a reduce-only limit (a take-profit) placed in Hyperliquid's own UI: no client id
    let foreign = OrderView {
        oid: 77,
        coin: coin.clone(),
        is_buy: false,
        px: "10.5".into(),
        sz: "5".into(),
        orig_sz: "5".into(),
        owner: owner_of_cloid(None),
        reduce_only: true,
        t_ms: 1,
        trigger_px: None,
        tpsl: None,
        cloid: None,
    };
    core.live_orders.insert(foreign.oid, foreign);
    let done = core
        .on_api(ApiRequest::CancelMarket { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        done["orders"].as_u64(),
        Some(0),
        "an order of another app was canceled: {done}"
    );
}

/// Split requests warm the other deployers past the 16-market bound of `ApiRequest::Warm`,
/// even when they are refused.
#[test]
fn split_requests_respect_the_warm_cap() {
    let (mut core, _rx, _ui) = offline_core(4);
    let mut markets = core.universe.markets.clone();
    let base = markets[1].clone();
    for n in 0..12u32 {
        for (index, dex) in ["xyz", "io", "km", "para", "mkts"].iter().enumerate() {
            markets.push(hip3::Market {
                coin: format!("{dex}:WARM{n}"),
                dex: (*dex).into(),
                dex_index: index as u32 + 1,
                asset_id: 200_000 + n * 10 + index as u32,
                ..base.clone()
            });
        }
    }
    core.universe = Universe::from_markets(markets);
    core.rebuild_radar();
    for n in 0..12 {
        let mut params = twap_params(&format!("xyz:WARM{n}"), 600.0);
        params.split = true;
        let request = ApiRequest::Ext {
            label: "twap".into(),
            cap_usd: 5_000.0,
            inner: Box::new(ApiRequest::TwapStart(params)),
            source: None,
        };
        assert!(core.on_api(request).is_err(), "no book yet: refused");
    }
    assert!(core.twaps.is_empty());
    assert!(
        core.warm.len() <= 16,
        "{} markets warmed by 12 refused requests",
        core.warm.len()
    );
}

/// The same for a plain Smart Maker: once its exchange stop-loss fired, what is left of the order
/// is not worked any more.
#[test]
fn smart_maker_stops_after_its_stop_loss_fired() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = chase_params(&coin, 500.0);
    // an iceberg: 10 of the 50 shown at a time
    params.slice_usd = Some(100.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: None,
        stop_px: Some(9.8),
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    });
    let id = core.on_api(ApiRequest::ChaseStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    // a seller takes the slice that shows
    let bid = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .map(|o| o.px)
        .expect("the order rests");
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: bid - Decimal::new(2, 2),
        sz: Decimal::from(500),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    let bought = core.paper.position(&coin);
    assert!(
        bought > Decimal::ZERO && bought < Decimal::from(50),
        "a partial fill: {bought}"
    );
    assert_eq!(stop_px(&core, &coin).len(), 1);
    // the market falls through the stop
    for step in 0..3 {
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 9.6, 10 + step)));
        pump(&mut core, &mut rx);
    }
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO, "stopped out");
    assert!(
        core.chases[&id].is_terminal(),
        "{}",
        core.chases[&id].snapshot().phase
    );
    assert_eq!(
        resting(&core, &coin),
        Decimal::ZERO,
        "nothing is bought back under the stop"
    );
}

/// Sends a mark to the protector without delivering what it sets off.
fn mark_quietly(core: &mut Core, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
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

/// Delivers what is queued, but the exchange answers the next stop placement with `refusal`.
/// The paper exchange had accepted it: with `on_book` false it is taken off its book again (a
/// refusal), with `on_book` true it stays (the answer was lost, the order rests). Returns
/// whether a placement was refused.
fn pump_refusing_stop(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    refusal: ExecResult,
    on_book: bool,
) -> bool {
    let mut refused = false;
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done)
                if !refused
                    && done.kind == "trigger"
                    && matches!(done.owner, Owner::Bracket(_))
                    && matches!(done.result, ExecResult::Resting { .. }) =>
            {
                refused = true;
                if !on_book {
                    let newest = core
                        .paper
                        .triggers()
                        .filter(|t| t.coin == done.coin)
                        .max_by_key(|t| t.oid)
                        .map(|t| t.cloid)
                        .unwrap();
                    let asset = core.market_spec(&done.coin).unwrap().asset_id;
                    let fees = core.paper_fees(&done.coin);
                    let cancel = ExecCmd::CancelByCloid {
                        req_id: 0,
                        coin: done.coin.clone(),
                        asset,
                        cloid: newest,
                    };
                    assert_eq!(
                        core.paper.execute(&cancel, None, fees, now_ms()).0,
                        ExecResult::Canceled
                    );
                }
                done.result = refusal.clone();
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    refused
}

fn protect_lines(core: &Core) -> Vec<String> {
    core.exec_log
        .iter()
        .filter(|e| e.owner == "protect")
        .map(|e| format!("{} -> {}", e.detail, e.result))
        .collect()
}

fn trailing(activate_pct: f64, trail_pct: f64) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct,
            trail_pct,
            min_step_bps: 20.0,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    }
}

/// A long of 20 with a stop 2 % under the entry and a trailing protector; the market is 2 % up
/// and the move of the stop has just been sent (its answer is still queued).
fn stop_move_in_flight() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    String,
    f64,
    Vec<Decimal>,
) {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let first = stop_px(&core, &coin);
    assert_eq!(first.len(), 1);
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(trailing(1.0, 0.5)),
    })
    .unwrap();
    mark_quietly(&mut core, &coin, entry * 1.02);
    assert_eq!(core.protectors[&coin].snapshot().state, "moving");
    (core, rx, coin, entry, first)
}

/// The exchange refuses the replacement while the old stop is armed. The protector learns it
/// with the answer, not when its 30 s wait for an answer runs out; the old stop stays, at its
/// own level, also when it is resized later.
#[test]
fn refused_stop_move_reaches_protector() {
    let (mut core, mut rx, coin, _entry, first) = stop_move_in_flight();
    let started = std::time::Instant::now();
    assert!(pump_refusing_stop(
        &mut core,
        &mut rx,
        ExecResult::rejected("Invalid TP/SL price. asset=7"),
        false
    ));
    let snapshot = core.protectors[&coin].snapshot();
    // (the wait it spares is thirty seconds: ten leave a hot machine its time and still tell the two apart)
    assert!(
        started.elapsed() < crate::test_timing::fuse_secs(10),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(
        (snapshot.state, snapshot.refused, snapshot.moves),
        ("trailing", 1, 0),
        "{}",
        snapshot.message
    );
    assert!(
        snapshot.message.contains("Invalid TP/SL price"),
        "{}",
        snapshot.message
    );
    assert!(core.protect_pending.is_empty());
    assert_eq!(stop_px(&core, &coin), first, "the old stop is the only one");
    let lines = protect_lines(&core);
    assert!(
        lines
            .iter()
            .any(|l| l.contains("Invalid TP/SL price") && l.contains("stays")),
        "{lines:?}"
    );
    // half the position is closed by hand: the stop follows the size at the level that is armed
    core.on_api(ApiRequest::ClosePosition {
        coin: coin.clone(),
        fraction: 0.5,
        maker: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(&mut core, &mut rx);
    let after: Vec<(Decimal, Decimal)> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin)
        .map(|t| (t.trigger_px, t.sz))
        .collect();
    assert_eq!(after, [(first[0], Decimal::from(10))]);
}

/// The same refusal as an HTTP 429: the request budget backs off, and the protector asks
/// again only after its own back-off, never in a loop.
#[test]
fn rate_limited_stop_move_backs_off_without_resending() {
    let (mut core, mut rx, coin, entry, first) = stop_move_in_flight();
    let limited = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    };
    assert!(pump_refusing_stop(&mut core, &mut rx, limited, false));
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.refused),
        ("trailing", 1),
        "{}",
        snapshot.message
    );
    assert!(core.limiter.is_backing_off(now_ms()));
    assert_eq!(stop_px(&core, &coin), first);
    // marks keep coming for two seconds: nothing is sent for the stop
    let sent = core.stats.orders_sent;
    for step in 0..4 {
        std::thread::sleep(Duration::from_millis(500));
        core.on_tick();
        mark(
            &mut core,
            &mut rx,
            &coin,
            entry * (1.02 + 0.001 * step as f64),
        );
    }
    assert_eq!(core.stats.orders_sent, sent, "{:?}", protect_lines(&core));
    assert_eq!(stop_px(&core, &coin), first);
    assert_eq!(core.protectors[&coin].snapshot().moves, 0);
}

/// The answer is lost on the network: the new stop may rest. The old one stays until the exchange
/// says that the new one does; then that one is the only stop, at the level the protector asked for.
#[test]
fn unanswered_stop_move_is_recognized() {
    let (mut core, mut rx, coin, _entry, first) = stop_move_in_flight();
    assert!(pump_refusing_stop(
        &mut core,
        &mut rx,
        ExecResult::transport("operation timed out"),
        true
    ));
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.refused),
        ("moving", 0),
        "{}",
        snapshot.message
    );
    pump(&mut core, &mut rx);
    assert!(stop_px(&core, &coin).contains(&first[0]), "the old one");
    std::thread::sleep(Duration::from_millis(1_600));
    core.on_tick();
    pump(&mut core, &mut rx);
    let moved = stop_px(&core, &coin);
    assert!(
        moved.len() == 1 && moved[0] > first[0],
        "{moved:?} vs {first:?}"
    );
    core.on_tick();
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.moves),
        ("trailing", 1),
        "{}",
        snapshot.message
    );
}

/// After the back-off the protector asks again and the stop moves; it never ends up below the
/// level that was armed.
#[test]
fn refused_stop_move_retries_after_backoff() {
    let (mut core, mut rx, coin, entry, first) = stop_move_in_flight();
    assert!(pump_refusing_stop(
        &mut core,
        &mut rx,
        ExecResult::rejected("Invalid TP/SL price. asset=7"),
        false
    ));
    mark(&mut core, &mut rx, &coin, entry * 1.021);
    assert_eq!(stop_px(&core, &coin), first, "inside the back-off");
    std::thread::sleep(Duration::from_millis(3_100));
    core.on_tick();
    mark(&mut core, &mut rx, &coin, entry * 1.021);
    let moved = stop_px(&core, &coin);
    assert!(
        moved.len() == 1 && moved[0] > first[0],
        "{moved:?} vs {first:?}"
    );
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!((snapshot.moves, snapshot.refused), (1, 1));
}

/// A position without a stop: the first stop the protector places is refused. Said at once and
/// in the log; nothing is placed while the mark is on the wrong side of the level, and the stop
/// goes out, at breakeven and no lower, once the mark is clear of it again.
#[test]
fn refused_first_stop_avoids_a_loss() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    let cfg = ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.8,
            offset_bps: None,
            trigger_bps: None,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    };
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(cfg),
    })
    .unwrap();
    mark_quietly(&mut core, &coin, entry * 1.01);
    assert!(pump_refusing_stop(
        &mut core,
        &mut rx,
        ExecResult::rejected("Invalid TP/SL price. asset=7"),
        false
    ));
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.refused, snapshot.badge),
        ("armed", 1, "BE ARMED"),
        "{}",
        snapshot.message
    );
    assert!(stop_px(&core, &coin).is_empty());
    let lines = protect_lines(&core);
    assert!(
        lines.iter().any(|l| l.contains("no exchange stop")),
        "{lines:?}"
    );
    // the price is back at the entry, under breakeven: no stop is placed there
    std::thread::sleep(Duration::from_millis(3_100));
    core.on_tick();
    mark(&mut core, &mut rx, &coin, entry * 1.0002);
    assert!(
        stop_px(&core, &coin).is_empty(),
        "a stop under breakeven would lock in a loss"
    );
    assert!(
        core.protectors[&coin]
            .snapshot()
            .message
            .contains("waiting for the mark"),
        "{}",
        core.protectors[&coin].snapshot().message
    );
    // clear of breakeven again: placed, at breakeven
    mark(&mut core, &mut rx, &coin, entry * 1.01);
    let stops = stop_px(&core, &coin);
    let fee = 0.00045;
    assert!(
        stops.len() == 1 && to_f64(stops[0]) >= entry * (1.0 + fee) / (1.0 - fee),
        "{stops:?}"
    );
}

#[test]
fn chart_levels_stay_on_the_safe_side() {
    use tasks::MoveKind::{Limit, Sl, Tp};
    // a long: the stop below the price, the take-profit above; both the mid and the mark count
    assert!(chart_level_check(Sl, true, 99.0, &[100.0, 99.5]).is_ok());
    let refused = chart_level_check(Sl, true, 99.6, &[100.0, 99.5]).unwrap_err();
    assert!(
        refused.starts_with("a long's stop must stay below the price (99.5)")
            && refused.contains("close the position at once"),
        "{refused}"
    );
    assert!(
        chart_level_check(Sl, true, 99.5, &[100.0, 99.5]).is_err(),
        "at the mark it fires at once"
    );
    assert!(chart_level_check(Tp, true, 100.1, &[100.0, 99.5]).is_ok());
    assert!(chart_level_check(Tp, true, 100.0, &[100.0, 99.5])
        .unwrap_err()
        .starts_with("a long's take-profit must stay above"));
    // a short: the reverse
    assert!(chart_level_check(Sl, false, 101.0, &[100.0, 100.4]).is_ok());
    assert!(chart_level_check(Sl, false, 100.3, &[100.0, 100.4])
        .unwrap_err()
        .starts_with("a short's stop must stay above the price (100.4)"));
    assert!(chart_level_check(Tp, false, 99.0, &[100.0]).is_ok());
    assert!(chart_level_check(Tp, false, 100.5, &[100.0])
        .unwrap_err()
        .starts_with("a short's take-profit must stay below"));
    // limits: short of the touch
    assert!(chart_level_check(Limit, true, 99.9, &[100.0]).is_ok());
    assert!(chart_level_check(Limit, true, 100.0, &[100.0])
        .unwrap_err()
        .contains("take liquidity"));
    assert!(chart_level_check(Limit, false, 100.0, &[99.9]).is_ok());
    assert!(chart_level_check(Limit, false, 99.9, &[99.9])
        .unwrap_err()
        .starts_with("a sell limit must stay above the best bid"));
    // no usable price: nothing is judged
    assert!(chart_level_check(Sl, true, 1.0, &[0.0, f64::NAN])
        .unwrap_err()
        .contains("no price"));
}

/// The stop line dragged on the chart: snapped to the tick, the exchange stop moves there, and
/// the log says the user moved it. Every refusal comes before anything is sent.
#[test]
fn dragging_the_stop_line_moves_the_exchange_stop() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            tp_pct: Some(3.0),
            ..BracketConfig::default()
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let mid = core.mid_of(&coin).unwrap();
    let wanted = mid * 0.99 + 0.000_123; // off the tick on purpose
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: wanted,
            oid: None,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    let snapped = Decimal::from_str(moved["px"].as_str().unwrap()).unwrap();
    assert_eq!(
        snapped,
        px::round_px(px::from_f64(wanted), 2, Round::Nearest)
    );
    assert_eq!(moved["moved"], 1);
    let sl: Vec<Decimal> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| t.trigger_px)
        .collect();
    assert_eq!(sl, [snapped], "the old stop is replaced, not doubled");
    let tp: Vec<Decimal> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Tp)
        .map(|t| t.trigger_px)
        .collect();
    assert_eq!(tp.len(), 1, "the take-profit stays");
    assert!(core.exec_log.iter().any(|e| e.owner == "manual"
        && e.detail == format!("exchange stop moved by user -> {snapped} (chart)")));
    // the take-profit line moves to an absolute price, which stays when the position grows
    let tp_px = mid * 1.05;
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Tp,
            px: tp_px,
            oid: None,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    let tp_level = Decimal::from_str(moved["px"].as_str().unwrap()).unwrap();
    let tp: Vec<Decimal> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Tp)
        .map(|t| t.trigger_px)
        .collect();
    assert_eq!(tp, [tp_level]);
    let id = *core.brackets.keys().next().unwrap();
    assert_eq!(
        (
            core.brackets[&id].config().tp_px,
            core.brackets[&id].config().tp_pct
        ),
        (Some(to_f64(tp_level)), None)
    );
    // refusals: through the price, nothing to move, stale data, no request budget
    let through = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: mid * 1.01,
            oid: None,
        })
        .unwrap_err();
    assert!(through.contains("must stay below the price"), "{through}");
    let wrong_tp = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Tp,
            px: entry * 0.99,
            oid: None,
        })
        .unwrap_err();
    assert!(wrong_tp.contains("must stay above the price"), "{wrong_tp}");
    let flat = core.universe.markets[2].coin.clone();
    assert!(core
        .on_api(ApiRequest::MoveOrder {
            coin: flat,
            kind: tasks::MoveKind::Sl,
            px: 1.0,
            oid: None
        })
        .unwrap_err()
        .contains("no position"));
    assert!(core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: -1.0,
            oid: None
        })
        .unwrap_err()
        .contains("above zero"));
    core.limiter.set_budget(9_990, 10_000);
    assert!(core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: mid * 0.98,
            oid: None
        })
        .unwrap_err()
        .contains("rate guard"));
    core.limiter.set_budget(0, 10_000);
    core.book_rx.insert(coin.clone(), now_ms() - 60_000);
    core.last_ws_rx_ms = now_ms() - 60_000;
    assert!(core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: mid * 0.98,
            oid: None
        })
        .unwrap_err()
        .contains("stale"));
    let sl: Vec<Decimal> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| t.trigger_px)
        .collect();
    assert_eq!(sl, [snapped], "no refused move touched the stop");
}

/// A stop moved by hand under a protector: a move of the protector still in flight is dropped,
/// a tighter level keeps the protection, and a looser one after the protector has moved the stop
/// ends it (it would pull the stop straight back).
#[test]
fn hand_moved_stop_leaves_the_protector() {
    let (mut core, mut rx, coin, entry, _first) = stop_move_in_flight();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert_eq!(
        core.protectors[&coin].snapshot().moves,
        1,
        "{}",
        core.protectors[&coin].snapshot().message
    );
    let trailed = to_f64(stop_px(&core, &coin)[0]);
    // tighter than the protector's stop: the protection stays and keeps working from there
    std::thread::sleep(Duration::from_millis(1_050));
    let tighter = (trailed + entry * 1.02) / 2.0;
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: tighter,
        oid: None,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(core.protectors.contains_key(&coin));
    // looser than the stop the protector moved: the protector is removed, said in the log
    let looser = entry * 0.99;
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: looser,
        oid: None,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(
        !core.protectors.contains_key(&coin),
        "the protector would have pulled the stop back"
    );
    assert!(core.exec_log.iter().any(|e| e.kind == "protect"
        && e.detail.starts_with(
            "Trailing removed: the exchange stop was moved by hand to a looser level"
        )));
    // and nothing pulls it back on the next marks
    for _ in 0..3 {
        mark(&mut core, &mut rx, &coin, entry * 1.03);
    }
    let level = to_f64(stop_px(&core, &coin)[0]);
    assert!((level - looser).abs() < 0.011, "{level} vs {looser}");

    // A protector move still on its way when the user moves the stop is dropped, not raced.
    let (mut core, _rx, coin, entry, _first) = stop_move_in_flight();
    assert!(core.protect_pending.contains_key(&coin));
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: entry * 1.005,
        oid: None,
    })
    .unwrap();
    assert!(!core.protect_pending.contains_key(&coin));
    assert!(
        core.protectors.contains_key(&coin),
        "it had not moved anything yet: it stays"
    );
}

/// A 1-click limit order dragged on the chart: canceled first, placed again at the new price with
/// what it had left, through the certified path. Engine orders and crossing prices are refused.
#[test]
fn dragging_a_one_click_limit_order() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    let bid = to_f64(core.books[&coin].best_bid().unwrap().px);
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.clone(),
        is_buy: true,
        px: bid - 0.05,
        usd: 50.0,
        reduce_only: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let ui = core.orders_for_ui();
    assert_eq!(
        ui.len(),
        1,
        "{:?}",
        core.exec_log
            .iter()
            .map(|e| format!("{} {} {}", e.kind, e.detail, e.result))
            .collect::<Vec<_>>()
    );
    assert_eq!(ui[0]["movable"], true, "{}", ui[0]);
    let oid = ui[0]["oid"].as_u64().unwrap();
    let size = ui[0]["sz"].as_str().unwrap().to_string();
    let certified = core.stats.certified;
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: bid - 0.11,
            oid: Some(oid),
        })
        .unwrap();
    assert_eq!(moved["moved"], 1);
    // the cancel is answered first (paper: at once); the new order waits for that answer
    assert_eq!(core.limit_moves.len(), 1);
    assert!(
        core.paper.orders().next().is_none(),
        "the new order is not placed next to the old one"
    );
    pump(&mut core, &mut rx);
    assert!(core.limit_moves.is_empty());
    let orders: Vec<_> = core.paper.orders().collect();
    assert_eq!(orders.len(), 1, "never the old and the new one together");
    assert_eq!(
        orders[0].px,
        Decimal::from_str(moved["px"].as_str().unwrap()).unwrap()
    );
    assert_eq!(px::wire(orders[0].sz), size);
    assert_ne!(orders[0].oid, oid);
    assert_eq!(
        core.stats.certified,
        certified + 1,
        "the new order went through CertifiedOrderBatch"
    );
    let new_oid = orders[0].oid;
    // through the book: refused before anything is sent
    let ask = to_f64(core.books[&coin].best_ask().unwrap().px);
    let crossing = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: ask,
            oid: Some(new_oid),
        })
        .unwrap_err();
    assert!(
        crossing.contains("must stay below the best ask"),
        "{crossing}"
    );
    assert!(core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: bid,
            oid: None
        })
        .unwrap_err()
        .contains("order id"));
    // an engine's order is the engine's to re-price
    let chase = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin, 50.0)))
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    pump(&mut core, &mut rx);
    let engine_order = core
        .orders_view()
        .into_iter()
        .find(|o| o.owner == format!("engine#{chase}"))
        .unwrap();
    let refused = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: bid - 0.2,
            oid: Some(engine_order.oid),
        })
        .unwrap_err();
    assert!(refused.contains("1-click"), "{refused}");
    assert_eq!(
        core.orders_for_ui()
            .iter()
            .find(|o| o["oid"] == engine_order.oid)
            .unwrap()["movable"],
        false
    );
    // the order filled before its cancel landed: nothing is placed, the log says why
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: bid - 0.07,
            oid: Some(new_oid),
        })
        .unwrap();
    assert_eq!(moved["moved"], 1);
    let mut placed = false;
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done)
                if done.kind == "cancel" && matches!(done.owner, Owner::Manual) =>
            {
                done.result = ExecResult::rejected(
                    "Order was never placed, already canceled, or filled. asset=0",
                );
                core.handle(CoreMsg::Exec(done));
            }
            CoreMsg::Exec(done) if done.kind == "place" => {
                placed = true;
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    assert!(!placed);
    assert!(core.exec_log.iter().any(|e| e.detail.starts_with(&format!(
        "limit move aborted: order {new_oid} filled or was canceled"
    ))));
}

/// The position closes while a protector's stop move is on its way, and the exchange refuses the
/// new stop for having nothing left to reduce: the log says the move was aborted because the
/// position is closed, not that a stop is missing.
#[test]
fn stop_move_on_closed_position_says_aborted() {
    let (mut core, mut rx, coin, _entry, _first) = stop_move_in_flight();
    assert!(
        protect_lines(&core)
            .iter()
            .any(|l| l.starts_with("exchange stop moved by protector: Trailing -> ")),
        "{:?}",
        protect_lines(&core)
    );
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(20), true)
        .unwrap();
    assert!(core.paper.position(&coin).is_zero());
    assert!(pump_refusing_stop(
        &mut core,
        &mut rx,
        ExecResult::rejected("Reduce only order would increase position. asset=0"),
        false
    ));
    let lines = protect_lines(&core);
    let aborted: Vec<&String> = lines
        .iter()
        .filter(|l| l.starts_with(tasks::STOP_MOVE_ABORTED))
        .collect();
    assert_eq!(aborted.len(), 1, "{lines:?}");
    assert!(aborted[0].ends_with("-> refused"), "{}", aborted[0]);
    assert!(
        !lines
            .iter()
            .any(|l| l.contains("was not placed") || l.contains("has no exchange stop")),
        "{lines:?}"
    );
}

/// Who moved a stop is in its own log: the user (Set SL, BE, the chart) or a protector.
#[test]
fn stop_log_names_who_moved_it() {
    let (mut core, mut rx, coin, entry, _first) = stop_move_in_flight();
    pump(&mut core, &mut rx);
    let id = *core.brackets.keys().next().unwrap();
    let texts = |core: &Core| {
        core.brackets[&id]
            .snapshot()
            .events
            .iter()
            .map(|e| e.text.clone())
            .collect::<Vec<_>>()
    };
    assert!(
        texts(&core)
            .iter()
            .any(|t| t == "exchange stop moved by protector: Trailing"),
        "{:?}",
        texts(&core)
    );
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_px: Some(entry * 1.005),
            ..BracketConfig::default()
        },
    })
    .unwrap();
    assert_eq!(
        texts(&core).first().map(String::as_str),
        Some("exchange stop moved by user")
    );
}

/// A move is replaced by another one before its answer is in, and then refused. The second move
/// counted on the first (a tighter stop on its way): it is not confirmed by that answer, and it
/// does not wait for its timeout either. It fails at once, is asked for again after the
/// back-off, and the stop ends up at its price.
#[test]
fn late_refusal_fails_dependent_move() {
    let (mut core, mut rx, coin, entry, first) = stop_move_in_flight();
    // the answer to the first move is held back
    let mut held = Vec::new();
    while let Ok(message) = rx.try_recv() {
        held.push(message);
    }
    assert!(held
        .iter()
        .any(|m| matches!(m, CoreMsg::Exec(done) if done.kind == "trigger")));
    // the user sets the protection again with a wider trail: a second move, to another price
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(trailing(1.0, 1.0)),
    })
    .unwrap();
    // (the protectors of a desk move one stop a second)
    std::thread::sleep(Duration::from_millis(1_050));
    mark_quietly(&mut core, &coin, entry * 1.02);
    assert_eq!(core.protectors[&coin].snapshot().state, "moving");
    let second = core.protect_pending[&coin].stop_px;
    // now the first one is refused
    for message in held {
        match message {
            CoreMsg::Exec(mut done) if done.kind == "trigger" => {
                let newest = core
                    .paper
                    .triggers()
                    .filter(|t| t.coin == coin)
                    .max_by_key(|t| t.oid)
                    .map(|t| t.cloid)
                    .unwrap();
                let asset = core.market_spec(&coin).unwrap().asset_id;
                let fees = core.paper_fees(&coin);
                core.paper.execute(
                    &ExecCmd::CancelByCloid {
                        req_id: 0,
                        coin: coin.clone(),
                        asset,
                        cloid: newest,
                    },
                    None,
                    fees,
                    now_ms(),
                );
                done.result = ExecResult::rejected("Invalid TP/SL price. asset=7");
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.state, snapshot.refused, snapshot.moves),
        ("trailing", 1, 0),
        "{}",
        snapshot.message
    );
    assert!(
        snapshot.message.contains("was not placed"),
        "{}",
        snapshot.message
    );
    assert_eq!(stop_px(&core, &coin), first);
    // after the back-off the second move goes out and is confirmed
    std::thread::sleep(Duration::from_millis(3_100));
    core.on_tick();
    mark(&mut core, &mut rx, &coin, entry * 1.02);
    let moved = stop_px(&core, &coin);
    assert!(
        moved.len() == 1 && (to_f64(moved[0]) - second).abs() < 1e-9,
        "{moved:?} vs {second}"
    );
    assert_eq!(core.protectors[&coin].snapshot().moves, 1);
}

fn triggers(core: &Core, coin: &str, tpsl: Tpsl) -> Vec<Decimal> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == tpsl)
        .map(|t| t.trigger_px)
        .collect()
}

/// BE moves the stop and leaves the take-profit where it is, also one dragged to a price.
#[test]
fn breakeven_keeps_a_dragged_take_profit() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            tp_pct: Some(5.0),
            ..BracketConfig::default()
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Tp,
            px: 10.8,
            oid: None,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    let level = Decimal::from_str(moved["px"].as_str().unwrap()).unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.2, 3)));
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [level],
        "the dragged take-profit stays"
    );
    let id = *core.brackets.keys().next().unwrap();
    assert_eq!(
        (
            core.brackets[&id].config().tp_px,
            core.brackets[&id].config().tp_pct
        ),
        (Some(to_f64(level)), None)
    );
    assert!(
        triggers(&core, &coin, Tpsl::Sl)[0] > Decimal::from(10),
        "the stop is at breakeven"
    );
}

/// The exchange refuses a protector's stop move after the user dragged the take-profit: the stop
/// goes back, the dragged take-profit stays.
#[test]
fn refused_protector_move_keeps_a_dragged_take_profit() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    let entry = core.entry_of(&coin).unwrap();
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            tp_pct: Some(5.0),
            ..BracketConfig::default()
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let first = triggers(&core, &coin, Tpsl::Sl);
    core.on_api(ApiRequest::Protect {
        coin: coin.clone(),
        cfg: Some(trailing(1.0, 0.5)),
    })
    .unwrap();
    mark_quietly(&mut core, &coin, entry * 1.02);
    assert_eq!(core.protectors[&coin].snapshot().state, "moving");
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Tp,
            px: entry * 1.08,
            oid: None,
        })
        .unwrap();
    let level = Decimal::from_str(moved["px"].as_str().unwrap()).unwrap();
    let mut refused = false;
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done)
                if !refused
                    && done.kind == "trigger"
                    && done.detail.starts_with("STOP")
                    && matches!(done.result, ExecResult::Resting { .. }) =>
            {
                refused = true;
                let newest = core
                    .paper
                    .triggers()
                    .filter(|t| t.coin == done.coin && t.tpsl == Tpsl::Sl)
                    .max_by_key(|t| t.oid)
                    .map(|t| t.cloid)
                    .unwrap();
                let asset = core.market_spec(&done.coin).unwrap().asset_id;
                let fees = core.paper_fees(&done.coin);
                let cancel = ExecCmd::CancelByCloid {
                    req_id: 0,
                    coin: done.coin.clone(),
                    asset,
                    cloid: newest,
                };
                assert_eq!(
                    core.paper.execute(&cancel, None, fees, now_ms()).0,
                    ExecResult::Canceled
                );
                done.result = ExecResult::rejected("Invalid TP/SL price. asset=0");
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    assert!(refused);
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(&mut core, &mut rx);
    let id = *core.brackets.keys().next().unwrap();
    assert_eq!(
        core.brackets[&id].config().tp_px,
        Some(to_f64(level)),
        "{:?}",
        core.brackets[&id].config()
    );
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), [level]);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Sl),
        first,
        "the stop is back at its own level"
    );
}

/// The line of one stop moves that stop only; the other stop of the position stays.
#[test]
fn dragging_one_stop_line_moves_that_stop_only() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = long_position(&mut core, &mut rx);
    core.on_api(ApiRequest::PositionStop {
        coin: coin.clone(),
        cfg: BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        },
    })
    .unwrap();
    pump(&mut core, &mut rx);
    // a Smart Maker buy with a stop of its own, filled by a print through it
    let params = ChaseParams {
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(4.0),
            ..BracketConfig::default()
        }),
        ..chase_params(&coin, 50.0)
    };
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let bid = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .map(|o| o.px)
        .expect("the chase rests");
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: bid - Decimal::new(5, 2),
        sz: Decimal::from(100),
        time: now_ms(),
        tid: 99,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    core.on_tick();
    pump(&mut core, &mut rx);
    let stops: Vec<OrderView> = core
        .orders_view()
        .into_iter()
        .filter(|o| o.coin == coin && o.tpsl.as_deref() == Some("sl"))
        .collect();
    assert_eq!(stops.len(), 2, "{stops:?}");
    let task_stop = stops
        .iter()
        .min_by(|a, b| a.trigger_px.cmp(&b.trigger_px))
        .unwrap()
        .clone();
    let other: Vec<String> = stops
        .iter()
        .filter(|o| o.oid != task_stop.oid)
        .filter_map(|o| o.trigger_px.clone())
        .collect();
    let mid = core.mid_of(&coin).unwrap();
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: mid * 0.99,
        oid: Some(task_stop.oid),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let after: Vec<String> = core
        .orders_view()
        .into_iter()
        .filter(|o| o.coin == coin && o.tpsl.as_deref() == Some("sl"))
        .filter_map(|o| o.trigger_px)
        .collect();
    assert_eq!(after.len(), 2);
    for level in &other {
        assert!(
            after.contains(level),
            "the other stop stays at {level}: {after:?}"
        );
    }
    let gone = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Sl,
            px: mid * 0.99,
            oid: Some(424_242),
        })
        .unwrap_err();
    assert!(gone.contains("no longer on the book"), "{gone}");
}

/// A hand-moved stop is judged against the stop the protector set itself: between that and a
/// tighter stop the user set, the protector has nothing to pull back and stays. Replacing its
/// move in flight is no refusal.
#[test]
fn hand_move_judged_by_protector_level() {
    let (mut core, mut rx, coin, entry, _first) = stop_move_in_flight();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    let own = core.protectors[&coin]
        .snapshot()
        .stop_px
        .expect("the protector's stop is confirmed");
    std::thread::sleep(Duration::from_millis(1_050));
    let tighter = (own + entry * 1.02) / 2.0;
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: tighter,
        oid: None,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    // looser than the user's stop, tighter than the protector's own: it stays
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: (own + tighter) / 2.0,
        oid: None,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(
        core.protectors.contains_key(&coin),
        "{:?}",
        core.exec_log
            .iter()
            .map(|e| e.detail.clone())
            .collect::<Vec<_>>()
    );

    let (mut core, _rx, coin, entry, _first) = stop_move_in_flight();
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Sl,
        px: entry * 1.005,
        oid: None,
    })
    .unwrap();
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!(
        (snapshot.refused, snapshot.state),
        (0, "trailing"),
        "{}",
        snapshot.message
    );
}

/// A 1-click buy resting below the market (paper), and its order id.
fn resting_one_click(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
) -> (u64, f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    let bid = to_f64(core.books[coin].best_bid().unwrap().px);
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.to_string(),
        is_buy: true,
        px: bid - 0.05,
        usd: 50.0,
        reduce_only: false,
    })
    .unwrap();
    pump(core, rx);
    (
        core.paper
            .orders()
            .next()
            .expect("a resting 1-click order")
            .oid,
        bid,
    )
}

/// CANCEL ALL (and FLATTEN ALL, which starts with it) while a chart move's cancel is on its way:
/// the move is dropped, so nothing is placed again after the kill switch.
#[test]
fn cancel_all_drops_a_chart_move_in_flight() {
    for flatten in [false, true] {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        let (oid, bid) = resting_one_click(&mut core, &mut rx, &coin);
        core.on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Limit,
            px: bid - 0.11,
            oid: Some(oid),
        })
        .unwrap();
        assert_eq!(core.limit_moves.len(), 1);
        let kill = if flatten {
            ApiRequest::FlattenAll {
                sell_spot: Some(true),
            }
        } else {
            ApiRequest::CancelAll
        };
        core.on_api(kill).unwrap();
        pump(&mut core, &mut rx);
        assert!(core.limit_moves.is_empty());
        assert_eq!(
            core.paper.orders().count(),
            0,
            "flatten {flatten}: an order rests after the kill switch"
        );
        assert!(core
            .exec_log
            .iter()
            .any(|e| e.detail.contains(&format!("limit move of order {oid}"))
                && e.result == "dropped"));
    }
}

/// Live, the cancel's answer can come before a fill of the order reaches the fill stream: the new
/// order waits for the order stream, which says what was really left.
#[test]
fn live_chart_move_places_what_the_exchange_left() {
    use hl_core::ws::{BasicOrder, OrderUpdate};
    let (mut core, mut rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let order = |oid: u64, status: &str, sz: &str| OrderUpdate {
        order: BasicOrder {
            coin: coin.clone(),
            side: "B".into(),
            limit_px: Decimal::from_str("9.5").unwrap(),
            sz: Decimal::from_str(sz).unwrap(),
            oid,
            timestamp: now_ms(),
            orig_sz: Decimal::from(10),
            cloid: Some(make_cloid(0, ONE_CLICK_LEG, oid).to_hex()),
            reduce_only: false,
        },
        status: status.into(),
        status_timestamp: now_ms(),
    };
    // the exchange plays along: every cancel of ours is confirmed, nothing else is sent anywhere
    let answer = |core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>| -> Vec<String> {
        let mut placed = Vec::new();
        while let Ok(message) = rx.try_recv() {
            match message {
                CoreMsg::Exec(mut done) if done.kind == "cancel" => {
                    done.result = ExecResult::Canceled;
                    core.handle(CoreMsg::Exec(done));
                }
                CoreMsg::Exec(done) if done.kind == "place" => {
                    placed.push(done.detail.clone());
                    core.handle(CoreMsg::Exec(done));
                }
                other => core.handle(other),
            }
        }
        placed
    };
    core.on_ws(WsEvent::OrderUpdates(vec![order(77, "open", "10")]));
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Limit,
        px: 9.4,
        oid: Some(77),
    })
    .unwrap();
    assert!(
        answer(&mut core, &mut rx).is_empty(),
        "the cancel is confirmed, but what was left is not known yet"
    );
    assert_eq!(core.limit_moves.len(), 1);
    // 6 filled while the cancel was on its way: 4 go out at the new price, not 10
    core.on_ws(WsEvent::OrderUpdates(vec![order(77, "canceled", "4")]));
    let placed = answer(&mut core, &mut rx);
    assert_eq!(placed.len(), 1);
    assert!(placed[0].starts_with("BUY 4 @ 9.4"), "{placed:?}");
    assert!(core.limit_moves.is_empty());

    // filled for good while moving: nothing is placed
    core.on_ws(WsEvent::OrderUpdates(vec![order(78, "open", "10")]));
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Limit,
        px: 9.4,
        oid: Some(78),
    })
    .unwrap();
    answer(&mut core, &mut rx);
    core.on_ws(WsEvent::OrderUpdates(vec![order(78, "filled", "0")]));
    assert!(answer(&mut core, &mut rx).is_empty());
    assert!(core.exec_log.iter().any(|e| e
        .detail
        .starts_with("limit move aborted: order 78 ended as filled")));

    // the stream never closes it: given up out loud after a few seconds, nothing placed
    core.on_ws(WsEvent::OrderUpdates(vec![order(79, "open", "10")]));
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Limit,
        px: 9.4,
        oid: Some(79),
    })
    .unwrap();
    answer(&mut core, &mut rx);
    core.expire_limit_moves(now_ms() + 5_000);
    assert!(answer(&mut core, &mut rx).is_empty());
    assert!(core.limit_moves.is_empty());
    assert!(
        core.alerts
            .iter()
            .any(|a| a.message.contains("never said what was left")
                && a.level == AlertLevel::Critical)
    );
}

/// Live, the order stream can report the cancel before its answer arrives: the new order goes out
/// on the stream's word, once, and the late answer places nothing more.
#[test]
fn live_chart_move_stream_before_answer() {
    use hl_core::ws::{BasicOrder, OrderUpdate};
    let (mut core, mut rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let order = |status: &str, sz: &str| OrderUpdate {
        order: BasicOrder {
            coin: coin.clone(),
            side: "B".into(),
            limit_px: Decimal::from_str("9.5").unwrap(),
            sz: Decimal::from_str(sz).unwrap(),
            oid: 77,
            timestamp: now_ms(),
            orig_sz: Decimal::from(10),
            cloid: Some(make_cloid(0, ONE_CLICK_LEG, 77).to_hex()),
            reduce_only: false,
        },
        status: status.into(),
        status_timestamp: now_ms(),
    };
    core.on_ws(WsEvent::OrderUpdates(vec![order("open", "10")]));
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Limit,
        px: 9.4,
        oid: Some(77),
    })
    .unwrap();
    let late: Vec<CoreMsg> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    core.on_ws(WsEvent::OrderUpdates(vec![order("canceled", "4")]));
    for message in late {
        match message {
            CoreMsg::Exec(mut done) if done.kind == "cancel" => {
                done.result = ExecResult::Canceled;
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    pump(&mut core, &mut rx);
    let placed: Vec<&str> = core
        .exec_log
        .iter()
        .filter(|e| e.kind == "place")
        .map(|e| e.detail.as_str())
        .collect();
    assert_eq!(placed.len(), 1, "{placed:?}");
    assert!(placed[0].starts_with("BUY 4 @ 9.4"), "{placed:?}");
    assert!(core.limit_moves.is_empty());
}

/// A switch of account, network or mode while an order is being moved would lose it: refused.
/// A cancel without an answer is not taken for a refusal: the order may be gone.
#[test]
fn chart_move_in_flight_blocks_a_switch() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let (oid, bid) = resting_one_click(&mut core, &mut rx, &coin);
    core.on_api(ApiRequest::MoveOrder {
        coin: coin.clone(),
        kind: tasks::MoveKind::Limit,
        px: bid - 0.11,
        oid: Some(oid),
    })
    .unwrap();
    let blockers = core.on_api(ApiRequest::ActiveCount).unwrap()["blockers"].clone();
    assert!(
        blockers.as_array().unwrap().iter().any(|b| b
            .as_str()
            .unwrap_or_default()
            .contains("being moved from the chart")),
        "{blockers}"
    );
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done) if done.kind == "cancel" => {
                done.result = ExecResult::transport("connection reset");
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    assert!(core.limit_moves.is_empty());
    let line = core
        .exec_log
        .iter()
        .find(|e| e.detail.contains("got no answer"))
        .expect("a log line");
    assert!(
        line.detail.contains("may still rest") && !line.detail.contains("stays at"),
        "{}",
        line.detail
    );
    assert!(core.on_api(ApiRequest::ActiveCount).unwrap()["blockers"]
        .as_array()
        .unwrap()
        .is_empty());
}
