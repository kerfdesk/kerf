// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's fee and audit arithmetic on what Hyperliquid mainnet really answered: the 77 fills,
//! the funding payments, `userFees`, `referral` and `userRateLimit` of one account on 2026-12-02
//! (ids and hashes replaced, no address). The expected totals were summed outside this crate,
//! straight from the exchange's strings.

use super::*;
use crate::journal::{JournalData, JournalEntry, JournalFill, JournalFunding};
use crate::tca::{tca, MarketFacts};

const SNAPSHOT: &str = include_str!("testdata/mainnet_fills_2026_12_02.json");

fn snapshot() -> Value {
    serde_json::from_str(SNAPSHOT).expect("the snapshot parses")
}

/// The account's exchange rates on that day (`userFees`): perp 4.5 / 1.5 bps, spot 7.0 / 4.0.
fn facts(coin: &str) -> Option<MarketFacts> {
    let spot = coin.starts_with('@');
    Some(MarketFacts {
        taker_rate: if spot { 0.0007 } else { 0.00045 },
        growth: false,
        spot,
    })
}

/// The fills as the core turns them into journal rows (`convert_fill`, then what
/// `route_user_fill` writes).
fn journal() -> JournalData {
    let snapshot = snapshot();
    let wire: Vec<UserFill> =
        serde_json::from_value(snapshot["fills"].clone()).expect("userFills parse as the stream's");
    let mut data = JournalData::default();
    for raw in wire {
        // the one spot pair of the snapshot is HYPE/USDC
        let base = if raw.coin.starts_with('@') {
            "HYPE"
        } else {
            ""
        };
        let realized = raw.closed_pnl.map(to_f64);
        let fill = convert_fill(raw, base);
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        data.fills.push(JournalEntry {
            fill: JournalFill {
                t_ms: fill.time_ms,
                tid: fill.tid,
                coin: fill.coin.clone(),
                name: fill.coin.clone(),
                owner: "manual".into(),
                is_buy: fill.is_buy,
                px,
                sz,
                notional_usd: px * sz,
                maker: !fill.crossed,
                fee_usd: fill.fee,
                builder_fee_usd: fill.builder_fee,
                realized_pnl_usd: realized,
                decision_px: None,
                trigger_px: None,
                open_px: None,
                spread_bps: None,
                est: None,
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            },
            m1: None,
            m5: None,
            m30: None,
        });
    }
    for row in snapshot["funding"].as_array().expect("funding rows") {
        let number = |key: &str| {
            row[key]
                .as_str()
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap()
        };
        data.funding.push(JournalFunding {
            t_ms: row["time"].as_u64().unwrap(),
            coin: row["coin"].as_str().unwrap().into(),
            name: row["coin"].as_str().unwrap().into(),
            usdc: number("usdc"),
            szi: number("szi"),
            rate: number("fundingRate"),
            shares: Vec::new(),
        });
    }
    data
}

fn near(a: f64, b: f64, eps: f64) -> bool {
    (a - b).abs() <= eps
}

