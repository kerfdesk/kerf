use super::*;
use serde_json::json;

fn market(coin: &str, growth: bool) -> RadarMarket {
    let (dex, _) = split_coin(coin);
    let hip3 = !dex.is_empty();
    let taker_fee = match (hip3, growth) {
        (true, true) => 0.00009,
        (true, false) => 0.0009,
        _ => 0.00045,
    };
    RadarMarket {
        coin: coin.into(),
        dex: dex.into(),
        hip3,
        growth_mode: growth,
        taker_fee,
        collateral: 0,
        isolated_only: false,
        oi_cap_usd: None,
    }
}

#[test]
fn oi_flags_cap_and_stress() {
    // at 90% of a published cap: CAP, whatever else is going on
    assert_eq!(
        oi_flag(9_000_000.0, Some(10_000_000.0), 50e6, 0.0, 0.0),
        Some(OiFlag::Cap)
    );
    assert_eq!(
        oi_flag(8_900_000.0, Some(10_000_000.0), 50e6, 0.0, 0.0),
        None,
        "89% of the cap, liquid, calm"
    );
    // crowded (OI = 3 days of volume, $3M) plus a large basis or funding: OI STRESS
    assert_eq!(oi_flag(3e6, None, 1e6, 60.0, 0.0), Some(OiFlag::Stress));
    assert_eq!(
        oi_flag(3e6, None, 1e6, -10.0, -80.0),
        Some(OiFlag::Stress),
        "large negative funding counts too"
    );
    // crowded but calm, or large basis but liquid, or too small to matter: nothing
    assert_eq!(oi_flag(3e6, None, 1e6, 20.0, 10.0), None);
    assert_eq!(
        oi_flag(3e6, None, 10e6, 200.0, 300.0),
        None,
        "0.3 days of volume is not crowded"
    );
    assert_eq!(
        oi_flag(100_000.0, None, 10_000.0, 200.0, 300.0),
        None,
        "below $250k of open interest"
    );
    assert_eq!(oi_flag(f64::NAN, Some(1.0), 0.0, 0.0, 0.0), None);
    assert_eq!(oi_flag(0.0, Some(1.0), 0.0, 999.0, 999.0), None);
}

#[test]
fn iso_and_oi_flags_reach_every_row() {
    let mut iso = market("xyz:HOOD", true);
    iso.isolated_only = true;
    iso.oi_cap_usd = Some(1_000_000.0);
    let mut radar = Radar::new(vec![iso, market("BTC", false)]);
    // xyz:HOOD: 10,000 contracts at 95 = $950k of a $1M cap, 120 bps over the oracle.
    let crowded = AssetCtx {
        open_interest: 10_000.0,
        ..ctx(95.0, 93.88, 0.0004, 3e5)
    };
    radar.on_ctx("xyz:HOOD", &crowded, true, 1_000);
    radar.on_ctx("BTC", &ctx(60_000.0, 60_000.0, 0.00001, 5e9), true, 1_000);
    radar.on_book(
        &book("xyz:HOOD", ("94.9", "10"), ("95.1", "10")),
        false,
        1_000,
    );
    let snap = radar.snapshot(&ALL, 1_000);
    let row = snap
        .dislocations
        .iter()
        .find(|r| r.coin == "xyz:HOOD")
        .unwrap();
    assert!(row.iso, "ISO · ADL badge");
    assert_eq!(row.oi_flag, Some(OiFlag::Cap));
    assert!(snap
        .funding
        .iter()
        .any(|r| r.coin == "xyz:HOOD" && r.iso && r.oi_flag == Some(OiFlag::Cap)));
    assert!(snap.thin.iter().any(|r| r.coin == "xyz:HOOD" && r.iso));
    let btc = snap.dislocations.iter().find(|r| r.coin == "BTC").unwrap();
    assert!(!btc.iso && btc.oi_flag.is_none());
    assert_eq!(
        serde_json::to_value(OiFlag::Stress).unwrap(),
        json!("OI STRESS")
    );
    // the facts the extension rules see carry the same flags
    let facts = radar.facts(1_000);
    let hood = facts.iter().find(|f| f.coin == "xyz:HOOD").unwrap();
    assert!(hood.iso && hood.oi_flag == Some(OiFlag::Cap));
    assert!(close(
        hood.dislocation_bps.unwrap(),
        (95.0 / 93.88 - 1.0) * 10_000.0,
        1e-9
    ));
    assert!(close(hood.spread_bps.unwrap(), 0.2 / 95.0 * 10_000.0, 1e-6));
    assert!(radar.is_isolated_only("xyz:HOOD") && !radar.is_isolated_only("BTC"));
}

#[test]
fn peer_quotes_list_only_fresh_peers() {
    let mut radar = Radar::new(vec![
        market("xyz:NVDA", true),
        market("para:NVDA", true),
        market("io:NVDA", true),
        market("BTC", false),
    ]);
    radar.on_ctx("xyz:NVDA", &ctx(128.0, 128.1, 0.0, 5e6), true, 10_000);
    radar.on_ctx("para:NVDA", &ctx(128.2, 128.0, 0.0, 2e6), true, 10_000);
    radar.on_ctx("io:NVDA", &ctx(128.4, 128.3, 0.0, 1e6), true, 1_000); // 9 s old
    let quotes = radar.peer_quotes("xyz:NVDA", 5_000, 10_000).unwrap();
    assert!(close(quotes.oracle, 128.1, 1e-12) && close(quotes.price, 128.0, 1e-12));
    assert_eq!(
        quotes.peers,
        vec![(128.0, 128.2)],
        "io:NVDA is too old for a 5 s check"
    );
    assert_eq!(
        radar
            .peer_quotes("xyz:NVDA", 20_000, 10_000)
            .unwrap()
            .peers
            .len(),
        2
    );
    assert!(
        radar.peer_quotes("BTC", 5_000, 10_000).is_none(),
        "no other deployer lists it"
    );
    assert!(radar.peer_quotes("xyz:UNKNOWN", 5_000, 10_000).is_none());
}

