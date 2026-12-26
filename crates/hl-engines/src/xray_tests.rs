// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use rust_decimal::Decimal;
use serde_json::json;
use std::str::FromStr;

fn addr(n: u8) -> Address {
    let mut bytes = [0u8; 20];
    bytes[19] = n;
    bytes[0] = 0xab;
    Address(bytes)
}

fn wide_addr(n: u32) -> Address {
    let mut bytes = [0u8; 20];
    bytes[16..].copy_from_slice(&n.to_be_bytes());
    bytes[0] = 0xcd;
    Address(bytes)
}

/// A print of `coin`: `taker` bought (`buy`) or sold `sz` at `px` against `maker`'s resting order.
#[allow(clippy::too_many_arguments)]
fn print(
    coin: &str,
    buy: bool,
    px: f64,
    sz: f64,
    time: u64,
    tid: u64,
    taker: Address,
    maker: Address,
) -> Trade {
    let users = if buy { [taker, maker] } else { [maker, taker] };
    Trade {
        coin: coin.into(),
        side: if buy { "B" } else { "A" }.into(),
        px: Decimal::from_str(&format!("{px}")).unwrap(),
        sz: Decimal::from_str(&format!("{sz}")).unwrap(),
        time,
        tid,
        users: Some(users),
    }
}

fn account(value: f64, positions: &[(&str, f64, f64, Option<f64>)]) -> Value {
    json!({
        "marginSummary": { "accountValue": value.to_string() },
        "assetPositions": positions.iter().map(|(coin, szi, px, liq)| json!({
            "type": "oneWay",
            "position": {
                "coin": coin,
                "szi": szi.to_string(),
                "entryPx": px.to_string(),
                "positionValue": (szi.abs() * px).to_string(),
                "liquidationPx": liq.map(|l| l.to_string()),
                "leverage": { "type": "cross", "value": 5 },
                "unrealizedPnl": "0.0",
            }
        })).collect::<Vec<_>>(),
        "time": 1,
    })
}

fn scanner() -> Xray {
    let mut xray = Xray::new(XrayConfig {
        min_print_usd: 100_000.0,
        ..XrayConfig::default()
    });
    xray.follow(["BTC".to_string(), "ETH".to_string()], 0);
    xray
}

/// Answers the next read (sending whatever `answer` makes of it); `None` when nothing is due.
fn serve(
    xray: &mut Xray,
    now: u64,
    answer: impl FnOnce(&XrayRequest) -> Result<Value, ReadError>,
) -> Option<XrayRequest> {
    let request = xray.next_request(now)?;
    let reply = answer(&request);
    xray.on_answer(request.clone(), reply, now);
    Some(request)
}

#[test]
fn every_change_of_a_position_has_its_name() {
    use Intent::*;
    let cases = [
        (0.0, 2.0, Some(OpenLong)),
        (0.0, -2.0, Some(OpenShort)),
        (2.0, 3.0, Some(AddLong)),
        (2.0, 1.0, Some(CloseLong)),
        (2.0, 0.0, Some(CloseLong)),
        (2.0, -1.0, Some(Flip)),
        (-2.0, -3.0, Some(AddShort)),
        (-2.0, -1.0, Some(CloseShort)),
        (-2.0, 0.0, Some(CloseShort)),
        (-2.0, 1.0, Some(Flip)),
        (2.0, 2.0, None),
        (0.0, 0.0, None),
        (f64::NAN, 1.0, None),
    ];
    for (before, after, want) in cases {
        assert_eq!(classify(before, after, 1e-9), want, "{before} -> {after}");
    }
    // within eps of flat counts as flat
    assert_eq!(classify(1e-12, 1.0, 1e-9), Some(OpenLong));
    assert_eq!(classify(2.0, -1e-12, 1e-9), Some(CloseLong));
    assert_eq!(Flip.label(), "FLIP / REVERSE");
    assert_eq!(serde_json::to_value(AddShort).unwrap(), "add_short");
}

#[test]
fn a_liquidation_needs_the_price_at_the_liquidation_price() {
    // a long liquidated at 95: the price went to 94.9 and the position is gone
    assert!(liquidated(10.0, 0.0, Some(95.0), 94.9, 101.0));
    assert!(liquidated(10.0, 4.0, Some(95.0), 95.0, 101.0), "partial");
    assert!(
        !liquidated(10.0, 0.0, Some(95.0), 95.1, 101.0),
        "closed above it"
    );
    assert!(!liquidated(10.0, 12.0, Some(95.0), 90.0, 101.0), "grew");
    assert!(
        !liquidated(10.0, -2.0, Some(95.0), 90.0, 101.0),
        "a flip is a trade"
    );
    assert!(
        !liquidated(10.0, 0.0, None, 1.0, 101.0),
        "no liquidation price"
    );
    // a short liquidated at 105
    assert!(liquidated(-3.0, 0.0, Some(105.0), 99.0, 105.2));
    assert!(!liquidated(-3.0, 0.0, Some(105.0), 99.0, 104.0));
    assert!(
        !liquidated(-3.0, 0.0, Some(105.0), 0.0, 0.0),
        "no price seen"
    );
}