/// The exchange's `fee` already holds the builder's share. The audit's totals are the exchange's:
/// nothing is taken off twice, and `realized - fees + funding` is the account's cash result.
#[test]
fn the_audit_totals_are_the_exchanges_own() {
    let expected = snapshot()["expected"].clone();
    let want = |key: &str| expected[key].as_f64().unwrap();
    let data = journal();
    assert_eq!(data.fills.len() as u64, expected["fills"].as_u64().unwrap());
    let audit = tca(&data, "all", 0, u64::MAX, &facts);
    assert!(
        near(audit.fees.paid_usd, want("fee_usd"), 1e-9),
        "{:?}",
        audit.fees
    );
    assert!(near(
        audit.fees.builder_paid_usd,
        want("builder_fee_usd"),
        1e-9
    ));
    assert!(near(
        audit.fees.maker_volume_usd,
        want("maker_volume_usd"),
        1e-6
    ));
    assert!(near(
        audit.fees.taker_volume_usd,
        want("taker_volume_usd"),
        1e-6
    ));
    assert!(
        near(audit.funding.net_usd, want("funding_usd"), 1e-12),
        "{:?}",
        audit.funding
    );
    assert_eq!(
        audit.adverse.maker_fills,
        expected["maker_fills"].as_u64().unwrap()
    );
    // cash: the sum the journal's CSV promises
    let realized: f64 = data
        .fills
        .iter()
        .filter_map(|e| e.fill.realized_pnl_usd)
        .sum();
    assert!(near(realized, want("closed_pnl_usd"), 1e-9));
    let cash = realized - audit.fees.paid_usd + audit.funding.net_usd;
    let exchange = want("closed_pnl_usd") - want("fee_usd") + want("funding_usd");
    assert!(near(cash, exchange, 1e-9), "{cash} against {exchange}");
    // a fee in tokens (a spot buy paid in HYPE) is counted in dollars at the fill's price, once
    let in_kind = snapshot()["fills"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["feeToken"] != "USDC")
        .count();
    assert_eq!(in_kind, 4);
}

/// Fill by fill: the fee less the builder's share is the exchange's rate of that account (maker
/// or taker, perp or spot) to a hundredth of a basis point, and the builder's share is KERF's
/// 0.5 bps where the fill carried one. A builder fee taken off a second time would show here as
/// a rate 0.5 bps too low.
#[test]
fn every_fill_pays_the_exchange_rate_plus_the_builder_fee_once() {
    let data = journal();
    let mut with_builder = 0;
    for entry in &data.fills {
        let fill = &entry.fill;
        let (fee, builder) = (fill.fee_usd.unwrap(), fill.builder_fee_usd.unwrap_or(0.0));
        assert!(builder >= 0.0 && builder <= fee, "tid {}", fill.tid);
        let spot = fill.coin.starts_with('@');
        let exchange_bps = (fee - builder) / fill.notional_usd * 10_000.0;
        let want = match (spot, fill.maker) {
            (false, false) => 4.5,
            (false, true) => 1.5,
            (true, false) => 7.0,
            (true, true) => 4.0,
        };
        // the exchange rounds a fee to 8 decimals: on a $10 fill that is under 0.01 bps
        assert!(
            near(exchange_bps, want, 0.011),
            "tid {} {}: {exchange_bps} bps against {want}",
            fill.tid,
            fill.coin
        );
        if fill.builder_fee_usd.is_some() {
            with_builder += 1;
            let builder_bps = builder / fill.notional_usd * 10_000.0;
            assert!(
                near(builder_bps, 0.5, 0.011),
                "tid {}: {builder_bps}",
                fill.tid
            );
        }
    }
    assert_eq!(with_builder, 71);
}