fn ctx(mark: f64, oracle: f64, funding: f64, volume: f64) -> AssetCtx {
    AssetCtx {
        mark_px: mark,
        oracle_px: oracle,
        mid_px: Some(mark),
        funding,
        open_interest: 1_000.0,
        day_ntl_vlm: volume,
        prev_day_px: mark,
        premium: Some(0.0001),
        impact_bid: Some(mark * 0.999),
        impact_ask: Some(mark * 1.001),
    }
}

fn book(coin: &str, bid: (&str, &str), ask: (&str, &str)) -> L2Book {
    L2Book::from_wire(json!({
        "coin": coin, "time": 1,
        "levels": [[{"px": bid.0, "sz": bid.1, "n": 1}], [{"px": ask.0, "sz": ask.1, "n": 1}]]
    }))
    .unwrap()
}

fn close(a: f64, b: f64, tolerance: f64) -> bool {
    (a - b).abs() < tolerance
}

const ALL: RadarFilter = RadarFilter {
    class: RadarClass::All,
    min_volume_usd: 0.0,
};

#[test]
fn funding_and_dislocation_math() {
    // 0.00125% an hour = 10.95% a year.
    assert!(close(funding_apr_pct(0.0000125), 10.95, 1e-9));
    assert!(close(funding_apr_pct(-0.0002), -175.2, 1e-9));
    assert!(close(dislocation_bps(101.0, 100.0).unwrap(), 100.0, 1e-9));
    assert!(close(dislocation_bps(99.75, 100.0).unwrap(), -25.0, 1e-9));
    assert_eq!(dislocation_bps(1.0, 0.0), None);
}

#[test]
fn cross_deployer_arb_long_discount_short_premium() {
    let mut radar = Radar::new(vec![
        market("xyz:NVDA", true),
        market("para:NVDA", true),
        market("io:NVDA", true),
        market("BTC", false),
    ]);
    radar.on_ctx("xyz:NVDA", &ctx(128.0, 128.0, 0.00002, 5e6), false, 0);
    radar.on_ctx("para:NVDA", &ctx(128.5, 128.1, 0.0001, 2e6), false, 0);
    radar.on_ctx("io:NVDA", &ctx(128.2, 128.2, 0.00003, 1e6), false, 0);
    for (coin, mid) in [
        ("xyz:NVDA", 128.0),
        ("para:NVDA", 128.5),
        ("io:NVDA", 128.2),
    ] {
        radar.on_fast(coin, Some(mid), 0);
    }
    let rows = radar.snapshot(&ALL, 1_000).arbs;
    assert_eq!(rows.len(), 1, "one row per underlying");
    let row = &rows[0];
    assert_eq!(
        (row.base.as_str(), row.long.as_str(), row.short.as_str()),
        ("NVDA", "xyz:NVDA", "para:NVDA")
    );
    assert_eq!(row.venues, 3);
    assert!(close(row.gap_bps, 39.0625, 1e-6), "{}", row.gap_bps);
    assert!(close(row.oracle_gap_bps, 7.8125, 1e-6));
    assert!(
        close(row.edge_bps, (128.5 / 128.1 - 1.0) * 10_000.0, 1e-9),
        "{}",
        row.edge_bps
    );
    // the short leg receives 0.01%/h, the long leg pays 0.002%/h
    assert!(
        close(row.funding_apr_pct, 70.08, 1e-6),
        "{}",
        row.funding_apr_pct
    );
    assert!(row.long_growth && row.short_growth && row.same_collateral);
    assert_eq!(
        (row.exec_edge_bps, row.net_exec_bps),
        (None, None),
        "no top of book yet"
    );
    assert_eq!(row.volume_usd, 2e6, "the thinner leg");

    // with live tops of book: sell para's bid, buy xyz's ask, then pay the fees of two taker fills
    radar.on_book(
        &book("para:NVDA", ("128.45", "10"), ("128.55", "10")),
        false,
        1_000,
    );
    radar.on_book(
        &book("xyz:NVDA", ("127.95", "10"), ("128.05", "10")),
        false,
        1_000,
    );
    let row = radar.snapshot(&ALL, 1_500).arbs.remove(0);
    let exec = (128.45 / 128.1 - 128.05 / 128.0) * 10_000.0;
    assert!(close(row.exec_edge_bps.unwrap(), exec, 1e-9));
    assert!(
        close(row.net_exec_bps.unwrap(), exec - 2.2, 1e-9),
        "growth mode: 0.9 bps taker and 0.2 bps builder fee per leg"
    );
}

#[test]
fn oracle_basis_does_not_set_direction() {
    // io's oracle sits 6.5% above xyz's: io is dearer in price but cheap against its own oracle.
    let mut radar = Radar::new(vec![market("xyz:SKHX", true), market("io:SKHX", true)]);
    radar.on_ctx("xyz:SKHX", &ctx(100.0, 100.0, 0.0, 1e6), false, 0);
    radar.on_ctx("io:SKHX", &ctx(104.0, 106.5, -0.0005, 1e6), false, 0);
    let row = radar.snapshot(&ALL, 0).arbs.remove(0);
    assert_eq!(
        (row.long.as_str(), row.short.as_str()),
        ("io:SKHX", "xyz:SKHX")
    );
    assert!(
        close(row.edge_bps, (1.0 - 104.0 / 106.5) * 10_000.0, 1e-9),
        "{}",
        row.edge_bps
    );
    assert!(
        row.gap_bps < -380.0,
        "the raw gap points the other way: {}",
        row.gap_bps
    );
    assert!(close(
        row.oracle_gap_bps,
        (100.0 / 106.5 - 1.0) * 10_000.0,
        1e-9
    ));
    // long io receives its negative funding: +0.05%/h on the long leg
    assert!(
        close(row.funding_apr_pct, 438.0, 1e-6),
        "{}",
        row.funding_apr_pct
    );
}