/// The scanner's budget is a hard ceiling: never more than `per_min` weight in any minute, reads
/// spaced evenly, and every 429 doubles the pause up to ten minutes.
#[test]
fn the_budget_holds_in_every_minute() {
    for per_min in [
        MIN_BUDGET_PER_MIN,
        180,
        DEFAULT_BUDGET_PER_MIN,
        MAX_BUDGET_PER_MIN,
    ] {
        let mut budget = WeightBudget::new(per_min);
        let mut taken = Vec::new();
        let mut now = 1_000u64;
        let mut seed = 0x9e37_79b9_7f4a_7c15u64 ^ per_min as u64;
        for _ in 0..20_000 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            now += seed % 900;
            if budget.try_take(now, CHECK_WEIGHT).is_ok() {
                taken.push(now);
            }
        }
        // any 60 s window holds at most per_min / 20 reads
        let most = (per_min / CHECK_WEIGHT) as usize;
        for (i, start) in taken.iter().enumerate() {
            let inside = taken[i..]
                .iter()
                .take_while(|t| **t < start + 60_000)
                .count();
            assert!(inside <= most, "{per_min}: {inside} reads in a minute");
        }
        let spacing = 60_000 * CHECK_WEIGHT as u64 / per_min as u64;
        assert!(taken.windows(2).all(|w| w[1] - w[0] >= spacing));
        // the budget is used, not starved
        let minutes = (now - 1_000) as f64 / 60_000.0;
        assert!(
            taken.len() as f64 >= minutes * most as f64 * 0.8,
            "{per_min}: {} reads in {minutes:.0} min",
            taken.len()
        );
    }
    // out of range asks are clamped
    assert_eq!(WeightBudget::new(5_000).per_min(), MAX_BUDGET_PER_MIN);
    assert_eq!(WeightBudget::new(0).per_min(), MIN_BUDGET_PER_MIN);
}

#[test]
fn rate_limits_pause_the_scanner_longer_each_time() {
    let mut budget = WeightBudget::new(240);
    assert_eq!(budget.on_rate_limited(10_000), BACKOFF_FIRST_MS);
    assert_eq!(budget.try_take(10_000 + 29_999, 20), Err(1));
    assert!(budget.try_take(40_000, 20).is_ok());
    assert_eq!(budget.on_rate_limited(41_000), 2 * BACKOFF_FIRST_MS);
    let mut pause = 0;
    for i in 0..10 {
        pause = budget.on_rate_limited(50_000 + i);
    }
    assert_eq!(pause, BACKOFF_MAX_MS);
    // a quiet spell long enough starts over
    let later = 50_010 + BACKOFF_MAX_MS * 3 + 1;
    budget.on_answered(later);
    assert_eq!(budget.on_rate_limited(later), BACKOFF_FIRST_MS);
    // the host may ask for the room
    let mut budget = WeightBudget::new(240);
    budget.yield_until(5_000);
    assert_eq!(budget.try_take(1_000, 20), Err(4_000));
    assert_eq!(budget.paused_until(1_000), Some(5_000));
    assert!(budget.try_take(5_000, 20).is_ok());
}

#[test]
fn prints_of_one_taker_order_make_one_row() {
    let mut xray = scanner();
    let whale = addr(1);
    // one buy order of 2.0 BTC filled against three makers, plus a retail print
    let trades = vec![
        print("BTC", true, 60_000.0, 0.5, 100, 1, whale, addr(10)),
        print("BTC", true, 60_010.0, 0.8, 100, 2, whale, addr(11)),
        print("BTC", true, 60_020.0, 0.7, 100, 3, whale, addr(10)),
        print("BTC", true, 60_020.0, 0.01, 100, 4, addr(2), addr(10)),
        print("BTC", false, 60_000.0, 0.1, 100, 5, addr(3), addr(12)),
    ];
    xray.on_trades(&trades, 1_000);
    let rows: Vec<&XrayRow> = xray.rows(10).collect();
    assert_eq!(rows.len(), 1, "the small prints are not rows");
    let row = rows[0];
    assert_eq!((row.taker, row.buy, row.prints), (whale, true, 3));
    assert!((row.sz - 2.0).abs() < 1e-12);
    let vwap = (60_000.0 * 0.5 + 60_010.0 * 0.8 + 60_020.0 * 0.7) / 2.0;
    assert!((row.px - vwap).abs() < 1e-6, "{}", row.px);
    assert_eq!(row.maker, Some(addr(10)), "the largest maker");
    assert!((row.maker_usd - (30_000.0 + 60_020.0 * 0.7)).abs() < 1e-6);
    assert_eq!(
        (row.intent, row.confirmed),
        (None, false),
        "unknown account"
    );
    // the rest of the same order in the next frame joins the row
    xray.on_trades(
        &[print("BTC", true, 60_030.0, 1.0, 100, 6, whale, addr(13))],
        1_010,
    );
    let row = xray.rows(1).next().unwrap();
    assert_eq!(row.prints, 4);
    assert!((row.sz - 3.0).abs() < 1e-12);
    // spot pairs and prints without parties are not looked into
    let mut spot = print("@107", true, 30.0, 100_000.0, 200, 7, whale, addr(10));
    xray.on_trades(std::slice::from_ref(&spot), 1_020);
    spot.coin = "BTC".into();
    spot.users = None;
    xray.on_trades(&[spot], 1_020);
    assert_eq!(xray.rows(10).count(), 1);
}

