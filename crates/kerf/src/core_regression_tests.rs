// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tests for the trading core: rate guard, dead man's switch, account snapshots, pairs under the
//! stale-data and HIP-3 guards, markouts, CANCEL ALL and the exchange stops.

use super::*;
use hl_core::ws::{FastCtx, Trade};

pub(super) fn position_view(coin: &str, szi: &str) -> PositionView {
    PositionView {
        coin: coin.to_string(),
        szi: szi.to_string(),
        entry_px: 10.01,
        mark_px: Some(10.0),
        notional: None,
        upnl: None,
        realized: None,
        realized_open: None,
        margin_used: None,
        liquidation_px: None,
        leverage: None,
        cross: None,
        adl_index: None,
        adl_rank: None,
    }
}

/// Snapshot requested at `requested_ms`, with the sequence number set to the same value.
pub(super) fn account_update(
    requested_ms: u64,
    positions: Vec<PositionView>,
    read_dexs: &[&str],
    complete: bool,
) -> AccountUpdate {
    AccountUpdate {
        full: true,
        rate_asked: true,
        states: Vec::new(),
        seq: requested_ms,
        requested_ms,
        positions,
        read_dexs: read_dexs.iter().map(|d| d.to_string()).collect(),
        complete,
        account_value: None,
        withdrawable: None,
        rate_used: None,
        rate_cap: None,
        rate_cum_vlm: None,
        balance: None,
        state_ms: HashMap::new(),
    }
}

/// What the exchange stops did since execution-log row `from`.
fn stop_actions(core: &Core, from: usize) -> Vec<String> {
    core.exec_log
        .iter()
        .skip(from)
        .filter(|e| e.owner.starts_with("stop#"))
        .map(|e| format!("{} {}: {} -> {}", e.owner, e.kind, e.detail, e.result))
        .collect()
}

// A vault or an agent address entered as the account: signing as a master would put the orders
// on another account than the one the desk watches, so nothing gets signed.
#[test]
fn vault_address_orders_are_refused() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    core.agent = Some(Arc::new(Wallet::random()));
    core.account_role = AccountRole::Unsupported(VAULT_ROLE);
    let before = core.exec_log.len();
    let _ = core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false);
    pump(&mut core, &mut rx);
    let results: Vec<String> = core
        .exec_log
        .iter()
        .skip(before)
        .map(|e| e.result.clone())
        .collect();
    assert!(
        !results.is_empty() && results.iter().all(|r| r.contains("vault")),
        "{results:?}"
    );
}

pub(super) fn critical(core: &Core, needle: &str) -> Vec<String> {
    core.alerts
        .iter()
        .filter(|a| a.level == AlertLevel::Critical && a.message.contains(needle))
        .map(|a| a.message.clone())
        .collect()
}

fn chase_params(coin: &str) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(500.0),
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

fn pair_params(leg_a: &str, leg_b: &str) -> PairParams {
    PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: leg_a.to_string(),
        leg_b: leg_b.to_string(),
        long_spread: true,
        usd_per_leg: 200.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 500.0,
        slice_usd: None,
        close_mode: None,
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Spread,
    }
}

/// A paper long of 20 on `coin`, protected by an exchange stop set on the position.
fn protected_long(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) -> u32 {
    core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, coin, true, Decimal::from(20), false)
        .unwrap();
    pump(core, rx);
    let started = core
        .on_api(ApiRequest::PositionStop {
            coin: coin.to_string(),
            cfg: BracketConfig {
                stop_pct: Some(2.0),
                stop_px: None,
                tp_pct: None,
                tp_px: None,
                tp_ladder: Vec::new(),
            },
        })
        .unwrap();
    pump(core, rx);
    assert!(
        core.brackets.values().any(|b| b.sl_armed()),
        "the stop rests"
    );
    started["id"].as_u64().unwrap() as u32
}

fn orders_on(core: &Core, coin: &str) -> usize {
    core.paper.orders().filter(|o| o.coin == coin).count()
}

/// Makes a market's data stale (no book or context for 20 s) and lets the core notice.
fn go_stale(core: &mut Core, coin: &str) {
    let now = now_ms();
    core.book_rx.insert(coin.to_string(), now - 20_000);
    core.ctx_rx.remove(coin);
    core.refresh_stale(now);
    assert!(core.stale.contains(coin));
}

/// A refresh whose clearinghouseState requests failed is "unknown", not "no positions": the stop
/// of an open position stays. A refresh that read the dex and shows the position closed still
/// takes the stop down.
#[test]
fn failed_account_refresh_keeps_stops() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    protected_long(&mut core, &mut rx, &coin);
    // Live from here on: the account holds the long, Hyperliquid holds the stop.
    core.exec_mode = ExecMode::Live;
    core.live_positions = vec![position_view(&coin, "20")];
    let before = core.exec_log.len();
    // Every clearinghouseState request failed (HTTP 429 on /info, a timeout).
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1,
        Vec::new(),
        &[],
        false,
    )));
    pump(&mut core, &mut rx);
    assert!(
        stop_actions(&core, before).is_empty(),
        "{:?}",
        stop_actions(&core, before)
    );
    assert_eq!(
        core.position_of(&coin),
        Decimal::from(20),
        "the position as last seen"
    );
    assert!(core
        .brackets
        .values()
        .any(|b| b.position() == Decimal::from(20)));
    // The main dex read, no position there: closed, and the stop is canceled.
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 2,
        Vec::new(),
        &[""],
        true,
    )));
    pump(&mut core, &mut rx);
    assert!(
        stop_actions(&core, before)
            .iter()
            .any(|a| a.contains("cancel")),
        "{:?}",
        stop_actions(&core, before)
    );
}

/// Every dex the desk trades or holds a position on is read, even one outside the first loaded.
#[test]
fn traded_dex_is_read() {
    let (mut core, _rx, _ui) = offline_core(8);
    let hip3 = core
        .universe
        .markets
        .iter()
        .find(|m| m.is_hip3)
        .unwrap()
        .coin
        .clone();
    let dex = hip3::split_coin(&hip3).0.to_string();
    core.live_positions = vec![position_view(&hip3, "3")];
    assert!(
        core.account_dexs().contains(&dex),
        "{:?}",
        core.account_dexs()
    );
}

/// The first account snapshot is taken on the first tick, before market discovery has listed any
/// dex: it reads the validator dex all the same. Reading none, it took a standard account's perps
/// for empty - shown as Unified, its spot USDC offered as the margin of a carry's perp short - until
/// the next snapshot five seconds later (found against the mock exchange).
#[test]
fn validator_dex_read_before_discovery() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.universe = Universe::default();
    assert_eq!(core.account_dexs(), vec![String::new()]);
    let perps = json!({ "marginSummary": { "accountValue": "1000.0" }, "withdrawable": "1000.0", "assetPositions": [] });
    let spot = json!({ "balances": [{ "coin": "USDC", "token": 0, "total": "1000.0", "hold": "0.0", "entryNtl": "0.0" }] });
    let states: Vec<(String, Value)> = core
        .account_dexs()
        .into_iter()
        .map(|dex| (dex, perps.clone()))
        .collect();
    let balance = hl_core::account::aggregate(AccountMode::Unknown, &states, Some(&spot));
    // the mode not read yet: read the standard way, nothing pooled on a guess
    assert_eq!(balance.effective, AccountMode::Unknown, "{balance:?}");
    assert!(!balance.effective.pools_collateral());
    assert_eq!(
        (balance.spot_usdc_available, balance.perps_available),
        (Some(1000.0), Some(1000.0))
    );
}

/// FLATTEN ALL exits delayed by the rate guard (after an exchange push-back) are held and sent
/// once it allows, re-priced and re-sized, not dropped.
#[test]
fn rate_guard_held_exits_are_sent() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coins = [
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    ];
    for coin in &coins {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
        core.send_ioc(Owner::Manual, coin, true, Decimal::from(5), false)
            .unwrap();
    }
    pump(&mut core, &mut rx);
    // One HTTP 429: exits are spaced a second apart.
    core.limiter.on_rate_limited(now_ms());
    core.flatten_sweep(now_ms());
    pump(&mut core, &mut rx);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.result.starts_with(RATE_GUARD) && e.result.contains("held")));
    assert!(critical(&core, "rate guard").is_empty(), "held, not failed");
    for _ in 0..80 {
        std::thread::sleep(Duration::from_millis(50));
        core.on_tick();
        pump(&mut core, &mut rx);
        if coins.iter().all(|c| core.paper.position(c).is_zero()) {
            break;
        }
    }
    let open: Vec<String> = coins
        .iter()
        .filter(|c| !core.paper.position(c).is_zero())
        .cloned()
        .collect();
    assert!(open.is_empty(), "still open: {open:?}");
    assert!(core.deferred.is_empty());
}

/// A held closing IOC whose position closed meanwhile is dropped, not sent to be refused.
#[test]
fn held_exit_is_dropped_when_flat() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.limiter.on_rate_limited(now_ms());
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(5), true)
        .unwrap();
    assert_eq!(core.deferred.len(), 1);
    // Closed by something else meanwhile (the paper exchange directly).
    let close = ExecCmd::Place {
        req_id: 9_999,
        coin: coin.clone(),
        asset: 0,
        is_buy: false,
        px: Decimal::from(9),
        sz: Decimal::from(5),
        tif: Tif::Ioc,
        reduce_only: true,
        cloid: make_cloid(0, 9, 9_999),
    };
    let (fees, book) = (core.paper_fees(&coin), core.books.get(&coin).cloned());
    core.paper.execute(&close, book.as_ref(), fees, now_ms());
    assert!(core.paper.position(&coin).is_zero());
    std::thread::sleep(Duration::from_millis(1_100));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert!(core.deferred.is_empty());
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.result.contains("nothing left to close")));
    assert!(
        critical(&core, "failed").is_empty(),
        "{:?}",
        critical(&core, "failed")
    );
}

const T0: u64 = 1_795_000_000_000;

/// A renewal that times out is retried well before the armed deadline, so the switch doesn't fire
/// and cancel every open order of the account.
#[test]
fn failed_renewal_is_retried_early() {
    let mut dms = DmsState::default();
    let arm = dms.due(T0, true).expect("armed at once");
    dms.inflight = true;
    dms.last_sent_ms = T0;
    dms.on_ack(arm, None);
    let renew_at = T0 + DMS_HEARTBEAT_MS;
    assert!(dms.due(renew_at, true).is_some());
    dms.inflight = true;
    dms.last_sent_ms = renew_at;
    assert_eq!(
        dms.on_ack(
            None,
            Some("error sending request: operation timed out".into())
        ),
        DmsAckEffect::Refused { repeated: false }
    );
    let deadline = dms.armed_until.expect("the first deadline still holds");
    let next = (renew_at..renew_at + 120_000)
        .step_by(TICK_MS as usize)
        .find(|now| dms.due(*now, true).is_some())
        .unwrap();
    assert!(
        next + 10_000 < deadline,
        "retried at T0+{} s, deadline T0+{} s",
        (next - T0) / 1000,
        (deadline - T0) / 1000
    );
}

/// A refused disarm is retried every few seconds while the deadline is armed, not on every 50 ms
/// tick.
#[test]
fn refused_disarm_retries_every_few_seconds() {
    let mut dms = DmsState {
        last_sent_ms: T0,
        ..DmsState::default()
    };
    dms.on_ack(Some(T0 + DMS_WINDOW_MS), None);
    let mut sent = 0;
    for k in 0..400u64 {
        let now = T0 + 1_000 + k * TICK_MS;
        if dms.due(now, false).is_some() {
            sent += 1;
            dms.inflight = true;
            dms.last_sent_ms = now;
            dms.on_ack(None, Some("HTTP 429: rate limited".into()));
        }
    }
    // 20 s of refusals: the first disarm at +1 s, then one every 3 s (+4 ... +19 s).
    assert_eq!(sent, 7, "{sent} requests");
}

/// Renewals time out while the switch is armed, then the engines stop: the disarm still goes out
/// before the deadline (the switch would cancel every resting order of the account).
#[test]
fn disarm_after_failed_renewals_beats_deadline() {
    let mut dms = DmsState {
        last_sent_ms: T0,
        ..DmsState::default()
    };
    dms.on_ack(Some(T0 + DMS_WINDOW_MS), None);
    let mut now = T0 + DMS_HEARTBEAT_MS;
    while now < T0 + 32_000 {
        if dms.due(now, true).is_some() {
            dms.inflight = true;
            dms.last_sent_ms = now;
            dms.on_ack(
                None,
                Some("error sending request: operation timed out".into()),
            );
        }
        now += TICK_MS;
    }
    let deadline = dms.armed_until.unwrap();
    let disarm = (T0 + 32_000..deadline)
        .step_by(TICK_MS as usize)
        .find(|t| dms.due(*t, false) == Some(None));
    assert!(disarm.is_some(), "no disarm before the deadline");
}

/// The guard holds leg B reduce-only: the pair stops entering on leg A (each fill there would be
/// left unhedged, the hedge on B being blocked).
#[test]
fn pair_waits_while_hedge_leg_is_held() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    core.on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 1, "leg A quotes");
    core.on_api(ApiRequest::GuardConfig(GuardConfig {
        protective_mode: true,
        auto_cancel: true,
        ..GuardConfig::default()
    }))
    .unwrap();
    core.on_api(ApiRequest::GuardWatch {
        coin: b.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: b.clone(),
        ctx: AssetCtx {
            mark_px: 24.6,
            oracle_px: 22.1,
            mid_px: Some(24.6),
            ..AssetCtx::default()
        },
    });
    pump(&mut core, &mut rx);
    assert!(core.reduce_only.contains(&b));
    assert_eq!(orders_on(&core, &a), 0, "leg A pulled while B is held");
    // A seller sweeping where leg A quoted finds nothing of ours.
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.clone(),
        side: "A".into(),
        px: Decimal::new(990, 2),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&a).is_zero());
}

/// Stale data on leg B pauses the pair; it resumes when B is live again. A pair stopped by CANCEL
/// ALL stays stopped whatever the stale-data guard does.
#[test]
fn pair_stale_pause_and_cancel_all() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    core.on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 1);
    go_stale(&mut core, &b);
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 0, "paused while leg B is stale");
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 4)));
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(300));
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 1, "resumed once leg B is live");
    // CANCEL ALL: stopped for good, even when a leg goes stale and comes back.
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    go_stale(&mut core, &a);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 4)));
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(300));
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        orders_on(&core, &a),
        0,
        "CANCEL ALL is not undone by the stale-data guard"
    );
}

/// A chase, pair or ladder started on a market the guard holds paused does not quote there.
#[test]
fn new_engines_respect_guard_pause() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    // The guard trips on A (oracle 10 % from the mark), auto-cancel on, protective mode off.
    core.on_api(ApiRequest::GuardConfig(GuardConfig {
        protective_mode: false,
        auto_cancel: true,
        ..GuardConfig::default()
    }))
    .unwrap();
    core.on_api(ApiRequest::GuardWatch {
        coin: a.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: a.clone(),
        ctx: AssetCtx {
            mark_px: 10.0,
            oracle_px: 9.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        },
    });
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    pump(&mut core, &mut rx);
    assert!(core.paused.contains(&a) && !core.reduce_only.contains(&a));
    core.on_api(ApiRequest::ChaseStart(chase_params(&a)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 0, "a new chase waits");
    core.on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 0, "a new pair waits");
    let ladder = LadderParams {
        coin: a.clone(),
        is_buy: true,
        total_usd: 600.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 80.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let refused = core.on_api(ApiRequest::LadderStart(ladder)).unwrap_err();
    assert!(refused.contains("paused"), "{refused}");
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 0);
}

/// After an outage the engines are resumed only once they hold the fresh book: no order is priced
/// from the pre-outage one.
#[test]
fn engines_resume_on_fresh_book() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3))); // 9.99 / 10.01
    core.on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(core.orders_view().iter().any(|o| o.px == "9.99"));
    core.on_ws(WsEvent::Disconnected("outage".into()));
    pump(&mut core, &mut rx);
    assert!(core.orders_view().is_empty());
    std::thread::sleep(Duration::from_millis(300));
    core.on_ws(WsEvent::Connected);
    let before = core.exec_log.len();
    // First frame after the outage: the market is 5 % higher (10.49 / 10.51).
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.5, 3)));
    pump(&mut core, &mut rx);
    let sent: Vec<String> = core
        .exec_log
        .iter()
        .skip(before)
        .filter(|e| matches!(e.kind, "place" | "modify"))
        .map(|e| e.detail.clone())
        .collect();
    assert!(
        !sent.is_empty() && sent.iter().all(|d| !d.contains("@ 9.99")),
        "{sent:?}"
    );
}

/// While the trading socket is down, a markout uses the exchange-wide mids stream when it is
/// current, and otherwise waits - never the mid of the frozen book.
#[test]
fn outage_markouts_use_mids_stream() {
    let (mut core, _rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 1))); // mid 9.98
    core.on_ws(WsEvent::Book(synthetic_book(&b, 10.0, 1)));
    let t = now_ms();
    for (tid, coin) in [(77, &a), (78, &b)] {
        let fill = Fill {
            coin: coin.clone(),
            oid: 1,
            cloid: None,
            tid,
            px: Decimal::from_str("9.95").unwrap(),
            sz: Decimal::from(2),
            is_buy: true,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: false,
            time_ms: t,
        };
        core.route_fill(fill);
    }
    core.on_ws(WsEvent::Disconnected("outage".into()));
    // The radar socket still streams A's mid.
    core.on_ws_radar(WsEvent::FastCtxs(vec![(
        a.clone(),
        FastCtx {
            mark: Some(10.5),
            mid: Some(10.5),
        },
    )]));
    core.poll_markouts(t + 5_000);
    let row = |tid: u64| {
        core.exec_log
            .iter()
            .find(|e| e.fill_id == Some(tid))
            .unwrap()
            .m5_bps
    };
    let live = (10.5 - 9.95) / 9.95 * 10_000.0;
    assert!((row(77).unwrap() - live).abs() < 1e-6, "{:?}", row(77));
    assert_eq!(
        row(78),
        None,
        "no trustworthy price for B: the measurement waits"
    );
}

/// CANCEL ALL cancels other apps' orders and our orphans, never an exchange stop: ours, an earlier
/// session's or another app's trigger order. The positions stay, so does their protection.
#[test]
fn cancel_all_keeps_exchange_stops() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let order = |oid: u64, cloid: Option<Cloid>, trigger: bool| OrderView {
        oid,
        coin: coin.clone(),
        is_buy: false,
        px: "9.5".into(),
        sz: "1".into(),
        orig_sz: "1".into(),
        owner: owner_of_cloid(cloid.map(|c| c.to_hex()).as_deref()),
        reduce_only: trigger,
        t_ms: 1,
        trigger_px: trigger.then(|| "9.6".to_string()),
        tpsl: trigger.then(|| "sl".to_string()),
        cloid,
    };
    for view in [
        order(1, Some(make_cloid(4, bracket::LEG_SL, 1)), true), // our exchange stop
        order(2, Some(make_cloid(4, bracket::LEG_SL, 2)), false), // our stop, as the order stream shows it
        order(3, None, true),                                     // another app's stop-loss
        order(4, None, false),                                    // another app's limit order
        order(5, Some(make_cloid(77, 0, 1)), false),              // an orphan of ours
    ] {
        core.live_orders.insert(view.oid, view);
    }
    let summary = core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(summary["orders"], 2, "{summary}");
    let batch = core
        .exec_log
        .iter()
        .find(|e| e.kind == "cancels")
        .expect("one cancel request");
    assert!(batch.detail.starts_with("2 orders"), "{}", batch.detail);
}

/// Closing a protected position in two steps: the first close shrinks the stop, the second closes
/// the position before the stop's resize comes due. The stop must not be placed again for a closed
/// position (the exchange refuses it as "would increase position", a false Critical alarm).
#[test]
fn stepwise_close_raises_no_stop_alarm() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    protected_long(&mut core, &mut rx, &coin);
    let before = core.exec_log.len();
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(8), true)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_tick();
    pump(&mut core, &mut rx);
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(12), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&coin).is_zero());
    std::thread::sleep(Duration::from_millis(1_100));
    for _ in 0..3 {
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    let refused: Vec<String> = stop_actions(&core, before)
        .into_iter()
        .filter(|a| a.contains("increase position"))
        .collect();
    assert!(refused.is_empty(), "{refused:?}");
    assert!(
        critical(&core, "exchange stop not accepted").is_empty(),
        "{:?}",
        critical(&core, "exchange stop not accepted")
    );
    assert!(
        core.paper.triggers().next().is_none(),
        "the stop of the closed position is gone"
    );
}

/// Live: a stop refused as "would increase position" while the last snapshot still showed the
/// position is an alarm only if a fresh snapshot shows the position open and unprotected.
#[test]
fn refused_stop_alerts_only_if_position_open() {
    for still_open in [false, true] {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        core.exec_mode = ExecMode::Live;
        core.live_positions = vec![position_view(&coin, "20")];
        // A stop being placed for the long (its placement is in flight: request 1).
        let spec = core.market_spec(&coin).unwrap();
        let cfg = BracketConfig {
            stop_pct: Some(2.0),
            stop_px: None,
            tp_pct: None,
            tp_px: None,
            tp_ladder: Vec::new(),
        };
        let (stop, _placement) =
            Bracket::for_position(42, spec, true, cfg, Decimal::from(20), 10.01, now_ms());
        core.brackets.insert(42, stop);
        core.last_account_ms = now_ms();
        let refusal = ExecDone {
            owner: Owner::Bracket(42),
            req_id: 1,
            result: ExecResult::rejected("Reduce only order would increase position."),
            timing: Timing::default(),
            kind: "trigger",
            coin: coin.clone(),
            detail: String::new(),
        };
        core.handle(CoreMsg::Exec(refusal));
        assert!(
            critical(&core, "exchange stop not accepted").is_empty(),
            "no alarm on the stale snapshot alone"
        );
        assert!(
            core.stop_checks.contains_key(&42) && core.last_account_ms == 0,
            "a fresh snapshot is asked for"
        );
        let positions = if still_open {
            vec![position_view(&coin, "20")]
        } else {
            Vec::new()
        };
        core.handle(CoreMsg::Account(account_update(
            now_ms() + 1,
            positions,
            &[""],
            true,
        )));
        pump(&mut core, &mut rx);
        assert!(core.stop_checks.is_empty());
        assert_eq!(
            !critical(&core, "exchange stop not accepted").is_empty(),
            still_open,
            "still open: {still_open}"
        );
    }
}

/// A deployer turns growth mode off: the periodic metadata refresh moves the market to the
/// standard builder tier - the next order carries 0.5 bps instead of 0.2 - and says so.
#[test]
fn growth_mode_change_updates_fee_stamp() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.builder = BuilderConfig::new(
        Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap(),
    );
    let growth = core.universe.markets[1].clone();
    assert!(growth.growth_mode);
    let place = ExecCmd::Place {
        req_id: 1,
        coin: growth.coin.clone(),
        asset: growth.asset_id,
        is_buy: true,
        px: Decimal::from(10),
        sz: Decimal::from(2),
        tif: Tif::Alo,
        reduce_only: false,
        cloid: make_cloid(1, 0, 1),
    };
    let fee_on_wire = |core: &Core| match core.build_action(Owner::Twap(1), &place).unwrap() {
        Action::Order {
            builder: Some(b), ..
        } => b.f,
        other => panic!("{other:?}"),
    };
    assert_eq!(fee_on_wire(&core), 2);
    let mut fresh = growth.clone();
    fresh.growth_mode = false;
    fresh.fees = hip3::FeeRates {
        taker: 0.0009,
        maker: 0.0003,
    };
    // Listed under another asset id now: left for a restart.
    let mut moved = core.universe.markets[3].clone();
    moved.asset_id += 1;
    moved.growth_mode = false;
    core.on_meta_refreshed(vec![fresh, moved]);
    assert_eq!(fee_on_wire(&core), 5);
    assert_eq!(core.paper_fees(&growth.coin).taker, 0.0009);
    assert!(
        core.alerts
            .iter()
            .any(|a| a.message.contains("growth mode disabled")
                && a.message.contains("0.2 -> 0.5 bps")),
        "{:?}",
        core.alerts.iter().map(|a| &a.message).collect::<Vec<_>>()
    );
    assert!(core.universe.markets[3].growth_mode);
}

/// The extension order cap fails closed: a limit that is not a number (a hand-edited kerf.toml),
/// or one of zero, allows nothing; "none" (infinity) is no cap.
#[test]
fn the_extension_cap_fails_closed() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let ext = |cap_usd: f64| ApiRequest::Ext {
        label: "test".into(),
        cap_usd,
        inner: Box::new(ApiRequest::ChaseStart(chase_params(&coin))),
        source: None,
    };
    for cap in [f64::NAN, f64::NEG_INFINITY, -1.0, 0.0, 100.0] {
        let refused = core.on_api(ext(cap)).unwrap_err();
        assert!(refused.starts_with(EXT_CAP), "cap {cap}: {refused}");
    }
    assert!(core.on_api(ext(5_000.0)).is_ok());
    // `max_order_usd = "none"` is held as infinity: no cap
    assert!(core.on_api(ext(f64::INFINITY)).is_ok());
}

// The live-mode tests below run without an agent key, so nothing leaves the process.