#[test]
fn same_name_different_instruments() {
    // QQQ (an ETF near 520) maps to the same underlying as the index near 21,000
    let mut radar = Radar::new(vec![
        market("xyz:NAS100", true),
        market("flx:US100", false),
        market("km:QQQ", true),
        market("SPX", false),
        market("xyz:SP500", true),
    ]);
    radar.on_ctx("xyz:NAS100", &ctx(21_000.0, 21_000.0, 0.0, 1e6), false, 0);
    radar.on_ctx("flx:US100", &ctx(21_010.0, 21_000.0, 0.0, 1e6), false, 0);
    radar.on_ctx("km:QQQ", &ctx(520.0, 520.0, 0.0, 1e6), false, 0);
    let rows = radar.snapshot(&ALL, 0).arbs;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (
            rows[0].long.as_str(),
            rows[0].short.as_str(),
            rows[0].venues
        ),
        ("xyz:NAS100", "flx:US100", 2)
    );
    // the SPX memecoin on the validator dex is never grouped with the S&P 500
    assert!(!radar.group_members().contains(&"SPX".to_string()));
    assert!(!radar.group_members().contains(&"xyz:SP500".to_string()));
    assert_eq!(
        radar.snapshot(&ALL, 0).stats.unit_mismatch_groups,
        1,
        "the dropped listing is counted"
    );
}

#[test]
fn unit_mismatch_drops_listings_over_25_percent() {
    // two deployers quote a pre-IPO contract: 20% apart is still the same thing (a real, if
    // large, gap); 30% apart is a different unit and must never show up as an arb
    let mut radar = Radar::new(vec![
        market("xyz:OAI", true),
        market("io:OAI", true),
        market("xyz:ANTH", true),
        market("io:ANTH", true),
    ]);
    radar.on_ctx("xyz:OAI", &ctx(100.0, 100.0, 0.0, 1e6), false, 0);
    radar.on_ctx("io:OAI", &ctx(120.0, 120.0, 0.0, 1e6), false, 0);
    radar.on_ctx("xyz:ANTH", &ctx(100.0, 100.0, 0.0, 1e6), false, 0);
    radar.on_ctx("io:ANTH", &ctx(130.0, 130.0, 0.0, 1e6), false, 0);
    let snapshot = radar.snapshot(&ALL, 0);
    let bases: Vec<&str> = snapshot.arbs.iter().map(|r| r.base.as_str()).collect();
    assert_eq!(bases, ["OAI"], "the 30% pair is filtered out");
    assert_eq!(snapshot.stats.unit_mismatch_groups, 1);
    assert_eq!(UNIT_MISMATCH_BAND, 0.25);
    // a ten-fold unit difference (an "arb of +900%")
    radar.on_ctx("io:OAI", &ctx(1_000.0, 1_000.0, 0.0, 1e6), false, 0);
    let snapshot = radar.snapshot(&ALL, 0);
    assert!(snapshot.arbs.is_empty());
    assert_eq!(snapshot.stats.unit_mismatch_groups, 2);
}

fn four_markets() -> Radar {
    let mut radar = Radar::new(vec![
        market("BTC", false),
        market("ETH", false),
        market("xyz:GOLD", false),
        market("xyz:NVDA", true),
    ]);
    radar.on_ctx("BTC", &ctx(100.0, 100.0, 0.00001, 9e9), false, 0);
    radar.on_ctx("ETH", &ctx(99.0, 100.0, -0.0002, 5e9), false, 0);
    radar.on_ctx("xyz:GOLD", &ctx(100.3, 100.0, 0.0001, 3e7), false, 0);
    radar.on_ctx("xyz:NVDA", &ctx(100.05, 100.0, 0.00004, 1e3), false, 0);
    radar
}

#[test]
fn dislocations_sorted_and_filtered() {
    let radar = four_markets();
    let coins = |filter: RadarFilter| -> Vec<String> {
        radar
            .snapshot(&filter, 1_000)
            .dislocations
            .into_iter()
            .map(|r| r.coin)
            .collect()
    };
    assert_eq!(coins(ALL), ["ETH", "xyz:GOLD", "xyz:NVDA", "BTC"]);
    assert_eq!(
        coins(RadarFilter {
            class: RadarClass::Hip3,
            min_volume_usd: 0.0
        }),
        ["xyz:GOLD", "xyz:NVDA"]
    );
    assert_eq!(
        coins(RadarFilter {
            class: RadarClass::Crypto,
            min_volume_usd: 0.0
        }),
        ["ETH", "BTC"]
    );
    assert_eq!(
        coins(RadarFilter {
            class: RadarClass::All,
            min_volume_usd: 1e4
        }),
        ["ETH", "xyz:GOLD", "BTC"],
        "thin markets hidden"
    );
    let eth = &radar.snapshot(&ALL, 1_000).dislocations[0];
    assert!(close(eth.dislocation_bps, -100.0, 1e-9));
    assert!(
        close(eth.oi_usd, 99_000.0, 1e-9),
        "open interest in USD at the mark"
    );
    assert!(!eth.live && eth.age_ms == 1_000);
}

#[test]
fn funding_carry_annualized_with_receiving_side() {
    let rows = four_markets().snapshot(&ALL, 0).funding;
    assert_eq!(rows[0].coin, "ETH");
    assert!(close(rows[0].apr_pct, -175.2, 1e-9));
    assert_eq!(rows[0].earns, "long", "negative funding: shorts pay longs");
    assert_eq!(rows[1].coin, "xyz:GOLD");
    assert!(close(rows[1].apr_pct, 87.6, 1e-9));
    assert_eq!(rows[1].earns, "short");
    assert!(close(rows[1].premium_bps.unwrap(), 1.0, 1e-9));
}