/// Unknown taker: the read after the order says what it was. Known taker: the row is labelled at
/// once from the last read and the prints since, then confirmed by the next read.
#[test]
fn intent_is_estimated_then_confirmed() {
    let mut xray = scanner();
    let whale = addr(1);
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 100, 1, whale, addr(9))],
        1_000,
    );
    // the read waits until the order is in the account
    assert_eq!(xray.next_request(1_000), None);
    let read = serve(&mut xray, 1_000 + CONFIRM_AFTER_MS, |r| {
        assert_eq!(
            *r,
            XrayRequest::Clearinghouse {
                address: whale,
                dex: String::new()
            }
        );
        assert_eq!(r.body()["type"], "clearinghouseState");
        Ok(account(
            2_000_000.0,
            &[("BTC", 3.0, 60_000.0, Some(41_000.0))],
        ))
    });
    assert!(read.is_some());
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!((row.intent, row.confirmed), (Some(Intent::OpenLong), true));
    assert_eq!((row.before_szi, row.after_szi), (Some(0.0), Some(3.0)));
    assert_eq!(row.tag.as_deref(), Some("whale"), "tagged once known");

    // a small sell of the whale moves the estimate; then a large sell flips it
    let t = 20_000;
    xray.on_trades(
        &[print("BTC", false, 60_100.0, 0.5, 200, 2, whale, addr(9))],
        t,
    );
    xray.on_trades(
        &[print("BTC", false, 60_100.0, 4.0, 300, 3, whale, addr(9))],
        t + 10,
    );
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!(row.tag.as_deref(), Some("whale"));
    assert_eq!((row.before_szi, row.after_szi), (Some(2.5), Some(-1.5)));
    assert_eq!((row.intent, row.confirmed), (Some(Intent::Flip), false));
    // the next read agrees: confirmed as estimated
    let at = t + 10 + CONFIRM_AFTER_MS;
    serve(&mut xray, at, |_| {
        Ok(account(
            2_000_000.0,
            &[("BTC", -1.5, 60_100.0, Some(80_000.0))],
        ))
    })
    .unwrap();
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!((row.intent, row.confirmed), (Some(Intent::Flip), true));

    // a read that disagrees (prints the scanner did not see) is measured against the read
    let t = at + 60_000;
    xray.on_trades(
        &[print("BTC", false, 60_000.0, 2.0, 400, 4, whale, addr(9))],
        t,
    );
    assert_eq!(xray.rows(1).next().unwrap().intent, Some(Intent::AddShort));
    serve(&mut xray, t + CONFIRM_AFTER_MS, |_| {
        Ok(account(
            2_000_000.0,
            &[("BTC", 1.0, 60_000.0, Some(30_000.0))],
        ))
    })
    .unwrap();
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!((row.before_szi, row.after_szi), (Some(3.0), Some(1.0)));
    assert_eq!((row.intent, row.confirmed), (Some(Intent::CloseLong), true));
}

/// The read lands between two frames of one order: the exchange had filled all of it, so the rest
/// of the order arriving later is already in the read. The row is measured against the whole
/// order, and the later prints are not a move since the read.
#[test]
fn a_read_between_the_frames_of_one_order_measures_the_whole_order() {
    let mut xray = scanner();
    let whale = addr(1);
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 2.0, 100, 1, whale, addr(9))],
        1_000,
    );
    let at = 1_000 + CONFIRM_AFTER_MS;
    serve(&mut xray, at, |_| {
        Ok(account(
            2_000_000.0,
            &[("BTC", 3.0, 60_000.0, Some(40_000.0))],
        ))
    })
    .unwrap();
    // the order's last print, same time, same taker and side, after the read
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 1.0, 100, 2, whale, addr(8))],
        at + 50,
    );
    let rows: Vec<XrayRow> = xray.rows(10).cloned().collect();
    assert_eq!(rows.len(), 1, "one order, one row");
    let row = &rows[0];
    assert_eq!((row.sz, row.prints), (3.0, 2));
    assert_eq!((row.before_szi, row.after_szi), (Some(0.0), Some(3.0)));
    assert_eq!((row.intent, row.confirmed), (Some(Intent::OpenLong), true));
    // the next order is estimated from the read, not from the read plus those prints again
    xray.on_trades(
        &[print("BTC", true, 60_100.0, 2.0, 300, 3, whale, addr(9))],
        at + 5_000,
    );
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!((row.before_szi, row.after_szi), (Some(3.0), Some(5.0)));
    assert_eq!((row.intent, row.confirmed), (Some(Intent::AddLong), false));
}