/// Plays Hyperliquid for the exchange stops: their local refusals ("no agent wallet") become what
/// the exchange answers a valid request - a trigger rests, a cancel cancels. Everything else is
/// delivered as is. Returns (stops placed, stop cancels).
fn exchange(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> (usize, usize) {
    static NEXT_OID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(90_000);
    let (mut placed, mut canceled) = (0, 0);
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done) if matches!(done.owner, Owner::Bracket(_)) => {
                match done.kind {
                    "trigger" => {
                        placed += 1;
                        done.result = ExecResult::Resting {
                            oid: NEXT_OID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                        };
                    }
                    "cancel" => {
                        canceled += 1;
                        done.result = ExecResult::Canceled;
                    }
                    _ => {}
                }
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    (placed, canceled)
}

/// A stop placed and accepted, its trigger listed in the open orders as the order stream shows it.
fn arm(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, id: u32, oid: u64) {
    while rx.try_recv().is_ok() {}
    let cloid = core.brackets[&id].claimed_cloids()[0];
    let commands = core.brackets.get_mut(&id).unwrap().on_exec_result(
        1,
        ExecResult::Resting { oid },
        Timing::default(),
        now_ms(),
    );
    assert!(commands.is_empty() && core.brackets[&id].sl_armed());
    let (coin, is_long) = (
        core.brackets[&id].coin().to_string(),
        core.brackets[&id].is_long(),
    );
    let view = OrderView {
        oid,
        coin,
        is_buy: !is_long,
        px: "1".into(),
        sz: "1".into(),
        orig_sz: "1".into(),
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        reduce_only: true,
        t_ms: now_ms(),
        trigger_px: Some("9.8".into()),
        tpsl: Some("sl".into()),
        cloid: Some(cloid),
    };
    core.live_orders.insert(oid, view);
}

fn stop_placements(core: &Core, id: u32) -> usize {
    core.exec_log
        .iter()
        .filter(|e| e.owner == format!("stop#{id}") && e.kind == "trigger")
        .count()
}

/// Mainnet's 11 dexs: live markets on the validator dex, xyz, para, io and mkts; the older dexs
/// in between list only delisted ones.
fn mainnet_core() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(2);
    let names = [
        "", "xyz", "flx", "vntl", "hyna", "km", "abcd", "cash", "para", "io", "mkts",
    ];
    let live = ["", "xyz", "para", "io", "mkts"];
    let markets: Vec<hip3::Market> = names
        .iter()
        .enumerate()
        .map(|(i, dex)| {
            let mut market = synthetic_markets(1).remove(0);
            market.coin = if dex.is_empty() {
                "BTC".into()
            } else {
                format!("{dex}:NVDA")
            };
            market.dex = dex.to_string();
            market.dex_index = i as u32;
            market.is_hip3 = i > 0;
            market.asset_id = hip3::asset_id(i as u32, 0);
            market.is_delisted = !live.contains(dex);
            market
        })
        .collect();
    let mut universe = Universe::from_markets(markets);
    universe.dexs = names
        .iter()
        .enumerate()
        .map(|(i, n)| hip3::DexInfo {
            name: n.to_string(),
            full_name: n.to_string(),
            deployer: None,
            index: i as u32,
            loaded: true,
        })
        .collect();
    core.universe = universe;
    core.selected = "io:NVDA".into();
    (core, rx, ui)
}

/// A mark 2 % above the oracle: the default guard (trip at 1 %, auto-cancel) trips on it.
fn dislocated(mid: f64) -> AssetCtx {
    AssetCtx {
        mark_px: mid,
        oracle_px: mid * 0.98,
        mid_px: Some(mid),
        ..AssetCtx::default()
    }
}

/// Lets a chase's settle after a cancel (250 ms) run out.
fn settle(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(300));
    core.on_tick();
    pump(core, rx);
}

fn phase(core: &Core, id: u32) -> &'static str {
    core.chases[&id].snapshot().phase
}

/// Every dex with a tradable market is read, whether or not the desk trades it yet.
#[test]
fn live_dexs_are_read() {
    let (core, _rx, _ui) = mainnet_core();
    let read = core.account_dexs();
    let missing: Vec<&str> = core
        .universe
        .markets
        .iter()
        .filter(|m| !m.is_delisted && !read.contains(&m.dex))
        .map(|m| m.coin.as_str())
        .collect();
    assert!(
        missing.is_empty(),
        "never read: {missing:?} (read: {read:?})"
    );
}

/// A stop resting on a dex beyond the first loaded ones is found by the re-sync, not placed again.
#[test]
fn resync_finds_stop_on_later_dex() {
    let (mut core, mut rx, _ui) = mainnet_core();
    core.exec_mode = ExecMode::Live;
    let coin = "io:NVDA".to_string();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let spec = core.market_spec(&coin).unwrap();
    let (bracket, _) = Bracket::for_position(
        7,
        spec,
        true,
        BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        },
        Decimal::from(5),
        10.0,
        now_ms(),
    );
    core.brackets.insert(7, bracket);
    arm(&mut core, &mut rx, 7, 7_777);
    // The snapshot holds the open orders of the dexs asked for.
    let read = core.account_dexs();
    let open: Vec<OrderView> = core
        .live_orders
        .values()
        .filter(|o| read.contains(&hip3::split_coin(&o.coin).0.to_string()))
        .cloned()
        .collect();
    let expected = core.engines_resting();
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms(),
        expected,
        orders: Some(open),
        fills: Some(Vec::new()),
    });
    pump(&mut core, &mut rx);
    assert_eq!(
        stop_placements(&core, 7),
        0,
        "a second stop for the same position"
    );
}

#[test]
fn failed_account_refresh_keeps_oracle_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    core.live_positions = vec![position_view(&coin, "5")];
    core.on_api(ApiRequest::GuardOracleStop {
        coin: coin.clone(),
        stop_px: Some(16.0),
    })
    .unwrap();
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1,
        Vec::new(),
        &[],
        false,
    )));
    pump(&mut core, &mut rx);
    let stop = core
        .guard
        .snapshot()
        .coins
        .into_iter()
        .find(|c| c.coin == coin)
        .and_then(|c| c.oracle_stop);
    assert!(stop.is_some(), "the oracle stop was dropped");
}

/// A chase paused by a guard trip, then the market is unwatched and the chase resumes.
fn tripped_then_unwatched() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
    u32,
) {
    let (mut core, mut rx, ui) = offline_core(8);
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(ChaseParams {
            usd: Some(200.0),
            ..chase_params(&coin)
        }))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: dislocated(17.3),
    });
    settle(&mut core, &mut rx);
    assert_eq!(phase(&core, id), "paused");
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: false,
    })
    .unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(phase(&core, id), "resting");
    (core, rx, ui, coin, id)
}

#[test]
fn rewatch_pauses_engines_on_next_trip() {
    let (mut core, mut rx, _ui, coin, id) = tripped_then_unwatched();
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: dislocated(17.3),
    });
    settle(&mut core, &mut rx);
    assert_eq!(
        (phase(&core, id), orders_on(&core, &coin)),
        ("paused", 0),
        "{:?}",
        core.engines_paused
    );
}

#[test]
fn stale_data_after_unwatching_pauses_the_engines() {
    let (mut core, mut rx, _ui, coin, _id) = tripped_then_unwatched();
    core.on_ws(WsEvent::Disconnected("drill".into()));
    settle(&mut core, &mut rx);
    assert_eq!(
        orders_on(&core, &coin),
        0,
        "an order rests on a frozen price"
    );
}

#[test]
fn guard_trip_cancels_one_click_orders() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    core.on_api(ApiRequest::OneClickOrder {
        coin: coin.clone(),
        is_buy: true,
        px: 17.25,
        usd: 100.0,
        reduce_only: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 1);
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: dislocated(17.3),
    });
    pump(&mut core, &mut rx);
    assert!(core.paused.contains(&coin));
    assert_eq!(orders_on(&core, &coin), 0, "the 1-click order still rests");
}

#[test]
fn live_cancel_all_keeps_armed_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "5")];
    let id = core
        .on_api(ApiRequest::PositionStop {
            coin: coin.clone(),
            cfg: BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        })
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    arm(&mut core, &mut rx, id, 4_343);
    let summary = core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(summary["orders"], 0, "{summary}");
    assert_eq!(core.brackets[&id].snapshot().status, "armed");
}

#[test]
fn protective_close_survives_absurd_price() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let level = |px: Decimal| hl_core::book::Level {
        px,
        sz: Decimal::ONE,
        n: 1,
    };
    core.on_ws(WsEvent::Book(L2Book {
        coin: coin.clone(),
        time_ms: 1,
        bids: vec![level(Decimal::MAX - Decimal::ONE)],
        asks: vec![level(Decimal::MAX)],
    }));
    core.run_guard(vec![GuardCmd::ClosePosition {
        coin: coin.clone(),
        is_buy: true,
        sz: Decimal::ONE,
        reason: "oracle stop".into(),
    }]);
    assert!(!critical(&core, "could not send protective close").is_empty());
}

/// An earlier session's exchange stop is kept even when that session drew the same 8-bit tag.
#[test]
fn old_session_stop_survives_tag_repeat() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let cloid =
        hl_engines::make_cloid_tagged(5, bracket::LEG_SL, 2, hl_engines::current_cloid_session());
    let stop = OrderView {
        oid: 31,
        coin,
        is_buy: false,
        px: "8.8".into(),
        sz: "5".into(),
        orig_sz: "5".into(),
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        reduce_only: true,
        t_ms: core.started_ms - 3_600_000,
        trigger_px: Some("9.8".into()),
        tpsl: Some("sl".into()),
        cloid: Some(cloid),
    };
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(vec![stop]),
        fills: Some(Vec::new()),
    });
    pump(&mut core, &mut rx);
    let canceled: Vec<&String> = core
        .exec_log
        .iter()
        .filter(|e| e.owner == "resync")
        .map(|e| &e.detail)
        .collect();
    assert!(canceled.is_empty(), "{canceled:?}");
}

/// A re-sync answer older than the order stream's "canceled" does not bring the order back.
#[test]
fn resync_does_not_resurrect_canceled_order() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let open = |status: &str| json!({ "status": status, "statusTimestamp": now_ms(), "order": { "coin": coin, "side": "B", "limitPx": "9.5", "sz": "3", "oid": 501, "timestamp": now_ms() - 120_000, "origSz": "3" } });
    let updates = |status: &str| {
        WsEvent::OrderUpdates(serde_json::from_value(json!([open(status)])).unwrap())
    };
    core.on_ws(updates("open"));
    let snapshot_order = core.live_orders[&501].clone();
    let requested_ms = now_ms();
    core.on_ws(updates("canceled"));
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms,
        expected: Vec::new(),
        orders: Some(vec![snapshot_order]),
        fills: Some(Vec::new()),
    });
    pump(&mut core, &mut rx);
    assert!(
        core.live_orders.is_empty(),
        "ghost: {:?}",
        core.live_orders.keys().collect::<Vec<_>>()
    );
}

/// (24.12.2026, `reverse_keeping_the_stop_through_fragmented_fills` was red twice, once in some hundreds of runs) A Reverse
/// knows its new side from the answer to its order, before the stream tells of it. A read of the account asked for in
/// between, after the old side closed, shows nothing or the old side: the new position's stop took that for the end of
/// its position, canceled itself and was forgotten, and the position went on with no stop. A read asked for later than
/// the stop was set is believed as ever.
#[test]
fn a_read_from_before_a_stop_was_set_does_not_take_it_off() {
    for before in ["0", "20"] {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let coin = core.universe.markets[0].coin.clone();
        let seen = |szi: &str| match szi {
            "0" => Vec::new(),
            _ => vec![position_view(&coin, szi)],
        };
        let spec = core.market_spec(&coin).unwrap();
        let set = now_ms();
        let cfg = BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        };
        let (stop, _) = Bracket::for_position(42, spec, false, cfg, Decimal::from(20), 10.0, set);
        core.brackets.insert(42, stop);
        // the last the stream has told of: the end of the old side
        core.last_fill_by_coin.insert(coin.clone(), set - 100);
        core.on_account(account_update(set - 50, seen(before), &[""], true));
        pump(&mut core, &mut rx);
        let left = core.brackets.get(&42).map(Bracket::position);
        assert_eq!(left, Some(Decimal::from(20)), "the account showed {before}");
        core.on_account(account_update(set + 50, seen("-20"), &[""], true));
        assert_eq!(core.brackets[&42].position(), Decimal::from(20));
        // closed after that: the stop goes
        core.on_account(account_update(set + 60_000, seen("0"), &[""], true));
        pump(&mut core, &mut rx);
        let left = core
            .brackets
            .get(&42)
            .map_or(Decimal::ZERO, Bracket::position);
        assert_eq!(left, Decimal::ZERO);
    }
}

/// The same gap from its other side: the read is asked for after the stop was set, and Hyperliquid answers with a state
/// from before the order, while the stream is silent still. The next read, of a later state, takes the stop off. A state
/// with a part of the new position does not shrink the stop either.
#[test]
fn a_state_from_before_a_stop_was_set_does_not_take_it_off() {
    for before in ["0", "20", "-8"] {
        for skew in [0, 3_000, -3_000] {
            let (mut core, mut rx, _ui) = offline_core(8);
            core.exec_mode = ExecMode::Live;
            core.clock_skew_ms = Some(skew);
            let coin = core.universe.markets[0].coin.clone();
            let spec = core.market_spec(&coin).unwrap();
            let set = now_ms();
            let cfg = BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            };
            let whole = Decimal::from(20);
            let (stop, _) = Bracket::for_position(42, spec, false, cfg, whole, 10.0, set);
            core.brackets.insert(42, stop);
            core.last_fill_by_coin.insert(coin.clone(), set - 100);
            // `state`: by the clock of the exchange
            let read = |asked: u64, state: u64, szi: &str| {
                let seen = match szi {
                    "0" => Vec::new(),
                    _ => vec![position_view(&coin, szi)],
                };
                let mut update = account_update(asked, seen, &[""], true);
                let state = state.saturating_add_signed(-skew);
                update.state_ms.insert(String::new(), state);
                CoreMsg::Account(update)
            };
            let left = |core: &Core| {
                core.brackets
                    .get(&42)
                    .map_or(Decimal::ZERO, Bracket::position)
            };
            core.handle(read(set + 50, set - 50, before));
            pump(&mut core, &mut rx);
            assert_eq!(left(&core), whole, "the state showed {before}, skew {skew}");
            core.handle(read(set + 60_000, set + 60_000, "0"));
            pump(&mut core, &mut rx);
            assert_eq!(left(&core), Decimal::ZERO, "{before}, skew {skew}");
        }
    }
}

/// The extension cap holds for what is placed: lot rounding cannot push a ladder above it.
#[test]
fn extension_ladder_stays_under_cap() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone(); // lot 0.01
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 99.0, 3))); // one lot ~ $0.99
    let ladder = LadderParams {
        coin: coin.clone(),
        is_buy: true,
        total_usd: 120.0,
        orders: 12,
        start_bps: 10.0,
        end_bps: 80.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let started = core.on_api(ApiRequest::Ext {
        label: "cap".into(),
        cap_usd: 120.0,
        inner: Box::new(ApiRequest::LadderStart(ladder)),
        source: None,
    });
    pump(&mut core, &mut rx);
    let placed: f64 = core
        .paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| to_f64(o.px) * to_f64(o.sz))
        .sum();
    assert!(
        placed <= 120.0 + 1e-9,
        "placed ${placed:.2} under a $120 cap ({started:?})"
    );
}

/// Live: the order stream reports an exchange stop without its trigger price. The stop that
/// placed it knows it, so the order is listed as that stop (its chart line, CANCEL ALL keeping it)
/// at once, not only after the next re-sync.
#[test]
fn streamed_stop_listed_with_its_trigger() {
    use hl_core::ws::{BasicOrder, OrderUpdate};
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    core.brackets.insert(
        41,
        Bracket::new(
            41,
            spec,
            true,
            BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        ),
    );
    core.next_engine_id = 42;
    let fill = Fill {
        coin: coin.clone(),
        oid: 1,
        cloid: Some(make_cloid(41, 0, 1)),
        tid: 9_101,
        px: Decimal::from(10),
        sz: Decimal::from(3),
        is_buy: true,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    assert_eq!(exchange(&mut core, &mut rx), (1, 0));
    let cloid = core.brackets[&41].claimed_cloids()[0];
    let trigger = core.brackets[&41].armed_trigger(Tpsl::Sl).expect("armed");
    let update = |oid: u64, cloid: Option<String>| OrderUpdate {
        order: BasicOrder {
            coin: coin.clone(),
            side: "A".into(),
            limit_px: Decimal::from(9),
            sz: Decimal::from(3),
            oid,
            timestamp: now_ms(),
            orig_sz: Decimal::from(3),
            cloid,
            reduce_only: true,
        },
        status: "open".into(),
        status_timestamp: now_ms(),
    };
    core.on_ws(WsEvent::OrderUpdates(vec![
        update(77_001, Some(cloid.to_hex())),
        update(77_002, None),
    ]));
    let orders = core.orders_view();
    let stop = orders.iter().find(|o| o.oid == 77_001).unwrap();
    assert_eq!(
        (stop.trigger_px.as_deref(), stop.tpsl.as_deref()),
        (Some(px::wire(trigger).as_str()), Some("sl"))
    );
    assert!(is_protective_trigger(stop), "CANCEL ALL keeps it");
    let other = orders.iter().find(|o| o.oid == 77_002).unwrap();
    assert_eq!(
        (other.trigger_px.as_deref(), other.tpsl.as_deref()),
        (None, None),
        "an order of no stop of ours stays as streamed"
    );
}

/// Refreshes overlap (every fill asks for one at once): an answer requested before a fill cannot
/// take that fill's stop for closed, whether it lands before or after the newer one.
#[test]
fn snapshot_older_than_fill_keeps_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    core.brackets.insert(
        41,
        Bracket::new(
            41,
            spec,
            true,
            BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        ),
    );
    core.next_engine_id = 42;
    let a_requested = now_ms(); // refresh A: still flat
    std::thread::sleep(Duration::from_millis(5));
    let fill = Fill {
        coin: coin.clone(),
        oid: 1,
        cloid: Some(make_cloid(41, 0, 1)),
        tid: 9_001,
        px: Decimal::from(10),
        sz: Decimal::from(3),
        is_buy: true,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    assert_eq!(
        exchange(&mut core, &mut rx),
        (1, 0),
        "the fill arms the stop"
    );
    std::thread::sleep(Duration::from_millis(5));
    let b_requested = now_ms(); // refresh B, asked at once after the fill
    core.handle(CoreMsg::Account(account_update(
        a_requested,
        Vec::new(),
        &[""],
        true,
    )));
    core.handle(CoreMsg::Account(account_update(
        b_requested,
        vec![position_view(&coin, "3")],
        &[""],
        true,
    )));
    core.handle(CoreMsg::Account(account_update(
        a_requested,
        Vec::new(),
        &[""],
        true,
    ))); // a late copy of A
    let (_, canceled) = exchange(&mut core, &mut rx);
    let stop = core.brackets[&41].snapshot();
    assert_eq!(
        (canceled, stop.position.as_str(), stop.status),
        (0, "3", "armed")
    );
}

/// A leverage read sent before a confirmed change does not overwrite it; a later read does.
#[test]
fn stale_leverage_read_is_ignored() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let read_requested = now_ms();
    std::thread::sleep(Duration::from_millis(3));
    let (reply, _answer) = oneshot::channel();
    let changed = LeverageSetting {
        value: 3,
        cross: false,
    };
    core.handle(CoreMsg::LeverageDone {
        coin: coin.clone(),
        requested: changed,
        result: Ok(80.0),
        sign_us: None,
        reply,
    });
    core.handle(CoreMsg::LeverageRead {
        coin: coin.clone(),
        setting: LeverageSetting {
            value: 10,
            cross: true,
        },
        requested_ms: read_requested,
    });
    assert_eq!(core.leverage_of(&coin).0, changed);
    let later = LeverageSetting {
        value: 5,
        cross: false,
    };
    core.handle(CoreMsg::LeverageRead {
        coin: coin.clone(),
        setting: later,
        requested_ms: now_ms() + 1,
    });
    assert_eq!(core.leverage_of(&coin).0, later);
}

/// A stop cancel the exchange keeps refusing (the stop retries it every 1.5 s) raises one alarm a
/// minute, saying it is a cancel.
#[test]
fn refused_stop_cancel_alarms_once() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let id = protected_long(&mut core, &mut rx, &coin);
    for _ in 0..5 {
        let refusal = ExecDone {
            owner: Owner::Bracket(id),
            req_id: 999,
            result: ExecResult::rejected("Order has invalid size."),
            timing: Timing::default(),
            kind: "cancel",
            coin: coin.clone(),
            detail: String::new(),
        };
        core.handle(CoreMsg::Exec(refusal));
    }
    assert_eq!(
        critical(&core, "exchange stop"),
        ["exchange stop could not be canceled: Order has invalid size."]
    );
}

/// Unusable guard settings are refused with the reason and change nothing; usable ones answer
/// with the settings as applied.
#[test]
fn bad_guard_settings_are_refused() {
    let (mut core, _rx, _ui) = offline_core(8);
    let before = core.guard.config().clone();
    assert!(core
        .on_api(ApiRequest::GuardConfig(GuardConfig {
            oracle_trip_pct: 0.0,
            ..before.clone()
        }))
        .is_err());
    assert_eq!(core.guard.config(), &before);
    let applied = core
        .on_api(ApiRequest::GuardConfig(GuardConfig {
            oracle_trip_pct: 2.0,
            ..before.clone()
        }))
        .unwrap();
    assert_eq!(applied["config"]["oracle_trip_pct"], 2.0);
    assert_eq!(core.guard.config().oracle_trip_pct, 2.0);
}

#[test]
fn depth_window_resubscribes_book() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    assert_eq!(
        core.coarse_subs.get(&coin),
        Some(&depth_sig_figs(17.3, core.guard.config().depth_window_pct))
    );
    core.on_api(ApiRequest::GuardConfig(GuardConfig {
        depth_window_pct: 0.05,
        ..core.guard.config().clone()
    }))
    .unwrap();
    assert_eq!(
        core.coarse_subs.get(&coin),
        Some(&depth_sig_figs(17.3, 0.05))
    );
    assert_ne!(depth_sig_figs(17.3, 0.05), depth_sig_figs(17.3, 0.5));
}

/// An oracle stop on the wrong side of the oracle is refused at once, also on a market the guard
/// does not watch yet (otherwise it would fire on the next context and close the position).
#[test]
fn wrong_side_oracle_stop_is_refused() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone(); // oracle 10
    protected_long(&mut core, &mut rx, &coin);
    let refused = core.on_api(ApiRequest::GuardOracleStop {
        coin: coin.clone(),
        stop_px: Some(10.5),
    });
    assert!(
        refused
            .as_ref()
            .is_err_and(|e| e.contains("below the oracle")),
        "{refused:?}"
    );
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 10.0,
            oracle_px: 10.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        },
    });
    pump(&mut core, &mut rx);
    assert!(
        critical(&core, "closing position").is_empty()
            && core.position_of(&coin) == Decimal::from(20)
    );
}

#[test]
fn partly_filled_protective_close_alerts() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let level = |px: &str, sz: &str| hl_core::book::Level {
        px: Decimal::from_str(px).unwrap(),
        sz: Decimal::from_str(sz).unwrap(),
        n: 1,
    };
    let book = |ask_sz: &str| L2Book {
        coin: coin.clone(),
        time_ms: 1,
        bids: vec![level("9.99", "1000")],
        asks: vec![level("10.01", ask_sz)],
    };
    core.on_ws(WsEvent::Book(book("1000")));
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(100), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.position_of(&coin), Decimal::from(-100));
    core.on_ws(WsEvent::Book(book("30"))); // only 30 offered
    core.run_guard(vec![GuardCmd::ClosePosition {
        coin: coin.clone(),
        is_buy: true,
        sz: Decimal::from(100),
        reason: "oracle stop".into(),
    }]);
    pump(&mut core, &mut rx);
    assert_eq!(core.position_of(&coin), Decimal::from(-70));
    assert_eq!(
        critical(&core, "protective close filled only 30 of 100").len(),
        1,
        "{:?}",
        core.alerts
    );
}

/// A closed pair can still catch a late entry fill and reopen: it is neither pruned nor dismissed
/// until the fill stream is a few seconds past its close.
#[test]
fn closed_pair_kept_for_late_fill() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let mut ids = Vec::new();
    for _ in 0..MAX_FINISHED_ENGINES + 2 {
        let id = core
            .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
            .unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        core.on_api(ApiRequest::PairClose {
            id,
            mode: Some(CloseMode::Taker),
        })
        .unwrap();
        ids.push(id);
    }
    settle(&mut core, &mut rx);
    assert!(ids.iter().all(|id| core.pairs[id].is_terminal()), "closed");
    core.fills_watermark_ms = now_ms();
    core.prune_finished();
    assert_eq!(
        core.pairs.len(),
        ids.len(),
        "pruned within the settle window"
    );
    assert!(core
        .on_api(ApiRequest::Dismiss { id: ids[0] })
        .unwrap_err()
        .contains("just closed"));
    core.fills_watermark_ms = now_ms() + PAIR_SETTLE_MS; // a few seconds later
    core.prune_finished();
    assert_eq!(core.pairs.len(), MAX_FINISHED_ENGINES);
    assert!(core
        .on_api(ApiRequest::Dismiss {
            id: *ids.last().unwrap()
        })
        .is_ok());
}

/// With the fill stream stalled nothing settles, but finished pairs still stop piling up: the
/// first ones to finish leave, and each of those gets a line in the log.
#[test]
fn finished_pairs_capped_while_fill_stream_stalls() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let mut ids = Vec::new();
    for _ in 0..MAX_FINISHED_PAIRS + 5 {
        let id = core
            .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
            .unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        core.on_api(ApiRequest::PairClose {
            id,
            mode: Some(CloseMode::Taker),
        })
        .unwrap();
        ids.push(id);
    }
    core.last_resync_ms = now_ms(); // no pruning in the tick below
    settle(&mut core, &mut rx);
    assert!(ids.iter().all(|id| core.pairs[id].is_terminal()), "closed");
    let mut by_finish: Vec<(u64, u32)> = ids
        .iter()
        .map(|id| (core.pairs[id].finished_ms().unwrap(), *id))
        .collect();
    by_finish.sort_unstable();
    core.fills_watermark_ms = 0; // the stream never caught up
    core.prune_finished();
    assert_eq!(core.pairs.len(), MAX_FINISHED_PAIRS);
    assert!(
        by_finish[..5]
            .iter()
            .all(|(_, id)| !core.pairs.contains_key(id)),
        "the first five to finish left"
    );
    assert_eq!(
        core.exec_log
            .iter()
            .filter(|e| e.result == "dropped")
            .count(),
        5
    );
}