#[test]
fn thin_book_spread_vs_last_minute() {
    let mut radar = Radar::new(vec![market("xyz:GOLD", false), market("xyz:NVDA", true)]);
    radar.on_ctx("xyz:GOLD", &ctx(100.0, 100.0, 0.0001, 1e7), false, 0);
    radar.on_ctx("xyz:NVDA", &ctx(100.0, 100.0, 0.0, 1e7), false, 0);
    for second in 0..20u64 {
        let now = second * 1_000;
        radar.on_book(
            &book("xyz:GOLD", ("100.00", "3"), ("100.02", "3")),
            false,
            now,
        );
        radar.on_book(
            &book("xyz:NVDA", ("100.00", "3"), ("100.01", "3")),
            false,
            now,
        );
        radar.sample(now);
    }
    // GOLD's spread blows out to 10 bps with four times more size bid than offered
    radar.on_book(
        &book("xyz:GOLD", ("99.95", "4"), ("100.05", "1")),
        false,
        20_000,
    );
    radar.on_book(
        &book("xyz:NVDA", ("100.00", "3"), ("100.01", "3")),
        false,
        20_000,
    );
    let rows = radar.snapshot(&ALL, 20_000).thin;
    assert_eq!(rows[0].coin, "xyz:GOLD");
    let gold = &rows[0];
    assert!(close(gold.spread_bps, 10.0, 1e-6), "{}", gold.spread_bps);
    assert!(close(gold.median_spread_bps.unwrap(), 2.0, 1e-3));
    assert!(
        close(gold.widening.unwrap(), 5.0, 1e-2),
        "{:?}",
        gold.widening
    );
    assert_eq!(gold.depth_source, "top");
    let (bid, ask) = (99.95 * 4.0, 100.05);
    assert!(close(gold.imbalance, (bid - ask) / (bid + ask), 1e-9));
    assert!(gold.score > rows[1].score);
    assert!(
        close(gold.impact_width_bps.unwrap(), 20.0, 0.1),
        "impact prices 0.1% either side"
    );
    // a full book gives depth within 10 bps instead of the top level
    let mut deep = Radar::new(vec![market("BTC", false)]);
    deep.on_book(&book("BTC", ("56000", "2"), ("56001", "1")), true, 0);
    assert_eq!(deep.snapshot(&ALL, 0).thin[0].depth_source, "book");
}

#[test]
fn stale_inputs_are_left_out() {
    let radar = four_markets();
    let snapshot = radar.snapshot(&ALL, 200_000);
    assert!(
        snapshot.dislocations.is_empty() && snapshot.funding.is_empty(),
        "contexts older than two minutes"
    );
    let mut radar = Radar::new(vec![market("xyz:GOLD", false)]);
    radar.on_book(
        &book("xyz:GOLD", ("100.00", "1"), ("100.02", "1")),
        false,
        0,
    );
    // Books stream on change: a quiet book is still valid half a minute later...
    assert_eq!(radar.snapshot(&ALL, 30_000).thin.len(), 1);
    // ...but not after a minute, nor once the feed that carried it has dropped.
    assert!(
        radar.snapshot(&ALL, 61_000).thin.is_empty(),
        "a top of book older than 60 s"
    );
    radar.on_book(
        &book("xyz:GOLD", ("100.00", "1"), ("100.02", "1")),
        false,
        62_000,
    );
    radar.clear_books();
    assert!(
        radar.snapshot(&ALL, 62_000).thin.is_empty(),
        "cleared on disconnect"
    );
}

#[test]
fn fresh_per_market_context_is_kept() {
    let mut radar = Radar::new(vec![market("ETH", false)]);
    radar.on_ctx("ETH", &ctx(101.0, 100.0, 0.0, 1e9), true, 1_000);
    radar.on_ctx("ETH", &ctx(100.0, 100.0, 0.0, 1e9), false, 2_000);
    let row = radar.snapshot(&ALL, 2_000).dislocations.remove(0);
    assert!(close(row.dislocation_bps, 100.0, 1e-9) && row.live);
    // once the per-market stream goes quiet the dex snapshot is accepted again
    radar.on_ctx("ETH", &ctx(100.0, 100.0, 0.0, 1e9), false, 10_000);
    assert!(close(
        radar.snapshot(&ALL, 10_000).dislocations[0].dislocation_bps,
        0.0,
        1e-9
    ));
}

#[test]
fn tells_the_host_what_to_stream() {
    let mut radar = four_markets();
    assert_eq!(radar.hot_dislocations(2, 1e4, 0), ["ETH", "xyz:GOLD"]);
    assert_eq!(radar.top_by_volume(1, false), ["BTC"]);
    assert_eq!(radar.top_by_volume(1, true), ["xyz:GOLD"]);
    assert!(radar.group_members().is_empty());
    radar = Radar::new(vec![
        market("xyz:GOLD", false),
        market("para:GOLD", true),
        market("ETH", false),
    ]);
    assert_eq!(radar.group_members(), ["para:GOLD", "xyz:GOLD"]);
    let stats = radar.snapshot(&ALL, 0).stats;
    assert_eq!((stats.markets, stats.groups, stats.with_ctx), (3, 1, 0));
}

/// Two listings 50 bps apart against the same oracle, with a 2 bps wide book each.
fn quoted_pair(long: RadarMarket, short: RadarMarket) -> Radar {
    let (long_coin, short_coin) = (long.coin.clone(), short.coin.clone());
    let mut radar = Radar::new(vec![long, short]);
    radar.on_ctx(&long_coin, &ctx(100.0, 100.0, 0.0, 1e7), true, 0);
    radar.on_ctx(&short_coin, &ctx(100.5, 100.0, 0.0, 1e7), true, 0);
    radar.on_book(&book(&long_coin, ("99.99", "3"), ("100.01", "3")), false, 0);
    radar.on_book(
        &book(&short_coin, ("100.49", "3"), ("100.51", "3")),
        false,
        0,
    );
    radar
}

/// Sell the short venue's bid, buy the long venue's ask.
const PAIR_EXEC_BPS: f64 = (100.49 / 100.0 - 100.01 / 100.0) * 10_000.0;