#[test]
fn a_position_gone_through_its_liquidation_price_is_a_liquidation() {
    let mut xray = scanner();
    let whale = addr(1);
    xray.on_trades(
        &[print("ETH", true, 3_000.0, 100.0, 100, 1, whale, addr(9))],
        1_000,
    );
    serve(&mut xray, 1_000 + CONFIRM_AFTER_MS, |_| {
        Ok(account(
            400_000.0,
            &[("ETH", 100.0, 3_000.0, Some(2_900.0))],
        ))
    })
    .unwrap();
    // the price falls through 2,900 on other accounts' prints; the whale's long is closed by the
    // liquidation engine with an order of its own
    let t = 60_000;
    xray.on_trades(
        &[print("ETH", false, 2_899.0, 1.0, 500, 2, addr(5), addr(6))],
        t,
    );
    xray.on_trades(
        &[print("ETH", false, 2_898.0, 100.0, 501, 3, whale, addr(7))],
        t + 1,
    );
    assert_eq!(xray.rows(1).next().unwrap().intent, Some(Intent::CloseLong));
    serve(&mut xray, t + 1 + CONFIRM_AFTER_MS, |_| {
        Ok(account(0.0, &[]))
    })
    .unwrap();
    let row = xray.rows(1).next().unwrap().clone();
    assert_eq!(
        (row.intent, row.confirmed),
        (Some(Intent::Liquidation), true)
    );
}

/// Watched wallets: position changes between reads show even without a print in front of the
/// scanner (another market), labelled with the watch list's name.
#[test]
fn watched_wallets_show_position_changes_between_reads() {
    let mut xray = scanner();
    let fund = addr(7);
    let mut config = xray.config().clone();
    config.watch.push(WatchEntry {
        address: fund,
        label: "Fund A".into(),
        kind: WatchKind::Whale,
        added_ms: 0,
        alert_next: false,
    });
    xray.configure(config, 0);
    serve(&mut xray, 0, |r| {
        assert!(matches!(r, XrayRequest::Clearinghouse { address, .. } if *address == fund));
        Ok(account(900_000.0, &[("SOL", 1_000.0, 150.0, Some(120.0))]))
    })
    .unwrap();
    assert_eq!(
        xray.rows(10).count(),
        0,
        "the first read has nothing to compare"
    );
    // a minute later it is read again (TTL of a watched wallet): it added SOL elsewhere
    xray.on_tick(TTL_WATCHED_MS);
    serve(&mut xray, TTL_WATCHED_MS, |_| {
        Ok(account(
            900_000.0,
            &[
                ("SOL", 1_500.0, 150.0, Some(110.0)),
                ("ETH", -10.0, 3_000.0, None),
            ],
        ))
    })
    .unwrap();
    let rows: Vec<XrayRow> = xray.rows(10).cloned().collect();
    assert_eq!(rows.len(), 2);
    let sol = rows.iter().find(|r| r.coin == "SOL").unwrap();
    assert_eq!(sol.source, RowSource::Read);
    assert_eq!(sol.intent, Some(Intent::AddLong));
    assert!((sol.sz - 500.0).abs() < 1e-9 && sol.buy);
    assert_eq!(sol.tag.as_deref(), Some("Fund A"));
    let eth = rows.iter().find(|r| r.coin == "ETH").unwrap();
    assert_eq!(eth.intent, Some(Intent::OpenShort));
    assert!(!eth.buy);
    // a small order of a watched wallet is shown too
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 0.1, 9, 9, fund, addr(9))],
        TTL_WATCHED_MS + 1,
    );
    assert_eq!(xray.rows(1).next().unwrap().tag.as_deref(), Some("Fund A"));
    let whales = xray.whales("SOL", 10);
    assert_eq!(whales[0].address, fund);
    assert_eq!(whales[0].position.as_ref().unwrap().szi, 1_500.0);
    assert_eq!(whales[0].positions, 2);
}

#[test]
fn a_watched_vault_is_read_through_its_members() {
    let mut xray = scanner();
    let hlp = addr(0xdf);
    let mut config = xray.config().clone();
    config.watch.push(WatchEntry {
        address: hlp,
        label: String::new(),
        kind: WatchKind::Vault,
        added_ms: 0,
        alert_next: false,
    });
    xray.configure(config, 0);
    serve(&mut xray, 0, |r| {
        assert_eq!(*r, XrayRequest::Vault { address: hlp });
        assert_eq!(r.body()["type"], "vaultDetails");
        Ok(json!({
            "name": "Hyperliquidity Provider (HLP)",
            "relationship": { "type": "parent", "data": { "childAddresses": [addr(1), addr(2)] } }
        }))
    })
    .unwrap();
    // the vault account and both members are read, each within the budget
    let mut read = Vec::new();
    let mut now = 0;
    while read.len() < 3 && now < 120_000 {
        now += 500;
        if let Some(r) = serve(&mut xray, now, |_| {
            Ok(account(1e7, &[("BTC", -50.0, 60_000.0, Some(90_000.0))]))
        }) {
            read.push(r);
        }
    }
    assert_eq!(read.len(), 3, "{read:?}");
    let labels: Vec<Option<String>> = xray
        .whales("BTC", 10)
        .into_iter()
        .map(|w| w.label)
        .collect();
    assert!(
        labels.contains(&Some("Hyperliquidity Provider (HLP)".into())),
        "{labels:?}"
    );
    assert!(
        labels.contains(&Some("Hyperliquidity Provider (HLP) · 2".into())),
        "{labels:?}"
    );
    let member = xray
        .whales("BTC", 10)
        .into_iter()
        .find(|w| w.address == addr(1))
        .unwrap();
    assert_eq!(member.vault, Some(hlp));
    // no longer watched: the members are nobody's any more
    let mut config = xray.config().clone();
    config.watch.clear();
    xray.configure(config, now);
    assert!(xray.whales("BTC", 10).iter().all(|w| w.label.is_none()));
}