fn ladder_params(coin: &str, is_buy: bool) -> LadderParams {
    LadderParams {
        coin: coin.to_string(),
        is_buy,
        total_usd: 300.0,
        orders: 3,
        start_bps: 10.0,
        end_bps: 300.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    }
}

/// A ladder order the ladder no longer counts as resting (a re-sync took it for gone) is still
/// canceled from Open orders instead of being reported canceled while it rests.
#[test]
fn lost_ladder_order_is_still_canceled() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::LadderStart(ladder_params(&coin, true)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 3);
    let cloid = core.ladders[&id].resting_cloids()[0];
    let oid = core.paper.orders().find(|o| o.cloid == cloid).unwrap().oid;
    core.ladders
        .get_mut(&id)
        .unwrap()
        .on_order_gone(cloid, now_ms());
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 2);
}

/// The answer to a take-profit of a ladder was lost, so the ladder has no order id for it, and the
/// order rests in the orders table. Canceled from there it is gone, and the ladder sends no other.
#[test]
fn a_canceled_take_profit_without_an_answer_does_not_come_back() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let book = synthetic_book(&coin, 10.0, 3);
    core.on_ws(WsEvent::Book(book.clone()));
    let params = LadderParams {
        tp_bps: Some(50.0),
        ..ladder_params(&coin, true)
    };
    let id = core.on_api(ApiRequest::LadderStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let cloid = core.ladders[&id].resting_cloids()[0];
    let (px, sz) = core
        .paper
        .orders()
        .find(|o| o.cloid == cloid)
        .map(|o| (o.px, o.sz))
        .unwrap();
    let now = now_ms();
    let fill = Fill {
        coin: coin.clone(),
        oid: 0,
        cloid: Some(cloid),
        tid: 1,
        px,
        sz,
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now,
    };
    let ladder = core.ladders.get_mut(&id).unwrap();
    let mut sent = ladder.on_fill(&fill, now);
    let Some(ExecCmd::Place {
        req_id,
        cloid: tp,
        reduce_only,
        ..
    }) = sent.first_mut()
    else {
        panic!("{sent:?}");
    };
    // the paper exchange knows nothing of the fill, so of no position to reduce
    *reduce_only = false;
    let (req, tp) = (*req_id, *tp);
    let lost = ExecResult::transport("reset");
    let clear = ladder.on_exec_result(req, lost, Timing::default(), now)[0].req_id();
    let fees = core.paper_fees(&coin);
    core.paper.execute(&sent[0], Some(&book), fees, now);
    let oid = core.paper.orders().find(|o| o.cloid == tp).unwrap().oid;

    core.on_api(ApiRequest::CancelOrder { coin, oid }).unwrap();
    pump(&mut core, &mut rx);
    assert!(!core.paper.orders().any(|o| o.cloid == tp), "off the book");
    let ladder = core.ladders.get_mut(&id).unwrap();
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    ladder.on_exec_result(clear, missing, Timing::default(), now);
    let sent = ladder.on_tick(now + 60_000);
    assert!(sent.is_empty(), "the person took it off: {sent:?}");
}

/// A ladder whose exchange stop sits inside its grid is refused, in preview and at start (fills past
/// the stop would be stopped out at once); a stop beyond the deepest level is fine.
#[test]
fn ladder_stop_inside_grid_is_refused() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3))); // levels 9.98 ... 9.69
    let with_stop = |px: f64| LadderParams {
        exchange_stop: Some(BracketConfig {
            stop_px: Some(px),
            ..BracketConfig::default()
        }),
        ..ladder_params(&coin, true)
    };
    assert!(core
        .on_api(ApiRequest::LadderPreview(with_stop(9.85)))
        .unwrap_err()
        .contains("deepest level"));
    assert!(core
        .on_api(ApiRequest::LadderStart(with_stop(9.85)))
        .unwrap_err()
        .contains("deepest level"));
    assert!(core.on_api(ApiRequest::LadderStart(with_stop(9.5))).is_ok());
}

/// A ladder sized from its risk with the stop at a price, started after the market moved (LEDGER, 23.12): the grid follows the best bid
/// and the stop does not, so the same risk is another size. With the total the button showed it is placed no larger than shown, and
/// no larger than the risk allows.
#[test]
fn a_ladder_by_risk_is_never_larger_than_the_one_shown() {
    let placed = |moved_to: f64, capped: bool| {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let mut params = LadderParams {
            total_usd: 0.0,
            end_bps: 100.0,
            risk_usd: Some(20.0),
            exchange_stop: Some(BracketConfig {
                stop_px: Some(9.8),
                ..BracketConfig::default()
            }),
            ..ladder_params(&coin, true)
        };
        let shown = core
            .on_api(ApiRequest::LadderPreview(params.clone()))
            .unwrap();
        let button = shown["risk"]["total_usd"].as_f64().unwrap();
        if capped {
            params.max_total_usd = Some(button);
        }
        core.on_ws(WsEvent::Book(synthetic_book(&coin, moved_to, 3)));
        let now = core
            .on_api(ApiRequest::LadderPreview(params.clone()))
            .unwrap();
        core.on_api(ApiRequest::LadderStart(params)).unwrap();
        pump(&mut core, &mut rx);
        let total: f64 = core
            .paper
            .orders()
            .filter(|o| o.coin == coin)
            .map(|o| to_f64(o.px) * to_f64(o.sz))
            .sum();
        // what the preview says of the moment is what is placed, and its loss is within the risk
        assert!((total - now["risk"]["total_usd"].as_f64().unwrap()).abs() < 0.01);
        assert!(now["risk"]["loss_usd"].as_f64().unwrap() <= 20.0 + 1e-9);
        (button, total)
    };
    // the market did not move: exactly the button's
    let (button, total) = placed(10.0, true);
    assert!((total - button).abs() < 1e-6, "{button} {total}");
    // 0.3% towards the stop: the risk alone would place over a fifth more than the button said
    let (button, total) = placed(9.97, false);
    assert!(total > button * 1.2, "{button} {total}");
    let (button, total) = placed(9.97, true);
    assert!(total <= button + 1e-6, "{button} {total}");
    assert!(total > button * 0.98, "{button} {total}");
    // away from the stop: the risk holds it, below the button
    let (button, total) = placed(10.03, true);
    assert!(total < button * 0.9, "{button} {total}");

    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut preview = |risk: f64, most: Option<f64>, mid: f64| {
        core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 3)));
        core.on_api(ApiRequest::LadderPreview(LadderParams {
            end_bps: 100.0,
            risk_usd: Some(risk),
            max_total_usd: most,
            exchange_stop: Some(BracketConfig {
                stop_px: Some(9.8),
                ..BracketConfig::default()
            }),
            ..ladder_params(&coin, true)
        }))
    };
    let refused = preview(20.0, Some(0.0), 10.0).unwrap_err();
    assert!(refused.contains("max_total_usd"), "{refused}");
    // orders of about $10, where one is lifted to the minimum: within the button's total, or refused in words
    let mut fitted = 0;
    for step in 0..60 {
        let risk = 0.40 + f64::from(step) * 0.01;
        let Ok(shown) = preview(risk, None, 10.0) else {
            continue;
        };
        let button = shown["risk"]["total_usd"].as_f64().unwrap();
        match preview(risk, Some(button), 9.97) {
            Ok(now) => {
                fitted += 1;
                let total = now["risk"]["total_usd"].as_f64().unwrap();
                assert!(total <= button + 1e-6, "{risk}: {button} {total}");
            }
            Err(why) => assert!(why.contains("$10"), "{risk}: {why}"),
        }
    }
    assert!(fitted > 20, "{fitted}");
}

/// A ladder's take-profit distance is a positive number of bps, below 10,000 for a sell ladder; 0
/// means "no take-profit".
#[test]
fn ladder_take_profits_are_validated() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let with_tp = |is_buy: bool, tp: f64| LadderParams {
        tp_bps: Some(tp),
        ..ladder_params(&coin, is_buy)
    };
    for (is_buy, tp) in [
        (true, f64::NAN),
        (true, -5.0),
        (false, 10_000.0),
        (false, f64::INFINITY),
        (true, f64::NEG_INFINITY),
    ] {
        let refused = core
            .on_api(ApiRequest::LadderPreview(with_tp(is_buy, tp)))
            .unwrap_err();
        assert!(refused.contains("take-profit"), "{is_buy} {tp}: {refused}");
    }
    assert!(core
        .on_api(ApiRequest::LadderPreview(with_tp(false, 9_999.0)))
        .is_ok());
    assert!(core
        .on_api(ApiRequest::LadderPreview(with_tp(true, 25_000.0)))
        .is_ok());
    // 0: no take-profit, in the preview and at start.
    assert!(core
        .on_api(ApiRequest::LadderPreview(with_tp(true, 0.0)))
        .is_ok());
    let id = core
        .on_api(ApiRequest::LadderStart(with_tp(true, 0.0)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(core.ladders[&id].snapshot().tp_bps, None);
}

/// Another app's trigger order as the re-sync lists it: an entry (not reduce-only: it opens a
/// position when it fires) or a protective stop (reduce-only).
fn external_trigger(coin: &str, oid: u64, reduce_only: bool) -> OrderView {
    OrderView {
        oid,
        coin: coin.to_string(),
        is_buy: !reduce_only,
        px: "10.6".into(),
        sz: "5".into(),
        orig_sz: "5".into(),
        owner: owner_of_cloid(None),
        reduce_only,
        t_ms: 1,
        trigger_px: Some("10.5".into()),
        tpsl: Some("sl".into()),
        cloid: None,
    }
}

/// FLATTEN ALL keeps the protective stops but cancels an entry trigger, which would open a new
/// position after the panic button.
#[test]
fn flatten_all_cancels_entry_triggers() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.live_orders
        .insert(77, external_trigger(&coin, 77, false));
    core.live_orders
        .insert(78, external_trigger(&coin, 78, true));
    let summary = core
        .on_api(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(summary["orders"], 1, "{summary}");
}

/// A guard trip (auto-cancel) takes an entry trigger off the dislocated market and leaves a
/// protective stop alone.
#[test]
fn guard_trip_cancels_entry_triggers() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    core.live_orders
        .insert(77, external_trigger(&coin, 77, false));
    core.live_orders
        .insert(78, external_trigger(&coin, 78, true));
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: dislocated(17.3),
    });
    pump(&mut core, &mut rx);
    assert!(core.paused.contains(&coin), "tripped");
    let tried = |oid: u64| {
        core.exec_log
            .iter()
            .any(|e| e.owner == "guard" && e.detail == format!("oid {oid}"))
    };
    assert!(tried(77) && !tried(78));
}

/// The guard closes the size it last saw; part of the position was closed by hand meanwhile. The
/// reduce-only close fills what was left and the position is flat: no "still open" alarm.
#[test]
fn outdated_close_size_raises_no_alarm() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone(); // oracle 10
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(20), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 10.0,
            oracle_px: 10.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        },
    });
    core.on_api(ApiRequest::GuardOracleStop {
        coin: coin.clone(),
        stop_px: Some(9.5),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    // Closed in part by hand; the guard hears of it at its next sync.
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(8), true)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 9.4,
            oracle_px: 9.4,
            mid_px: Some(9.4),
            ..AssetCtx::default()
        },
    });
    pump(&mut core, &mut rx);
    assert!(core.position_of(&coin).is_zero());
    assert_eq!(
        critical(&core, "closing position").len(),
        1,
        "the guard fired"
    );
    assert!(
        critical(&core, "protective close filled only").is_empty(),
        "{:?}",
        core.alerts
    );
}

/// Live: a protective close that filled less than asked is judged by the next snapshot: an alarm
/// only if the position is still open.
#[test]
fn live_close_alerts_only_if_still_open() {
    for still_open in [false, true] {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let coin = core.universe.markets[0].coin.clone();
        core.live_positions = vec![position_view(&coin, "20")];
        core.guard_closes.insert(
            7,
            GuardClose {
                asked: Decimal::from(20),
                is_buy: false,
                sent_ms: now_ms(),
            },
        );
        let done = ExecDone {
            owner: Owner::Guard,
            req_id: 7,
            result: ExecResult::Filled {
                oid: 1,
                total_sz: Decimal::from(12),
                avg_px: Decimal::from(10),
            },
            timing: Timing::default(),
            kind: "ioc",
            coin: coin.clone(),
            detail: String::new(),
        };
        core.handle(CoreMsg::Exec(done));
        assert!(
            critical(&core, "protective close").is_empty(),
            "not on the snapshot from before the fill"
        );
        let positions = if still_open {
            vec![position_view(&coin, "8")]
        } else {
            Vec::new()
        };
        core.handle(CoreMsg::Account(account_update(
            now_ms() + 1,
            positions,
            &[""],
            true,
        )));
        pump(&mut core, &mut rx);
        let alarms = critical(&core, "protective close filled only 12 of 20");
        assert_eq!(
            alarms.len(),
            usize::from(still_open),
            "still open: {still_open}: {:?}",
            core.alerts
        );
    }
}

/// A pair stopped by CANCEL ALL and then closed passively: a stale-data episode on leg B holds the
/// close, and the close resumes when B is live again (the stop holds the entry only).
#[test]
fn stopped_pair_maker_close_resumes() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let id = core
        .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    // A seller sweeps through the entry: leg A fills, leg B is hedged.
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.clone(),
        side: "A".into(),
        px: Decimal::new(990, 2),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert!(
        core.paper.position(&a) > Decimal::ZERO && core.paper.position(&b) < Decimal::ZERO,
        "pair open"
    );
    core.on_api(ApiRequest::CancelAll).unwrap();
    pump(&mut core, &mut rx);
    core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Maker),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 1, "the maker close rests on leg A");
    go_stale(&mut core, &b);
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 0, "held while B is stale");
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 4)));
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 4)));
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(300));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert!(!core.stale.contains(&b));
    assert_eq!(orders_on(&core, &a), 1, "the maker close works again");
}

/// Snapshots are ordered by request, not by the wall clock: after the clock steps back (time
/// sync, resume from sleep), a newer snapshot still applies.
#[test]
fn snapshots_ordered_by_request_not_clock() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let before_step = AccountUpdate {
        seq: 1,
        ..account_update(
            now_ms() + 120_000,
            vec![position_view(&coin, "5")],
            &[""],
            true,
        )
    };
    core.handle(CoreMsg::Account(before_step));
    assert_eq!(core.position_of(&coin), Decimal::from(5));
    let after_step = AccountUpdate {
        seq: 2,
        ..account_update(now_ms(), Vec::new(), &[""], true)
    };
    core.handle(CoreMsg::Account(after_step));
    pump(&mut core, &mut rx);
    assert!(
        core.position_of(&coin).is_zero(),
        "the newer snapshot was dropped"
    );
}

/// A newer snapshot that could not read the main dex lands first; the older, complete one still
/// updates the main dex (its data is newer than what the desk had there), never the dex the newer
/// one read.
#[test]
fn overtaken_snapshot_updates_unread_dexs() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let (main, hip3) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[1].coin.clone(),
    );
    core.live_positions = vec![position_view(&main, "5"), position_view(&hip3, "3")];
    let newer = AccountUpdate {
        seq: 20,
        ..account_update(now_ms(), vec![position_view(&hip3, "4")], &["xyz"], false)
    };
    core.handle(CoreMsg::Account(newer));
    let older = AccountUpdate {
        seq: 10,
        ..account_update(
            now_ms(),
            vec![position_view(&main, "7"), position_view(&hip3, "9")],
            &["", "xyz"],
            true,
        )
    };
    core.handle(CoreMsg::Account(older));
    pump(&mut core, &mut rx);
    assert_eq!(
        (core.position_of(&main), core.position_of(&hip3)),
        (Decimal::from(7), Decimal::from(4))
    );
}

/// A re-sync answer that took longer than a minute still cannot bring back an order the order
/// stream saw closed after the request; an answer requested after the close lets it go.
#[test]
fn slow_resync_does_not_resurrect_canceled_order() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let now = now_ms();
    let order = |oid: u64, status: &str| {
        let update = json!([{ "status": status, "statusTimestamp": now, "order": { "coin": coin, "side": "B", "limitPx": "9.5", "sz": "3", "oid": oid, "timestamp": now - 120_000, "origSz": "3" } }]);
        WsEvent::OrderUpdates(serde_json::from_value(update).unwrap())
    };
    core.on_ws(order(501, "open"));
    let listed = core.live_orders[&501].clone();
    // Asked for 70 s ago; the stream saw 501 canceled 61 s ago, and another order closed just now.
    core.live_orders.remove(&501);
    core.closed_oids.insert(501, now - 61_000);
    core.on_ws(order(502, "canceled"));
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now - 70_000,
        expected: Vec::new(),
        orders: Some(vec![listed]),
        fills: Some(Vec::new()),
    });
    pump(&mut core, &mut rx);
    assert!(!core.live_orders.contains_key(&501), "ghost order");
    // An answer requested after both closes, by more than a node may lag (D.6: a close is remembered that much
    // longer; it was "requested after the close"): nothing left to remember.
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms() + READ_LAGS_MS + 1,
        expected: Vec::new(),
        orders: Some(Vec::new()),
        fills: Some(Vec::new()),
    });
    assert!(core.closed_oids.is_empty(), "{:?}", core.closed_oids);
}

/// (D.6) The node that answers a read of the open orders is behind the order stream: asked a moment AFTER an order
/// closed, it still lists it. The order came back among the open ones until the next read. A fired trigger is not
/// such an order: it goes on under its id, and a read asked for after it fired names an order that is there.
#[test]
fn a_node_that_is_behind_does_not_bring_back_an_order_closed_just_before_the_read() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let now = now_ms();
    let order = |oid: u64, status: &str| {
        let update = json!([{ "status": status, "statusTimestamp": now, "order": { "coin": coin, "side": "B", "limitPx": "9.5", "sz": "3", "oid": oid, "timestamp": now, "origSz": "3" } }]);
        WsEvent::OrderUpdates(serde_json::from_value(update).unwrap())
    };
    let read = |asked_ms: u64, orders: Vec<OrderView>| ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: asked_ms,
        expected: Vec::new(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    };
    core.on_ws(order(501, "open"));
    core.on_ws(order(601, "open"));
    let (plain, trigger) = (
        core.live_orders[&501].clone(),
        core.live_orders[&601].clone(),
    );
    // 501 is canceled; 601 is a trigger that fires and goes on as an order
    core.on_ws(order(501, "canceled"));
    core.on_ws(order(601, "triggered"));
    assert!(core.live_orders.is_empty());
    // a read asked for 0.3 s later, answered by a node that is a second behind: it names both
    core.on_resync(read(now_ms() + 300, vec![plain.clone(), trigger.clone()]));
    pump(&mut core, &mut rx);
    assert!(
        !core.live_orders.contains_key(&501),
        "the canceled order is back"
    );
    assert!(
        core.live_orders.contains_key(&601),
        "the fired trigger rests as an order"
    );
    // the next read of that node, 1.5 s on, names the canceled one still
    core.on_resync(read(now_ms() + 1_800, vec![plain, trigger]));
    pump(&mut core, &mut rx);
    assert!(
        !core.live_orders.contains_key(&501),
        "the canceled order is back"
    );
    // a read asked for later than a node may lag lets the memory of it go
    core.on_resync(read(now_ms() + READ_LAGS_MS + 1, Vec::new()));
    assert!(core.closed_oids.is_empty(), "{:?}", core.closed_oids);
}

/// Scripts get a burst of 10 uncached candle downloads, then one every 5 s.
#[test]
fn script_candle_budget() {
    let (mut core, _rx, _ui) = offline_core(2);
    let t = now_ms();
    for k in 0..10 {
        assert!(core.take_candle_fetch(t).is_ok(), "download {k}");
    }
    let wait = core.take_candle_fetch(t).unwrap_err();
    assert!((4_990..=5_000).contains(&wait), "{wait} ms");
    assert!(core.take_candle_fetch(t + 5_000).is_ok());
    assert!(core.take_candle_fetch(t + 5_000).is_err());
}

/// An oracle stop set while only the market list's (older) context is known: that context checks
/// the stop's side but is not fed to the guard, so an old dislocation cannot trip it. A live
/// context still goes to the guard.
#[test]
fn oracle_stop_needs_live_context() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone(); // oracle 10
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(20), false)
        .unwrap();
    pump(&mut core, &mut rx);
    // The market list's context shows a dislocation (mark 3 % above the oracle) that is long over.
    core.universe.get_mut(&coin).unwrap().ctx = Some(AssetCtx {
        mark_px: 10.3,
        oracle_px: 10.0,
        mid_px: Some(10.3),
        ..AssetCtx::default()
    });
    let refused = core
        .on_api(ApiRequest::GuardOracleStop {
            coin: coin.clone(),
            stop_px: Some(10.2),
        })
        .unwrap_err();
    assert!(refused.contains("below the oracle"), "{refused}");
    core.on_api(ApiRequest::GuardOracleStop {
        coin: coin.clone(),
        stop_px: Some(9.5),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(
        !core.paused.contains(&coin) && critical(&core, "from oracle").is_empty(),
        "tripped on old data: {:?}",
        core.alerts
    );
    // A live, dislocated context on another market: the guard gets it and trips.
    let other = core.universe.markets[2].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&other, 24.6, 3)));
    core.send_ioc(Owner::Manual, &other, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::AssetCtx {
        coin: other.clone(),
        ctx: dislocated(24.6),
    });
    core.on_api(ApiRequest::GuardOracleStop {
        coin: other.clone(),
        stop_px: Some(20.0),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(
        core.paused.contains(&other),
        "a live dislocation trips the guard"
    );
}

/// Actions the rate guard holds count as switch blockers (a restart would drop them), and STOP ALL
/// says which are still held.
#[test]
fn held_actions_block_switch() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.limiter.on_rate_limited(now_ms());
    core.send_ioc(Owner::Manual, &coin, false, Decimal::from(5), true)
        .unwrap();
    assert_eq!(core.deferred.len(), 1);
    let active = core.on_api(ApiRequest::ActiveCount).unwrap();
    let blockers: Vec<String> = active["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|b| b.as_str().map(String::from))
        .collect();
    assert_eq!(
        blockers,
        ["1 order action held by the rate guard (sent within seconds)"]
    );
    core.on_api(ApiRequest::StopAll).unwrap();
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.detail.starts_with("manual ioc")
                && e.result.contains("dropped if KERF exits first")),
        "{:?}",
        core.exec_log.back()
    );
}

/// A paper stop that fires into a book with nothing within its limit is placed again; the user is
/// told once (not every second it keeps failing) that the position is still open.
#[test]
fn paper_stop_without_liquidity_alerts_once() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    protected_long(&mut core, &mut rx, &coin);
    let level = |px: &str| hl_core::book::Level {
        px: Decimal::from_str(px).unwrap(),
        sz: Decimal::from(50),
        n: 1,
    };
    // Gap down: the mid (7) is through the stop (9.8), the only bid (5) below its limit.
    let gap = L2Book {
        coin: coin.clone(),
        time_ms: 1,
        bids: vec![level("5")],
        asks: vec![level("9")],
    };
    for _ in 0..3 {
        core.on_ws(WsEvent::Book(gap.clone()));
        core.deliver_paper_gone();
        pump(&mut core, &mut rx);
    }
    assert_eq!(
        core.position_of(&coin),
        Decimal::from(20),
        "nothing could be sold"
    );
    assert_eq!(
        critical(&core, "found no liquidity").len(),
        1,
        "{:?}",
        core.alerts
    );
    assert_eq!(core.paper.triggers().count(), 1, "the stop is placed again");
}

/// A metadata refresh that changes fees or growth mode keeps the radar (its history, its rules);
/// a delisting rebuilds it.
#[test]
fn meta_refresh_rebuilds_radar_on_delisting() {
    let (mut core, _rx, _ui) = offline_core(8);
    let mut fresh = core.universe.markets[1].clone();
    fresh.growth_mode = !fresh.growth_mode;
    core.last_radar_streams_ms = 12_345;
    core.on_meta_refreshed(vec![fresh.clone()]);
    assert_eq!(core.last_radar_streams_ms, 12_345, "the radar was reset");
    fresh.is_delisted = true;
    core.on_meta_refreshed(vec![fresh]);
    assert_eq!(core.last_radar_streams_ms, 0, "a delisting rebuilds it");
}

/// A burst of market selections (a load test) does not push the full state each time: they mark
/// it, and the tick pushes it at most every 100 ms.
#[test]
fn selection_burst_throttles_state_push() {
    let (mut core, _rx, mut ui) = offline_core(8);
    let coins = [
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    ];
    let states = |ui: &mut broadcast::Receiver<Arc<str>>| {
        let mut count = 0;
        loop {
            match ui.try_recv() {
                Ok(text) => count += usize::from(text.contains("\"t\":\"state\"")),
                Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => return count,
            }
        }
    };
    core.on_tick();
    states(&mut ui);
    for k in 0..1_000 {
        core.on_api(ApiRequest::Select {
            coin: coins[k % 2].clone(),
        })
        .unwrap();
    }
    assert_eq!(states(&mut ui), 0, "pushed by the requests themselves");
    std::thread::sleep(Duration::from_millis(110));
    core.on_tick();
    core.on_tick();
    assert_eq!(
        states(&mut ui),
        1,
        "the selection reaches the UI on the next tick, once"
    );
}