/// The fee tier from the exchange's real answers: 14-day volume of a few hundred dollars, no
/// referral, cumulative volume $939.72 - Standard, 0.5 bps (growth-mode HIP-3: 0.2).
#[test]
fn the_fee_tier_of_the_real_answers_is_standard() {
    let snapshot = snapshot();
    let vol = fee_desk::parse_vol_14d(&snapshot["userFees"]).expect("daily volumes");
    let days = snapshot["userFees"]["dailyUserVlm"].as_array().unwrap();
    let by_hand: f64 = days
        .iter()
        .rev()
        .take(14)
        .map(|d| {
            d["userCross"].as_str().unwrap().parse::<f64>().unwrap()
                + d["userAdd"].as_str().unwrap().parse::<f64>().unwrap()
        })
        .sum();
    assert!(near(vol, by_hand, 1e-9));
    assert!(vol > 0.0 && vol < 25_000_000.0);
    let (code, cum) = fee_desk::parse_referral(&snapshot["referral"]).expect("a referral answer");
    assert_eq!(code, None);
    assert!(near(cum, 939.72, 1e-9));
    use hl_core::builder::{effective_builder_f, VipTier};
    assert_eq!(VipTier::of(vol), VipTier::Standard);
    assert_eq!(effective_builder_f(vol, false, cum, false), Some(5));
    assert_eq!(effective_builder_f(vol, false, cum, true), Some(2));
    // the same account bound to KERF's code is still Standard: the waiver starts at Pro
    assert_eq!(effective_builder_f(vol, true, cum, false), Some(5));
    // and the ladder above it, on the published thresholds
    assert_eq!(
        effective_builder_f(25_000_000.0, false, cum, false),
        Some(2)
    );
    assert_eq!(effective_builder_f(25_000_000.0, true, cum, false), None);
    assert_eq!(
        effective_builder_f(100_000_000.0, false, cum, false),
        Some(1)
    );
    assert_eq!(
        effective_builder_f(100_000_000.0, true, 1_000_000_000.0, false),
        Some(1)
    );
    // the request budget of the same moment: cap = 10,000 + the cumulative volume, whole dollars
    let rate = &snapshot["userRateLimit"];
    let (used, cap) = (
        rate["nRequestsUsed"].as_u64().unwrap(),
        rate["nRequestsCap"].as_u64().unwrap(),
    );
    assert_eq!(cap, 10_000 + cum.floor() as u64);
    let mut limiter = hl_core::ratelimit::ActionLimiter::new();
    limiter.set_budget_at(used, cap, 1);
    let view = limiter.view(2);
    assert_eq!(view.budget_left, Some(cap - used));
    assert_eq!(view.reserve, ((cap - used) as f64 * 0.15).ceil() as u64);
    assert_eq!(view.state, "ok");
}

/// Breakeven on the real opening fills: with the fee each one really paid on the way in (maker or
/// taker, the builder's share inside it) and the account's taker rate plus KERF's 0.5 bps on the
/// way out, the stop is a price of the market's grid at which the round trip loses nothing, and
/// one tick nearer the entry it would lose: the right side for a long and for a short, rounded
/// toward profit and by no more than a tick.
#[test]
fn breakeven_of_the_real_entries_covers_the_round_trip_and_not_a_tick_more() {
    use hl_core::px::{Grid, Round};
    use hl_engines::bracket::breakeven_level;
    let sz_decimals = |coin: &str| match coin {
        "BTC" => 5,
        "ETH" => 4,
        _ => 2, // HYPE, SOL
    };
    let exit_fee = 0.00045 + 0.00005;
    let (mut longs, mut shorts) = (0, 0);
    for entry in &journal().fills {
        let fill = &entry.fill;
        if fill.coin.starts_with('@') || fill.realized_pnl_usd.is_some_and(|pnl| pnl != 0.0) {
            continue;
        }
        // an opening fill: a buy opens a long, a sell a short
        let is_long = fill.is_buy;
        let entry_fee = fill.fee_usd.unwrap() / fill.notional_usd;
        let grid = Grid::perp(sz_decimals(&fill.coin));
        let be = breakeven_level(is_long, fill.px, entry_fee, exit_fee, grid).unwrap();
        let stop = px::from_f64(be.stop_px);
        assert!(px::is_valid_px(stop, grid), "{} {}", fill.coin, be.stop_px);
        let side = if is_long { 1.0 } else { -1.0 };
        let net = |stop: f64| {
            side * (stop - fill.px) * fill.sz
                - fill.px * fill.sz * entry_fee
                - stop * fill.sz * exit_fee
        };
        assert!(
            net(be.stop_px) >= -1e-12,
            "{} loses at its breakeven",
            fill.coin
        );
        let tick = to_f64(px::tick_at(stop, grid));
        assert!(
            net(be.stop_px - side * tick) < 0.0,
            "{}: a tick nearer the entry would already cover the fees",
            fill.coin
        );
        assert!(if is_long {
            be.stop_px > fill.px
        } else {
            be.stop_px < fill.px
        });
        let exact = if is_long {
            fill.px * (1.0 + entry_fee) / (1.0 - exit_fee)
        } else {
            fill.px * (1.0 - entry_fee) / (1.0 + exit_fee)
        };
        let mode = if is_long { Round::Up } else { Round::Down };
        assert_eq!(
            stop,
            px::round_px(px::from_f64(exact).round_dp(9), grid, mode)
        );
        if is_long {
            longs += 1;
        } else {
            shorts += 1;
        }
    }
    assert!(longs >= 10 && shorts >= 5, "{longs} longs, {shorts} shorts");
}

