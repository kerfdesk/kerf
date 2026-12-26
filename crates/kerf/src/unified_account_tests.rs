// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The unified account, on the exact profile read from a live mainnet account (v1.1.2's
//! real-fill proof): the perps wallet reads `accountValue = 0.0` and `withdrawable = 0.0`, the
//! collateral is the USDC of the spot wallet (13.13), and an open position's `liquidationPx` is
//! `null`. Every figure the desk sizes or guards with must come out of that profile as the
//! collateral it really has - never `$0`, `NaN` or an infinity.

use super::accounts_desk::equity_of;
use super::plans::OrderPlanParams;
use super::*;
use crate::desks::{ratio_of, Follower, Sizing};
use hl_core::account::{aggregate, AccountBalance};
use hl_engines::risk::SizeBy;

const SPOT_USDC: f64 = 13.13;
/// margin of the live position of the proof: 0.18 HYPE at 66.731, cross 3x
const MARGIN_USED: f64 = 4.00386;

/// `clearinghouseState` of the validator dex as a unified account answers it.
fn perps_state(with_position: bool) -> Value {
    let positions = if with_position {
        json!([{ "type": "oneWay", "position": {
            "coin": "HYPE", "szi": "0.18", "entryPx": "66.731", "positionValue": "12.01158",
            "unrealizedPnl": "0.0", "marginUsed": "4.00386", "liquidationPx": null,
            "leverage": { "type": "cross", "value": 3 },
        }}])
    } else {
        json!([])
    };
    json!({
        "marginSummary": { "accountValue": "0.0", "totalNtlPos": "0.0", "totalMarginUsed": "0.0" },
        "withdrawable": "0.0",
        "assetPositions": positions,
    })
}

/// `spotClearinghouseState`: the collateral, `hold` of it behind the position's margin.
fn spot_state(hold: f64) -> Value {
    json!({ "balances": [
        { "coin": "USDC", "token": 0, "total": "13.13", "hold": format!("{hold}"), "entryNtl": "0.0" },
        { "coin": "HYPE", "token": 150, "total": "0.02520997", "hold": "0.0", "entryNtl": "1.6" },
    ]})
}

fn balance_of(mode: AccountMode, hold: f64, with_position: bool) -> AccountBalance {
    aggregate(
        mode,
        &[(String::new(), perps_state(with_position))],
        Some(&spot_state(hold)),
    )
}