/// Live: the order stream's final status of a chase's order (filled = origSz - sz) reaches that
/// chase. The exchange cancels the resting order on its own after 1 of it filled: the chase
/// stops treating it as resting and waits for that fill before posting again. Chases wait for
/// final statuses after their own cancels, live and in paper (whose exchange reports them too).
#[test]
fn final_order_status_reaches_its_chase() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let started = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    assert!(
        core.chases[&id].config().await_order_final,
        "paper runs the live path"
    );
    let cloid = core.chases[&id].resting_cloids()[0];
    let order = core
        .paper
        .orders()
        .find(|o| o.cloid == cloid)
        .cloned()
        .expect("the chase rests an order");
    assert!(order.sz > Decimal::ONE);
    core.exec_mode = ExecMode::Live;
    let update = json!([{ "status": "marginCanceled", "statusTimestamp": now_ms(), "order": {
        "coin": coin, "side": "B", "limitPx": px::wire(order.px), "sz": px::wire(order.sz - Decimal::ONE), "oid": order.oid,
        "timestamp": now_ms(), "origSz": px::wire(order.sz), "cloid": cloid.to_hex()
    } }]);
    core.on_ws(WsEvent::OrderUpdates(
        serde_json::from_value(update).unwrap(),
    ));
    let snap = core.chases[&id].snapshot();
    assert_eq!(snap.phase, "settling");
    assert!(
        snap.events
            .iter()
            .any(|e| e.text.contains("exchange ended the order (1 filled)")),
        "{:?}",
        snap.events.first()
    );
    // A status of another engine's order, or of none, changes nothing.
    let foreign = json!([{ "status": "canceled", "statusTimestamp": now_ms(), "order": {
        "coin": coin, "side": "B", "limitPx": "9.5", "sz": "1", "oid": 4_242, "timestamp": now_ms(), "origSz": "3",
        "cloid": hl_engines::make_cloid(9_999, 0, 1).to_hex()
    } }]);
    core.on_ws(WsEvent::OrderUpdates(
        serde_json::from_value(foreign).unwrap(),
    ));
    // Live chases (and pairs) wait for final statuses.
    let started = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap();
    assert!(
        core.chases[&(started["id"].as_u64().unwrap() as u32)]
            .config()
            .await_order_final
    );
}

/// Live: the public trade prints of a market reach its chases. A print at a live chase's resting
/// price that none of its fills explains makes its next re-price a cancel + replace, since a fill
/// of the order may be in transit.
#[test]
fn live_trade_prints_reach_chases() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let started = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    let cloid = core.chases[&id].resting_cloids()[0];
    let order = core
        .paper
        .orders()
        .find(|o| o.cloid == cloid)
        .cloned()
        .expect("the chase rests an order");
    core.exec_mode = ExecMode::Live;
    core.chases
        .get_mut(&id)
        .unwrap()
        .set_await_order_final(true);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: order.px,
        sz: Decimal::ONE,
        time: now_ms(),
        tid: 4_242,
        users: None,
    }]));
    // The bid moves up: the chase re-prices.
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.2, 3)));
    let snap = core.chases[&id].snapshot();
    assert_eq!(snap.stats.cancel_reprices, 1, "{:?}", snap.events.last());
}

/// An exchange stop an earlier session left on the book, with the id of an earlier task.
fn earlier_session_stop(core: &Core, coin: &str, id: u32, oid: u64) -> OrderView {
    let tag = hl_engines::current_cloid_session().wrapping_add(77).max(1);
    let cloid = hl_engines::make_cloid_tagged(id, bracket::LEG_SL, 1, tag);
    OrderView {
        oid,
        coin: coin.to_string(),
        is_buy: false,
        px: "8.8".into(),
        sz: "5".into(),
        orig_sz: "5".into(),
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        reduce_only: true,
        t_ms: core.started_ms - 3_600_000,
        trigger_px: Some("9.8".into()),
        tpsl: Some("sl".into()),
        cloid: Some(cloid),
    }
}

/// Engine ids start again at 1 every session, so an earlier session's exchange stop can carry the
/// id of a stop of this one. Removed with x in Open orders, it is that order that is canceled: the
/// stop of this session keeps protecting its position, and the old one does not stay behind.
#[test]
fn earlier_session_stop_cancel_spares_current_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let (coin, old_coin) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.live_positions = vec![position_view(&coin, "5")];
    let id = core
        .on_api(ApiRequest::PositionStop {
            coin: coin.clone(),
            cfg: BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        })
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    arm(&mut core, &mut rx, id, 4_343);
    core.live_orders
        .insert(31, earlier_session_stop(&core, &old_coin, id, 31));
    // its line is no handle of this session's stop
    let listed = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 31)
        .unwrap();
    let answer = core
        .on_api(ApiRequest::CancelOrder {
            coin: old_coin.clone(),
            oid: 31,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.brackets[&id].snapshot().status, "armed", "{answer}");
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.kind == "cancel" && e.detail == "oid 31"),
        "the old stop itself is canceled"
    );
    assert_eq!(listed["movable"], false, "{listed}");
}

/// The earlier session's stop fires: the task of this session with the same id keeps working, and
/// the user is told which stop it was.
#[test]
fn earlier_session_stop_fill_keeps_current_task() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, old_coin) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let old = earlier_session_stop(&core, &old_coin, id, 31).cloid;
    let fill = Fill {
        coin: old_coin.clone(),
        oid: 31,
        cloid: old,
        tid: 7_001,
        px: Decimal::new(98, 1),
        sz: Decimal::from(5),
        is_buy: false,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    settle(&mut core, &mut rx);
    assert!(
        !core.chases[&id].is_terminal(),
        "{:?}",
        core.chases[&id].snapshot().events.first()
    );
    assert!(
        !critical(&core, "earlier KERF session triggered").is_empty(),
        "{:?}",
        core.alerts
    );
}

/// The take-profit the earlier stop of `earlier_session_stop` placed with it.
fn earlier_take_profit(core: &Core, coin: &str, id: u32, oid: u64) -> OrderView {
    let tag = hl_engines::current_cloid_session().wrapping_add(77).max(1);
    let cloid = hl_engines::make_cloid_tagged(id, bracket::LEG_TP, 2, tag);
    OrderView {
        px: "11.6".into(),
        trigger_px: Some("10.6".into()),
        tpsl: Some("tp".into()),
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        cloid: Some(cloid),
        ..earlier_session_stop(core, coin, id, oid)
    }
}

/// A live desk whose account holds a long of 5 on `coin`, and the re-sync that lists the stop-loss
/// (order 31) and take-profit (32) an earlier session's stop #`old_id` left for it: at start the
/// re-sync answers before the account is read, after a reconnect the account is known first.
/// Returns the id of the stop that adopted them.
fn adopted_long(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    old_id: u32,
    at_start: bool,
) -> u32 {
    core.exec_mode = ExecMode::Live;
    core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
    let mut positions = core.live_positions.clone();
    positions.push(position_view(coin, "5"));
    let account = account_update(now_ms() + 5, positions, &[""], true);
    let mut orders: Vec<OrderView> = core.live_orders.values().cloned().collect();
    orders.extend([
        earlier_session_stop(core, coin, old_id, 31),
        earlier_take_profit(core, coin, old_id, 32),
    ]);
    let reason = if at_start { "start" } else { "reconnect" };
    let resync = ResyncSnapshot {
        dexs: None,
        reason,
        requested_ms: now_ms(),
        expected: core.engines_resting(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    };
    if at_start {
        core.on_resync(resync);
        assert!(
            !core.brackets.values().any(|b| b.adopted()),
            "adopted before the position is known"
        );
        core.handle(CoreMsg::Account(account));
    } else {
        core.handle(CoreMsg::Account(account));
        core.on_resync(resync);
    }
    assert_eq!(exchange(core, rx), (0, 0), "adopting sends nothing");
    core.brackets
        .iter()
        .find(|(_, b)| b.adopted())
        .map(|(id, _)| *id)
        .expect("the earlier stop is adopted")
}

/// The stop of this session on another market whose id an earlier session's stop also carries.
fn current_stop(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) -> u32 {
    core.exec_mode = ExecMode::Live;
    core.on_ws(WsEvent::Book(synthetic_book(coin, 24.6, 3)));
    core.live_positions = vec![position_view(coin, "5")];
    let id = core
        .on_api(ApiRequest::PositionStop {
            coin: coin.to_string(),
            cfg: BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        })
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    arm(core, rx, id, 4_343);
    id
}

/// (LEDGER 87) An answer that was ten seconds on its way. The order came to rest somewhere in them, so its age is
/// counted from the answer, not from the sending: a read asked for right after the answer that lacks the order says
/// nothing of it. Counted from the sending the order was ten seconds old at once, and the read was believed.
#[test]
fn an_order_whose_answer_was_long_on_its_way_is_as_old_as_the_answer() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let id = current_stop(&mut core, &mut rx, &coin);
    let cloid = core.brackets[&id].resting_cloids()[0];
    let sent = now_ms() - 10_000;
    let order = OrderView {
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        cloid: Some(cloid),
        t_ms: sent,
        ..earlier_session_stop(&core, &coin, id, 4_343)
    };
    let asked = (Owner::Manual, 77);
    // the two ways an answer makes an order rest: a single limit order, and a trigger, a move or a batch
    for single in [true, false] {
        core.live_orders.clear();
        core.rested_ms.clear();
        let answer = ExecResult::Resting { oid: 4_343 };
        if single {
            core.placing.insert(asked, order.clone());
            core.placed_answer(asked, &answer);
        } else {
            core.placing_more.insert(asked, (None, vec![order.clone()]));
            core.placed_more_answer(asked, &answer);
        }
        assert!(
            core.rested_ms[&4_343] >= sent + 9_000,
            "single: {single}: it rests since {} ms after it was sent",
            core.rested_ms[&4_343] - sent
        );
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "periodic check",
            requested_ms: now_ms(),
            expected: core.engines_resting(),
            orders: Some(Vec::new()),
            fills: Some(Vec::new()),
        });
        assert!(core.live_orders.contains_key(&4_343), "single: {single}");
        assert_eq!(core.orders_asked_about(), (vec![], vec![]));
    }
}

/// A read of the open orders that lacks an order which came to rest a moment before it: the node
/// that answered had not caught up. The engine keeps the order, and nobody asks about it. Missing from
/// a later read it is asked about, and it is gone when the exchange says so, not before.
#[test]
fn an_order_that_rested_a_moment_before_the_read_is_not_gone() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let id = current_stop(&mut core, &mut rx, &coin);
    let resting = core.brackets[&id].resting_cloids();
    assert_eq!(resting.len(), 1);
    let placed = stop_placements(&core, id);
    let read = |core: &mut Core, rested_ms: u64| {
        let view = OrderView {
            owner: owner_of_cloid(Some(&resting[0].to_hex())),
            cloid: Some(resting[0]),
            t_ms: rested_ms,
            ..earlier_session_stop(core, &coin, id, 4_343)
        };
        core.rested_ms.insert(view.oid, rested_ms);
        core.live_orders.insert(view.oid, view);
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "periodic check",
            requested_ms: now_ms(),
            expected: core.engines_resting(),
            orders: Some(Vec::new()),
            fills: Some(Vec::new()),
        });
    };
    let rests = |core: &Core| {
        core.brackets[&id].resting_cloids() == resting && core.live_orders.contains_key(&4_343)
    };
    let word = |status: &str| json!({ "status": "order", "order": { "status": status, "order": { "origSz": "5", "sz": "5" } } });
    read(&mut core, now_ms() - 500);
    assert!(rests(&core));
    assert_eq!(core.orders_asked_about(), (vec![], vec![]));
    let unknown = json!({ "status": "unknownOid" });
    for (after_ms, answer) in [
        (0, word("open")),
        (0, word("triggered")),
        (0, unknown.clone()),
        (9_000, unknown.clone()),
        (0, Value::Null),
    ] {
        read(&mut core, now_ms() - 5_000);
        assert_eq!(
            core.orders_asked_about().0,
            resting,
            "asked by its client id"
        );
        core.exchange_says_of_the_missing(after_ms, answer.clone());
        assert!(rests(&core), "{answer}, {after_ms} ms after the read");
    }
    pump(&mut core, &mut rx);
    assert_eq!(
        stop_placements(&core, id),
        placed,
        "no second stop beside it"
    );
    // the exchange says that it rests: it is not asked about any more
    core.exchange_says_of_the_missing(0, word("open"));
    assert_eq!(core.orders_asked_about(), (vec![], vec![]));
    read(&mut core, now_ms() - 5_000);
    core.exchange_says_of_the_missing(0, word("canceled"));
    assert!(core.brackets[&id].resting_cloids().is_empty());
    assert!(!core.live_orders.contains_key(&4_343));
    // one the exchange does not know for ten seconds is not there
    let other = core.universe.markets[2].coin.clone();
    let id = current_stop(&mut core, &mut rx, &other);
    let lost = core.brackets[&id].resting_cloids();
    core.order_missing(Owner::Bracket(id), lost[0]);
    core.exchange_says_of_the_missing(10_000, unknown.clone());
    assert_eq!(core.brackets[&id].resting_cloids(), lost);
    core.exchange_says_of_the_missing(10_700, unknown);
    assert!(core.brackets[&id].resting_cloids().is_empty());
}

/// An order no engine owns - a person's, one placed on Hyperliquid's own page with no client id - that a read does not
/// name stays in the list until the exchange says that it is over; it is asked about by the exchange's id.
#[test]
fn a_persons_order_that_a_read_lacks_stays_until_the_exchange_says_it_is_over() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let read = |core: &mut Core| {
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "periodic check",
            requested_ms: now_ms(),
            expected: core.engines_resting(),
            orders: Some(Vec::new()),
            fills: Some(Vec::new()),
        });
    };
    let order = |core: &Core, oid: u64| OrderView {
        cloid: None,
        ..earlier_session_stop(core, &coin, 1, oid)
    };
    for oid in 1..=40 {
        let view = order(&core, oid);
        core.live_orders.insert(oid, view);
    }
    read(&mut core);
    assert_eq!(core.live_orders.len(), 40);
    assert_eq!(core.orders_asked_about().1.len(), 40);
    assert_eq!(
        core.questions_on_their_way(),
        (0, 8),
        "a few at a time: each weighs 2 of the minute's 1,200"
    );
    let says = |status: &str| json!({ "status": "order", "order": { "status": status, "order": { "origSz": "1", "sz": "0" } } });
    core.exchange_says_of_the_missing(0, says("open"));
    assert_eq!(core.live_orders.len(), 40);
    // said to rest a moment ago: the next read that lacks them is not believed, and nobody asks again
    read(&mut core);
    assert_eq!(
        (core.live_orders.len(), core.orders_asked_about().1.len()),
        (40, 0)
    );
    core.rested_ms.clear();
    read(&mut core);
    core.exchange_says_of_the_missing(0, says("filled"));
    assert!(core.live_orders.is_empty());
    // a read that was on its way meanwhile does not bring one back
    let late = order(&core, 7);
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms() - 1_000,
        expected: Vec::new(),
        orders: Some(vec![late]),
        fills: Some(Vec::new()),
    });
    assert!(core.live_orders.is_empty());
}

/// At start the re-sync answers before the account is read, after a reconnect the positions are
/// known first: either way the stop-loss and take-profit an earlier session left for a long are
/// adopted as one stop of this session, with an id of its own (the old one belongs to a stop of
/// this session), nothing is sent, both lines can be dragged, and it holds up no switch.
#[test]
fn earlier_stop_adopted_at_start_and_after_reconnect() {
    for at_start in [true, false] {
        let (mut core, mut rx, _ui) = offline_core(8);
        let (coin, other) = (
            core.universe.markets[0].coin.clone(),
            core.universe.markets[2].coin.clone(),
        );
        let current = current_stop(&mut core, &mut rx, &other);
        let id = adopted_long(&mut core, &mut rx, &coin, current, at_start);
        assert!(id != current && id < core.next_engine_id, "{id}");
        let stop = &core.brackets[&id];
        assert_eq!(
            (stop.armed_trigger(Tpsl::Sl), stop.armed_trigger(Tpsl::Tp)),
            (Some(Decimal::new(98, 1)), Some(Decimal::new(106, 1)))
        );
        assert_eq!(stop.snapshot().status, "armed");
        let ui = core.orders_for_ui();
        let line = |oid: u64| ui.iter().find(|o| o["oid"] == oid).cloned().unwrap();
        for oid in [31, 32] {
            assert_eq!(
                (line(oid)["owner"].clone(), line(oid)["movable"].clone()),
                (json!(format!("stop#{id}")), json!(true)),
                "at start: {at_start}"
            );
        }
        assert_eq!(line(4_343)["owner"], format!("stop#{current}"));
        assert_eq!(core.brackets[&current].snapshot().status, "armed");
        assert!(
            core.alerts.iter().any(|a| a.message.contains("adopted")),
            "{:?}",
            core.alerts
        );
        assert!(!core
            .alerts
            .iter()
            .any(|a| a.message.contains("no position on their side")));
        let blockers = core.on_api(ApiRequest::ActiveCount).unwrap()["blockers"].clone();
        assert_eq!(
            blockers,
            json!(["1 exchange stop being managed"]),
            "only the stop this session set"
        );
    }
}

/// The lines of an adopted stop are dragged like any stop's: the new trigger goes out first under
/// a client id of this session, the old order is canceled by its old one once the new one rests.
#[test]
fn adopted_stop_lines_drag_like_any_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let id = adopted_long(&mut core, &mut rx, &coin, 3, true);
    let (old_sl, old_tp) = (
        core.live_orders[&31].cloid.unwrap(),
        core.live_orders[&32].cloid.unwrap(),
    );
    for (kind, px, oid, old) in [
        (tasks::MoveKind::Sl, 9.7, 31, old_sl),
        (tasks::MoveKind::Tp, 10.8, 32, old_tp),
    ] {
        let from = core.exec_log.len();
        let moved = core
            .on_api(ApiRequest::MoveOrder {
                coin: coin.clone(),
                kind,
                px,
                oid: Some(oid),
            })
            .unwrap();
        assert_eq!(moved["moved"], 1, "{moved}");
        assert_eq!(exchange(&mut core, &mut rx), (1, 1));
        let actions = stop_actions(&core, from);
        let placed = actions.iter().position(|a| {
            a.starts_with(&format!("stop#{id} trigger: ")) && a.contains(&format!("trigger {px}"))
        });
        let canceled = actions
            .iter()
            .position(|a| a == &format!("stop#{id} cancel: cloid {} -> canceled", old.to_hex()));
        assert!(
            placed.is_some() && canceled.is_some() && placed < canceled,
            "{actions:?}"
        );
    }
    let stop = &core.brackets[&id];
    assert_eq!(
        (stop.armed_trigger(Tpsl::Sl), stop.armed_trigger(Tpsl::Tp)),
        (Some(Decimal::new(97, 1)), Some(Decimal::new(108, 1)))
    );
    assert!(stop
        .claimed_cloids()
        .iter()
        .all(|c| hl_engines::cloid_session(c) == Some(hl_engines::current_cloid_session())));
}

/// A take-profit an earlier session left without a stop-loss is adopted on its own, and its line
/// drags (it is checked as a take-profit, not refused for having no stop).
#[test]
fn adopted_take_profit_alone_drags() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let tp = earlier_take_profit(&core, &coin, 4, 32);
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(vec![tp]),
        fills: Some(Vec::new()),
    });
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 5,
        vec![position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
    let id = core
        .brackets
        .iter()
        .find(|(_, b)| b.adopted())
        .map(|(id, _)| *id)
        .expect("adopted");
    assert_eq!(core.brackets[&id].snapshot().status, "armed");
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: tasks::MoveKind::Tp,
            px: 10.8,
            oid: Some(32),
        })
        .unwrap();
    assert_eq!(moved["moved"], 1, "{moved}");
    assert_eq!(exchange(&mut core, &mut rx), (1, 1));
    assert_eq!(
        core.brackets[&id].armed_trigger(Tpsl::Tp),
        Some(Decimal::new(108, 1))
    );
    assert_eq!(
        core.brackets[&id].armed_trigger(Tpsl::Sl),
        None,
        "no stop-loss appears"
    );
}

/// CANCEL ALL keeps an adopted stop. x in Open orders (or on the position row) removes it, both
/// legs by their old client ids, and never the stop of this session that has the old id.
#[test]
fn adopted_stop_survives_cancel_all() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, other) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    let current = current_stop(&mut core, &mut rx, &other);
    let id = adopted_long(&mut core, &mut rx, &coin, current, false);
    let summary = core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(summary["orders"], 0, "{summary}");
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
    assert_eq!(core.brackets[&id].snapshot().status, "armed");
    let answer = core
        .on_api(ApiRequest::CancelOrder {
            coin: coin.clone(),
            oid: 31,
        })
        .unwrap();
    assert!(
        answer["routed"]
            .as_str()
            .is_some_and(|r| r.contains(&format!("#{id}"))),
        "{answer}"
    );
    let from = core.exec_log.len();
    assert_eq!(exchange(&mut core, &mut rx), (0, 2));
    let canceled: Vec<String> = stop_actions(&core, from);
    for oid in [31, 32] {
        let old = core.live_orders[&oid].cloid.unwrap().to_hex();
        assert!(canceled.iter().any(|a| a.contains(&old)), "{canceled:?}");
    }
    assert_eq!(core.brackets[&id].snapshot().status, "disarmed");
    assert_eq!(
        core.brackets[&current].snapshot().status,
        "armed",
        "the stop of this session with the old id stays"
    );
}

/// FLATTEN and FLATTEN ALL leave an adopted stop alone while the position may still be open, like
/// any stop; once the account shows the position gone, both its legs are canceled.
#[test]
fn adopted_stop_goes_with_the_position() {
    for all in [false, true] {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        let id = adopted_long(&mut core, &mut rx, &coin, 3, false);
        let request = if all {
            ApiRequest::FlattenAll {
                sell_spot: Some(true),
            }
        } else {
            ApiRequest::Flatten { coin: coin.clone() }
        };
        core.on_api(request).unwrap();
        assert_eq!(exchange(&mut core, &mut rx), (0, 0), "flatten all: {all}");
        core.handle(CoreMsg::Account(account_update(
            now_ms() + 1_000,
            Vec::new(),
            &[""],
            true,
        )));
        assert_eq!(exchange(&mut core, &mut rx), (0, 2), "flatten all: {all}");
        assert_eq!(core.brackets[&id].snapshot().status, "flat");
    }
}

/// Part of the position closed: the adopted stop shrinks to what is left, the smaller legs placed
/// first and the old orders canceled once they rest.
#[test]
fn adopted_stop_shrinks_after_partial_close() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let id = adopted_long(&mut core, &mut rx, &coin, 3, false);
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1_000,
        vec![position_view(&coin, "3")],
        &[""],
        true,
    )));
    assert_eq!(
        exchange(&mut core, &mut rx),
        (0, 0),
        "after a second of quiet"
    );
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    assert_eq!(exchange(&mut core, &mut rx), (2, 2));
    let stop = core.brackets[&id].snapshot();
    assert_eq!(
        (stop.sl.map(|l| l.sz), stop.tp.map(|l| l.sz), stop.status),
        (Some("3".to_string()), Some("3".to_string()), "armed")
    );
}

/// BE and Auto-BE move an adopted stop like any stop of the position; its take-profit stays.
#[test]
fn adopted_stop_moved_by_be_and_auto_be() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let id = adopted_long(&mut core, &mut rx, &coin, 3, false);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.5, 4)));
    core.on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
        .unwrap();
    assert_eq!(exchange(&mut core, &mut rx), (1, 1));
    let stop = &core.brackets[&id];
    let level = stop.armed_trigger(Tpsl::Sl).unwrap();
    assert!(
        level > Decimal::new(1001, 2) && level < Decimal::new(105, 1),
        "{level}"
    );
    assert_eq!(stop.armed_trigger(Tpsl::Tp), Some(Decimal::new(106, 1)));
    assert!(
        stop.trigger_of(core.live_orders[&32].cloid.unwrap())
            .is_some(),
        "the old take-profit rests on"
    );

    let (mut core, mut rx, _ui) = offline_core(8);
    let id = adopted_long(&mut core, &mut rx, &coin, 3, false);
    let cfg = ProtectConfig {
        mode: hl_engines::position_protector::ProtectMode::AutoBe {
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
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.2, 4)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 10.2,
            oracle_px: 10.2,
            mid_px: Some(10.2),
            ..AssetCtx::default()
        },
    });
    assert_eq!(exchange(&mut core, &mut rx), (1, 1));
    let stop = &core.brackets[&id];
    assert!(
        stop.armed_trigger(Tpsl::Sl)
            .is_some_and(|px| px > Decimal::new(1001, 2)),
        "{:?}",
        stop.armed_trigger(Tpsl::Sl)
    );
    assert!(stop
        .snapshot()
        .events
        .iter()
        .any(|e| e.text == "exchange stop moved by protector: Auto-BE"));
}

/// The adopted stop-loss fires: its stop takes the fill (the take-profit goes), and the task of
/// this session that has the id the old order carries keeps working.
#[test]
fn adopted_stop_fill_keeps_task_id() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, task_coin) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&task_coin, 24.6, 3)));
    let task = core
        .on_api(ApiRequest::ChaseStart(chase_params(&task_coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let id = adopted_long(&mut core, &mut rx, &coin, task, false);
    let fill = Fill {
        coin: coin.clone(),
        oid: 31,
        cloid: core.live_orders[&31].cloid,
        tid: 7_002,
        px: Decimal::new(98, 1),
        sz: Decimal::from(5),
        is_buy: false,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    assert_eq!(
        exchange(&mut core, &mut rx),
        (0, 1),
        "the take-profit goes with it"
    );
    assert!(
        !core.chases[&task].is_terminal(),
        "{:?}",
        core.chases[&task].snapshot().events.first()
    );
    assert!(
        !critical(&core, "exchange stop-loss triggered").is_empty(),
        "{:?}",
        core.alerts
    );
    assert!(
        critical(&core, "earlier KERF session").is_empty(),
        "{:?}",
        core.alerts
    );
    assert_eq!(
        core.exec_log
            .iter()
            .rev()
            .find(|e| e.fill)
            .map(|e| e.owner.clone()),
        Some(format!("stop#{id}"))
    );
    assert!(core.brackets[&id].position().is_zero());
}

/// An earlier stop with no position on its side is kept as it is: said once, no chart handle,
/// removable by itself. Once such a position opens, it is adopted.
#[test]
fn earlier_stop_without_position_kept_then_adopted() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let old = earlier_session_stop(&core, &coin, 7, 31);
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(vec![old]),
        fills: Some(Vec::new()),
    });
    for k in 1..=3 {
        core.handle(CoreMsg::Account(account_update(
            now_ms() + k,
            Vec::new(),
            &[""],
            true,
        )));
    }
    assert!(core.brackets.is_empty());
    assert_eq!(
        core.alerts
            .iter()
            .filter(|a| a.message.contains("no position on their side"))
            .count(),
        1,
        "{:?}",
        core.alerts
    );
    let line = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 31)
        .unwrap();
    assert_eq!(
        (line["owner"].clone(), line["movable"].clone()),
        (json!("earlier#7"), json!(false))
    );
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1_000,
        vec![position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
    let id = core
        .brackets
        .iter()
        .find(|(_, b)| b.adopted())
        .map(|(id, _)| *id)
        .expect("adopted once the long opened");
    let line = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 31)
        .unwrap();
    assert_eq!(
        (line["owner"].clone(), line["movable"].clone()),
        (json!(format!("stop#{id}")), json!(true))
    );
}