/// A share of a position on the lot of its market: 25 % and 50 % are cut down to the lot, a share
/// that rounds to nothing is refused with the way out, and a share worth less than the exchange's
/// $10 is refused before it is sent - on the sizes and prices of the real fills.
#[test]
fn partial_closes_of_real_sizes_respect_the_lot_and_the_minimum() {
    for entry in &journal().fills {
        let fill = &entry.fill;
        if fill.coin.starts_with('@') {
            continue;
        }
        let decimals = match fill.coin.as_str() {
            "BTC" => 5,
            "ETH" => 4,
            _ => 2,
        };
        let position = px::from_f64(fill.sz);
        for fraction in [0.25, 0.5] {
            match close_size(position, fraction, decimals) {
                Ok(size) => {
                    assert!(size > Decimal::ZERO && size <= position);
                    assert_eq!(size, px::round_sz(size, decimals), "on the lot");
                    assert!(position * px::from_f64(fraction) - size < px::lot(decimals));
                    // worth under $10 and not the whole position: refused here, not by the exchange
                    let worth = to_f64(size) * fill.px;
                    let allowed = partial_close_allowed(fraction, size, position, fill.px);
                    assert_eq!(allowed.is_ok(), worth >= 10.0, "{} {worth}", fill.coin);
                }
                Err(why) => assert!(why.contains("close 100%"), "{why}"),
            }
        }
        assert_eq!(close_size(position, 1.0, decimals).unwrap(), position);
    }
}

/// My Fills: the exchange's list merged with the session's own record of the same fills (the same
/// trade ids, and again with the trade id lost so only order, time, price and size match) lists
/// every real fill once, with the fee in dollars and the closed P&L of the exchange's row.
#[test]
fn the_real_fills_merge_with_the_sessions_copy_without_a_duplicate() {
    use fill_history_desk::{merge, parse_row};
    let snapshot = snapshot();
    let rows: Vec<_> = snapshot["fills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|raw| parse_row(raw).expect("a real fill parses"))
        .collect();
    assert_eq!(rows.len(), 77);
    let mut coins: Vec<String> = rows.iter().map(|r| r.coin.clone()).collect();
    coins.sort();
    coins.dedup();
    let (mut listed, mut fee, mut closed) = (0, 0.0, 0.0);
    for coin in &coins {
        // the session's copy: the same fills, as the stream gave them
        let same = merge(coin, &rows, &rows, 1_000);
        // and a copy whose trade ids are not the exchange's (an older journal row)
        let renumbered: Vec<_> = rows
            .iter()
            .map(|r| {
                let mut row = r.clone();
                row.tid += 900_000;
                row
            })
            .collect();
        let by_order = merge(coin, &rows, &renumbered, 1_000);
        let of_coin = rows.iter().filter(|r| &r.coin == coin).count();
        assert_eq!(same.rows.len(), of_coin, "{coin}: by trade id");
        assert_eq!(
            by_order.rows.len(),
            of_coin,
            "{coin}: by order, time, price and size"
        );
        assert!(same.rows.iter().all(|r| r.session) && by_order.rows.iter().all(|r| r.session));
        assert!(same.rows.windows(2).all(|w| w[0].t_ms <= w[1].t_ms));
        listed += same.rows.len();
        fee += same.rows.iter().map(|r| r.fee_usd).sum::<f64>();
        closed += same.rows.iter().map(|r| r.closed_pnl).sum::<f64>();
    }
    let expected = &snapshot["expected"];
    assert_eq!(listed, 77);
    assert!(near(fee, expected["fee_usd"].as_f64().unwrap(), 1e-9));
    assert!(near(
        closed,
        expected["closed_pnl_usd"].as_f64().unwrap(),
        1e-9
    ));
}