#[test]
fn reads_follow_priority_within_the_budget() {
    let mut xray = scanner();
    // a known whale due for a refresh, a watched wallet, an unknown taker, a known taker
    let known = addr(1);
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 2.0, 1, 1, known, addr(9))],
        0,
    );
    serve(&mut xray, CONFIRM_AFTER_MS, |_| {
        Ok(account(1e6, &[("BTC", 2.0, 60_000.0, None)]))
    })
    .unwrap();
    let start = 400_000;
    xray.on_tick(start); // the whale's 5-minute refresh is due
    let mut config = xray.config().clone();
    config.watch.push(WatchEntry {
        address: addr(2),
        label: "w".into(),
        kind: WatchKind::Whale,
        added_ms: start,
        alert_next: false,
    });
    xray.configure(config, start);
    xray.on_trades(
        &[print("BTC", false, 60_000.0, 3.0, 2, 2, addr(3), addr(9))],
        start,
    );
    xray.on_trades(
        &[print("BTC", false, 60_000.0, 3.0, 3, 3, known, addr(9))],
        start,
    );
    let mut order = Vec::new();
    let mut now = start + CONFIRM_AFTER_MS;
    while order.len() < 4 && now < start + 120_000 {
        if let Some(XrayRequest::Clearinghouse { address, .. }) =
            serve(&mut xray, now, |_| Ok(account(1e6, &[])))
        {
            order.push(address);
        }
        now += 250;
    }
    // the refresh of `known` merged into its confirm; the maker of the large orders (addr 9) is
    // read last, with the budget nothing else needed
    assert_eq!(order, vec![known, addr(2), addr(3), addr(9)]);
    assert_eq!(xray.status(now).stats.idle_reads, 1);
    // reads are spaced by the budget: 200 weight a minute = one read every 6 s
    let status = xray.status(now);
    assert!(status.used_last_min <= DEFAULT_BUDGET_PER_MIN, "{status:?}");
}

#[test]
fn a_rate_limit_stops_reading_and_the_read_comes_back() {
    let mut xray = scanner();
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 2.0, 1, 1, addr(1), addr(9))],
        0,
    );
    let request = serve(&mut xray, CONFIRM_AFTER_MS, |_| Err(ReadError::RateLimited)).unwrap();
    let status = xray.status(CONFIRM_AFTER_MS);
    assert_eq!(status.stats.rate_limited, 1);
    assert_eq!(
        status.paused_until,
        Some(CONFIRM_AFTER_MS + BACKOFF_FIRST_MS)
    );
    assert!(status.stats.last_error.unwrap().contains("429"));
    for t in (CONFIRM_AFTER_MS..CONFIRM_AFTER_MS + BACKOFF_FIRST_MS).step_by(1_000) {
        assert_eq!(xray.next_request(t), None, "{t}");
    }
    assert_eq!(
        xray.next_request(CONFIRM_AFTER_MS + BACKOFF_FIRST_MS),
        Some(request)
    );
    // the host's own 429s make the scanner yield
    let mut xray = scanner();
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 2.0, 1, 1, addr(1), addr(9))],
        0,
    );
    xray.yield_until(60_000);
    assert_eq!(xray.next_request(30_000), None);
    assert!(xray.next_request(60_000).is_some());
    // one read at a time
    assert_eq!(xray.next_request(70_000), None);
}

#[test]
fn magnets_cluster_liquidation_prices() {
    let mut xray = scanner();
    let positions: [(u8, f64, f64); 6] = [
        // (who, BTC size, liquidation price)
        (1, 10.0, 57_000.0),
        (2, 5.0, 57_050.0),  // 9 bps from the first: same zone
        (3, 2.0, 55_000.0),  // its own zone
        (4, -8.0, 63_000.0), // a short above
        (5, 3.0, 61_000.0),  // a long liquidated above the price: stale, left out
        (6, 2.0, 30_000.0),  // too far
    ];
    for (who, szi, _) in positions {
        xray.on_trades(
            &[print(
                "BTC",
                szi > 0.0,
                60_000.0,
                szi.abs(),
                who as u64,
                who as u64,
                addr(who),
                addr(99),
            )],
            0,
        );
    }
    let mut now = CONFIRM_AFTER_MS;
    let mut served = 0;
    while served < positions.len() && now < 300_000 {
        if let Some(XrayRequest::Clearinghouse { address, .. }) = xray.next_request(now).clone() {
            let (_, szi, liq) = positions.iter().find(|p| addr(p.0) == address).unwrap();
            xray.on_answer(
                XrayRequest::Clearinghouse {
                    address,
                    dex: String::new(),
                },
                Ok(account(1e6, &[("BTC", *szi, 60_000.0, Some(*liq))])),
                now,
            );
            served += 1;
        }
        now += 500;
    }
    assert_eq!(served, positions.len());
    let magnets = xray.magnets("BTC", 60_000.0, now);
    assert_eq!(magnets.len(), 3, "{magnets:#?}");
    let (low, cluster, short) = (&magnets[0], &magnets[1], &magnets[2]);
    assert_eq!((low.side, low.wallets), ("long", 1));
    assert_eq!(
        (cluster.side, cluster.wallets, cluster.lo, cluster.hi),
        ("long", 2, 57_000.0, 57_050.0)
    );
    let weighted = (57_000.0 * 10.0 + 57_050.0 * 5.0) / 15.0;
    assert!((cluster.px - weighted).abs() < 1e-6);
    assert!((cluster.notional_usd - 15.0 * 60_000.0).abs() < 1e-6);
    assert!((cluster.distance_bps - (weighted / 60_000.0 - 1.0) * 10_000.0).abs() < 1e-9);
    assert_eq!((short.side, short.wallets), ("short", 1));
    assert!(short.distance_bps > 0.0);
    // positions read long ago are not shown
    assert!(xray
        .magnets("BTC", 60_000.0, now + MAGNET_MAX_AGE_MS + 1)
        .is_empty());
    assert!(xray.magnets("BTC", f64::NAN, now).is_empty());
    assert!(xray.magnets("ETH", 3_000.0, now).is_empty());
}