/// An earlier stop removed by hand is never adopted afterwards, also while the order book still
/// lists it (the order stream is late); neither is one that was adopted and then removed.
#[test]
fn removed_earlier_stop_is_never_adopted_again() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let old = earlier_session_stop(&core, &coin, 7, 31);
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(vec![old]),
        fills: Some(Vec::new()),
    });
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 5,
        Vec::new(),
        &[""],
        true,
    )));
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: 31,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1_000,
        vec![position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert!(core.brackets.is_empty(), "a stop removed by hand came back");

    let (mut core, mut rx, _ui) = offline_core(8);
    let id = adopted_long(&mut core, &mut rx, &coin, 3, false);
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: 31,
    })
    .unwrap();
    assert_eq!(exchange(&mut core, &mut rx), (0, 2));
    core.prune_finished();
    assert!(!core.brackets.contains_key(&id));
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1_000,
        vec![position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert!(
        core.brackets.is_empty(),
        "the removed stop was adopted again"
    );
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
}

/// An earlier session that drew this session's tag left a stop-loss with the id of a task of this
/// session: its fill does not stop that task, whose own stop never placed it.
#[test]
fn same_tag_stop_fill_keeps_current_task() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, old_coin) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let old =
        hl_engines::make_cloid_tagged(id, bracket::LEG_SL, 1, hl_engines::current_cloid_session());
    let fill = Fill {
        coin: old_coin,
        oid: 31,
        cloid: Some(old),
        tid: 7_003,
        px: Decimal::new(98, 1),
        sz: Decimal::from(5),
        is_buy: false,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    settle(&mut core, &mut rx);
    assert!(
        !core.chases[&id].is_terminal(),
        "{:?}",
        core.chases[&id].snapshot().events.first()
    );
    assert!(
        !critical(&core, "earlier KERF session triggered").is_empty(),
        "said as an earlier session's stop: {:?}",
        core.alerts
    );
    assert_eq!(
        core.exec_log
            .iter()
            .rev()
            .find(|e| e.fill)
            .map(|e| e.owner.clone()),
        Some(format!("earlier#{id}"))
    );
}

/// A stop with this session's tag that no stop of this session claims is not ours, whatever the
/// clock says (here listed as placed after this start): it shows as `earlier#<id>` with no chart
/// handle, and x cancels that order alone, never this session's stop with the same number.
#[test]
fn unclaimed_same_tag_stop_is_not_ours() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, other) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    let current = current_stop(&mut core, &mut rx, &other);
    let cloid = hl_engines::make_cloid_tagged(
        current,
        bracket::LEG_SL,
        9,
        hl_engines::current_cloid_session(),
    );
    let old = OrderView {
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        cloid: Some(cloid),
        t_ms: now_ms(),
        ..earlier_session_stop(&core, &coin, current, 31)
    };
    core.live_orders.insert(31, old);
    let line = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 31)
        .unwrap();
    assert_eq!(
        (line["owner"].clone(), line["movable"].clone()),
        (json!(format!("earlier#{current}")), json!(false))
    );
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: 31,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.kind == "cancel" && e.detail == "oid 31"),
        "the old order itself is canceled"
    );
    assert_eq!(
        core.brackets[&current].snapshot().status,
        "armed",
        "this session's stop with that number stays"
    );
    let own = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 4_343)
        .unwrap();
    assert_eq!(
        (own["owner"].clone(), own["movable"].clone()),
        (json!(format!("stop#{current}")), json!(true))
    );
}

/// The re-sync keeps a stop with this session's tag that this session never sent, also when the
/// exchange's time puts it after this start (a local clock behind): an earlier session that drew
/// the tag placed it, and as it protects the long it is adopted. A trigger this session did send
/// and no stop claims any more is its own orphan: canceled, never adopted.
#[test]
fn same_tag_stop_judged_by_record_not_clock() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let session = hl_engines::current_cloid_session();
    let (theirs, ours) = (
        hl_engines::make_cloid_tagged(5, bracket::LEG_SL, 9, session),
        hl_engines::make_cloid_tagged(6, bracket::LEG_SL, 1, session),
    );
    core.placed_triggers.insert(ours);
    let listed = |core: &Core, oid: u64, cloid: Cloid| OrderView {
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        cloid: Some(cloid),
        t_ms: core.started_ms,
        ..earlier_session_stop(core, &coin, 5, oid)
    };
    let orders = vec![listed(&core, 31, theirs), listed(&core, 32, ours)];
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms() + 2_000,
        expected: Vec::new(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    });
    let canceled: Vec<String> = core
        .exec_log
        .iter()
        .filter(|e| e.owner == "resync")
        .map(|e| e.detail.clone())
        .collect();
    assert!(
        canceled.iter().any(|d| d.starts_with("oid 32: orphan"))
            && !canceled.iter().any(|d| d.starts_with("oid 31")),
        "{canceled:?}"
    );
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 3_000,
        vec![position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
    assert!(
        core.brackets
            .values()
            .any(|b| b.adopted() && b.owns(theirs)),
        "the earlier stop is adopted"
    );
    assert!(
        !core.brackets.values().any(|b| b.owns(ours)),
        "its own orphan is not adopted"
    );
}

/// The order stream's final status of an earlier session's order reaches no engine of this session,
/// even one with the id the old order carries: this session's pair is not stepped by it (on the old
/// order's word, 30 s on, its maker close would give up and finish as taker). A final of its own
/// order does reach it.
#[test]
fn earlier_session_final_reaches_no_engine() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let id = core
        .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.clone(),
        side: "A".into(),
        px: Decimal::new(990, 2),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&a) > Decimal::ZERO, "pair open");
    core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Maker),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &a), 1, "the maker close rests on leg A");
    let gave_up = |core: &Core| {
        core.pairs[&id]
            .snapshot()
            .events
            .iter()
            .any(|e| e.text.contains("finishing as taker"))
    };
    let tag = hl_engines::current_cloid_session().wrapping_add(77).max(1);
    let leg = hl_engines::pairs_engine::LEG_A_CLOSE;
    core.route_order_final(
        hl_engines::make_cloid_tagged(id, leg, 1, tag),
        Decimal::ZERO,
        now_ms() + 30_000,
    );
    pump(&mut core, &mut rx);
    assert!(
        !gave_up(&core),
        "an earlier session's final stepped this session's pair"
    );
    core.route_order_final(make_cloid(id, leg, 1), Decimal::ZERO, now_ms() + 30_000);
    pump(&mut core, &mut rx);
    assert!(
        gave_up(&core),
        "a final of this session's own order with that id reaches the pair"
    );
}

/// A stop an earlier session that drew this session's tag left for a position is adopted too: its
/// line and its x belong to the adopted stop, not to the stop of this session with the old id.
#[test]
fn same_tag_earlier_stop_is_adopted() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (coin, other) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    let current = current_stop(&mut core, &mut rx, &other);
    let cloid = hl_engines::make_cloid_tagged(
        current,
        bracket::LEG_SL,
        9,
        hl_engines::current_cloid_session(),
    );
    let old = OrderView {
        owner: owner_of_cloid(Some(&cloid.to_hex())),
        cloid: Some(cloid),
        ..earlier_session_stop(&core, &coin, current, 31)
    };
    assert_eq!(
        old.owner,
        format!("stop#{current}"),
        "what the order says by itself"
    );
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let orders: Vec<OrderView> = core.live_orders.values().cloned().chain([old]).collect();
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "start",
        requested_ms: now_ms(),
        expected: core.engines_resting(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    });
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 5,
        vec![position_view(&other, "5"), position_view(&coin, "5")],
        &[""],
        true,
    )));
    assert_eq!(exchange(&mut core, &mut rx), (0, 0));
    let id = core
        .brackets
        .iter()
        .find(|(_, b)| b.adopted())
        .map(|(id, _)| *id)
        .expect("adopted");
    let line = core
        .orders_for_ui()
        .into_iter()
        .find(|o| o["oid"] == 31)
        .unwrap();
    assert_eq!(
        (line["owner"].clone(), line["movable"].clone()),
        (json!(format!("stop#{id}")), json!(true))
    );
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: 31,
    })
    .unwrap();
    assert_eq!(exchange(&mut core, &mut rx), (0, 1));
    assert_eq!(core.brackets[&id].snapshot().status, "disarmed");
    assert_eq!(core.brackets[&current].snapshot().status, "armed");
}

/// Paper: the trades subscription starts again with the market's recent prints after a reconnect.
/// They were applied already, or happened before the order resting now: none of them fills a
/// paper order again. A new print still does.
#[test]
fn replayed_prints_fill_no_paper_order() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let bid = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .map(|o| o.px)
        .expect("the chase rests at the bid");
    let t0 = now_ms();
    let print = |tid: u64, px: Decimal, sz: i64, time: u64| Trade {
        coin: coin.clone(),
        side: "A".into(),
        px,
        sz: Decimal::from(sz),
        time,
        tid,
        users: None,
    };
    // 10 trade at our price: the 8 ahead of us go first, 2 fill the order
    core.on_ws(WsEvent::Trades(vec![print(1, bid, 10, t0)]));
    pump(&mut core, &mut rx);
    let filled = core.chases[&id].filled();
    assert_eq!(filled, Decimal::from(2));
    // the connection drops and comes back: the chase pulls its order and posts it again
    core.on_ws(WsEvent::Disconnected("drill".into()));
    settle(&mut core, &mut rx);
    core.on_ws(WsEvent::Connected);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    settle(&mut core, &mut rx);
    assert!(
        core.paper.orders().any(|o| o.coin == coin),
        "the chase rests again"
    );
    // the subscription replays the print above and one from before the chase started
    core.on_ws(WsEvent::Trades(vec![
        print(0, bid - Decimal::new(1, 2), 50, t0 - 60_000),
        print(1, bid, 10, t0),
    ]));
    pump(&mut core, &mut rx);
    assert_eq!(
        core.chases[&id].filled(),
        filled,
        "a replayed print filled the order again"
    );
    core.on_ws(WsEvent::Trades(vec![print(
        2,
        bid - Decimal::new(1, 2),
        1,
        t0 + 1,
    )]));
    pump(&mut core, &mut rx);
    assert!(
        core.chases[&id].filled() > filled,
        "a new print through the order fills it"
    );
}

/// The body of the desk's `/api/chase/start` carries Strict Zero-Overfill as `zero_overfill`;
/// left out, as by every client older than it, it is off.
#[test]
fn chase_start_body_reads_zero_overfill() {
    let strict: ChaseParams = serde_json::from_value(
        json!({ "coin": "BTC", "is_buy": true, "usd": 100, "zero_overfill": true }),
    )
    .unwrap();
    assert!(strict.zero_overfill);
    let plain: ChaseParams =
        serde_json::from_value(json!({ "coin": "BTC", "is_buy": true, "usd": 100 })).unwrap();
    assert!(!plain.zero_overfill);
}

/// A print of `sz` sold into the bid at `px`, now.
fn sold_at(coin: &str, tid: u64, px: Decimal, sz: i64) -> Trade {
    Trade {
        coin: coin.to_string(),
        side: "A".into(),
        px,
        sz: Decimal::from(sz),
        time: now_ms(),
        tid,
        users: None,
    }
}

/// Paper reports final order statuses and the desk hands them to the engines like the live
/// ones, behind the answer and the fills. A user cancel of a paper chase (which waits for final
/// statuses, as live) ends as soon as the canceled order's final status is in, with what it
/// filled; without it the chase would sit out the 2 s bound.
#[test]
fn paper_final_statuses_reach_their_chase() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let bid = core.chases[&id]
        .resting()
        .expect("the chase rests at the bid")
        .0;
    // 10 sold at its price: the 8 ahead of it go first, 2 fill it
    core.on_ws(WsEvent::Trades(vec![sold_at(&coin, 1, bid, 10)]));
    core.on_api(ApiRequest::ChaseCancel { id }).unwrap();
    pump(&mut core, &mut rx);
    let snap = core.chases[&id].snapshot();
    assert_eq!(
        snap.outcome,
        Some(hl_engines::maker_chase::ChaseOutcome::Canceled),
        "{} {:?}",
        snap.phase,
        snap.events.first()
    );
    assert_eq!(snap.filled_sz, "2");
    assert!(
        !snap
            .events
            .iter()
            .any(|e| e.text.contains("no final status")),
        "{:?}",
        snap.events
    );
}

/// Strict Zero-Overfill from the desk's request. The bid moves away from a whole-size order: the
/// fast mode would follow it with one batchModify, strict mode cancels, waits for the final
/// status (paper sends it right after the answer) and places the rest, sized on what filled.
#[test]
fn strict_paper_chase_reprices_by_cancel() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let started = core
        .on_api(ApiRequest::ChaseStart(ChaseParams {
            zero_overfill: true,
            ..chase_params(&coin)
        }))
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    pump(&mut core, &mut rx);
    assert!(core.chases[&id].config().zero_overfill && core.chases[&id].snapshot().zero_overfill);
    let first = core.chases[&id].resting_cloids()[0];
    let (bid, total) = (
        core.chases[&id].resting().unwrap().0,
        core.chases[&id].total_sz(),
    );
    core.on_ws(WsEvent::Trades(vec![sold_at(&coin, 1, bid, 10)]));
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.02, 3)));
    pump(&mut core, &mut rx);
    let chase = &core.chases[&id];
    assert_eq!(
        (chase.stats().requotes, chase.stats().cancel_reprices),
        (0, 1),
        "a cancel, no batchModify"
    );
    assert_ne!(chase.resting_cloids(), vec![first]);
    assert_eq!(
        chase.resting(),
        Some((Decimal::new(1001, 2), total - Decimal::from(2))),
        "{:?}",
        chase.snapshot().events.first()
    );
}

/// Paper applies a batch of trade prints one print at a time, and the engines see each print's
/// fills before the next is applied. Applied as a batch, the second print filled the old order
/// after a re-price had already been sized on the first fill alone: the replacement rested too
/// large by that fill and over-filled the task when the book crossed it.
#[test]
fn paper_prints_are_applied_one_at_a_time() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let total = core.chases[&id].total_sz();
    // the bid moves up: the order follows it to 10.01 (8 rest there ahead of it)...
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.02, 3)));
    pump(&mut core, &mut rx);
    assert_eq!(
        core.chases[&id].resting().map(|r| r.0),
        Some(Decimal::new(1001, 2))
    );
    // ...and up again: the next re-price waits out the 200 ms throttle
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.04, 3)));
    pump(&mut core, &mut rx);
    assert_eq!(
        core.chases[&id].resting().map(|r| r.0),
        Some(Decimal::new(1001, 2))
    );
    std::thread::sleep(Duration::from_millis(260));
    // two prints at 10.01 in one message: 1 of the first reaches the order, then 2 of the second
    core.on_ws(WsEvent::Trades(vec![
        sold_at(&coin, 1, Decimal::new(1001, 2), 9),
        sold_at(&coin, 2, Decimal::new(1001, 2), 2),
    ]));
    // a book that crosses the re-priced order arrives before its answer
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    pump(&mut core, &mut rx);
    assert!(
        core.paper.position(&coin) <= total,
        "over-filled: {} of {total}",
        core.paper.position(&coin)
    );
    assert_eq!(core.chases[&id].filled(), core.paper.position(&coin));
}

/// A fill as Hyperliquid lists it (`userFills`, `userFillsByTime`).
fn listed_fill(tid: u64, time: u64, coin: &str, is_buy: bool, closed_pnl: Decimal) -> UserFill {
    UserFill {
        coin: coin.to_string(),
        px: Decimal::from(10),
        sz: Decimal::ONE,
        side: if is_buy { "B" } else { "A" }.into(),
        time,
        oid: tid,
        tid,
        crossed: true,
        fee: Decimal::new(45, 4),
        fee_token: None,
        builder_fee: None,
        cloid: None,
        closed_pnl: Some(closed_pnl),
        start_position: None,
        dir: None,
        hash: None,
    }
}

/// `userFillsByTime` over `log` (oldest first) as Hyperliquid answers it: the fills from `start` on,
/// the start included, at most `FILLS_PAGE` of them.
fn fills_page(log: &[UserFill], start: u64) -> Vec<UserFill> {
    log.iter()
        .filter(|f| f.time >= start)
        .take(FILLS_PAGE)
        .cloned()
        .collect()
}

/// The fills one re-sync reads from where the core asks, page by page, like the request task.
fn resync_fills(core: &Core, log: &[UserFill]) -> Option<Vec<UserFill>> {
    let mut pages = FillPages::new(core.fills_request_start());
    while let Some(start) = pages.next_start() {
        pages.take(fills_page(log, start));
    }
    pages.finish()
}

fn temp_journal(tag: &str) -> (std::path::PathBuf, crate::journal::Journal) {
    let dir = std::env::temp_dir().join(format!(
        "kerf-regression-journal-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("kerf-journal-mainnet-live.jsonl");
    (
        path.clone(),
        crate::journal::Journal::open(path, crate::journal::JOURNAL_LIMIT),
    )
}

/// A long busy session whose fills reach the desk through re-syncs: more than one answer holds
/// (2,000), a stream that drops for a while and later loses a message without dropping, and a
/// memory of trade ids far smaller than one overlap. Every fill is applied once (one journal line
/// each, the exchange's realized PnL), each re-sync starts a minute before the newest fill the last
/// complete one held, an incomplete one moves nothing, and a pair's entry fill found on the second
/// page is hedged.
#[test]
fn resync_pages_through_a_long_session() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let pair = core
        .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let entry = core.pairs[&pair].resting_cloids()[0];
    core.exec_mode = ExecMode::Live;
    let (path, journal) = temp_journal("resync-pages");
    core.journal = Some(journal);
    core.seen_tids = BoundedSet::new(500);
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: Vec::new(),
    });

    // 6,000 fills over five minutes, three to a millisecond, so page edges split a millisecond
    let t0 = core.started_ms + 1_000;
    let mut log: Vec<UserFill> = (0..6_000u64)
        .map(|i| {
            listed_fill(
                9_000_000 + i * 7,
                t0 + i / 3 * 150,
                if i % 2 == 0 { &a } else { &b },
                i % 3 != 1,
                Decimal::new(i as i64 % 7 - 3, 2),
            )
        })
        .collect();
    // the pair's entry fills on leg A in the middle of the gap
    log[2_500] = UserFill {
        cloid: Some(entry.to_hex()),
        coin: a.clone(),
        side: "B".into(),
        sz: Decimal::from(5),
        px: Decimal::new(999, 2),
        closed_pnl: Some(Decimal::ZERO),
        ..log[2_500].clone()
    };
    let stream = |core: &mut Core, range: std::ops::Range<usize>| {
        core.on_ws(WsEvent::UserFills {
            is_snapshot: false,
            fills: log[range].to_vec(),
        })
    };
    let resync = |core: &mut Core, upto: usize| {
        let fills = resync_fills(core, &log[..upto]);
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "periodic check",
            requested_ms: now_ms(),
            expected: Vec::new(),
            orders: None,
            fills,
        });
    };

    stream(&mut core, 0..1_500);
    // The stream drops; 2,700 fills happen meanwhile and the reconnect snapshot holds the last 500.
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: log[3_700..4_200].to_vec(),
    });
    assert_eq!(core.stats.fills, 2_000);
    // A re-sync whose second page fails applies nothing and moves nothing.
    let watermark = core.fills_watermark_ms;
    let mut pages = FillPages::new(core.fills_request_start());
    pages.take(fills_page(&log[..4_200], pages.next_start().unwrap()));
    assert!(
        pages.next_start().is_some(),
        "a full page asks for the next one"
    );
    pages.fail();
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "reconnect",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: None,
        fills: pages.finish(),
    });
    assert_eq!(
        (core.stats.fills, core.fills_watermark_ms),
        (2_000, watermark)
    );
    // The next one reads three pages from the session start: 2,000 + 2,000 + what is left.
    let requested_ms = now_ms();
    resync(&mut core, 4_200);
    assert_eq!(core.stats.fills, 4_200);
    assert!(
        core.fills_watermark_ms >= requested_ms,
        "complete up to the request"
    );
    assert_eq!(
        core.fills_request_start(),
        log[4_199].time - FILLS_OVERLAP_MS,
        "the newest fill less the overlap"
    );
    // the pair's entry fill was on the second page: leg B is hedged at once
    let hedged = std::iter::from_fn(|| rx.try_recv().ok()).any(|m| matches!(m, CoreMsg::Exec(done) if done.owner == Owner::Pair(pair) && done.kind == "ioc" && done.coin == b));
    assert!(hedged, "no hedge for the entry fill the re-sync found");
    // 800 more stream in, then 600 are lost without a disconnect
    stream(&mut core, 4_200..5_000);
    resync(&mut core, 5_600);
    assert_eq!(core.stats.fills, 5_600);
    // the last 400 stream in twice; the re-syncs after them read only their overlap
    stream(&mut core, 5_600..6_000);
    stream(&mut core, 5_600..6_000);
    resync(&mut core, 6_000);
    resync(&mut core, 6_000);
    assert_eq!(core.stats.fills, 6_000);
    assert!(
        core.fill_window.tids.len() < 2_000,
        "the window keeps the overlap, not the session: {}",
        core.fill_window.tids.len()
    );

    let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
    assert_eq!(
        (data.file.records, data.fills.len()),
        (6_000, 6_000),
        "one journal line per fill"
    );
    let tids: HashSet<u64> = data.fills.iter().map(|e| e.fill.tid).collect();
    assert_eq!(tids.len(), 6_000);
    let realized: f64 = data
        .fills
        .iter()
        .filter_map(|e| e.fill.realized_pnl_usd)
        .sum();
    let closed: f64 = log.iter().filter_map(|f| f.closed_pnl).map(to_f64).sum();
    assert!(
        (realized - closed).abs() < 1e-6,
        "journal {realized} vs exchange {closed}"
    );
    let volume: f64 = log.iter().map(|f| to_f64(f.px * f.sz)).sum();
    assert!(
        (core.stats.volume_usd - volume).abs() < 1e-6,
        "{} vs {volume}",
        core.stats.volume_usd
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// A full page that cannot move on (all 2,000 fills in one millisecond) and a run past the page
/// budget leave the answer incomplete instead of looping or claiming it whole; an empty page is a
/// complete answer.
#[test]
fn fill_pages_never_loop_or_claim_too_much() {
    let one_ms: Vec<UserFill> = (0..FILLS_PAGE as u64)
        .map(|i| listed_fill(i, 5_000, "SOAK0", true, Decimal::ZERO))
        .collect();
    let mut pages = FillPages::new(5_000);
    pages.take(one_ms);
    assert_eq!(pages.next_start(), None);
    assert!(pages.finish().is_none());
    let mut pages = FillPages::new(0);
    let mut asked = 0;
    while let Some(start) = pages.next_start() {
        asked += 1;
        pages.take(
            (0..FILLS_PAGE as u64)
                .map(|i| listed_fill(start + i, start + 1 + i, "SOAK0", true, Decimal::ZERO))
                .collect(),
        );
    }
    assert_eq!(asked, FILLS_PAGES_MAX);
    assert!(pages.finish().is_none());
    let mut pages = FillPages::new(0);
    pages.take(Vec::new());
    assert_eq!(pages.finish(), Some(Vec::new()));
}

/// The window is cut by time, and bounded all the same: past its cap the oldest quarter goes and
/// its floor rises past it. A re-sync never starts below what the window covers, nor past the
/// cursor (fills after it are not confirmed yet).
#[test]
fn fill_window_stays_bounded_and_covers_each_request() {
    let mut window = FillWindow::default();
    for tid in 0..=FILL_WINDOW_MAX as u64 {
        window.insert(tid, 1_000 + tid / 2);
    }
    assert!(
        window.tids.len() <= FILL_WINDOW_MAX * 3 / 4 + 2,
        "{}",
        window.tids.len()
    );
    assert!(window.floor_ms > 1_000 && window.tids.values().all(|t| *t >= window.floor_ms));
    assert!(window.contains(FILL_WINDOW_MAX as u64) && !window.contains(0));
    window.insert(1, 1_000);
    assert!(
        !window.contains(1),
        "older than the floor: not what a request can return"
    );

    let (mut core, _rx, _ui) = offline_core(2);
    let start = core.started_ms;
    assert_eq!(
        core.fills_request_start(),
        start - FILLS_OVERLAP_MS,
        "the session start before any answer"
    );
    core.advance_fills_cursor(start + 100_000);
    assert_eq!(
        core.fills_request_start(),
        start + 100_000 - FILLS_OVERLAP_MS
    );
    assert_eq!(
        core.fill_window.floor_ms,
        start + 100_000 - FILLS_OVERLAP_MS
    );
    core.fill_window.raise_floor(start + 70_000);
    assert_eq!(
        core.fills_request_start(),
        start + 70_000,
        "not below what the window covers"
    );
    core.fill_window.raise_floor(start + 150_000);
    assert_eq!(
        core.fills_request_start(),
        start + 100_000,
        "never past the cursor"
    );
}

/// A pair open on markets 0 / 2 (20 of A long, 8.13 of B short) on the paper exchange; the core is
/// then switched to live, where the test answers for Hyperliquid.
fn live_open_pair() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, u32, String, String) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let id = core
        .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.clone(),
        side: "A".into(),
        px: Decimal::new(990, 2),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    assert_eq!(
        (core.paper.position(&a), core.paper.position(&b)),
        (Decimal::from(20), Decimal::from_str("-8.13").unwrap())
    );
    core.exec_mode = ExecMode::Live;
    (core, rx, id, a, b)
}