/// Taking both legs costs each leg's exchange taker fee and the builder fee of that leg's own
/// tier: 0.2 bps on a growth-mode market, 0.5 bps on a standard one.
#[test]
fn net_edge_pays_fees_per_tier() {
    // (long, short, the two taker fees in bps, the two builder fees in bps)
    let cases = [
        (
            market("xyz:NVDA", true),
            market("para:NVDA", true),
            0.9 + 0.9,
            0.2 + 0.2,
        ),
        (
            market("xyz:NVDA", true),
            market("para:NVDA", false),
            0.9 + 9.0,
            0.2 + 0.5,
        ),
        (
            market("xyz:NVDA", false),
            market("para:NVDA", true),
            9.0 + 0.9,
            0.5 + 0.2,
        ),
        (
            market("xyz:NVDA", false),
            market("para:NVDA", false),
            9.0 + 9.0,
            0.5 + 0.5,
        ),
        // a validator perp is always on the standard tier
        (
            market("BTC", false),
            market("xyz:BTC", true),
            4.5 + 0.9,
            0.5 + 0.2,
        ),
    ];
    for (long, short, taker_bps, builder_bps) in cases {
        let pair = format!("{} / {}", long.coin, short.coin);
        let mut radar = quoted_pair(long.clone(), short.clone());
        let row = radar.snapshot(&ALL, 0).arbs.remove(0);
        assert_eq!(
            (row.long.as_str(), row.short.as_str()),
            (long.coin.as_str(), short.coin.as_str())
        );
        assert_eq!(
            (row.long_growth, row.short_growth),
            (long.growth_mode, short.growth_mode),
            "{pair}"
        );
        assert!(
            close(row.exec_edge_bps.unwrap(), PAIR_EXEC_BPS, 1e-9),
            "{pair}: the executable edge is before fees"
        );
        assert!(
            close(
                row.net_exec_bps.unwrap(),
                PAIR_EXEC_BPS - taker_bps - builder_bps,
                1e-9
            ),
            "{pair}: {:?}",
            row.net_exec_bps
        );
        // A host on another schedule says so; a value that is not a fee changes nothing.
        radar.set_builder_fees(0.0001, 0.0003);
        let custom =
            if long.growth_mode { 1.0 } else { 3.0 } + if short.growth_mode { 1.0 } else { 3.0 };
        assert!(
            close(
                radar.snapshot(&ALL, 0).arbs[0].net_exec_bps.unwrap(),
                PAIR_EXEC_BPS - taker_bps - custom,
                1e-9
            ),
            "{pair}"
        );
        radar.set_builder_fees(f64::NAN, -1.0);
        assert!(
            close(
                radar.snapshot(&ALL, 0).arbs[0].net_exec_bps.unwrap(),
                PAIR_EXEC_BPS - taker_bps - custom,
                1e-9
            ),
            "{pair}"
        );
        radar.set_builder_fees(0.0, 0.0);
        assert!(
            close(
                radar.snapshot(&ALL, 0).arbs[0].net_exec_bps.unwrap(),
                PAIR_EXEC_BPS - taker_bps,
                1e-9
            ),
            "{pair}"
        );
    }
}

/// A deployer switches growth mode off: that leg's exchange fee is ten times higher and its
/// builder fee moves to the standard tier. The radar takes the change in place - contexts, books
/// and the minute of spreads stay - and the next snapshot is net of the new fees.
#[test]
fn tier_switch_reprices_and_keeps_history() {
    let mut radar = quoted_pair(market("xyz:GOLD", true), market("para:GOLD", true));
    for second in 0..20u64 {
        let now = second * 1_000;
        radar.on_book(
            &book("xyz:GOLD", ("99.99", "3"), ("100.01", "3")),
            false,
            now,
        );
        radar.on_book(
            &book("para:GOLD", ("100.49", "3"), ("100.51", "3")),
            false,
            now,
        );
        radar.sample(now);
    }
    let now = 19_000;
    let before = radar.snapshot(&ALL, now);
    assert!(close(
        before.arbs[0].net_exec_bps.unwrap(),
        PAIR_EXEC_BPS - 2.2,
        1e-9
    ));
    assert!(
        before.thin.len() == 2
            && before
                .thin
                .iter()
                .all(|row| row.median_spread_bps.is_some())
    );

    assert!(radar.update_market(market("para:GOLD", false)));
    let after = radar.snapshot(&ALL, now);
    let row = &after.arbs[0];
    assert!(
        close(row.exec_edge_bps.unwrap(), PAIR_EXEC_BPS, 1e-9),
        "no price moved"
    );
    assert!(
        close(
            row.net_exec_bps.unwrap(),
            PAIR_EXEC_BPS - (0.9 + 0.2) - (9.0 + 0.5),
            1e-9
        ),
        "{:?}",
        row.net_exec_bps
    );
    assert!(row.long_growth && !row.short_growth);
    assert_eq!(
        (&after.thin, &after.stats),
        (&before.thin, &before.stats),
        "the books and the minute of spreads are kept"
    );
    assert!(
        !after
            .dislocations
            .iter()
            .find(|r| r.coin == "para:GOLD")
            .unwrap()
            .growth_mode
    );
    assert!(
        !after
            .funding
            .iter()
            .find(|r| r.coin == "para:GOLD")
            .unwrap()
            .growth_mode
    );
    assert!(
        !radar
            .facts(now)
            .iter()
            .find(|f| f.coin == "para:GOLD")
            .unwrap()
            .growth_mode
    );
    // Growth mode comes back: the row is what it was.
    assert!(radar.update_market(market("para:GOLD", true)));
    assert_eq!(radar.snapshot(&ALL, now), before);
    // A market the radar does not follow, and a change that would regroup the listings.
    assert!(!radar.update_market(market("io:GOLD", true)));
    let mut radar = Radar::new(vec![market("km:US500", true), market("xyz:SP500", true)]);
    assert_eq!(radar.group_members().len(), 2);
    let mut validator = market("km:US500", false);
    validator.hip3 = false;
    assert!(
        !radar.update_market(validator),
        "km:US500 would leave the SP500 group: the host rebuilds"
    );
    assert_eq!(radar.group_members().len(), 2);
    // A fee or a cap that cannot be one is cleared, not computed with.
    let mut broken = market("xyz:SP500", true);
    broken.taker_fee = f64::NAN;
    broken.oi_cap_usd = Some(f64::INFINITY);
    assert!(radar.update_market(broken));
    radar.on_ctx("km:US500", &ctx(100.0, 100.0, 0.0, 1e7), true, 0);
    radar.on_ctx("xyz:SP500", &ctx(100.5, 100.0, 0.0, 1e7), true, 0);
    radar.on_book(&book("km:US500", ("99.99", "3"), ("100.01", "3")), false, 0);
    radar.on_book(
        &book("xyz:SP500", ("100.49", "3"), ("100.51", "3")),
        false,
        0,
    );
    let row = radar.snapshot(&ALL, 0).arbs.remove(0);
    assert!(
        close(
            row.net_exec_bps.unwrap(),
            PAIR_EXEC_BPS - (0.9 + 0.2) - 0.2,
            1e-9
        ),
        "{:?}",
        row.net_exec_bps
    );
}