fn sane(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

/// A live core that has read the profile: the mode as given, the balance aggregated for it, and
/// the position (when asked for) on the first perp, with no liquidation price.
fn live_core(mode: AccountMode, with_position: bool) -> (Core, mpsc::UnboundedReceiver<CoreMsg>) {
    let (mut core, rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    core.account_mode = mode;
    let hold = if with_position { MARGIN_USED } else { 0.0 };
    let positions = if with_position {
        vec![PositionView {
            coin: coin.clone(),
            szi: "1.2".into(),
            entry_px: 10.0,
            mark_px: Some(10.0),
            notional: Some(12.0),
            upnl: Some(0.0),
            realized: None,
            realized_open: None,
            margin_used: Some(MARGIN_USED),
            liquidation_px: None,
            leverage: Some(3),
            cross: Some(true),
            adl_index: None,
            adl_rank: None,
        }]
    } else {
        Vec::new()
    };
    core.on_account(AccountUpdate {
        full: true,
        rate_asked: true,
        states: Vec::new(),
        seq: 1,
        requested_ms: now_ms(),
        positions,
        read_dexs: vec![String::new(), "xyz".into()],
        complete: true,
        // what the validator dex itself says: zero
        account_value: Some(0.0),
        withdrawable: Some(0.0),
        rate_used: None,
        rate_cap: None,
        rate_cum_vlm: None,
        balance: Some(balance_of(mode, hold, with_position)),
        state_ms: HashMap::new(),
    });
    (core, rx)
}

/// The state as the page gets it.
fn pushed_state(core: &Core) -> Value {
    let mut listener = core.ui.subscribe();
    core.push_state(now_ms());
    let mut state = Value::Null;
    while let Ok(message) = listener.try_recv() {
        let value: Value = serde_json::from_str(&message).unwrap();
        if value["t"] == "state" {
            state = value;
        }
    }
    assert!(!state.is_null(), "a state push");
    state
}

/// No number of `value` is NaN or infinite (JSON cannot even carry one: it would be `null`), and
/// none of the named money fields is zero or missing.
fn assert_money(value: &Value, fields: &[&str]) {
    for field in fields {
        let read = value
            .pointer(field)
            .and_then(Value::as_f64)
            .unwrap_or_else(|| panic!("{field} is not a number in {value}"));
        assert!(sane(read), "{field} = {read}");
    }
}

/// The balance, as every mode the exchange can answer reads the profile: the collateral is the
/// spot USDC, what is free is what no margin holds. Also while the mode has not been read.
#[test]
fn the_profile_reads_as_its_spot_collateral_in_every_mode() {
    for mode in [
        AccountMode::Unified,
        AccountMode::PortfolioMargin,
        AccountMode::Default,
        AccountMode::Unknown,
    ] {
        let flat = balance_of(mode, 0.0, false);
        assert_eq!(flat.collateral_usd, Some(SPOT_USDC), "{mode:?}: {flat:?}");
        assert_eq!(flat.available_usd, Some(SPOT_USDC), "{mode:?}: {flat:?}");
        assert_eq!(flat.perps_value_usd, Some(0.0), "the perps wallet is zero");
        let open = balance_of(mode, MARGIN_USED, true);
        assert_eq!(open.collateral_usd, Some(SPOT_USDC), "{mode:?}");
        let free = open.available_usd.unwrap();
        assert!(
            (free - (SPOT_USDC - MARGIN_USED)).abs() < 1e-9,
            "{mode:?}: {free}"
        );
    }
    // "default" and a mode not read: the balance decided, and the note says so
    assert_eq!(
        balance_of(AccountMode::Default, 0.0, false).effective,
        AccountMode::Unified
    );
    let unread = balance_of(AccountMode::Unknown, 0.0, false);
    assert_eq!(
        unread.effective,
        AccountMode::Unknown,
        "the mode stays unknown"
    );
    assert!(unread.note.as_deref().unwrap().contains("sits in spot"));
    assert_eq!(
        unread.perps_available,
        Some(0.0),
        "nothing is pooled before the mode is read: a carry waits"
    );
    // a standard account that says so, with its USDC in spot: the perps collateral IS zero
    let manual = balance_of(AccountMode::Manual, 0.0, false);
    assert_eq!(
        (manual.collateral_usd, manual.available_usd),
        (Some(0.0), Some(0.0)),
        "an explicit standard account is not read as unified"
    );
    assert_eq!(manual.spot_usdc_available, Some(SPOT_USDC));
    // the multi-account glance counts the same balance once
    assert_eq!(
        equity_of(Some(&perps_state(false)), Some(&spot_state(0.0))),
        (Some(SPOT_USDC), Some(SPOT_USDC))
    );
    let (equity, free) = equity_of(Some(&perps_state(true)), Some(&spot_state(MARGIN_USED)));
    assert_eq!(equity, Some(SPOT_USDC));
    assert!((free.unwrap() - (SPOT_USDC - MARGIN_USED)).abs() < 1e-9);
}

/// The desk's own figures after the account read, and the state the page gets: equity and free
/// collateral from spot, the mode named, the position without a liquidation price (as the
/// exchange sent it) and never a zero equity.
#[test]
fn the_desk_shows_the_spot_collateral_as_its_equity() {
    for mode in [
        AccountMode::Unified,
        AccountMode::Default,
        AccountMode::Unknown,
    ] {
        let (core, _rx) = live_core(mode, true);
        assert_eq!(core.account_value, Some(SPOT_USDC), "{mode:?}");
        let free = core.withdrawable.unwrap();
        assert!((free - (SPOT_USDC - MARGIN_USED)).abs() < 1e-9, "{mode:?}");
        let state = pushed_state(&core);
        assert_money(
            &state,
            &[
                "/session/account_value",
                "/session/withdrawable",
                "/account/balance/collateral_usd",
            ],
        );
        assert_eq!(state["session"]["account_value"], SPOT_USDC);
        assert_eq!(state["account"]["balance"]["perps_value_usd"], 0.0);
        if mode != AccountMode::Unknown {
            assert_eq!(state["account"]["mode_label"], "Unified", "{mode:?}");
        }
        let position = &state["positions"][0];
        assert!(
            position["liquidation_px"].is_null(),
            "no liquidation price is made up: {position}"
        );
        assert_eq!(position["margin_used"], MARGIN_USED);
        let text = state.to_string();
        assert!(!text.contains("NaN") && !text.contains("inf"), "{mode:?}");
    }
}

/// `RISK % EQ.` and the `10 / 25 / 50 / 100 %` buttons size from the spot collateral.
#[test]
fn risk_percent_and_quick_size_work_from_the_spot_collateral() {
    let (core, _rx) = live_core(AccountMode::Unified, false);
    let coin = core.universe.markets[0].coin.clone();
    // 2 % of the equity at risk with a stop 1 % under a 10.00 entry
    let plan = core
        .order_plan(&OrderPlanParams {
            coin: coin.clone(),
            is_buy: true,
            size_by: SizeBy::RiskPctEquity(2.0),
            entry_px: Some(10.0),
            stop_px: Some(9.9),
            tp_px: None,
            maker: true,
            slippage_bps: None,
            leverage: Some(3.0),
        })
        .expect("a plan from the spot collateral");
    println!("plan = {plan}");
    assert_money(
        &plan,
        &["/notional_usd", "/required_margin_usd", "/est_max_loss_usd"],
    );
    let size: f64 = plan["size"].as_str().unwrap().parse().unwrap();
    assert!(sane(size), "{plan}");
    let risk = plan["est_max_loss_usd"].as_f64().unwrap();
    assert!(
        risk <= SPOT_USDC * 0.02 + 1e-9 && risk > SPOT_USDC * 0.02 - 0.02,
        "2 % of $13.13 is $0.2626, less at most one lot: {risk}"
    );
    assert_eq!(
        plan["margin_ok"], true,
        "the spot collateral covers the margin: {plan}"
    );

    // the quick-size buttons: a share of the free collateral at the account's leverage on the
    // market, once Hyperliquid has named it (v1.2.3: no size at a default before that)
    let mut core = core;
    let unread = core.size_pct(&coin, 50.0, None, None).unwrap();
    assert!(
        unread["usd"].is_null() && unread["available_usd"] == SPOT_USDC,
        "{unread}"
    );
    core.leverage.insert(
        coin.clone(),
        LeverageSetting {
            value: 3,
            cross: true,
        },
    );
    core.leverage_known_ms.insert(coin.clone(), now_ms());
    let mut last = 0.0;
    for pct in [10.0, 25.0, 50.0, 100.0] {
        let sized = core.size_pct(&coin, pct, None, None).unwrap();
        assert_money(&sized, &["/usd", "/available_usd"]);
        assert_eq!(sized["available_usd"], SPOT_USDC);
        let usd = sized["usd"].as_f64().unwrap();
        assert!(usd > last, "{pct} %: {usd}");
        last = usd;
    }
    // with the position open, what its margin holds is not offered twice
    let (core, _rx) = live_core(AccountMode::Unified, true);
    let sized = core.size_pct(&coin, 100.0, None, None).unwrap();
    let free = sized["available_usd"].as_f64().unwrap();
    assert!((free - (SPOT_USDC - MARGIN_USED)).abs() < 1e-9, "{free}");
}

/// LEDGER 265: PAPER with no wallet at all. The screen showed "Equity $10,000" and a size by "Risk %" answered "the account's equity is not known
/// yet"; so did the stress test. Both are counted from the equity on the screen, and in LIVE from the account's own.
#[test]
fn a_paper_desk_with_no_wallet_sizes_by_risk_from_the_equity_it_shows() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    assert_eq!(core.exec_mode, ExecMode::Paper);
    assert_eq!((core.user, core.account_value), (None, None));
    let by_risk = |core: &Core, size_by: SizeBy| {
        core.order_plan(&OrderPlanParams {
            coin: coin.clone(),
            is_buy: true,
            size_by,
            entry_px: Some(10.0),
            stop_px: Some(9.5),
            tp_px: None,
            maker: true,
            slippage_bps: None,
            leverage: Some(3.0),
        })
    };
    let shown = |core: &Core| {
        let state = pushed_state(core);
        let session = &state["session"];
        (
            session["account_value"].clone(),
            session["withdrawable"].clone(),
        )
    };
    let (equity, free) = shown(&core);
    assert_eq!(equity, json!(10_000.0));
    assert_eq!(free, json!(core.free_margin()));
    // 1% of what the screen shows is the same order as that many dollars of risk
    let plan = by_risk(&core, SizeBy::RiskPctEquity(1.0)).unwrap();
    assert_eq!(plan, by_risk(&core, SizeBy::RiskUsd(100.0)).unwrap());
    assert!(core.stress_test(None).is_ok());
    // a wallet whose balance is not read yet: nothing is sized from the paper account
    core.user = Some(Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap());
    assert!(by_risk(&core, SizeBy::RiskPctEquity(1.0)).is_err());
    assert_eq!(shown(&core).0, Value::Null);
    // out of PAPER: the account's own money, and words before it is read
    core.exec_mode = ExecMode::Live;
    assert_eq!(
        by_risk(&core, SizeBy::RiskPctEquity(1.0)).unwrap_err(),
        "the account's equity is not known yet"
    );
    core.account_value = Some(500.0);
    core.withdrawable = Some(500.0);
    assert_eq!(
        by_risk(&core, SizeBy::RiskPctEquity(1.0)).unwrap(),
        by_risk(&core, SizeBy::RiskUsd(5.0)).unwrap()
    );
}

/// Before any balance is read the answer is words, not a zero: nothing is sized from `$0`.
#[test]
fn an_unread_balance_is_said_not_sized_from_zero() {
    let (mut core, _rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    assert_eq!((core.account_value, core.withdrawable), (None, None));
    let refused = core
        .order_plan(&OrderPlanParams {
            coin: coin.clone(),
            is_buy: true,
            size_by: SizeBy::RiskPctEquity(2.0),
            entry_px: Some(10.0),
            stop_px: Some(9.5),
            tp_px: None,
            maker: true,
            slippage_bps: None,
            leverage: Some(3.0),
        })
        .unwrap_err();
    assert_eq!(refused, "the account's equity is not known yet");
    assert_eq!(
        core.size_pct(&coin, 50.0, None, None).unwrap_err(),
        "the account balance is not known yet"
    );
    let state = pushed_state(&core);
    assert!(state["session"]["account_value"].is_null());
}

/// `EQUITY %` copying: a follower's share is its equity over the leader's, both read as the
/// spot collateral; an equity that is zero or unknown gives no ratio at all (never a division
/// by zero).
#[test]
fn equity_share_copying_reads_unified_equities() {
    let follower = Follower {
        address: "0x00000000000000000000000000000000000000b1".into(),
        sizing: Sizing::Equity,
        max_order_usd: None,
        max_position_usd: None,
        kill_loss_usd: None,
        enabled: true,
    };
    let leader = equity_of(Some(&perps_state(false)), Some(&spot_state(0.0))).0;
    let own = Some(SPOT_USDC / 2.0);
    let ratio = ratio_of(&follower, leader, own).unwrap();
    assert!((ratio.value - 0.5).abs() < 1e-12, "{}", ratio.words);
    assert!(ratio.words.contains("$13.13"), "{}", ratio.words);
    for (leader, own) in [
        (Some(0.0), Some(5.0)),
        (Some(SPOT_USDC), Some(0.0)),
        (None, Some(5.0)),
        (Some(SPOT_USDC), None),
        (Some(f64::NAN), Some(5.0)),
    ] {
        match ratio_of(&follower, leader, own) {
            Err(words) => assert!(words.contains("not known yet"), "{words}"),
            Ok(ratio) => panic!("a ratio from {leader:?} / {own:?}: {}", ratio.value),
        }
    }
}