/// The IOCs the core sent since the last call, unanswered; everything else it sent itself is
/// delivered.
pub(super) fn iocs_out(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
) -> Vec<ExecDone> {
    let mut iocs = Vec::new();
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(done) if done.kind == "ioc" => iocs.push(done),
            other => core.handle(other),
        }
    }
    iocs
}

/// Hyperliquid's answer to an IOC: `sz` filled at `px`.
pub(super) fn ioc_filled(core: &mut Core, mut done: ExecDone, sz: &str, px: &str) {
    done.result = ExecResult::Filled {
        oid: 1,
        total_sz: Decimal::from_str(sz).unwrap(),
        avg_px: Decimal::from_str(px).unwrap(),
    };
    core.handle(CoreMsg::Exec(done));
}

/// FLATTEN ALL with a pair open and 5 more of its leg A bought by hand. The pair's first close of A
/// fills 12 of 20 and its retry is still out at the first sweep: the sweep closes the 5 that are
/// not the pair's at once and leaves the pair's own leg to it (a second closer would close it
/// twice). Once the pair is done, its markets get their sweeps: nothing closed twice, nothing left.
#[test]
fn flatten_all_sweeps_finished_pair_market() {
    let (mut core, mut rx, id, a, b) = live_open_pair();
    core.live_positions = vec![position_view(&a, "25"), position_view(&b, "-8.13")];
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(true),
    })
    .unwrap();
    let t0 = core.flatten.as_ref().unwrap().started_ms;
    let (close_a, close_b): (Vec<ExecDone>, Vec<ExecDone>) = iocs_out(&mut core, &mut rx)
        .into_iter()
        .partition(|d| d.coin == a);
    assert_eq!(
        (close_a.len(), close_b.len()),
        (1, 1),
        "the pair closes both legs"
    );
    assert!(
        close_a[0].detail.starts_with("SELL 20 "),
        "{}",
        close_a[0].detail
    );
    ioc_filled(&mut core, close_a.into_iter().next().unwrap(), "12", "9.98");
    ioc_filled(
        &mut core,
        close_b.into_iter().next().unwrap(),
        "8.13",
        "24.61",
    );
    // the pair sends the rest of A at once; that answer is still out at both sweeps
    let mut retry = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(retry.as_slice(), [done] if done.owner == Owner::Pair(id) && done.detail.starts_with("SELL 8 ")),
        "{:?}",
        retry.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
    core.live_positions = vec![position_view(&a, "13")];
    // the first sweep: the pair still holds 8 of the 13, the 5 bought by hand go now
    core.flatten_tick(t0 + 1_200);
    let sweep = iocs_out(&mut core, &mut rx);
    let swept: Vec<(&str, &str)> = sweep
        .iter()
        .map(|d| (d.coin.as_str(), d.detail.as_str()))
        .collect();
    assert!(
        matches!(swept.as_slice(), [(coin, detail)] if *coin == a && detail.starts_with("SELL 5 ") && detail.ends_with("reduce-only")),
        "{swept:?}"
    );
    ioc_filled(&mut core, sweep.into_iter().next().unwrap(), "5", "9.97");
    core.live_positions = vec![position_view(&a, "8")];
    core.flatten_tick(t0 + 5_000);
    assert!(
        iocs_out(&mut core, &mut rx).is_empty(),
        "nothing but the pair's own leg is left there"
    );
    ioc_filled(&mut core, retry.remove(0), "8", "9.97");
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
    core.live_positions = Vec::new();
    // the next looks find the pair done and nothing left to sweep
    core.flatten_tick(t0 + 6_000);
    core.flatten_tick(t0 + 6_000);
    core.flatten_tick(t0 + 9_800);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    assert!(core.flatten.is_none(), "the sweeps are over");
    assert!(
        critical(&core, "could not close").is_empty() && critical(&core, "failed").is_empty(),
        "{:?}",
        core.alerts
    );
}

/// A pair whose close never finishes (its last IOC is never answered): its markets are never swept
/// under it, and 30 s after FLATTEN ALL what it still holds is raised.
#[test]
fn flatten_all_raises_a_pair_still_closing() {
    let (mut core, mut rx, id, a, b) = live_open_pair();
    core.live_positions = vec![position_view(&a, "20"), position_view(&b, "-8.13")];
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .unwrap();
    let t0 = core.flatten.as_ref().unwrap().started_ms;
    for done in iocs_out(&mut core, &mut rx)
        .into_iter()
        .filter(|d| d.coin == b)
    {
        ioc_filled(&mut core, done, "8.13", "24.61");
    }
    core.live_positions = vec![position_view(&a, "20")];
    let mut at = t0 + 1_200;
    while at <= t0 + FLATTEN_FOLLOW_MS + 1_000 {
        core.flatten_tick(at);
        assert!(
            iocs_out(&mut core, &mut rx).is_empty(),
            "swept a market the pair is still closing, {} ms in",
            at - t0
        );
        at += 100;
    }
    let raised = critical(&core, "still closing after 30 s");
    assert_eq!(raised.len(), 1, "{:?}", core.alerts);
    assert!(
        raised[0].contains(&format!("pair#{id}")) && raised[0].contains(&a),
        "{}",
        raised[0]
    );
    assert!(core.flatten.is_none());
}

/// Hyperliquid pushed back, so the rate guard holds two 1-click orders (one per market) and an exit.
/// A kill switch drops the held orders it covers - they would rest on the book after it - and the
/// exit still goes out: CANCEL ALL and FLATTEN ALL on every market, CANCEL MARKET and a guard trip
/// on theirs only.
#[test]
fn kill_switches_drop_held_entries() {
    for kill in ["cancel all", "flatten all", "cancel market", "guard trip"] {
        let (mut core, mut rx, _ui) = offline_core(8);
        let (coin, other) = (
            core.universe.markets[0].coin.clone(),
            core.universe.markets[2].coin.clone(),
        );
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        core.on_ws(WsEvent::Book(synthetic_book(&other, 24.6, 3)));
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false)
            .unwrap();
        pump(&mut core, &mut rx);
        // pushed back long enough that the next essential actions are held for seconds
        for _ in 0..4 {
            core.limiter.on_rate_limited(now_ms());
        }
        core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
        core.on_api(ApiRequest::OneClickOrder {
            coin: coin.clone(),
            is_buy: true,
            px: 9.9,
            usd: 50.0,
            reduce_only: false,
        })
        .unwrap();
        core.on_api(ApiRequest::OneClickOrder {
            coin: other.clone(),
            is_buy: true,
            px: 24.5,
            usd: 50.0,
            reduce_only: false,
        })
        .unwrap();
        core.send_ioc(Owner::Manual, &coin, false, Decimal::from(5), true)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(core.deferred.len(), 3, "all held by the rate guard");
        let answer = match kill {
            "cancel all" => core.on_api(ApiRequest::CancelAll),
            "flatten all" => core.on_api(ApiRequest::FlattenAll {
                sell_spot: Some(true),
            }),
            "cancel market" => core.on_api(ApiRequest::CancelMarket { coin: coin.clone() }),
            _ => {
                core.run_guard(vec![GuardCmd::CancelOrders { coin: coin.clone() }]);
                Ok(Value::Null)
            }
        };
        assert!(answer.is_ok(), "{kill}: {answer:?}");
        pump(&mut core, &mut rx);
        let everywhere = kill.ends_with(" all");
        assert_eq!(
            core.deferred.len(),
            if everywhere { 1 } else { 2 },
            "{kill}: what stays held"
        );
        assert!(
            core.exec_log
                .iter()
                .any(|e| e.result.starts_with("dropped: ")
                    && e.coin == coin
                    && e.detail.starts_with("BUY ")),
            "{kill}"
        );
        // the push-back is over: what is still held goes out
        core.limiter = ActionLimiter::new();
        core.send_deferred(now_ms() + 60_000);
        pump(&mut core, &mut rx);
        assert!(
            core.deferred.is_empty() && core.paper.position(&coin).is_zero(),
            "{kill}: the held exit closed the position"
        );
        assert_eq!(
            (orders_on(&core, &coin), orders_on(&core, &other)),
            (0, usize::from(!everywhere)),
            "{kill}: orders resting after it"
        );
    }
}

/// The socket drops again before the reconnect's re-sync is answered: that answer covers nothing of
/// the new gap, which stays open (the next reconnect re-syncs again) until a complete answer asked
/// for after the socket is back arrives. One that failed is asked again within seconds.
#[test]
fn resync_in_new_gap_stays_open() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let answer = |requested_ms: u64, complete: bool| ResyncSnapshot {
        dexs: None,
        reason: "reconnect",
        requested_ms,
        expected: Vec::new(),
        orders: complete.then(Vec::new),
        fills: Some(Vec::new()),
    };
    core.on_ws(WsEvent::Disconnected("drill".into()));
    core.on_ws(WsEvent::Connected);
    let asked = now_ms();
    core.on_ws(WsEvent::Disconnected("drill".into()));
    core.on_resync(answer(asked, true));
    assert!(
        core.gap_started_ms.is_some(),
        "answered while down: the new gap is not covered"
    );
    std::thread::sleep(Duration::from_millis(2));
    core.on_ws(WsEvent::Connected);
    core.on_resync(answer(asked, true));
    assert!(
        core.gap_started_ms.is_some(),
        "asked for before the socket came back"
    );
    core.on_resync(answer(now_ms(), false));
    assert!(
        core.gap_started_ms.is_some(),
        "an answer that failed covers nothing"
    );
    let before = now_ms();
    core.last_resync_check_ms = before - RESYNC_RETRY_MS;
    core.last_resync_ms = 0;
    core.on_tick();
    assert!(
        core.last_resync_check_ms >= before,
        "asked again, not at the next minute's check"
    );
    core.on_resync(answer(now_ms(), true));
    assert!(core.gap_started_ms.is_none());
}

/// Live, back after a gap: a fresh book does not resume the engines of a market, nor take new
/// orders, before the fills of the gap are known - from the user stream's snapshot or from a
/// complete re-sync asked for after the reconnect.
#[test]
fn engines_wait_for_the_fills_of_an_outage() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.selected.clone();
    let mid = core.universe.get(&coin).unwrap().ctx.unwrap().mark_px;
    core.exec_mode = ExecMode::Live;
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: Vec::new(),
    });
    core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 3)));
    assert_eq!(core.staleness(&coin, now_ms()), None);
    core.on_ws(WsEvent::Disconnected("drill".into()));
    core.on_ws(WsEvent::Connected);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 4)));
    let why = core.staleness(&coin, now_ms());
    assert!(
        why.as_deref()
            .is_some_and(|w| w.contains("fills of the outage")),
        "{why:?}"
    );
    assert!(core.stale.contains(&coin), "its engines stay paused");
    assert!(
        core.require_fresh(&coin, now_ms()).is_err(),
        "new orders wait"
    );
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: Vec::new(),
    });
    assert_eq!(core.staleness(&coin, now_ms()), None);
    assert!(!core.stale.contains(&coin), "live again with the snapshot");
    core.on_ws(WsEvent::Disconnected("drill".into()));
    core.on_ws(WsEvent::Connected);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 5)));
    assert!(core.stale.contains(&coin));
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "reconnect",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(Vec::new()),
        fills: Some(Vec::new()),
    });
    assert!(!core.stale.contains(&coin), "live again with the re-sync");
}

/// A 40 s outage of the trading socket, then the reconnect and its re-sync, checked against what
/// the exchange says: the open orders (one filled, one canceled, one placed meanwhile), this
/// session's exchange stop and an earlier session's (kept as they are: neither canceled nor placed
/// again), the positions and the spot wallet (a snapshot whose requests failed during the outage
/// changes neither), the tape (the subscription's replay adds only the prints of the gap) and the
/// journal (fills of the gap brought by both the user stream and the re-sync: once each).
#[test]
fn outage_resync_restores_the_account() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let (path, journal) = temp_journal("outage");
    core.journal = Some(journal);
    let (x, y, z) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
        core.universe.markets[4].coin.clone(),
    );
    let shown = core.selected.clone();
    for coin in [&x, &y, &z, &shown] {
        let mid = core.universe.get(coin).unwrap().ctx.unwrap().mark_px;
        core.on_ws(WsEvent::Book(synthetic_book(coin, mid, 3)));
    }
    let history = listed_fill(11, core.started_ms - 60_000, &x, true, Decimal::ZERO);
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: vec![history.clone()],
    });
    let wallet = |usdc: &str, token: &str| {
        let spot = json!({ "balances": [
            { "coin": "USDC", "token": 0, "total": usdc, "hold": "0.0", "entryNtl": "0.0" },
            { "coin": "SOAK0", "token": 9, "total": token, "hold": "0.0", "entryNtl": "0.0" }
        ] });
        hl_core::account::aggregate(AccountMode::Unified, &[], Some(&spot))
    };
    let read =
        |requested_ms: u64, positions: Vec<PositionView>, usdc: &str, token: &str| AccountUpdate {
            balance: Some(wallet(usdc, token)),
            ..account_update(requested_ms, positions, &["", "xyz"], true)
        };
    let held = |core: &Core| {
        let spot = core.spot_wallet();
        (
            core.position_of(&x),
            core.position_of(&z),
            spot["usdc"]["total"].as_f64(),
            spot["holdings"][0]["total"].as_f64(),
        )
    };
    core.handle(CoreMsg::Account(read(
        now_ms(),
        vec![position_view(&x, "5"), position_view(&z, "2")],
        "1000.0",
        "3.0",
    )));
    assert_eq!(
        held(&core),
        (Decimal::from(5), Decimal::from(2), Some(1_000.0), Some(3.0))
    );
    // this session's stop on x, an earlier session's stop on y, another app's order on y and a
    // 1-click order on z
    let id = core
        .on_api(ApiRequest::PositionStop {
            coin: x.clone(),
            cfg: BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        })
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    arm(&mut core, &mut rx, id, 4_343);
    let placed = stop_placements(&core, id);
    let earlier = earlier_session_stop(&core, &y, id, 31);
    let foreign = |oid: u64, coin: &str| OrderView {
        trigger_px: None,
        tpsl: None,
        reduce_only: false,
        ..external_trigger(coin, oid, false)
    };
    let one_click = OrderView {
        cloid: Some(make_cloid(0, ONE_CLICK_LEG, 7)),
        owner: "manual".into(),
        is_buy: false,
        ..foreign(56, &z)
    };
    for order in [earlier.clone(), foreign(55, &y), one_click.clone()] {
        core.live_orders.insert(order.oid, order);
    }
    let fill = |tid: u64, coin: &str| listed_fill(tid, now_ms(), coin, true, Decimal::new(25, 2));
    let (f1, f2) = (fill(101, &y), fill(102, &y));
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![f1.clone(), f2.clone()],
    });
    let t = now_ms();
    let print = |tid: u64, at: u64, buy: bool| Trade {
        coin: shown.clone(),
        side: if buy { "B" } else { "A" }.into(),
        px: Decimal::new(173, 1),
        sz: Decimal::from(tid % 5 + 1),
        time: at,
        tid,
        users: None,
    };
    let before: Vec<Trade> = (0..8u64)
        .map(|k| print(1_001 + k, t - 50_000 + k * 1_000, k % 2 == 0))
        .collect();
    core.on_ws(WsEvent::Trades(before.clone()));

    // 40 s without the socket: the 1-click order fills (closing z), another fill on y, another app
    // cancels its order and places a new one, the wallet buys tokens
    core.on_ws(WsEvent::Disconnected("drill".into()));
    core.gap_started_ms = Some(t - 40_000);
    assert!(core.staleness(&shown, now_ms()).is_some());
    let g1 = UserFill {
        cloid: one_click.cloid.map(|c| c.to_hex()),
        side: "A".into(),
        sz: Decimal::from(2),
        ..fill(103, &z)
    };
    let g2 = fill(104, &y);
    // an account read whose requests all failed: unknown is not flat, nor an empty wallet
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 1,
        Vec::new(),
        &[],
        false,
    )));
    assert_eq!(
        held(&core),
        (Decimal::from(5), Decimal::from(2), Some(1_000.0), Some(3.0))
    );

    core.on_ws(WsEvent::Connected);
    // the trade subscription starts again with the market's recent prints, the last of the old
    // ones among them
    let gap: Vec<Trade> = (0..3u64)
        .map(|k| print(2_001 + k, t - 5_000 + k * 1_000, k == 1))
        .collect();
    core.on_ws(WsEvent::Trades(
        before[5..].iter().chain(&gap).cloned().collect(),
    ));
    // the user stream's snapshot has the 1-click fill; the re-sync has both fills of the gap
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: vec![history.clone(), f1.clone(), f2.clone(), g1.clone()],
    });
    let log = vec![history, f1, f2, g1, g2];
    let listed = vec![core.live_orders[&4_343].clone(), earlier, foreign(57, &y)];
    let expected = core.engines_resting();
    let fills = resync_fills(&core, &log);
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "reconnect",
        requested_ms: now_ms(),
        expected,
        orders: Some(listed),
        fills,
    });
    pump(&mut core, &mut rx);
    core.handle(CoreMsg::Account(read(
        now_ms() + 2,
        vec![position_view(&x, "5")],
        "980.0",
        "5.0",
    )));
    pump(&mut core, &mut rx);

    // the two that ended in the gap are asked about by their ids
    let mut asked = core.orders_asked_about().1;
    asked.sort_unstable();
    assert_eq!(asked, [55, 56]);
    let canceled = json!({ "status": "order", "order": { "status": "canceled", "order": { "origSz": "1", "sz": "1" } } });
    core.exchange_says_of_the_missing(0, canceled);
    let mut open: Vec<u64> = core.live_orders.keys().copied().collect();
    open.sort_unstable();
    assert_eq!(open, [31, 57, 4_343], "the book as the exchange sees it");
    assert_eq!(core.live_orders[&31].owner, format!("earlier#{id}"));
    let canceled: Vec<&String> = core
        .exec_log
        .iter()
        .filter(|e| e.owner == "resync")
        .map(|e| &e.detail)
        .collect();
    assert!(canceled.is_empty(), "the re-sync canceled {canceled:?}");
    assert_eq!(core.brackets[&id].snapshot().status, "armed");
    assert_eq!(
        stop_placements(&core, id),
        placed,
        "the stop was placed again"
    );
    assert_eq!(
        held(&core),
        (Decimal::from(5), Decimal::ZERO, Some(980.0), Some(5.0))
    );
    assert!(core.gap_started_ms.is_none(), "the gap is covered");

    let tape = core.tape.init_message(now_ms());
    let times: Vec<u64> = tape["prints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p[0].as_u64().unwrap())
        .collect();
    let unique: Vec<u64> = before.iter().chain(&gap).map(|p| p.time).collect();
    assert_eq!(times, unique, "the replay added only the prints of the gap");
    let flow = before
        .iter()
        .chain(&gap)
        .fold((0.0, 0.0), |(buy, sell), p| {
            let usd = to_f64(p.px * p.sz);
            if p.side == "B" {
                (buy + usd, sell)
            } else {
                (buy, sell + usd)
            }
        });
    let cvd = core.tape.cvd(now_ms());
    assert!(
        (cvd.m5.buy - flow.0).abs() < 1e-9 && (cvd.m5.sell - flow.1).abs() < 1e-9,
        "{cvd:?} vs {flow:?}"
    );

    assert_eq!(core.stats.fills, 4);
    let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
    let tids: Vec<u64> = data.fills.iter().map(|e| e.fill.tid).collect();
    assert_eq!(
        (data.file.records, tids),
        (4, vec![101, 102, 103, 104]),
        "each fill of the session once"
    );
    assert_eq!(data.fills[2].fill.owner, "manual");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// A live long of 20 on the first market, known from an account snapshot, and FLATTEN ALL pressed:
/// the core, its channel, the market and when the press was.
fn live_long_flattened() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String, u64) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    core.handle(CoreMsg::Account(account_update(
        now_ms(),
        vec![position_view(&coin, "20")],
        &[""],
        true,
    )));
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(true),
    })
    .unwrap();
    let t0 = core.flatten.as_ref().unwrap().started_ms;
    assert!(
        iocs_out(&mut core, &mut rx).is_empty(),
        "the closes come with the sweeps"
    );
    (core, rx, coin, t0)
}

/// FLATTEN ALL, live: the first sweep's IOC closed the whole position, and at the second sweep the
/// account still shows it (that snapshot was asked for before the fill; on mainnet it trailed the
/// fill by 2.7 s). The second sweep sends nothing for it and looks again once a snapshot asked for
/// after the close is in. It used to send the close again, and Hyperliquid refused it: "Reduce
/// only order would increase position", a failed row in the log of a FLATTEN ALL that had worked.
#[test]
fn second_sweep_skips_closed_position() {
    let (mut core, mut rx, coin, t0) = live_long_flattened();
    core.flatten_tick(t0 + 1_200);
    let mut first = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(first.as_slice(), [done] if done.coin == coin && done.detail.starts_with("SELL 20 ") && done.detail.ends_with("reduce-only")),
        "{:?}",
        first.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
    ioc_filled(&mut core, first.remove(0), "20", "9.99");
    assert_eq!(
        core.position_of(&coin),
        Decimal::from(20),
        "the account as last read: from before the fill"
    );
    core.flatten_tick(t0 + 5_000);
    assert!(
        iocs_out(&mut core, &mut rx).is_empty(),
        "closed again a position its own first sweep had closed"
    );
    assert!(core.flatten.is_some(), "it looks again");
    // an answer overtaken on its way (asked for before the close) proves nothing
    core.handle(CoreMsg::Account(account_update(
        t0 + 1_000,
        vec![position_view(&coin, "20")],
        &[""],
        true,
    )));
    core.flatten_tick(t0 + 6_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    // the snapshot asked for after the close: flat
    core.handle(CoreMsg::Account(account_update(
        t0 + 6_200,
        Vec::new(),
        &[""],
        true,
    )));
    core.flatten_tick(t0 + 7_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    assert!(core.flatten.is_none(), "the sweeps are over");
    assert!(
        critical(&core, "could not close").is_empty(),
        "{:?}",
        core.alerts
    );
}

/// FLATTEN ALL, live, at a slow link (the exchange answers an order in a second, a read in a
/// third of that): the close of the first round is still on its way when a snapshot asked for
/// AFTER it was sent comes back - from before the exchange took the order, so it still shows the
/// whole position. The look a second later sends nothing: the close has not been answered yet.
/// It used to send the close again (mainnet, v1.2.0 live run: "Reduce only order would increase
/// position", a refused row in the log of a FLATTEN ALL that had worked). The answer then says
/// filled, the next snapshot shows nothing, and the run ends with one closing round.
#[test]
fn a_close_not_answered_yet_is_not_sent_again_on_a_snapshot_that_overtook_it() {
    let (mut core, mut rx, coin, t0) = live_long_flattened();
    core.flatten_tick(t0 + 1_200);
    let mut first = iocs_out(&mut core, &mut rx);
    assert_eq!(first.len(), 1, "the first closing round");
    // asked for after the close was sent, answered before the exchange took the order
    core.handle(CoreMsg::Account(account_update(
        t0 + 1_300,
        vec![position_view(&coin, "20")],
        &[""],
        true,
    )));
    for at in [t0 + 2_200, t0 + 3_200] {
        core.flatten_tick(at);
        assert!(
            iocs_out(&mut core, &mut rx).is_empty(),
            "closed again a position whose close was not answered yet, {} ms in",
            at - t0
        );
        assert!(core.flatten.is_some(), "it looks again");
    }
    assert_eq!(core.flatten.as_ref().unwrap().step, 1);
    // the exchange answers: filled; the snapshot asked for after that shows nothing
    ioc_filled(&mut core, first.remove(0), "20", "9.99");
    assert!(core.flatten.as_ref().unwrap().unanswered.is_empty());
    core.handle(CoreMsg::Account(account_update(
        t0 + 3_400,
        Vec::new(),
        &[""],
        true,
    )));
    core.flatten_tick(t0 + 4_200);
    core.flatten_tick(t0 + 5_000);
    assert!(
        iocs_out(&mut core, &mut rx).is_empty(),
        "one round closed it"
    );
    assert!(core.flatten.is_none(), "the sweeps are over");
    assert!(
        critical(&core, "could not close").is_empty()
            && critical(&core, "RESIDUAL").is_empty()
            && critical(&core, "failed").is_empty(),
        "{:?}",
        core.alerts
    );
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.detail.contains("no position is left (1 closing round(s)")),
        "the log says one round closed it"
    );
}

/// ...but an answer that never comes does not hold the close up: FLATTEN_ANSWER_WAIT_MS after it
/// was sent the sweep goes on what the account shows, as it always did (reduce-only: a position
/// that is in fact closed costs one refused request, one still open is not left open).
#[test]
fn a_close_never_answered_is_sent_again_after_the_wait() {
    let (mut core, mut rx, coin, t0) = live_long_flattened();
    core.flatten_tick(t0 + 1_200);
    assert_eq!(iocs_out(&mut core, &mut rx).len(), 1);
    core.handle(CoreMsg::Account(account_update(
        t0 + 1_300,
        vec![position_view(&coin, "20")],
        &[""],
        true,
    )));
    let mut at = t0 + 2_200;
    while at < t0 + 1_200 + FLATTEN_ANSWER_WAIT_MS {
        core.flatten_tick(at);
        assert!(iocs_out(&mut core, &mut rx).is_empty(), "{} ms in", at - t0);
        at += FLATTEN_RECHECK_MS;
    }
    core.flatten_tick(t0 + 1_200 + FLATTEN_ANSWER_WAIT_MS);
    let again = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(again.as_slice(), [done] if done.coin == coin && done.detail.starts_with("SELL 20 ") && done.detail.ends_with("reduce-only")),
        "{:?}",
        again.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
}