/// ORACLE DISLOCATION without an oracle: a market whose context carries none (zero, as a spot
/// context does, or a value that is no price) has no row and no number, and stays out of the
/// arbs and of the per-second watch list. The rest of its context is still shown.
#[test]
fn missing_oracle_is_no_dislocation() {
    let mut radar = Radar::new(vec![
        market("xyz:NVDA", true),
        market("para:NVDA", true),
        market("io:NVDA", true),
    ]);
    radar.on_ctx("xyz:NVDA", &ctx(128.0, 0.0, 0.0001, 5e6), true, 0);
    radar.on_ctx("para:NVDA", &ctx(128.5, f64::NAN, 0.0001, 5e6), true, 0);
    radar.on_ctx("io:NVDA", &ctx(128.2, 128.0, 0.0001, 5e6), true, 0);
    let snapshot = radar.snapshot(&ALL, 0);
    assert_eq!(
        snapshot
            .dislocations
            .iter()
            .map(|r| r.coin.as_str())
            .collect::<Vec<_>>(),
        ["io:NVDA"]
    );
    assert!(
        snapshot.arbs.is_empty(),
        "one listing with an oracle is no pair"
    );
    assert_eq!(
        snapshot.funding.len(),
        3,
        "funding does not need the oracle"
    );
    assert_eq!(radar.hot_dislocations(5, 0.0, 0), ["io:NVDA"]);
    let facts = radar.facts(0);
    let xyz = facts.iter().find(|f| f.coin == "xyz:NVDA").unwrap();
    assert_eq!(
        (xyz.dislocation_bps, xyz.oracle, xyz.mark),
        (None, 0.0, 128.0)
    );
    assert_eq!(
        facts.iter().find(|f| f.coin == "para:NVDA").unwrap().oracle,
        0.0,
        "a NaN oracle reads as none published"
    );
    assert!(
        radar.peer_quotes("xyz:NVDA", 5_000, 0).is_none(),
        "no oracle of its own to compare"
    );
    assert_eq!(
        radar.peer_quotes("io:NVDA", 5_000, 0).unwrap().peers,
        vec![],
        "peers without an oracle are not peers"
    );
    assert_eq!(dislocation_bps(128.0, 0.0), None);
    assert_eq!(dislocation_bps(0.0, 128.0), None);
    assert_eq!(dislocation_bps(f64::INFINITY, f64::INFINITY), None);
    assert_eq!(
        dislocation_bps(1e300, 1e-300),
        None,
        "a ratio that is not a number"
    );
}

/// One deployer's oracle freezes at Friday's close while the market and the other deployers'
/// oracles move on. The radar shows it twice (the frozen venue's mark is far from its own
/// oracle; the oracles themselves are apart), and what it hands the guard reads as an oracle
/// off the others'. Once the oracle thaws, all three are gone.
#[test]
fn frozen_oracle_reaches_the_guard() {
    use crate::hip3_guard::{peer_oracle_reading, GuardCmd, GuardConfig, GuardProfile, Hip3Guard};
    let mut radar = Radar::new(vec![
        market("xyz:NVDA", true),
        market("para:NVDA", true),
        market("io:NVDA", true),
    ]);
    let mut guard = Hip3Guard::new(GuardProfile::WeekendStrict.apply(&GuardConfig::default()));
    guard.watch("xyz:NVDA");
    let mut tripped_at = None;
    // every second the market drifts up 0.1%; xyz's oracle stays at 128
    for second in 0..40u64 {
        let now = second * 1_000;
        let fair = 128.0 * (1.0 + 0.001 * second as f64);
        radar.on_ctx("xyz:NVDA", &ctx(fair, 128.0, 0.0, 5e6), true, now);
        radar.on_ctx("para:NVDA", &ctx(fair, fair, 0.0, 2e6), true, now);
        radar.on_ctx("io:NVDA", &ctx(fair * 1.0002, fair, 0.0, 1e6), true, now);
        let quotes = radar.peer_quotes("xyz:NVDA", 10_000, now).unwrap();
        let cmds =
            guard.on_peer_oracles("xyz:NVDA", quotes.oracle, quotes.price, &quotes.peers, now);
        if tripped_at.is_none() && cmds.iter().any(|c| matches!(c, GuardCmd::Alert { message, .. } if message.contains("DEPLOYER ORACLE ANOMALY"))) {
            tripped_at = Some(second);
        }
    }
    // 1.5% off the others is reached in the 16th second: 128 / (128 x 1.016) - 1 = -1.57%
    assert_eq!(tripped_at, Some(16));
    let now = 39_000;
    let snapshot = radar.snapshot(&ALL, now);
    let top = &snapshot.dislocations[0];
    assert_eq!(top.coin, "xyz:NVDA");
    assert!(
        close(top.dislocation_bps, 390.0, 1e-6),
        "the mark left the frozen oracle behind: {}",
        top.dislocation_bps
    );
    let arb = &snapshot.arbs[0];
    assert_eq!(arb.short, "xyz:NVDA", "rich against its own (stale) oracle");
    assert!(
        close(
            arb.oracle_gap_bps.abs(),
            (1.039 - 1.0) / 1.039 * 10_000.0,
            1e-6
        ),
        "the oracles themselves are apart: {}",
        arb.oracle_gap_bps
    );
    let quotes = radar.peer_quotes("xyz:NVDA", 10_000, now).unwrap();
    let reading = peer_oracle_reading(quotes.oracle, quotes.price, &quotes.peers).unwrap();
    assert!(
        reading.same_units
            && reading.peers == 2
            && close(reading.deviation_pct, (1.0 / 1.039 - 1.0) * 100.0, 1e-9),
        "{reading:?}"
    );
    // The oracle thaws.
    let fair = 128.0 * (1.0 + 0.001 * 39.0);
    radar.on_ctx("xyz:NVDA", &ctx(fair, fair, 0.0, 5e6), true, now + 1_000);
    let snapshot = radar.snapshot(&ALL, now + 1_000);
    assert!(
        snapshot
            .dislocations
            .iter()
            .all(|r| r.dislocation_bps.abs() < 3.0),
        "{:?}",
        snapshot.dislocations
    );
    assert!(snapshot.arbs[0].oracle_gap_bps.abs() < 1e-9);
    let quotes = radar.peer_quotes("xyz:NVDA", 10_000, now + 1_000).unwrap();
    assert!(
        peer_oracle_reading(quotes.oracle, quotes.price, &quotes.peers)
            .unwrap()
            .deviation_pct
            .abs()
            < 1e-9
    );
}