/// Orders below the tape's limit leave their takers (and the makers of large fills) as
/// candidates: read with idle budget only, the largest first, never ahead of anything queued,
/// forgotten after five minutes.
#[test]
fn idle_budget_reads_the_largest_candidates() {
    let mut xray = scanner();
    // $30k and $60k orders: no rows, two candidates; a $12k order adds a third
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 0.5, 1, 1, addr(1), addr(50))],
        0,
    );
    xray.on_trades(
        &[print("BTC", false, 60_000.0, 1.0, 2, 2, addr(2), addr(50))],
        0,
    );
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 0.2, 3, 3, addr(3), addr(50))],
        0,
    );
    // under the floor ($10k = a tenth of the $100k limit): nothing
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 0.1, 4, 4, addr(4), addr(51))],
        0,
    );
    assert_eq!(xray.rows(10).count(), 0);
    // addr(50) made $102k of fills in all, but per order: 30k, 60k, 12k
    assert_eq!(xray.candidates(), 4);
    let mut read = Vec::new();
    let mut now = 0;
    while now < 40_000 {
        if let Some(XrayRequest::Clearinghouse { address, .. }) =
            serve(&mut xray, now, |_| Ok(account(1e4, &[])))
        {
            read.push(address);
        }
        now += 500;
    }
    // the largest first (addr 2 and the maker at $60k tie: either order), then 30k, then 12k
    assert_eq!(read.len(), 4, "{read:?}");
    assert!(
        read[..2].contains(&addr(2)) && read[..2].contains(&addr(50)),
        "{read:?}"
    );
    assert_eq!(&read[2..], &[addr(1), addr(3)]);
    assert_eq!(xray.status(now).stats.idle_reads, 4);
    // a queued read always goes first; a candidate older than five minutes is dropped
    let mut xray = scanner();
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 0.5, 1, 1, addr(1), addr(50))],
        0,
    );
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 2, 2, addr(9), addr(51))],
        0,
    );
    let first = serve(&mut xray, CONFIRM_AFTER_MS, |_| Ok(account(1e4, &[]))).unwrap();
    assert!(matches!(first, XrayRequest::Clearinghouse { address, .. } if address == addr(9)));
    assert_eq!(
        xray.next_request(5 * 60_000 + 10_000),
        None,
        "all candidates too old"
    );
}

/// A read that fails (a network error) is tried again 30 s later, twice; the row it would
/// confirm is confirmed by the read that gets through.
#[test]
fn failed_reads_are_tried_again_a_few_times() {
    let mut xray = scanner();
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 1, 1, addr(1), addr(9))],
        0,
    );
    let failing = |_: &XrayRequest| Err(ReadError::Other("error sending request".into()));
    let mut now = CONFIRM_AFTER_MS;
    serve(&mut xray, now, failing).unwrap();
    assert_eq!(xray.next_request(now + RETRY_AFTER_ERROR_MS - 1), None);
    now += RETRY_AFTER_ERROR_MS;
    serve(&mut xray, now, failing).unwrap();
    now += RETRY_AFTER_ERROR_MS;
    serve(&mut xray, now, |_| {
        Ok(account(1e6, &[("BTC", 3.0, 60_000.0, None)]))
    })
    .unwrap();
    let row = xray.rows(1).next().unwrap();
    assert_eq!((row.intent, row.confirmed), (Some(Intent::OpenLong), true));
    assert_eq!(xray.status(now).stats.errors, 2);
    // a third failure in a row gives up until the account's next print
    let mut xray = scanner();
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 1, 1, addr(1), addr(9))],
        0,
    );
    let mut now = CONFIRM_AFTER_MS;
    for _ in 0..=MAX_FAILURES {
        serve(&mut xray, now, failing).unwrap();
        now += RETRY_AFTER_ERROR_MS;
    }
    // only the maker (an idle candidate) is left to read
    let last = xray.next_request(now + 60_000);
    assert!(
        matches!(last, Some(XrayRequest::Clearinghouse { address, .. }) if address == addr(9)),
        "{last:?}"
    );
}