/// The first IOC filled 12 of the 20: the 8 a snapshot shows after it are closed by the next sweep,
/// sized on that snapshot and not on the 20 from before the fill.
#[test]
fn second_sweep_closes_the_rest() {
    let (mut core, mut rx, coin, t0) = live_long_flattened();
    core.flatten_tick(t0 + 1_200);
    let mut first = iocs_out(&mut core, &mut rx);
    ioc_filled(&mut core, first.remove(0), "12", "9.99");
    core.handle(CoreMsg::Account(account_update(
        t0 + 2_000,
        vec![position_view(&coin, "8")],
        &[""],
        true,
    )));
    core.flatten_tick(t0 + 5_000);
    let rest = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(rest.as_slice(), [done] if done.coin == coin && done.detail.starts_with("SELL 8 ")),
        "{:?}",
        rest.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
}

/// No snapshot comes at all (the account requests keep failing): the sweep does not wait for ever.
/// After FLATTEN_STALE_MS it closes what the desk last saw - a reduce-only order, so a position
/// that is in fact closed costs one refused request, and one still open is not left open.
#[test]
fn sweep_without_snapshot_uses_last_position() {
    let (mut core, mut rx, coin, t0) = live_long_flattened();
    core.flatten_tick(t0 + 1_200);
    let mut first = iocs_out(&mut core, &mut rx);
    ioc_filled(&mut core, first.remove(0), "12", "9.99");
    let mut at = t0 + 5_000;
    while at < t0 + FLATTEN_STALE_MS {
        core.flatten_tick(at);
        assert!(
            iocs_out(&mut core, &mut rx).is_empty(),
            "closed on a position from before its own close, {} ms in",
            at - t0
        );
        assert!(core.flatten.is_some());
        at += FLATTEN_RECHECK_MS;
    }
    core.flatten_tick(t0 + FLATTEN_STALE_MS);
    let last = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(last.as_slice(), [done] if done.coin == coin && done.detail.starts_with("SELL 20 ") && done.detail.ends_with("reduce-only")),
        "{:?}",
        last.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
    // that was the last closing round: one more look is the verdict. The account still cannot be
    // read, so what is left is reported as last seen - never left open without a word
    assert!(core.flatten.is_some(), "the verdict is still to come");
    core.flatten_tick(t0 + FLATTEN_STALE_MS + FLATTEN_RECHECK_MS);
    assert!(iocs_out(&mut core, &mut rx).is_empty(), "no third round");
    assert!(core.flatten.is_none(), "nothing left to wait for");
    assert!(
        matches!(core.flat.residual.as_slice(), [left] if left.coin == coin && !left.confirmed),
        "{:?}",
        core.flat.residual
    );
    assert_eq!(critical(&core, "UNVERIFIED").len(), 1);
    assert!(
        critical(&core, "RESIDUAL POSITION REMAINS").is_empty(),
        "nothing was read after the close: the desk does not say that it remains"
    );
}

/// The position closed and Hyperliquid removed the stop's two triggers itself, saying so on the
/// order stream. The account snapshot that shows the position gone cancels nothing: both orders
/// are off the book, and a cancel of them is refused.
#[test]
fn flat_snapshot_skips_removed_stop_legs() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let id = protected_long(&mut core, &mut rx, &coin);
    core.exec_mode = ExecMode::Live;
    core.live_positions = vec![position_view(&coin, "20")];
    let legs = core.brackets[&id].resting_cloids();
    assert!(!legs.is_empty());
    let before = core.exec_log.len();
    let updates = legs
        .iter()
        .enumerate()
        .map(|(i, cloid)| hl_core::ws::OrderUpdate {
            order: hl_core::ws::BasicOrder {
                coin: coin.clone(),
                side: "A".into(),
                limit_px: Decimal::new(88, 1),
                sz: Decimal::from(20),
                oid: 700 + i as u64,
                timestamp: now_ms(),
                orig_sz: Decimal::from(20),
                cloid: Some(cloid.to_hex()),
                reduce_only: true,
            },
            status: "reduceOnlyCanceled".into(),
            status_timestamp: now_ms(),
        })
        .collect();
    core.on_ws(WsEvent::OrderUpdates(updates));
    pump(&mut core, &mut rx);
    assert!(core.brackets[&id].resting_cloids().is_empty());
    core.handle(CoreMsg::Account(account_update(
        now_ms() + 5,
        Vec::new(),
        &[""],
        true,
    )));
    pump(&mut core, &mut rx);
    let sent: Vec<String> = stop_actions(&core, before)
        .into_iter()
        .filter(|a| a.contains("cancel"))
        .collect();
    assert!(sent.is_empty(), "{sent:?}");
    assert!(core.brackets.get(&id).is_none_or(|b| !b.is_active()));
}

/// Positions net on Hyperliquid. A pair whose leg would open against a position the account
/// already holds on that perp is refused at start: the leg would only reduce that position, and
/// the pair's reduce-only close would be refused when it unwinds ("would increase position", then
/// retries until the pair fails - a carry on HYPE over a HYPE long, for one).
/// The same pair the other way round adds to the position and starts; dust stops nothing.
#[test]
fn pair_leg_against_a_held_position_is_refused() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    // a long of 20 on leg B, held outside any pair
    core.send_ioc(Owner::Manual, &b, true, Decimal::from(20), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.position_of(&b), Decimal::from(20));
    // long A / short B: the short would net against that long
    let refused = core
        .on_api(ApiRequest::PairStart(pair_params(&a, &b)))
        .unwrap_err();
    assert!(
        refused.contains("already holds a long of 20")
            && refused.contains("close that position first"),
        "{refused}"
    );
    assert!(core.pairs.is_empty(), "nothing was started");
    // short A / long B: leg B adds to the long, nothing nets
    let other_way = PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        long_spread: false,
        ..pair_params(&a, &b)
    };
    assert!(core.on_api(ApiRequest::PairStart(other_way)).is_ok());
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs.len(), 1);

    // dust on the other side of a leg (under $10) stops nothing
    let (mut core, mut rx, _ui) = offline_core(8);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    core.exec_mode = ExecMode::Live;
    core.live_positions = vec![position_view(&b, "0.3")];
    assert!(
        core.pair_leg_nets(&b, false, 24.6).is_ok(),
        "0.3 x 24.6 is under $10"
    );
    core.live_positions = vec![position_view(&b, "-5")];
    assert!(
        core.pair_leg_nets(&b, false, 24.6).is_ok(),
        "a short leg over a held short adds to it"
    );
    let refused = core.pair_leg_nets(&b, true, 24.6).unwrap_err();
    assert!(refused.contains("already holds a short of 5"), "{refused}");
    let _ = &mut rx;
}

/// What the order stream says of one order: `left` of `orig` still unfilled, and the status.
fn order_update(
    coin: &str,
    cloid: Cloid,
    oid: u64,
    orig: &str,
    left: &str,
    status: &str,
) -> WsEvent {
    let order = hl_core::ws::BasicOrder {
        coin: coin.to_string(),
        side: "A".into(),
        limit_px: Decimal::from(9),
        sz: Decimal::from_str(left).unwrap(),
        oid,
        timestamp: now_ms(),
        orig_sz: Decimal::from_str(orig).unwrap(),
        cloid: Some(cloid.to_hex()),
        reduce_only: true,
    };
    WsEvent::OrderUpdates(vec![hl_core::ws::OrderUpdate {
        order,
        status: status.to_string(),
        status_timestamp: now_ms(),
    }])
}

/// A live long of 3 with its exchange stop armed: the core, its channel, the market and the
/// stop's client id.
fn live_long_with_stop() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String, Cloid) {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    core.brackets.insert(
        41,
        Bracket::new(
            41,
            spec,
            true,
            BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        ),
    );
    core.next_engine_id = 42;
    let fill = Fill {
        coin: coin.clone(),
        oid: 1,
        cloid: Some(make_cloid(41, 0, 1)),
        tid: 9_001,
        px: Decimal::from(10),
        sz: Decimal::from(3),
        is_buy: true,
        fee: Some(0.0),
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now_ms(),
    };
    core.route_fill(fill);
    assert_eq!(
        exchange(&mut core, &mut rx),
        (1, 0),
        "the fill arms the stop"
    );
    let cloid = core.brackets[&41].claimed_cloids()[0];
    (core, rx, coin, cloid)
}

/// The market gaps through an exchange stop: it fires, its market order finds nothing within its
/// limit, and Hyperliquid ends it unfilled. The position is open without a stop: said at once, as
/// a critical alert (once, however often the stream repeats it), not left to the re-sync a minute
/// later. The stop is not placed again on the spot - it would fire again on arrival.
#[test]
fn stop_ended_unfilled_is_raised_at_once() {
    let (mut core, mut rx, coin, cloid) = live_long_with_stop();
    core.on_ws(order_update(&coin, cloid, 90_500, "3", "3", "triggered"));
    assert!(
        core.brackets[&41].sl_armed() && critical(&core, "ended without closing").is_empty(),
        "a fired stop is still working"
    );
    core.on_ws(order_update(&coin, cloid, 90_500, "3", "3", "canceled"));
    core.on_ws(order_update(&coin, cloid, 90_500, "3", "3", "canceled"));
    let raised = critical(&core, "ended without closing the position");
    assert_eq!(raised.len(), 1, "{:?}", core.alerts);
    assert!(
        raised[0].contains("stop-loss")
            && raised[0].contains("canceled")
            && raised[0].contains("close the position by hand"),
        "{}",
        raised[0]
    );
    assert!(
        !core.brackets[&41].sl_armed(),
        "the stop is not shown as armed"
    );
    assert_eq!(
        exchange(&mut core, &mut rx),
        (0, 0),
        "nothing is placed again at once"
    );
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.owner == "stop#41" && e.kind == "stop" && !e.ok && e.result == "canceled"));
}

/// A stop the position's close takes off the book, one that filled, and one the desk cancels
/// itself all end on the order stream as well: none of them is an alarm.
#[test]
fn stop_ended_by_its_own_course_raises_nothing() {
    for status in ["filled", "reduceOnlyCanceled"] {
        let (mut core, _rx, coin, cloid) = live_long_with_stop();
        let left = if status == "filled" { "0" } else { "3" };
        core.on_ws(order_update(&coin, cloid, 90_500, "3", left, status));
        assert!(
            critical(&core, "ended without closing").is_empty(),
            "{status}: {:?}",
            core.alerts
        );
    }
    let (mut core, _rx, coin, cloid) = live_long_with_stop();
    let commands = core.brackets.get_mut(&41).unwrap().disarm(now_ms());
    assert_eq!(commands.len(), 1, "the stop cancels its leg");
    core.on_ws(order_update(&coin, cloid, 90_500, "3", "3", "canceled"));
    assert!(
        critical(&core, "ended without closing").is_empty(),
        "{:?}",
        core.alerts
    );
}

/// The answer of a closing IOC is lost while the trading socket has gone silent (a half-open
/// connection: still "connected", nothing arrives). The fill stream is not complete past the
/// socket's last message, so the IOC is not settled as unfilled and sent a second time on the
/// clock's word alone. Nor is it once the socket speaks again: a fill can be late together with
/// the answer. The exchange's own word on the order settles it.
#[test]
fn silent_socket_settles_no_unconfirmed_ioc() {
    let (mut core, mut rx, id, a, b) = live_open_pair();
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: Vec::new(),
    });
    core.on_tick();
    assert!(
        now_ms().saturating_sub(core.fills_watermark_ms) < 2_500,
        "it trails the clock while the socket speaks"
    );
    core.live_positions = vec![position_view(&a, "20"), position_view(&b, "-8.13")];
    core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Taker),
    })
    .unwrap();
    for mut done in iocs_out(&mut core, &mut rx) {
        if done.coin == a {
            ioc_filled(&mut core, done, "20", "9.98");
        } else {
            done.result = ExecResult::transport("operation timed out");
            core.handle(CoreMsg::Exec(done));
        }
    }
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    // 2.6 s without a message: past the moment a live stream would have settled the IOC
    std::thread::sleep(Duration::from_millis(2_600));
    core.on_tick();
    let resent: Vec<String> = iocs_out(&mut core, &mut rx)
        .into_iter()
        .map(|d| d.detail)
        .collect();
    assert!(
        resent.is_empty(),
        "sent again while its fill may be on the way: {resent:?}"
    );
    assert!(
        core.fills_watermark_ms <= core.last_ws_rx_ms,
        "the stream is not complete past its last message"
    );
    assert_eq!(core.pairs[&id].state(), PairState::Closing);
    // the socket speaks: a stream that is up to date is no word on the order either
    core.on_ws(WsEvent::Latency { rtt_ms: 1.0 });
    core.on_tick();
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    // the exchange has never seen it, said twice: the leg is closed again
    let lost = core.pairs[&id].unknown_orders();
    assert_eq!(lost.len(), 1);
    core.exchange_says(lost[0], 1_000, json!({ "status": "unknownOid" }));
    assert!(iocs_out(&mut core, &mut rx).is_empty(), "said once");
    core.exchange_says(lost[0], 3_000, json!({ "status": "unknownOid" }));
    core.on_tick();
    let resent = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(resent.as_slice(), [done] if done.coin == b && done.detail.starts_with("BUY 8.13 ")),
        "{:?}",
        resent.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
}

/// Two hours pass between two ticks (the machine slept) while a Smart Maker waits out a back-off.
/// The first tick after it holds the task before it acts: no order priced from the book of two
/// hours ago goes out. With fresh data the task carries on.
#[test]
fn clock_jump_holds_engines_before_they_act() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    // the burst guard refuses the first placement: the task backs off for a second
    while core.limiter.check(ActionClass::Optional, now_ms()) == Verdict::Send {}
    let id = core
        .on_api(ApiRequest::ChaseStart(chase_params(&coin)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 0, "held by the rate guard");
    std::thread::sleep(Duration::from_millis(1_100));
    core.last_ws_rx_ms = now_ms() - 7_200_000;
    core.last_resync_ms = now_ms();
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        orders_on(&core, &coin),
        0,
        "an order priced from a book two hours old"
    );
    assert!(core.stale.contains(&coin) && core.chases[&id].is_paused());
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 4)));
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 1, "fresh data: the task goes on");
}

/// The account state can lag the fill stream: a snapshot asked for after a fill, answered from
/// before it. The exchange stamps both with its own clock; a state not newer than the market's
/// last fill neither takes that fill's stop for closed nor shrinks it. A newer one does.
#[test]
fn state_older_than_a_fill_sizes_no_stop() {
    let (mut core, mut rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let coin = core.universe.markets[0].coin.clone();
    let spec = core.market_spec(&coin).unwrap();
    core.brackets.insert(
        41,
        Bracket::new(
            41,
            spec,
            true,
            BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            },
        ),
    );
    core.next_engine_id = 42;
    let filled_at = now_ms();
    core.route_user_fill(UserFill {
        cloid: Some(make_cloid(41, 0, 1).to_hex()),
        sz: Decimal::from(3),
        ..listed_fill(9_001, filled_at, &coin, true, Decimal::ZERO)
    });
    assert_eq!(
        exchange(&mut core, &mut rx),
        (1, 0),
        "the fill arms the stop"
    );
    let answered = |core: &mut Core, state_ms: u64, positions: Vec<PositionView>| {
        std::thread::sleep(Duration::from_millis(3));
        let update = AccountUpdate {
            state_ms: HashMap::from([(String::new(), state_ms)]),
            ..account_update(now_ms(), positions, &[""], true)
        };
        core.handle(CoreMsg::Account(update));
    };
    answered(&mut core, filled_at - 200, Vec::new());
    answered(&mut core, filled_at - 100, vec![position_view(&coin, "1")]);
    let (_, canceled) = exchange(&mut core, &mut rx);
    let stop = core.brackets[&41].snapshot();
    assert_eq!(
        (canceled, stop.position.as_str(), stop.status),
        (0, "3", "armed"),
        "sized on a state from before the fill"
    );
    answered(&mut core, filled_at + 100, vec![position_view(&coin, "1")]);
    assert_eq!(
        core.brackets[&41].snapshot().position,
        "1",
        "a state after the fill is the account's word"
    );
}

/// The account's fee rates, read again, price every market the desk estimates with: the markets
/// themselves, the paper exchange's fills and what the UI shows as the source. A failed read keeps
/// the rates the desk has.
#[test]
fn account_fee_rates_reach_every_estimate() {
    let (mut core, _rx, _ui) = offline_core(6);
    let coin = core.universe.markets[0].coin.clone();
    assert!(!core.universe.user_fees_known);
    assert_eq!(core.fees_view()["source"], "base");
    let vip = hip3::UserFeeRates {
        taker: 0.0003,
        maker: 0.00005,
        referral_discount: 0.04,
        staking_discount: 0.1,
        volume_14d: 26_000_000.0,
        ..hip3::UserFeeRates::default()
    };
    core.handle(CoreMsg::UserFees(Some(vip)));
    assert!(core.universe.user_fees_known);
    for market in &core.universe.markets {
        let expected = if market.is_spot() {
            hl_core::spot::spot_fee_rates(&vip)
        } else {
            hip3::fee_rates(
                &vip,
                market.is_hip3,
                market.deployer_fee_scale,
                market.growth_mode,
                false,
            )
        };
        assert_eq!(market.fees, expected, "{}", market.coin);
    }
    let paper = core.paper_fees(&coin);
    let market = core.universe.get(&coin).unwrap().fees;
    assert_eq!((paper.taker, paper.maker), (market.taker, market.maker));
    let view = core.fees_view();
    assert_eq!(view["source"], "account");
    assert!((view["taker_bps"].as_f64().unwrap() - 3.0 * 0.96).abs() < 1e-9);
    assert_eq!(view["staking_discount"], 0.1);
    assert!(view["read_ms"].as_u64().is_some());
    let logged = core
        .exec_log
        .iter()
        .any(|e| e.detail.contains("the account's fee rates"));
    assert!(logged, "the new rates are in the execution log");
    // a failed read changes nothing
    core.handle(CoreMsg::UserFees(None));
    assert_eq!(core.universe.user_fees, vip);
    assert!(core.universe.user_fees_known);
}

fn iceberg_params(coin: &str, px: f64, total: f64, display: f64) -> IcebergParams {
    IcebergParams {
        coin: coin.to_string(),
        is_buy: true,
        px,
        total_sz: total,
        display_sz: display,
        variance_pct: 0.0,
        tif: None,
        reduce_only: false,
    }
}

/// The iceberg's resting slices on the paper exchange.
fn iceberg_slices(core: &Core, coin: &str) -> Vec<Decimal> {
    core.paper
        .orders()
        .filter(|o| {
            o.coin == coin && owner_of_cloid(Some(&o.cloid.to_hex())).starts_with("engine#")
        })
        .map(|o| o.sz)
        .collect()
}

/// A paper iceberg shows one slice at its price, refills it after each trade through it, and
/// stops with CANCEL ALL keeping what it filled; nothing of it is left on the book.
#[test]
fn iceberg_refills_on_paper_and_stops_with_cancel_all() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 1)));
    let bid = core.books[&coin].best_bid().unwrap().px;
    let started = core
        .on_api(ApiRequest::IcebergStart(iceberg_params(
            &coin,
            to_f64(bid),
            10.0,
            3.0,
        )))
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(iceberg_slices(&core, &coin), [Decimal::from(3)]);
    for tid in 1..=2 {
        core.on_ws(WsEvent::Trades(vec![Trade {
            coin: coin.clone(),
            side: "A".into(),
            px: bid,
            sz: Decimal::from(500),
            time: now_ms(),
            tid,
            users: None,
        }]));
        pump(&mut core, &mut rx);
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    let view = &core.icebergs_view()[0];
    assert_eq!((view.id, view.filled_sz.as_str()), (id, "6"));
    // 4 left at 9.99: a slice of 3 would leave one unit worth $9.99, so the last slice takes it
    assert_eq!(iceberg_slices(&core, &coin), [Decimal::from(4)], "refilled");
    let summary = core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(summary["engines"].as_u64().unwrap() >= 1);
    pump(&mut core, &mut rx);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert!(iceberg_slices(&core, &coin).is_empty());
    let view = &core.icebergs_view()[0];
    assert_eq!(view.state, hl_engines::iceberg::IcebergState::Canceled);
    assert_eq!(view.filled_sz, "6");
    assert_eq!(core.position_of(&coin), Decimal::from(6));
}

/// What the standing file keeps of a working iceberg comes back after a restart, stopped, with
/// the size it had filled; nothing of it is sent.
#[test]
fn iceberg_comes_back_stopped_after_a_restart() {
    let dir = std::env::temp_dir().join(format!(
        "kerf-iceberg-standing-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("kerf-standing.json");
    let (mut core, mut rx, _ui) = offline_core(4);
    core.standing = crate::standing::StandingStore::open(path.clone());
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 1)));
    let bid = core.books[&coin].best_bid().unwrap().px;
    core.on_api(ApiRequest::IcebergStart(iceberg_params(
        &coin,
        to_f64(bid),
        10.0,
        3.0,
    )))
    .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: bid,
        sz: Decimal::from(500),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    drop(core);

    let (mut core, mut rx, _ui) = offline_core(4);
    core.standing = crate::standing::StandingStore::open(path.clone());
    core.restore_icebergs(now_ms());
    pump(&mut core, &mut rx);
    let view = &core.icebergs_view()[0];
    assert_eq!(view.state, hl_engines::iceberg::IcebergState::Canceled);
    assert_eq!(view.filled_sz, "3");
    assert!(
        view.reason.contains("stopped by a restart"),
        "{}",
        view.reason
    );
    assert!(core.paper.orders().next().is_none(), "nothing sent");
    assert!(core.standing.get::<Value>("icebergs").is_none(), "cleared");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The paper exchange's armed stop-losses on `coin`: (is_buy, trigger, size).
fn paper_stops(core: &Core, coin: &str) -> Vec<(bool, Decimal, Decimal)> {
    core.paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
        .map(|t| (t.is_buy, t.trigger_px, t.sz))
        .collect()
}

/// A protected long reversed: the position becomes a short of the same size, the long's stop goes
/// with the long, and the stop follows the short at the same distance; a second reverse while one
/// works is refused, and nothing is reversed without a position.
#[test]
fn reverse_flips_the_position_and_carries_the_stop() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    protected_long(&mut core, &mut rx, &coin);
    let stops = paper_stops(&core, &coin);
    assert!(
        matches!(stops.as_slice(), [(false, _, sz)] if *sz == Decimal::from(20)),
        "{stops:?}"
    );
    let params = ReverseParams {
        coin: coin.clone(),
        slippage_bps: Some(100.0),
        keep_stop: true,
    };
    let started = core.on_api(ApiRequest::Reverse(params.clone())).unwrap();
    assert_eq!(started["stop_carried"], true);
    assert!(core
        .on_api(ApiRequest::Reverse(params.clone()))
        .unwrap_err()
        .contains("already working"));
    for _ in 0..4 {
        pump(&mut core, &mut rx);
        core.on_tick();
    }
    pump(&mut core, &mut rx);
    assert_eq!(core.position_of(&coin), Decimal::from(-20));
    assert_eq!(
        core.reverses_view()[0].state,
        hl_engines::reverse::ReverseState::Done
    );
    let stops = paper_stops(&core, &coin);
    let mid = core.mid_of(&coin).unwrap();
    match stops.as_slice() {
        [(true, trigger, sz)] => {
            assert_eq!(*sz, Decimal::from(20));
            let distance = (to_f64(*trigger) / mid - 1.0) * 100.0;
            assert!(
                (distance - 2.0).abs() < 0.2,
                "2% above the short: {distance}"
            );
        }
        other => panic!("one buy stop for the short: {other:?}"),
    }
    // flat: nothing to reverse
    core.on_api(ApiRequest::Flatten { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(core
        .on_api(ApiRequest::Reverse(params))
        .unwrap_err()
        .contains("no position"));
}

/// Chase Close: half of a long rests as a reduce-only sell at the ask; once the bid has fallen past
/// the threshold the passive order goes and the rest closes by a reduce-only IOC, exactly the half
/// asked for. A close that fills passively sends no IOC.
#[test]
fn chase_close_escalates_to_an_ioc_when_the_market_runs() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(20), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.position_of(&coin), Decimal::from(20));
    let params = ChaseCloseParams {
        coin: coin.clone(),
        fraction: 0.5,
        escalate_bps: Some(20.0),
    };
    let started = core.on_api(ApiRequest::ChaseClose(params.clone())).unwrap();
    assert_eq!(started["size"], "10");
    assert!(core
        .on_api(ApiRequest::ChaseClose(params.clone()))
        .unwrap_err()
        .contains("already working"));
    pump(&mut core, &mut rx);
    let resting: Vec<_> = core.paper.orders().filter(|o| o.coin == coin).collect();
    assert!(
        matches!(resting.as_slice(), [o] if !o.is_buy && o.reduce_only && o.sz == Decimal::from(10)),
        "a reduce-only sell of 10 rests"
    );
    // the market falls 1%: far past 20 bps
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 9.9, 4)));
    for _ in 0..4 {
        pump(&mut core, &mut rx);
        core.on_tick();
    }
    pump(&mut core, &mut rx);
    assert_eq!(
        core.position_of(&coin),
        Decimal::from(10),
        "the half, no more"
    );
    assert_eq!(orders_on(&core, &coin), 0);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.detail.contains("the rest 10 by a reduce-only IOC")));

    // the other half closes passively: a buyer takes the resting sell, no IOC follows
    let book = synthetic_book(&coin, 9.9, 5);
    core.on_ws(WsEvent::Book(book));
    core.on_api(ApiRequest::ChaseClose(ChaseCloseParams {
        fraction: 1.0,
        ..params
    }))
    .unwrap();
    pump(&mut core, &mut rx);
    let ask = core.paper.orders().find(|o| o.coin == coin).unwrap().px;
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "B".into(),
        px: ask,
        sz: Decimal::from(500),
        time: now_ms(),
        tid: 77,
        users: None,
    }]));
    for _ in 0..3 {
        pump(&mut core, &mut rx);
        core.on_tick();
    }
    assert!(core.position_of(&coin).is_zero());
    let iocs = core
        .exec_log
        .iter()
        .filter(|e| e.detail.contains("by a reduce-only IOC"))
        .count();
    assert_eq!(iocs, 1, "only the escalated close sent one");
}