/// Thin book, as the radar shows it: a side that empties takes the market out of the table
/// (there is no spread to show) without ending its minute of spreads, and the book that comes
/// back is measured against the spreads from before.
#[test]
fn emptied_side_and_returning_book() {
    let mut radar = Radar::new(vec![market("xyz:GOLD", true)]);
    radar.on_ctx("xyz:GOLD", &ctx(100.0, 100.0, 0.0, 1e7), true, 0);
    for second in 0..20u64 {
        radar.on_book(
            &book("xyz:GOLD", ("100.00", "3"), ("100.02", "3")),
            true,
            second * 1_000,
        );
        radar.sample(second * 1_000);
    }
    let calm = radar.snapshot(&ALL, 19_000);
    assert!(
        close(calm.thin[0].widening.unwrap(), 1.0, 1e-9) && calm.thin[0].depth_source == "book"
    );
    assert!(
        close(calm.thin[0].bid_usd, 300.0, 1e-9)
            && close(calm.thin[0].imbalance, (300.0 - 300.06) / 600.06, 1e-9)
    );
    // The asks are pulled: nothing to quote against.
    let one_sided = L2Book {
        asks: Vec::new(),
        ..book("xyz:GOLD", ("100.00", "3"), ("100.02", "3"))
    };
    for second in 20..30u64 {
        radar.on_book(&one_sided, true, second * 1_000);
        radar.sample(second * 1_000);
    }
    let empty = radar.snapshot(&ALL, 29_000);
    assert!(empty.thin.is_empty() && empty.stats.with_bbo == 0);
    assert_eq!(radar.facts(29_000)[0].spread_bps, None);
    // The book returns five times as wide and one-sided in size: measured against the calm minute.
    radar.on_book(
        &book("xyz:GOLD", ("99.95", "9"), ("100.05", "1")),
        true,
        30_000,
    );
    let back = radar.snapshot(&ALL, 30_000);
    let row = &back.thin[0];
    assert!(
        close(row.median_spread_bps.unwrap(), 2.0, 1e-3) && close(row.widening.unwrap(), 5.0, 1e-2),
        "{row:?}"
    );
    assert!(
        close(row.imbalance, 0.8, 1e-3) && row.score > calm.thin[0].score * 5.0,
        "{row:?}"
    );
    // A book wider than the 10 bps depth window on both sides has no depth there: zero, not -0.
    radar.on_book(
        &book("xyz:GOLD", ("99.00", "9"), ("101.00", "1")),
        true,
        31_000,
    );
    let row = radar.snapshot(&ALL, 31_000).thin.remove(0);
    assert_eq!((row.bid_usd, row.ask_usd, row.imbalance), (0.0, 0.0, 0.0));
    assert!(
        row.bid_usd.is_sign_positive()
            && row.ask_usd.is_sign_positive()
            && row.imbalance.is_sign_positive(),
        "{row:?}"
    );
}

struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    /// A value near `around`, or one of the values no feed should carry.
    fn number(&mut self, around: f64) -> f64 {
        const BROKEN: [f64; 12] = [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            0.0,
            -0.0,
            -1.0,
            f64::MAX,
            f64::MIN,
            f64::MIN_POSITIVE,
            5e-324,
            1e300,
            1e-300,
        ];
        if self.below(4) == 0 {
            BROKEN[self.below(BROKEN.len() as u64) as usize]
        } else {
            around * (0.5 + self.unit())
        }
    }
    fn decimal(&mut self, around: f64) -> rust_decimal::Decimal {
        use rust_decimal::Decimal;
        match self.below(12) {
            0 => Decimal::ZERO,
            1 => Decimal::NEGATIVE_ONE,
            2 => Decimal::new(1, 20),
            3 => Decimal::from(10_000_000_000_000_000_000u64),
            _ => hl_core::px::from_f64(around * (0.9 + 0.2 * self.unit())).round_dp(6),
        }
    }
}

/// Numbers that are null in the JSON by design (nothing to show); every other number is one.
const MAY_BE_ABSENT: [&str; 11] = [
    "exec_edge_bps",
    "net_exec_bps",
    "oi_flag",
    "mid_dislocation_bps",
    "premium_bps",
    "median_spread_bps",
    "widening",
    "impact_width_bps",
    "mid",
    "dislocation_bps",
    "spread_bps",
];

/// Every number in what the browser and the extension rules get: finite, and never `-0`.
fn unusable_numbers(value: &serde_json::Value, key: &str, found: &mut Vec<String>) {
    match value {
        serde_json::Value::Null if !MAY_BE_ABSENT.contains(&key) => {
            found.push(format!("{key} is not a number"))
        }
        serde_json::Value::Number(n) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            if !x.is_finite() || (x == 0.0 && x.is_sign_negative()) {
                found.push(format!("{key} = {x}"));
            }
        }
        serde_json::Value::Array(items) => items
            .iter()
            .for_each(|item| unusable_numbers(item, key, found)),
        serde_json::Value::Object(fields) => fields
            .iter()
            .for_each(|(name, item)| unusable_numbers(item, name, found)),
        _ => {}
    }
}