/// Refreshes of known accounts and reads of new candidates take turns.
#[test]
fn refreshes_and_candidates_take_turns() {
    let mut xray = scanner();
    // three known large accounts
    for who in 1..=3u8 {
        xray.on_trades(
            &[print(
                "BTC",
                true,
                60_000.0,
                10.0,
                who as u64,
                who as u64,
                addr(who),
                addr(90 + who),
            )],
            0,
        );
    }
    let mut now = CONFIRM_AFTER_MS;
    for _ in 0..3 {
        now += 6_000;
        serve(&mut xray, now, |_| {
            Ok(account(1e7, &[("BTC", 10.0, 60_000.0, None)]))
        })
        .unwrap();
    }
    // later all three are due for a refresh, and the three makers wait as candidates
    for who in 1..=3u8 {
        xray.on_trades(
            &[print(
                "BTC",
                false,
                60_000.0,
                0.5,
                100 + who as u64,
                100 + who as u64,
                addr(50 + who),
                addr(60 + who),
            )],
            20 * 60_000 - 60_000,
        );
    }
    let start = 20 * 60_000;
    xray.on_tick(start);
    let mut kinds = Vec::new();
    let mut now = start;
    while kinds.len() < 6 && now < start + 120_000 {
        let idle_before = xray.status(now).stats.idle_reads;
        if serve(&mut xray, now, |_| Ok(account(1e3, &[]))).is_some() {
            kinds.push(if xray.status(now).stats.idle_reads > idle_before {
                "new"
            } else {
                "refresh"
            });
        }
        now += 1_000;
    }
    assert_eq!(kinds.len(), 6, "{kinds:?}");
    // never two refreshes in a row while candidates wait
    assert!(
        kinds.windows(2).all(|w| w != ["refresh", "refresh"]),
        "{kinds:?}"
    );
    assert_eq!(
        kinds.iter().filter(|k| **k == "refresh").count(),
        3,
        "{kinds:?}"
    );
}

/// The reads asked for by the market on screen go before those of the scan markets, and an ask
/// left waiting for minutes is dropped for fresher ones.
#[test]
fn the_market_on_screen_goes_first_and_old_asks_go() {
    let mut xray = scanner();
    xray.focus("ETH");
    // a BTC order first, an ETH one a moment later: the ETH taker is read first
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 1, 1, addr(1), addr(90))],
        0,
    );
    xray.on_trades(
        &[print("ETH", true, 3_000.0, 60.0, 2, 2, addr(2), addr(91))],
        100,
    );
    let first = serve(&mut xray, 5_000, |_| Ok(account(1e5, &[]))).unwrap();
    assert!(matches!(first, XrayRequest::Clearinghouse { address, .. } if address == addr(2)));
    let second = serve(&mut xray, 11_000, |_| Ok(account(1e5, &[]))).unwrap();
    assert!(matches!(second, XrayRequest::Clearinghouse { address, .. } if address == addr(1)));
    // an unknown taker whose read waited more than three minutes past its time is dropped
    let mut xray = scanner();
    xray.yield_until(10 * 60_000);
    xray.on_trades(
        &[print("BTC", true, 60_000.0, 3.0, 1, 1, addr(1), addr(90))],
        0,
    );
    let late = 10 * 60_000;
    let read = xray.next_request(late);
    assert!(
        !matches!(read, Some(XrayRequest::Clearinghouse { address, .. }) if address == addr(1)),
        "{read:?}"
    );
    assert!(xray.status(late).stats.dropped_queue >= 1);
}

#[test]
fn configuration_limits() {
    assert!(XrayConfig::default().checked().is_ok());
    let bad = |f: fn(&mut XrayConfig)| {
        let mut c = XrayConfig::default();
        f(&mut c);
        c.checked().is_err()
    };
    assert!(bad(|c| c.budget_per_min = 241));
    assert!(bad(|c| c.budget_per_min = 39));
    assert!(bad(|c| c.min_print_usd = 10.0));
    assert!(bad(|c| c.min_print_usd = f64::NAN));
    assert!(bad(|c| c.min_position_usd = 0.0));
    assert!(bad(
        |c| c.scan_markets = (0..7).map(|i| format!("M{i}")).collect()
    ));
    assert!(bad(|c| {
        let w = WatchEntry {
            address: addr(1),
            label: String::new(),
            kind: WatchKind::Whale,
            added_ms: 0,
            alert_next: false,
        };
        c.watch = vec![w.clone(), w];
    }));
    let mut c = XrayConfig::default();
    c.watch.push(WatchEntry {
        address: addr(1),
        label: format!("  {}  ", "x".repeat(50)),
        kind: WatchKind::Whale,
        added_ms: 0,
        alert_next: false,
    });
    assert_eq!(c.checked().unwrap().watch[0].label.len(), 32);
    // the stored form reads back, missing fields taking their defaults
    let read: XrayConfig = serde_json::from_value(json!({ "min_print_usd": 50_000.0 })).unwrap();
    assert_eq!(read.min_print_usd, 50_000.0);
    assert_eq!(read.budget_per_min, DEFAULT_BUDGET_PER_MIN);
}