/// A ladder's bounds dragged on the chart: its resting entries are pulled, and once they are off
/// the book a new grid of what it did not fill goes out between the new bounds - never both grids
/// at once.
#[test]
fn moved_ladder_bounds_regrid_the_rest() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let params = LadderParams {
        coin: coin.clone(),
        is_buy: true,
        total_usd: 200.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 60.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let id = core.on_api(ApiRequest::LadderStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 4);
    let top = core
        .paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| o.px)
        .max()
        .unwrap();
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: top,
        sz: Decimal::from(500),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert_eq!(orders_on(&core, &coin), 3, "the top level filled");
    core.on_api(ApiRequest::LadderMove(LadderMoveParams {
        id,
        start_px: 9.9,
        end_px: 9.8,
    }))
    .unwrap();
    pump(&mut core, &mut rx);
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        orders_on(&core, &coin),
        0,
        "the old entries are off before anything new"
    );
    std::thread::sleep(std::time::Duration::from_millis(1_600));
    core.on_tick();
    pump(&mut core, &mut rx);
    let new: Vec<_> = core.paper.orders().filter(|o| o.coin == coin).collect();
    assert_eq!(new.len(), 3, "the three unfilled levels' worth");
    for order in &new {
        let px = to_f64(order.px);
        assert!((9.8..=9.9).contains(&px) && order.is_buy, "{px}");
    }
    let usd: f64 = new.iter().map(|o| to_f64(o.px) * to_f64(o.sz)).sum();
    let filled = core.ladders[&id].filled_usd();
    assert!(
        (usd + filled - 200.0).abs() < 3.0,
        "the rest: {usd} + {filled}"
    );
    assert_eq!(core.ladders.len(), 2);
}

/// The order form's preview, as the browser sends it: the risk mode sizes the order from the stop
/// line, with this account's fee rates once they are read.
#[test]
fn order_plan_sizes_from_the_stop_at_the_account_rates() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let body = json!({
        "coin": coin, "is_buy": true, "mode": "risk_usd", "value": 50.0,
        "stop_px": 9.8, "tp_px": 10.6, "maker": true, "leverage": 5.0
    });
    let params: OrderPlanParams = serde_json::from_value(body.clone()).unwrap();
    let base = core.on_api(ApiRequest::OrderPlan(params)).unwrap();
    assert_eq!(base["fees_source"], "base");
    let loss = base["est_max_loss_usd"].as_f64().unwrap();
    assert!(loss <= 50.0 && loss > 49.0, "{base}");
    assert!(base["rr"].as_f64().unwrap() > 2.0);
    assert_eq!(base["leverage"], 5.0);
    let notional = base["notional_usd"].as_f64().unwrap();
    assert!((base["required_margin_usd"].as_f64().unwrap() - notional / 5.0).abs() < 1e-9);

    let vip = hip3::UserFeeRates {
        taker: 0.0002,
        maker: 0.0,
        ..hip3::UserFeeRates::default()
    };
    core.handle(CoreMsg::UserFees(Some(vip)));
    let params: OrderPlanParams = serde_json::from_value(body).unwrap();
    let account = core.on_api(ApiRequest::OrderPlan(params)).unwrap();
    assert_eq!(account["fees_source"], "account");
    assert!(account["entry_fee_bps"].as_f64().unwrap() < base["entry_fee_bps"].as_f64().unwrap());
    // the same risk buys a little more at lower fees
    assert!(account["notional_usd"].as_f64().unwrap() >= notional);

    let wrong: Result<OrderPlanParams, _> = serde_json::from_value(
        json!({ "coin": coin, "is_buy": true, "mode": "leverage", "value": 3 }),
    );
    assert!(wrong.is_err(), "an unknown mode is refused");
}

/// A synchronized spread on paper: both legs go out as IOCs in one step and the pair opens with
/// the legs matched. Its card shows the ratio of the legs, the z-score against the statistics
/// kept for the beta it trades, the combined funding and the net of P&L and funding; statistics
/// built with another hedge describe another spread and give no z-score.
#[test]
fn synchronized_pair_opens_at_once_and_its_card_has_the_pair_numbers() {
    let (mut core, mut rx, mut ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let mut params = pair_params(&a, &b);
    params.entry = PairEntry::Synchronized;
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let pair = &core.pairs[&id];
    assert_eq!(pair.state(), PairState::Open, "{}", pair.snapshot().reason);
    assert_eq!(
        orders_on(&core, &a),
        0,
        "nothing rests: leg A went as an IOC"
    );
    let (pos_a, pos_b) = (core.paper.position(&a), core.paper.position(&b));
    assert!(
        pos_a > Decimal::ZERO && pos_b < Decimal::ZERO,
        "{pos_a} {pos_b}"
    );
    // matched to within a crumb below $10
    let gap = to_f64(pos_a) * 10.0 + to_f64(pos_b) * 24.6;
    assert!(gap.abs() < 10.0, "{gap}");

    let mut noise = 5u64;
    let mut next = || {
        noise = noise
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        ((noise >> 11) as f64 / (1u64 << 53) as f64) - 0.5
    };
    let (mut la, mut lb) = (10f64.ln(), 24.6f64.ln());
    let (mut closes_a, mut closes_b) = (Vec::new(), Vec::new());
    for i in 0..120u64 {
        let common = next() * 0.01;
        la += common + next() * 0.002;
        lb += common + next() * 0.002;
        closes_a.push((i * 3_600_000, la.exp()));
        closes_b.push((i * 3_600_000, lb.exp()));
    }
    let keep = |core: &mut Core, hedge: f64| {
        let stats = hl_engines::pair_stats::pair_stats(&closes_a, &closes_b, Some(hedge)).unwrap();
        core.on_api(ApiRequest::PairStatsKeep {
            leg_a: a.clone(),
            leg_b: b.clone(),
            kept: Box::new(KeptStats {
                stats,
                interval: Interval::H1,
                bars: 120,
                at_ms: now_ms(),
            }),
        })
        .unwrap();
    };
    keep(&mut core, 1.0);
    let pair = &core.pairs[&id];
    let view = core.pair_view(pair, pair.snapshot());
    let (mid_a, mid_b) = (core.mid_of(&a).unwrap(), core.mid_of(&b).unwrap());
    assert!(
        (view["ratio"].as_f64().unwrap() - mid_a / mid_b).abs() < 1e-9,
        "{view}"
    );
    let stats = hl_engines::pair_stats::pair_stats(&closes_a, &closes_b, Some(1.0)).unwrap();
    assert!(
        (view["z_score"].as_f64().unwrap() - stats.z_at(mid_a, mid_b).unwrap()).abs() < 1e-9,
        "{view}"
    );
    assert_eq!(view["z_stats"]["bars"], json!(120));
    assert!(view["net_funding_apr_pct"].is_number(), "{view}");
    let pnl = view["pnl_usd"].as_f64().unwrap();
    let funding = view["funding_usd"].as_f64().unwrap();
    assert!((view["net_pnl_usd"].as_f64().unwrap() - (pnl + funding)).abs() < 1e-9);
    // the state the browser gets carries the same card
    while ui.try_recv().is_ok() {}
    core.push_state(now_ms());
    let state: Value = loop {
        match ui.try_recv() {
            Ok(text) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["t"] == "state" {
                    break frame;
                }
            }
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(error) => panic!("no state frame: {error}"),
        }
    };
    let card = state["pairs"]
        .as_array()
        .and_then(|pairs| pairs.iter().find(|p| p["id"] == id))
        .cloned()
        .unwrap();
    assert!(
        card["z_score"].is_number() && card["ratio"].is_number(),
        "{card}"
    );

    keep(&mut core, 2.0);
    let pair = &core.pairs[&id];
    let view = core.pair_view(pair, pair.snapshot());
    assert!(
        view["z_score"].is_null() && view["z_stats"].is_null(),
        "{view}"
    );
}

/// Paper longs of `sizes` on the first markets, each bought around `prices`.
fn longs(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    prices: &[f64],
    sizes: &[i64],
) -> Vec<String> {
    let coins: Vec<String> = (0..prices.len())
        .map(|i| core.universe.markets[i].coin.clone())
        .collect();
    for ((coin, px), size) in coins.iter().zip(prices).zip(sizes) {
        core.on_ws(WsEvent::Book(synthetic_book(coin, *px, 3)));
        core.send_ioc(Owner::Manual, coin, true, Decimal::from(*size), false)
            .unwrap();
        pump(core, rx);
        assert_eq!(core.paper.position(coin), Decimal::from(*size));
    }
    coins
}

/// Close Losers closes the positions under water at market and leaves the winner; Close Winners
/// then closes the winner; a position without a mark is neither.
#[test]
fn bulk_close_losers_then_winners() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coins = longs(&mut core, &mut rx, &[10.0, 20.0, 30.0], &[5, 3, 2]);
    core.on_ws(WsEvent::Book(synthetic_book(&coins[0], 9.6, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&coins[1], 20.6, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&coins[2], 29.0, 3)));
    let answer = core
        .on_api(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::CloseLosers,
            fraction: None,
            maker: false,
        }))
        .unwrap();
    pump(&mut core, &mut rx);
    let closed: Vec<&str> = answer["closed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["coin"].as_str().unwrap())
        .collect();
    assert_eq!(
        closed,
        vec![coins[0].as_str(), coins[2].as_str()],
        "{answer}"
    );
    assert!(answer["closed"][0]["upnl"].as_f64().unwrap() < 0.0);
    assert!(core.paper.position(&coins[0]).is_zero());
    assert!(core.paper.position(&coins[2]).is_zero());
    assert_eq!(core.paper.position(&coins[1]), Decimal::from(3));
    let answer = core
        .on_api(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::CloseWinners,
            fraction: None,
            maker: false,
        }))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(answer["closed"].as_array().unwrap().len(), 1, "{answer}");
    assert!(core.paper.position(&coins[1]).is_zero());
    assert!(core.exec_log.iter().any(|e| e.kind == "bulk"));
}

/// Trim closes the same share of every position; a leg of a pair is left alone and the answer
/// says why, and a share the exchange would refuse as below $10 is left out for that market only.
#[test]
fn bulk_trim_leaves_pair_legs_and_small_shares() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coins = longs(&mut core, &mut rx, &[10.0, 20.0, 5.0], &[10, 4, 3]);
    // a pair on two other markets: its legs are not the trim's
    let (a, b) = (
        core.universe.markets[3].coin.clone(),
        core.universe.markets[4].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 12.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 8.0, 3)));
    let mut params = pair_params(&a, &b);
    params.entry = PairEntry::Synchronized;
    params.usd_per_leg = 100.0;
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    let held_a = core.paper.position(&a);
    let answer = core
        .on_api(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::Trim,
            fraction: Some(0.5),
            maker: false,
        }))
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coins[0]), Decimal::from(5));
    assert_eq!(core.paper.position(&coins[1]), Decimal::from(2));
    // 1.5 of the third at about 5 is $7.50: refused for that market, kept whole
    assert_eq!(core.paper.position(&coins[2]), Decimal::from(3));
    assert_eq!(
        core.paper.position(&a),
        held_a,
        "the pair's leg is untouched"
    );
    let skipped = answer["skipped"].as_array().unwrap();
    let why = |coin: &str| {
        skipped
            .iter()
            .find(|s| s["coin"] == coin)
            .map(|s| s["why"].as_str().unwrap().to_string())
            .unwrap_or_default()
    };
    assert!(why(&a).contains("a leg of pair#"), "{answer}");
    assert!(why(&b).contains("a leg of pair#"), "{answer}");
    assert!(why(&coins[2]).contains("$10"), "{answer}");
    let error = core
        .on_api(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::Trim,
            fraction: Some(1.0),
            maker: false,
        }))
        .unwrap_err();
    assert!(error.contains("FLATTEN ALL"), "{error}");
}

/// (L-12) A basket names a market the desk does not follow (it is not the chart's, holds no position, no engine
/// works it): "market data is stale (no order book yet) - new orders wait until it is live again", press after press,
/// for nothing ever listened to that market. The press itself makes the desk listen to it; the refusal says so, and
/// nothing of the basket is sent; with the book there the same basket goes.
#[test]
fn a_basket_makes_the_desk_listen_to_the_market_it_names() {
    let (mut core, mut rx, _ui) = offline_core(8);
    // the chart's market, which the desk follows, and one nothing follows
    let followed = core.selected.clone();
    let named = core.universe.markets[5].coin.clone();
    core.resync_subscriptions();
    core.on_ws(WsEvent::Book(synthetic_book(&followed, 10.0, 3)));
    assert!(core.fine_subs.contains(&followed));
    assert!(!core.fine_subs.contains(&named) && !core.book_rx.contains_key(&named));
    let basket = || BasketParams {
        legs: vec![
            BasketLeg {
                coin: followed.clone(),
                is_buy: true,
                weight: 1.0,
            },
            BasketLeg {
                coin: named.clone(),
                is_buy: false,
                weight: 1.0,
            },
        ],
        total_usd: 200.0,
        maker: false,
        slippage_bps: Some(100.0),
    };
    let refused = core.on_api(ApiRequest::Basket(basket())).unwrap_err();
    assert!(
        refused.contains("listens to it from now on") && refused.contains("nothing was sent"),
        "{refused}"
    );
    assert!(!refused.contains("until it is live again"), "{refused}");
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&followed).is_zero(), "nothing was sent");
    // the desk listens to the named market now: its full book, its trades, its top
    assert!(core.fine_subs.contains(&named), "{:?}", core.fine_subs);
    assert!(core.warm.contains_key(&named));
    // the route asks the same before it sends: this market is the one it waits for
    let waiting = core
        .on_api(ApiRequest::Listen {
            coins: vec![followed.clone(), named.clone(), "NO-SUCH".into()],
        })
        .unwrap();
    assert_eq!(waiting["waiting"], json!([named]), "{waiting}");
    // the exchange answers the subscription with the book, and the same basket goes
    core.on_ws(WsEvent::Book(synthetic_book(&named, 20.0, 3)));
    let waiting = core
        .on_api(ApiRequest::Listen {
            coins: vec![followed.clone(), named.clone()],
        })
        .unwrap();
    assert_eq!(waiting["waiting"], json!([]), "{waiting}");
    let answer = core.on_api(ApiRequest::Basket(basket())).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(answer["legs"].as_array().unwrap().len(), 2, "{answer}");
    assert_eq!(core.paper.position(&followed), Decimal::from(10));
    assert_eq!(core.paper.position(&named), Decimal::from(-5));
    // a market the desk follows anyway takes no place among the markets followed for orders
    assert!(!core.warm.contains_key(&followed));
    // no room among them: the words say what to do, not "wait"
    let third = core.universe.markets[6].coin.clone();
    for i in 0..tasks::MAX_WARM {
        core.warm.insert(format!("X{i}"), u64::MAX);
    }
    let mut params = basket();
    params.legs[1].coin = third.clone();
    let refused = core.on_api(ApiRequest::Basket(params)).unwrap_err();
    assert!(refused.contains("already follows 16 markets"), "{refused}");
    assert!(!core.fine_subs.contains(&third));
}

/// A basket splits its total by weight across its legs, an IOC on each; a basket with a leg that
/// would be refused sends nothing at all.
#[test]
fn basket_splits_the_total_by_weight() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coins: Vec<String> = (0..3)
        .map(|i| core.universe.markets[i].coin.clone())
        .collect();
    for (coin, px) in coins.iter().zip([10.0, 20.0, 25.0]) {
        core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    }
    let leg = |coin: &str, is_buy: bool, weight: f64| BasketLeg {
        coin: coin.to_string(),
        is_buy,
        weight,
    };
    let basket = |legs: Vec<BasketLeg>, total: f64| BasketParams {
        legs,
        total_usd: total,
        maker: false,
        slippage_bps: Some(100.0),
    };
    let refused = [
        (
            basket(vec![leg(&coins[0], true, 1.0)], 400.0),
            "2 to 6 legs",
        ),
        (
            basket(
                vec![leg(&coins[0], true, 1.0), leg(&coins[0], false, 1.0)],
                400.0,
            ),
            "twice",
        ),
        (
            basket(
                vec![leg(&coins[0], true, 1.0), leg(&coins[1], true, 0.0)],
                400.0,
            ),
            "weight",
        ),
        (
            basket(
                vec![
                    leg(&coins[0], true, 1.0),
                    leg(&coins[1], true, 1.0),
                    leg(&coins[2], true, 1.0),
                ],
                25.0,
            ),
            "$10",
        ),
    ];
    let sent_before = core.exec_log.len();
    for (params, why) in refused {
        let error = core.on_api(ApiRequest::Basket(params)).unwrap_err();
        assert!(error.contains(why), "{error} / {why}");
    }
    pump(&mut core, &mut rx);
    assert_eq!(core.exec_log.len(), sent_before, "nothing was sent");

    let answer = core
        .on_api(ApiRequest::Basket(basket(
            vec![
                leg(&coins[0], true, 1.0),
                leg(&coins[1], false, 2.0),
                leg(&coins[2], true, 1.0),
            ],
            400.0,
        )))
        .unwrap();
    pump(&mut core, &mut rx);
    let usd: Vec<f64> = answer["legs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["usd"].as_f64().unwrap())
        .collect();
    assert_eq!(usd, vec![100.0, 200.0, 100.0], "{answer}");
    assert_eq!(core.paper.position(&coins[0]), Decimal::from(10));
    assert_eq!(core.paper.position(&coins[1]), Decimal::from(-10));
    assert_eq!(core.paper.position(&coins[2]), Decimal::from(4));
    assert!(core.exec_log.iter().any(|e| e.kind == "basket"));
}

/// The stress test on paper: a cross long and an isolated short, every mark moved by the five
/// scenarios; the isolated short's margin is its notional at entry over its leverage. The
/// positions carry the auto-deleveraging index, ranked among those in profit.
#[test]
fn stress_test_and_adl_ranks_of_the_positions() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[1].coin.clone(),
    );
    // LIVE, before the account is read, there is no value to test (PAPER with no wallet has its paper account's)
    core.account_value = None;
    core.exec_mode = ExecMode::Live;
    let error = core
        .on_api(ApiRequest::Stress { shocks_pct: None })
        .unwrap_err();
    assert!(error.contains("not known yet"), "{error}");
    core.exec_mode = ExecMode::Paper;
    core.account_value = Some(1_000.0);
    core.on_api(ApiRequest::SetLeverage {
        coin: b.clone(),
        leverage: 5,
        cross: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 20.0, 3)));
    core.send_ioc(Owner::Manual, &a, true, Decimal::from(20), false)
        .unwrap();
    core.send_ioc(Owner::Manual, &b, false, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    // the long gains, the short loses
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.5, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 20.4, 3)));
    let positions = core.positions_view();
    let view = |coin: &str| positions.iter().find(|p| p.coin == coin).unwrap().clone();
    let (long, short) = (view(&a), view(&b));
    assert_eq!((long.cross, short.cross), (Some(true), Some(false)));
    assert_eq!(long.adl_rank, Some(1), "the only one in profit");
    assert_eq!(short.adl_rank, None);
    let (index, _) =
        hl_engines::stress::adl_index(20.0, long.entry_px, long.mark_px.unwrap(), 1_000.0).unwrap();
    assert!((long.adl_index.unwrap() - index).abs() < 1e-12);

    let report = core
        .on_api(ApiRequest::Stress { shocks_pct: None })
        .unwrap();
    let scenarios = report["scenarios"].as_array().unwrap();
    assert_eq!(scenarios.len(), 5);
    let shocks: Vec<f64> = scenarios
        .iter()
        .map(|s| s["shock_pct"].as_f64().unwrap())
        .collect();
    assert_eq!(shocks, vec![-5.0, -10.0, -15.0, -25.0, 15.0]);
    // -10%: the long loses 20 x 10.5 x 10%, the short gains 5 x 20.4 x 10%
    let down10 = &scenarios[1];
    let change = -20.0 * long.mark_px.unwrap() * 0.1 + 5.0 * short.mark_px.unwrap() * 0.1;
    assert!(
        (down10["pnl_change_usd"].as_f64().unwrap() - change).abs() < 1e-9,
        "{down10}"
    );
    let sources = report["positions"].as_array().unwrap();
    let isolated = sources.iter().find(|p| p["coin"] == b).unwrap();
    assert_eq!(
        isolated["margin_from"],
        "the notional at entry over the leverage"
    );
    let margin = isolated["margin"].as_f64().unwrap();
    assert!(
        (margin - 5.0 * short.entry_px / 5.0).abs() < 1e-9,
        "{isolated}"
    );
    // a $210 long on about $980 of cross equity survives any fall, even to zero
    assert!(report["cross_liquidation_shock_pct"].is_null(), "{report}");
    let error = core
        .on_api(ApiRequest::Stress {
            shocks_pct: Some(vec![-120.0]),
        })
        .unwrap_err();
    assert!(error.contains("-100%"), "{error}");
}

/// Live: an isolated position's own margin is read back from the exchange's liquidation price
/// (equity equals the maintenance margin there), and the scenario that moves the mark through
/// that price liquidates it.
#[test]
fn stress_reads_the_isolated_margin_from_the_liquidation_price() {
    let (mut core, _rx, _ui) = offline_core(8);
    let market = core.universe.markets[0].clone();
    core.exec_mode = ExecMode::Live;
    core.account_value = Some(5_000.0);
    let mm = 1.0 / (2.0 * f64::from(market.max_leverage.max(1)));
    // a 10 long from 100, mark 100, liquidated at 92
    let (size, entry, liq) = (10.0, 100.0, 92.0);
    core.live_positions = vec![PositionView {
        coin: market.coin.clone(),
        szi: "10".into(),
        entry_px: entry,
        mark_px: Some(100.0),
        notional: Some(1_000.0),
        upnl: Some(0.0),
        realized: None,
        realized_open: None,
        margin_used: Some(80.0),
        liquidation_px: Some(liq),
        leverage: Some(10),
        cross: Some(false),
        adl_index: None,
        adl_rank: None,
    }];
    let report = core
        .on_api(ApiRequest::Stress {
            shocks_pct: Some(vec![-5.0, -10.0]),
        })
        .unwrap();
    let source = &report["positions"][0];
    assert_eq!(source["margin_from"], "the liquidation price");
    let margin = size * liq * mm - size * (liq - entry);
    assert!(
        (source["margin"].as_f64().unwrap() - margin).abs() < 1e-9,
        "{source}"
    );
    let scenarios = report["scenarios"].as_array().unwrap();
    assert_eq!(
        scenarios[0]["positions"][0]["liquidated"], false,
        "{report}"
    );
    assert_eq!(scenarios[1]["positions"][0]["liquidated"], true, "{report}");
    assert!(report["cross_liquidation_shock_pct"].is_null());
}

/// The desk records the trades and books of the markets it follows, and stops recording a market
/// it no longer follows; what it recorded reads back with the market's coverage.
#[test]
fn the_desk_records_what_it_follows() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let dir = std::env::temp_dir().join(format!(
        "kerf-desk-record-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    let started = now_ms();
    core.recorder = crate::recorder::Recorder::start(dir.clone(), started);
    core.on_ws(WsEvent::Connected);
    let (coin, other) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[1].coin.clone(),
    );
    core.on_api(ApiRequest::Select { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    let print = |coin: &str, tid: u64, buy: bool| hl_core::ws::Trade {
        coin: coin.to_string(),
        side: if buy { "B" } else { "A" }.into(),
        px: Decimal::from(10),
        sz: Decimal::from(3),
        time: now_ms(),
        tid,
        users: None,
    };
    core.on_ws(WsEvent::Trades(vec![
        print(&coin, 1, true),
        print(&coin, 2, false),
    ]));
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    // the other market is not followed: its prints are not the recording's
    core.on_ws(WsEvent::Trades(vec![print(&other, 3, true)]));
    core.on_api(ApiRequest::Select {
        coin: other.clone(),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let switched = now_ms();
    core.on_ws(WsEvent::Trades(vec![
        print(&coin, 4, true),
        print(&other, 5, true),
    ]));
    let status = core.recorder.status();
    assert!(status.on && status.error.is_none(), "{status:?}");
    core.recorder.finish();

    let read = crate::recorder::read_trades(&dir, &coin, 0, u64::MAX, 100, None).unwrap();
    assert_eq!(read.trades.len(), 2, "{read:?}");
    assert_eq!(read.trades[0].3, "B");
    assert_eq!(read.trades[1].3, "A");
    let span = read.coverage.intervals[0];
    assert!(
        span.0 >= started && span.1 <= switched.max(span.0),
        "{read:?}"
    );
    let books = crate::recorder::read_books(&dir, &coin, 0, u64::MAX, 1_000, 100, None).unwrap();
    assert_eq!(books.books.len(), 1);
    assert!(!books.books[0].bids.is_empty() && !books.books[0].asks.is_empty());
    let read = crate::recorder::read_trades(&dir, &other, 0, u64::MAX, 100, None).unwrap();
    assert_eq!(read.trades.len(), 1, "only once it is followed");
    let _ = std::fs::remove_dir_all(dir);
}

/// The scorecard the page is pushed is the one every other reader gets (the screen audit of
/// 1.3.0, U-12): the push built its own and left the Smart Maker tasks out, so the page said
/// "0 / 0 filled / sent" whatever they had done.
#[test]
fn the_pushed_scorecard_is_the_scorecard() {
    let (mut core, _rx, mut ui) = offline_core(4);
    while ui.try_recv().is_ok() {}
    core.maker_tally.note(true, true, false, 1_200);
    core.maker_tally.note(true, false, true, 0);
    core.push_state(now_ms());
    let state = std::iter::from_fn(|| ui.try_recv().ok())
        .map(|text| serde_json::from_str::<Value>(&text).unwrap())
        .find(|message| message["t"] == "state")
        .expect("the state");
    let pushed = &state["session"]["scorecard"];
    assert_eq!(pushed["maker_sent"], 2);
    assert_eq!(pushed["maker_filled"], 1);
    assert_eq!(*pushed, serde_json::to_value(core.scorecard()).unwrap());
}

#[path = "core_ladder_review_tests.rs"]
mod ladder_review;