/// Random market data with broken values mixed in (NaN, infinities, zeros, negative prices,
/// magnitudes no market has, books with an empty, a crossed or a nonsense side, clocks that
/// jump) never puts a NaN, an infinity or a negative zero into a snapshot, into the facts the
/// extension rules read or into what the guard is handed.
///
/// Env: FUZZ_STEPS (default 20,000), FUZZ_SEED.
#[test]
fn fuzz_radar_numbers_stay_usable() {
    let env_u64 = |name: &str| std::env::var(name).ok().and_then(|s| s.parse::<u64>().ok());
    let steps = env_u64("FUZZ_STEPS").unwrap_or(20_000);
    let seed = env_u64("FUZZ_SEED").unwrap_or(0xC0FFEE);
    let coins = [
        "xyz:NVDA",
        "para:NVDA",
        "io:NVDA",
        "BTC",
        "xyz:BTC",
        "ETH",
        "km:US500",
        "xyz:SP500",
        "xyz:GOLD",
    ];
    let mut dice = Dice(seed);
    let mut radar = Radar::new(
        coins
            .iter()
            .enumerate()
            .map(|(i, coin)| market(coin, i % 2 == 0))
            .collect(),
    );
    let mut now = 1_000_000u64;
    let (mut snapshots, mut rows, mut absent) = (0u64, 0u64, 0u64);
    for step in 0..steps {
        let coin = coins[dice.below(coins.len() as u64) as usize];
        let px = [128.0, 60_000.0, 0.000_012, 5_800.0][dice.below(4) as usize];
        now = match dice.below(50) {
            0 => now.saturating_add(600_000),
            1 => now.saturating_sub(5_000),
            2 => u64::MAX - dice.below(1_000),
            3 => 1_000_000,
            _ => now.saturating_add(dice.below(1_500)),
        };
        match dice.below(100) {
            0..=39 => {
                let some = |dice: &mut Dice, around: f64| {
                    (dice.below(5) != 0).then(|| dice.number(around))
                };
                let context = AssetCtx {
                    mark_px: dice.number(px),
                    oracle_px: dice.number(px),
                    mid_px: some(&mut dice, px),
                    funding: dice.number(0.0001) - 0.0001,
                    open_interest: dice.number(50_000.0),
                    day_ntl_vlm: dice.number(5e6),
                    prev_day_px: dice.number(px),
                    premium: some(&mut dice, 0.0005),
                    impact_bid: some(&mut dice, px * 0.999),
                    impact_ask: some(&mut dice, px * 1.001),
                };
                radar.on_ctx(coin, &context, dice.below(2) == 0, now);
            }
            40..=49 => radar.on_fast(coin, (dice.below(6) != 0).then(|| dice.number(px)), now),
            50..=79 => {
                let side = |dice: &mut Dice, toward: f64| -> Vec<hl_core::book::Level> {
                    (0..dice.below(4))
                        .map(|i| hl_core::book::Level {
                            px: dice.decimal(px * (1.0 + toward * (1.0 + i as f64))),
                            sz: dice.decimal(5.0),
                            n: 1,
                        })
                        .collect()
                };
                let book = L2Book {
                    coin: coin.to_string(),
                    time_ms: now,
                    bids: side(&mut dice, -0.0004),
                    asks: side(&mut dice, 0.0004),
                };
                radar.on_book(&book, dice.below(2) == 0, now);
            }
            80..=89 => radar.sample(now),
            90 => radar.clear_books(),
            91..=93 => {
                let mut changed = market(coin, dice.below(2) == 0);
                changed.taker_fee = dice.number(0.0005);
                changed.oi_cap_usd = (dice.below(2) == 0).then(|| dice.number(2e6));
                changed.isolated_only = dice.below(2) == 0;
                radar.update_market(changed);
            }
            94 => radar.set_builder_fees(dice.number(0.00002), dice.number(0.00005)),
            _ => {}
        }
        if step % 7 != 0 {
            continue;
        }
        let filter = RadarFilter {
            class: [RadarClass::All, RadarClass::Hip3, RadarClass::Crypto][dice.below(3) as usize],
            min_volume_usd: dice.number(100_000.0),
        };
        let snapshot = radar.snapshot(&filter, now);
        let facts = radar.facts(now);
        let mut found = Vec::new();
        unusable_numbers(
            &serde_json::to_value(&snapshot).unwrap(),
            "snapshot",
            &mut found,
        );
        unusable_numbers(&serde_json::to_value(&facts).unwrap(), "facts", &mut found);
        // Some(NaN) would read as "absent" in the JSON: these are looked at as they are.
        let mut optional: Vec<Option<f64>> = Vec::new();
        optional.extend(
            snapshot
                .arbs
                .iter()
                .flat_map(|r| [r.exec_edge_bps, r.net_exec_bps]),
        );
        optional.extend(snapshot.dislocations.iter().map(|r| r.mid_dislocation_bps));
        optional.extend(snapshot.funding.iter().map(|r| r.premium_bps));
        optional.extend(
            snapshot
                .thin
                .iter()
                .flat_map(|r| [r.median_spread_bps, r.widening, r.impact_width_bps]),
        );
        optional.extend(
            facts
                .iter()
                .flat_map(|f| [f.mid, f.dislocation_bps, f.spread_bps]),
        );
        absent += optional.iter().filter(|x| x.is_none()).count() as u64;
        if let Some(x) = optional.iter().flatten().find(|x| !x.is_finite()) {
            found.push(format!("an optional number is {x}"));
        }
        for coin in coins {
            if let Some(quotes) = radar.peer_quotes(coin, dice.below(20_000), now) {
                let all = quotes
                    .peers
                    .iter()
                    .flat_map(|(oracle, price)| [*oracle, *price])
                    .chain([quotes.oracle, quotes.price]);
                if let Some(x) = all.into_iter().find(|x| !(x.is_finite() && *x > 0.0)) {
                    found.push(format!("the guard is handed {x} for {coin}"));
                }
            }
        }
        assert!(
            found.is_empty(),
            "seed {seed:#x}, step {step}, t {now}: {found:?}\n{snapshot:?}"
        );
        assert!(
            snapshot.arbs.len() <= MAX_ROWS
                && snapshot
                    .arbs
                    .iter()
                    .all(|r| r.long != r.short && r.venues >= 2)
        );
        assert!(
            snapshot.arbs.iter().all(|r| r
                .net_exec_bps
                .zip(r.exec_edge_bps)
                .is_none_or(|(net, exec)| net <= exec)),
            "fees never add to the edge"
        );
        assert!(
            snapshot
                .thin
                .iter()
                .all(|r| r.spread_bps >= 0.0 && r.score >= 1.0 && r.imbalance.abs() <= 1.0),
            "{:?}",
            snapshot.thin
        );
        assert_eq!(snapshot.stats.markets, coins.len());
        let _ = (
            radar.hot_dislocations(5, dice.number(1e5), now),
            radar.top_by_volume(3, true),
            radar.group_members(),
        );
        snapshots += 1;
        rows += (snapshot.arbs.len()
            + snapshot.dislocations.len()
            + snapshot.funding.len()
            + snapshot.thin.len()
            + facts.len()) as u64;
    }
    println!("radar fuzz: {steps} steps, {snapshots} snapshots, {rows} rows and facts checked, {absent} optional numbers absent");
    assert!(rows > snapshots, "the generator produced rows to check");
}