/// Thousands of different takers: every collection stays within its bound and the budget holds.
#[test]
fn nothing_grows_without_bound() {
    let mut xray = scanner();
    let mut reads = Vec::new();
    let mut now = 0u64;
    for i in 0..5_000u32 {
        now += 37;
        let taker = wide_addr(i);
        xray.on_trades(
            &[print(
                "BTC",
                i % 2 == 0,
                60_000.0,
                2.0,
                now,
                i as u64,
                taker,
                addr(1),
            )],
            now,
        );
        if i % 50 == 0 {
            xray.on_tick(now);
        }
        if let Some(request) = xray.next_request(now) {
            reads.push(now);
            let reply = match i % 7 {
                0 => Err(ReadError::Other("timeout".into())),
                _ => Ok(account(1e5, &[("BTC", 2.0, 60_000.0, Some(50_000.0))])),
            };
            xray.on_answer(request, reply, now);
        }
        let (tracked, queue, rows, labels) = xray.footprint();
        assert!(tracked <= PROFILES_CAP && queue <= QUEUE_CAP && rows <= TAPE_CAP && labels == 0);
        assert!(xray.candidates() <= CANDIDATES_CAP);
    }
    let per_read = 60_000 * CHECK_WEIGHT as u64 / DEFAULT_BUDGET_PER_MIN as u64;
    assert!(reads.windows(2).all(|w| w[1] - w[0] >= per_read));
    assert!(xray.status(now).stats.dropped_queue > 0);
}

/// Random prints, ticks, answers, 429s and configuration changes: one read at a time, never over
/// budget, bounded, and every row's estimate consistent with its intent.
#[test]
fn fuzz_scanner() {
    let steps: usize = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1)
        * 20_000;
    for seed0 in 1..=4u64 {
        let mut seed = seed0.wrapping_mul(0x2545_f491_4f6c_dd1d);
        let mut rand = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut xray = scanner();
        let mut now = 0u64;
        let mut reads: Vec<u64> = Vec::new();
        let mut pending: Option<XrayRequest> = None;
        let mut px = 60_000.0;
        for step in 0..steps {
            now += rand() % 400;
            match rand() % 10 {
                0..=4 => {
                    let n = 1 + rand() % 4;
                    let taker = addr((rand() % 40) as u8);
                    let buy = rand() % 2 == 0;
                    px = (px * (1.0 + ((rand() % 21) as f64 - 10.0) / 10_000.0)).max(1_000.0);
                    let trades: Vec<Trade> = (0..n)
                        .map(|k| {
                            let maker = addr(100 + (rand() % 40) as u8);
                            print(
                                "BTC",
                                buy,
                                px,
                                (1 + rand() % 400) as f64 / 100.0,
                                now,
                                step as u64 * 8 + k,
                                taker,
                                maker,
                            )
                        })
                        .collect();
                    xray.on_trades(&trades, now);
                }
                5 => xray.on_tick(now),
                6 => {
                    let mut config = xray.config().clone();
                    if rand() % 2 == 0 && config.watch.len() < 5 {
                        let address = addr((rand() % 60) as u8);
                        if !config.watch.iter().any(|w| w.address == address) {
                            config.watch.push(WatchEntry {
                                address,
                                label: String::new(),
                                kind: if rand() % 4 == 0 {
                                    WatchKind::Vault
                                } else {
                                    WatchKind::Whale
                                },
                                added_ms: now,
                                alert_next: false,
                            });
                        }
                    } else if !config.watch.is_empty() {
                        config.watch.remove((rand() as usize) % config.watch.len());
                    }
                    config.budget_per_min = [40, 180, 200, 240][(rand() % 4) as usize];
                    xray.configure(config, now);
                }
                _ => {
                    if pending.is_none() {
                        if let Some(r) = xray.next_request(now) {
                            reads.push(now);
                            pending = Some(r);
                        }
                    }
                    if let Some(request) = pending.take() {
                        let reply = match rand() % 12 {
                            0 => Err(ReadError::RateLimited),
                            1 => Err(ReadError::Other("boom".into())),
                            2 => Ok(json!({ "error": "x" })),
                            _ => match &request {
                                XrayRequest::Vault { .. } => Ok(json!({
                                    "name": "V",
                                    "relationship": { "type": "parent", "data": { "childAddresses": [addr(200), addr(201)] } }
                                })),
                                XrayRequest::Clearinghouse { .. } => {
                                    let szi = ((rand() % 21) as f64 - 10.0) / 2.0;
                                    let liq = if szi > 0.0 { px * 0.9 } else { px * 1.1 };
                                    Ok(account(1e6, &[("BTC", szi, px, Some(liq))]))
                                }
                            },
                        };
                        xray.on_answer(request, reply, now);
                    }
                }
            }
            assert!(pending.is_none() && !xray.status(now).in_flight);
            let (tracked, queue, rows, _) = xray.footprint();
            assert!(tracked <= PROFILES_CAP && queue <= QUEUE_CAP + WATCH_CAP && rows <= TAPE_CAP);
            for row in xray.rows(5) {
                if let (Some(b), Some(a), Some(intent)) =
                    (row.before_szi, row.after_szi, row.intent)
                {
                    if intent != Intent::Liquidation {
                        assert_eq!(classify(b, a, 1e-9), Some(intent), "{row:?}");
                    }
                }
                assert!(row.usd.is_finite() && row.px.is_finite());
            }
            let _ = xray.magnets("BTC", px, now);
        }
        // the 240 ceiling holds whatever the configuration did
        for (i, start) in reads.iter().enumerate() {
            let inside = reads[i..]
                .iter()
                .take_while(|t| **t < start + 60_000)
                .count();
            assert!(
                inside <= (MAX_BUDGET_PER_MIN / CHECK_WEIGHT) as usize,
                "seed {seed0}: {inside}"
            );
        }
    }
}
