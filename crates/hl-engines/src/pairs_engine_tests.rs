use super::*;
use serde_json::json;
use std::str::FromStr;

/// KERF's published builder fee on a standard market (0.5 bps), charged on every fill.
const BUILDER: f64 = 0.00005;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec_a() -> MarketSpec {
    MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn spec_b() -> MarketSpec {
    MarketSpec {
        coin: "ETH".into(),
        asset_id: 1,
        sz_decimals: 4,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn book(coin: &str, bid: &str, ask: &str) -> L2Book {
    L2Book::from_wire(json!({
        "coin": coin, "time": 1,
        "levels": [[{"px": bid, "sz": "1000", "n": 1}], [{"px": ask, "sz": "1000", "n": 1}]]
    }))
    .unwrap()
}

fn config(long_spread: bool) -> PairConfig {
    PairConfig {
        kind: PairKind::Spread,
        entry: PairEntry::Passive,
        leg_a: "xyz:NVDA".into(),
        leg_b: "ETH".into(),
        long_spread,
        usd_per_leg: 1_000.0,
        beta: 1.0,
        tp_pct: Some(1.0),
        sl_pct: Some(0.5),
        trigger_confirm_ms: 750,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        fee_a: hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard),
        fee_b: hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard),
        reprice_mode: RepriceMode::Modify,
        close_mode: CloseMode::Taker,
        maker_close_timeout_ms: 20_000,
        shield_enabled: true,
        funding_guard: None,
    }
}

/// NVDA mid 141.65 -> 7.059 shares; ETH mid 2000 -> 0.5 ETH.
fn pair(long_spread: bool) -> PairsEngine {
    PairsEngine::new(
        3,
        config(long_spread),
        spec_a(),
        spec_b(),
        141.65,
        2_000.0,
        0,
    )
    .unwrap()
}

struct Placed {
    req_id: u64,
    coin: String,
    is_buy: bool,
    px: Decimal,
    sz: Decimal,
    tif: Tif,
    reduce_only: bool,
    cloid: crate::Cloid,
}

fn placed(cmd: &ExecCmd) -> Placed {
    match cmd {
        ExecCmd::Place {
            req_id,
            coin,
            is_buy,
            px,
            sz,
            tif,
            reduce_only,
            cloid,
            ..
        } => Placed {
            req_id: *req_id,
            coin: coin.clone(),
            is_buy: *is_buy,
            px: *px,
            sz: *sz,
            tif: *tif,
            reduce_only: *reduce_only,
            cloid: *cloid,
        },
        other => panic!("expected Place, got {other:?}"),
    }
}

fn one(cmds: Vec<ExecCmd>) -> Placed {
    assert_eq!(cmds.len(), 1, "expected exactly one command, got {cmds:?}");
    placed(&cmds[0])
}

fn fill_a(p: &PairsEngine, tid: u64, px: &str, sz: &str, cloid: crate::Cloid) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 0,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy: p.cfg.long_spread,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: 0,
    }
}

fn filled(sz: &str, px: &str) -> ExecResult {
    ExecResult::Filled {
        oid: 900,
        total_sz: d(sz),
        avg_px: d(px),
    }
}

/// Feeds both books and rests the leg-A entry order; returns its cloid.
fn opened(p: &mut PairsEngine) -> crate::Cloid {
    assert!(p
        .on_book(&book("ETH", "1999.5", "2000.5"), 1_000)
        .is_empty());
    let entry = one(p.on_book(&book("xyz:NVDA", "141.64", "141.66"), 1_000));
    assert_eq!(entry.coin, "xyz:NVDA");
    assert_eq!(entry.tif, Tif::Alo, "leg A is always entered passively");
    assert_eq!(entry.is_buy, p.cfg.long_spread);
    assert_eq!(entry.sz, d("7.059"));
    assert!(p
        .on_exec_result(
            entry.req_id,
            ExecResult::Resting { oid: 501 },
            Timing::default(),
            1_010
        )
        .is_empty());
    entry.cloid
}

/// Fills the whole entry and the whole hedge; returns the pair in the `Open` state.
fn fully_open(long_spread: bool) -> PairsEngine {
    let mut p = pair(long_spread);
    let cloid = opened(&mut p);
    let px_a = if long_spread { "141.64" } else { "141.66" };
    let hedge = one(p.on_fill(&fill_a(&p, 1, px_a, "7.059", cloid), 2_000));
    let px_b = if long_spread { "1999.5" } else { "2000.5" };
    assert!(p
        .on_exec_result(hedge.req_id, filled("0.5", px_b), Timing::default(), 2_030)
        .is_empty());
    assert_eq!(p.state(), PairState::Open);
    p
}

#[test]
fn sizes_both_legs_from_usd_and_beta() {
    let p = pair(true);
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.target_sz, "7.059");
    assert_eq!(snap.leg_b.target_sz, "0.5");
    assert_eq!(snap.state, PairState::Opening);

    let mut cfg = config(true);
    cfg.beta = 0.6;
    let p = PairsEngine::new(1, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    assert_eq!(p.snapshot().leg_b.target_sz, "0.3");
}

#[test]
fn rejects_invalid_pairs() {
    let mut same = config(true);
    same.leg_b = "xyz:NVDA".into();
    assert!(PairsEngine::new(1, same, spec_a(), spec_a(), 141.65, 141.65, 0).is_err());
    let mut tiny = config(true);
    tiny.usd_per_leg = 5.0;
    assert!(PairsEngine::new(1, tiny, spec_a(), spec_b(), 141.65, 2_000.0, 0).is_err());
    assert!(PairsEngine::new(1, config(true), spec_a(), spec_b(), 141.65, 0.0, 0).is_err());
}

#[test]
fn partial_fill_is_hedged_proportionally() {
    let mut p = pair(true);
    let cloid = opened(&mut p);

    // 3 of 7.059 shares fill -> 42.5% -> 0.2124 ETH must be sold right now.
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3", cloid), 2_000));
    assert_eq!(hedge.coin, "ETH");
    assert_eq!(hedge.tif, Tif::Ioc);
    assert!(!hedge.is_buy, "long spread = short leg B");
    assert!(!hedge.reduce_only);
    assert_eq!(hedge.sz, d("0.2124"));
    // 10 bps through the bid: 1999.5 * 0.999 = 1997.5005 -> 1997.5 (5 significant figures).
    assert_eq!(hedge.px, d("1997.5"));
    assert_eq!(crate::parse_cloid(&hedge.cloid), Some((3, LEG_B_HEDGE, 1)));

    // While the hedge is in flight nothing else is sent, even if more of leg A fills.
    assert!(p
        .on_fill(&fill_a(&p, 2, "141.64", "1", cloid), 2_005)
        .is_empty());

    // Hedge acknowledged 30 ms after the first fill -> the next tranche goes out at once.
    let next = one(p.on_exec_result(
        hedge.req_id,
        filled("0.2124", "1999.5"),
        Timing::default(),
        2_030,
    ));
    assert_eq!(
        next.sz,
        d("0.0709"),
        "0.5 * 4/7.059 = 0.2833 target, minus 0.2124 done"
    );
    let snap = p.snapshot();
    assert_eq!(snap.leg_b.position, "-0.2124");
    assert_eq!(snap.hedges, 1);
    assert_eq!(snap.last_hedge_ms, Some(30));
    assert_eq!(snap.state, PairState::Opening);
}

#[test]
fn full_entry_ends_perfectly_hedged_and_open() {
    let p = fully_open(true);
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.position, "7.059");
    assert_eq!(snap.leg_b.position, "-0.5");
    assert!((snap.leg_a.entry_px.unwrap() - 141.64).abs() < 1e-9);
    assert!((snap.leg_b.entry_px.unwrap() - 1999.5).abs() < 1e-9);
    // 7.059 * 141.65 - 0.5 * 2000 = -0.09: residual from lot rounding only.
    assert!(snap.unhedged_usd.abs() < 1.0, "{}", snap.unhedged_usd);
}

#[test]
fn short_spread_mirrors_both_legs() {
    let mut p = pair(false);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.66", "7.059", cloid), 2_000));
    assert!(hedge.is_buy, "short spread = long leg B");
    assert_eq!(hedge.sz, d("0.5"));
    // 10 bps through the ask, rounded up onto the grid: 2000.5 * 1.001 = 2002.5005 -> 2002.6.
    assert_eq!(hedge.px, d("2002.6"));
    p.on_exec_result(
        hedge.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        2_020,
    );
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.position, "-7.059");
    assert_eq!(snap.leg_b.position, "0.5");
    assert_eq!(snap.state, PairState::Open);
}

#[test]
fn hedge_crumbs_are_carried() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    // 0.05 shares = $7 of leg A -> $7 of ETH, below the $10 minimum: nothing can be sent yet.
    assert!(p
        .on_fill(&fill_a(&p, 1, "141.64", "0.05", cloid), 2_000)
        .is_empty());
    assert!(p.snapshot().unhedged_usd > 6.0);
    // Another 0.05 -> $14 in total: the combined hedge goes out.
    let hedge = one(p.on_fill(&fill_a(&p, 2, "141.64", "0.05", cloid), 2_100));
    assert_eq!(hedge.sz, d("0.007"));
}

#[test]
fn partial_hedge_retries_wider() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    assert_eq!(hedge.sz, d("0.5"));

    // Only 0.3 was available inside the cap.
    let retry = one(p.on_exec_result(
        hedge.req_id,
        filled("0.3", "1999.0"),
        Timing::default(),
        2_020,
    ));
    assert_eq!(retry.sz, d("0.2"));
    assert_eq!(
        retry.px,
        d("1995.5"),
        "second attempt reaches 20 bps: 1999.5 * 0.998 = 1995.501"
    );

    // Nothing at all this time ("could not immediately match"): widen again.
    let none =
        ExecResult::rejected("Order could not immediately match against any resting orders.");
    let retry = one(p.on_exec_result(retry.req_id, none, Timing::default(), 2_040));
    assert_eq!(retry.px, d("1993.5"), "third attempt reaches 30 bps");
    p.on_exec_result(
        retry.req_id,
        filled("0.2", "1994.0"),
        Timing::default(),
        2_060,
    );
    assert_eq!(p.state(), PairState::Open);
    assert_eq!(p.snapshot().leg_b.position, "-0.5");
}

#[test]
fn rejected_hedge_fails_pair() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3", cloid), 2_000));

    let margin = ExecResult::rejected("Insufficient margin to place order.");
    let cmds = p.on_exec_result(hedge.req_id, margin, Timing::default(), 2_020);
    // the resting leg-A order is canceled so the imbalance cannot grow
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 501, .. }]),
        "{cmds:?}"
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Failed);
    assert!(snap.reason.contains("LEGS ARE IMBALANCED"));
    assert!(snap.unhedged_usd > 400.0);

    // The user can still flatten what is left with "Close Pair".
    let cancel_req = cmds[0].req_id();
    p.on_exec_result(cancel_req, ExecResult::Canceled, Timing::default(), 2_040);
    p.on_tick(2_400);
    let close = one(p.close("manual", None, 2_500));
    assert_eq!(
        (close.coin.as_str(), close.is_buy, close.reduce_only),
        ("xyz:NVDA", false, true)
    );
    assert_eq!(close.sz, d("3"));
    p.on_exec_result(
        close.req_id,
        filled("3", "141.64"),
        Timing::default(),
        2_520,
    );
    assert_eq!(p.state(), PairState::Closed);
}

#[test]
fn pnl_marked_across_both_legs() {
    let mut p = fully_open(true);
    // NVDA +1%, ETH flat.
    p.on_book(&book("xyz:NVDA", "143.05", "143.07"), 3_000);
    let snap = p.snapshot();
    let gross = 7.059 * (143.06 - 141.64) - 0.5 * (2000.0 - 1999.5);
    // maker fee + KERF's published builder fee (0.5 bps); leg B fees arrive with its fill, none reported here
    let fees = 7.059 * 141.64 * (0.00003 + BUILDER);
    assert!(
        (snap.pnl_usd.unwrap() - (gross - fees)).abs() < 1e-6,
        "{:?}",
        snap.pnl_usd
    );
    assert!((snap.pnl_pct.unwrap() - (gross - fees) / 10.0).abs() < 1e-6);
}

#[test]
fn take_profit_closes_both_legs() {
    let mut p = fully_open(true);
    // +1.0% on $1000 needs about $10: NVDA up 1.2%.
    assert!(
        p.on_book(&book("xyz:NVDA", "143.35", "143.37"), 3_000)
            .is_empty(),
        "must be confirmed first"
    );
    assert!(p.on_tick(3_500).is_empty());
    let cmds = p.on_tick(3_750);
    assert_eq!(
        cmds.len(),
        2,
        "both legs are closed in the same instant: {cmds:?}"
    );
    let close_a = placed(&cmds[0]);
    let close_b = placed(&cmds[1]);
    assert_eq!(
        (close_a.coin.as_str(), close_a.is_buy, close_a.sz),
        ("xyz:NVDA", false, d("7.059"))
    );
    assert_eq!(
        (close_b.coin.as_str(), close_b.is_buy, close_b.sz),
        ("ETH", true, d("0.5"))
    );
    for close in [&close_a, &close_b] {
        assert_eq!(close.tif, Tif::Ioc);
        assert!(
            close.reduce_only,
            "closing orders can never open a position"
        );
    }
    assert_eq!(p.state(), PairState::Closing);
    assert!(
        p.on_tick(3_760).is_empty(),
        "no duplicate close orders while the first are in flight"
    );

    p.on_exec_result(
        close_a.req_id,
        filled("7.059", "143.35"),
        Timing::default(),
        3_030,
    );
    assert_eq!(p.state(), PairState::Closing);
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_035,
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert!(snap.reason.starts_with("take profit"), "{}", snap.reason);
    assert_eq!(snap.leg_a.position, "0");
    assert_eq!(snap.leg_b.position, "0");
    // Realized: A +1.71 * 7.059, B -1.0 * 0.5, minus the entry maker fee and the builder fee.
    let realized =
        7.059 * (143.35 - 141.64) - 0.5 * (2000.5 - 1999.5) - 7.059 * 141.64 * (0.00003 + BUILDER);
    assert!((snap.pnl_usd.unwrap() - realized).abs() < 1e-6);
    assert!(p.is_terminal());
}

#[test]
fn stop_loss_uses_combined_pnl() {
    let mut p = fully_open(true);
    // Both legs fall 2%: a single-leg stop would fire, the spread is unchanged. The two books
    // update 300 ms apart, so for a moment the pair *looks* 2% under water.
    assert!(p
        .on_book(&book("xyz:NVDA", "138.80", "138.82"), 3_000)
        .is_empty());
    assert!(p.snapshot().pnl_pct.unwrap() < -1.9);
    assert!(p.on_tick(3_200).is_empty());
    let cmds = p.on_book(&book("ETH", "1959.5", "1960.5"), 3_300);
    assert!(p.on_tick(5_000).is_empty());
    assert_eq!(
        p.state(),
        PairState::Open,
        "hedged move must not stop the pair out: {cmds:?}"
    );

    // Now the spread itself moves against us by 0.6% and stays there.
    assert!(p
        .on_book(&book("ETH", "1971.5", "1972.5"), 6_000)
        .is_empty());
    let cmds = p.on_tick(6_750);
    assert_eq!(cmds.len(), 2);
    assert_eq!(p.state(), PairState::Closing);
    for cmd in &cmds {
        let request = placed(cmd);
        p.on_exec_result(
            request.req_id,
            filled(&request.sz.to_string(), &request.px.to_string()),
            Timing::default(),
            4_020,
        );
    }
    assert!(p.snapshot().reason.starts_with("stop loss"));
}

#[test]
fn close_during_entry_cancels_chase() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.2124", "1999.5"),
        Timing::default(),
        2_020,
    );

    // "Close Pair" while 4.059 shares are still working.
    let cmds = p.close("manual", None, 2_500);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 501, .. }]),
        "{cmds:?}"
    );
    assert_eq!(p.state(), PairState::Closing);
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        2_520,
    );
    assert!(
        p.on_tick(2_600).is_empty(),
        "waits for late fills before sizing the close"
    );

    let cmds = p.on_tick(2_800);
    assert_eq!(cmds.len(), 2);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_eq!(close_a.sz, d("3"));
    assert_eq!(close_b.sz, d("0.2124"));
    p.on_exec_result(
        close_a.req_id,
        filled("3", "141.64"),
        Timing::default(),
        2_820,
    );
    p.on_exec_result(
        close_b.req_id,
        filled("0.2124", "2000.5"),
        Timing::default(),
        2_825,
    );
    assert_eq!(p.state(), PairState::Closed);
    assert_eq!(p.snapshot().reason, "manual");
}

#[test]
fn canceled_entry_closes_cleanly() {
    let mut p = pair(true);
    opened(&mut p);
    let cmds = p.close("manual", None, 1_500);
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        1_520,
    );
    assert!(p.on_tick(1_900).is_empty());
    assert_eq!(p.state(), PairState::Closed);
    assert!(p.is_terminal());
}

#[test]
fn iceberg_entry_hedges_slice_by_slice() {
    let mut cfg = config(true);
    cfg.slice_usd = Some(250.0); // 1.764 shares per slice
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    p.on_book(&book("ETH", "1999.5", "2000.5"), 1_000);
    let entry = one(p.on_book(&book("xyz:NVDA", "141.64", "141.66"), 1_000));
    assert_eq!(entry.sz, d("1.764"));
    p.on_exec_result(
        entry.req_id,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );

    // First slice fills: the next slice and the hedge for the first leave together.
    let cmds = p.on_fill(&fill_a(&p, 1, "141.64", "1.764", entry.cloid), 2_000);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    let next_slice = placed(&cmds[0]);
    let hedge = placed(&cmds[1]);
    assert_eq!(
        (next_slice.coin.as_str(), next_slice.tif),
        ("xyz:NVDA", Tif::Alo)
    );
    assert_eq!((hedge.coin.as_str(), hedge.tif), ("ETH", Tif::Ioc));
    assert_eq!(hedge.sz, d("0.1249"), "0.5 * 1.764 / 7.059");
}

#[test]
fn series_sampled_once_per_second() {
    let mut p = fully_open(true);
    p.on_tick(3_000);
    p.on_tick(3_400);
    p.on_book(&book("xyz:NVDA", "142.34", "142.36"), 3_900); // +0.49%
    p.on_tick(4_000);
    let series = p.snapshot().series;
    assert_eq!(series.len(), 2);
    assert!(series[0].spread_pct.abs() < 1e-9);
    assert!(
        (series[1].spread_pct - 0.4942).abs() < 1e-3,
        "{}",
        series[1].spread_pct
    );
    assert!(series[1].pnl_pct.unwrap() > 0.4);
}

#[test]
fn long_running_pair_view_stays_small() {
    let mut p = fully_open(true);
    for k in 0..1_000u64 {
        p.on_tick(3_000 + k * 1_000);
    }
    let snap = p.snapshot();
    assert_eq!(snap.series.len(), 200);
    assert!(snap.series.windows(2).all(|w| w[0].t_ms < w[1].t_ms));
    assert_eq!(
        snap.series.last().unwrap().t_ms,
        3_000 + 999 * 1_000,
        "latest sample always shown"
    );
    assert!(snap.chase.events.is_empty());
    let bytes = serde_json::to_string(&snap).unwrap().len();
    assert!(bytes < 16 * 1024, "{bytes} bytes");
}

fn alo(cmds: &[ExecCmd]) -> Placed {
    let placed = one(cmds.to_vec());
    assert_eq!(placed.tif, Tif::Alo);
    placed
}

#[test]
fn maker_close_steps_leg_b() {
    let mut p = fully_open(true); // long 7.059 NVDA, short 0.5 ETH
    let cmds = p.close("manual", Some(CloseMode::Maker), 3_000);
    // leg A: reduce-only post-only sell at the best ask, tagged as the close leg
    let close_a = alo(&cmds);
    assert_eq!(
        (close_a.coin.as_str(), close_a.is_buy, close_a.reduce_only),
        ("xyz:NVDA", false, true)
    );
    assert_eq!(close_a.sz, d("7.059"));
    assert_eq!(close_a.px, d("141.66"));
    assert_eq!(crate::parse_cloid(&close_a.cloid).unwrap().1, LEG_A_CLOSE);
    assert!(
        close_a.req_id >= 1 << 32 && close_a.req_id < 1 << 40,
        "close chase has its own request range"
    );
    assert_eq!(p.state(), PairState::Closing);
    assert_eq!(p.snapshot().close_mode, CloseMode::Maker);
    assert!(p.snapshot().close_chase.is_some());
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );

    // Half of leg A closes passively -> half of leg B is bought back at once (reduce-only IOC).
    let mut fill = fill_a(&p, 50, "141.66", "3.5", close_a.cloid);
    fill.is_buy = false;
    let hedge = one(p.on_fill(&fill, 3_500));
    assert_eq!(
        (
            hedge.coin.as_str(),
            hedge.is_buy,
            hedge.tif,
            hedge.reduce_only
        ),
        ("ETH", true, Tif::Ioc, true)
    );
    assert_eq!(hedge.sz, d("0.2479"), "0.5 * 3.5 / 7.059");
    p.on_exec_result(
        hedge.req_id,
        filled("0.2479", "2000.5"),
        Timing::default(),
        3_520,
    );
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.position, "3.559");
    assert_eq!(snap.leg_b.position, "-0.2521");
    assert!((snap.unhedged_usd).abs() < 2.0, "{}", snap.unhedged_usd);

    // The rest of leg A fills; leg B is closed to zero, and the pair ends Closed.
    let mut fill = fill_a(&p, 51, "141.66", "3.559", close_a.cloid);
    fill.is_buy = false;
    let hedge = one(p.on_fill(&fill, 4_000));
    assert_eq!(hedge.sz, d("0.2521"));
    assert!(hedge.reduce_only);
    p.on_exec_result(
        hedge.req_id,
        filled("0.2521", "2000.5"),
        Timing::default(),
        4_020,
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(snap.leg_a.position, "0");
    assert_eq!(snap.leg_b.position, "0");
    assert!(p.is_terminal());
    // Leg A paid maker fees (plus the builder fee) on the way out, not taker fees.
    let maker_fees = 7.059 * 141.64 * (0.00003 + BUILDER) + 7.059 * 141.66 * (0.00003 + BUILDER);
    assert!(
        (snap.leg_a.fees_usd - maker_fees).abs() < 1e-6,
        "{}",
        snap.leg_a.fees_usd
    );
}

#[test]
fn maker_close_converts_to_taker() {
    let mut p = fully_open(true);
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );
    // The user presses "Close pair" again: the passive order is pulled...
    let cmds = p.close("manual", Some(CloseMode::Taker), 3_500);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 701, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        3_520,
    );
    assert!(
        p.on_tick(3_600).is_empty(),
        "settle window of the close chase"
    );
    // ...and both legs are flattened with IOC orders.
    let cmds = p.on_tick(3_800);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_eq!((close_a.tif, close_a.sz), (Tif::Ioc, d("7.059")));
    assert_eq!((close_b.tif, close_b.sz), (Tif::Ioc, d("0.5")));
    p.on_exec_result(
        close_a.req_id,
        filled("7.059", "141.64"),
        Timing::default(),
        3_820,
    );
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_825,
    );
    assert_eq!(p.state(), PairState::Closed);
}

#[test]
fn take_profit_uses_maker_close() {
    let mut cfg = config(true);
    cfg.close_mode = CloseMode::Maker;
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.5", "1999.5"),
        Timing::default(),
        2_030,
    );
    assert_eq!(p.state(), PairState::Open);
    p.on_book(&book("xyz:NVDA", "143.35", "143.37"), 3_000);
    let cmds = p.on_tick(3_750);
    let close_a = alo(&cmds);
    assert_eq!(
        (close_a.is_buy, close_a.reduce_only, close_a.px),
        (false, true, d("143.37"))
    );
}

#[test]
fn maker_close_falls_back_on_failure() {
    let mut p = fully_open(true);
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    let cmds = p.on_exec_result(
        close_a.req_id,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        3_010,
    );
    // passive close failed outright: both legs go as takers right away
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    assert!(cmds.iter().all(|c| matches!(
        c,
        ExecCmd::Place {
            tif: Tif::Ioc,
            reduce_only: true,
            ..
        }
    )));
}

#[test]
fn stop_loss_is_always_taker() {
    let mut cfg = config(true);
    cfg.close_mode = CloseMode::Maker;
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.5", "1999.5"),
        Timing::default(),
        2_030,
    );
    // The spread moves 0.6% against us and stays there.
    p.on_book(&book("ETH", "2011.5", "2012.5"), 3_000);
    let cmds = p.on_tick(3_750);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    assert!(cmds.iter().all(|c| matches!(
        c,
        ExecCmd::Place {
            tif: Tif::Ioc,
            reduce_only: true,
            ..
        }
    )));
    assert_eq!(p.snapshot().close_mode, CloseMode::Taker);
    assert!(p.snapshot().close_chase.is_none());
}

#[test]
fn maker_close_times_out_to_taker() {
    let mut p = fully_open(true);
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );
    // Partially closed passively in the meantime.
    let mut fill = fill_a(&p, 50, "141.66", "2", close_a.cloid);
    fill.is_buy = false;
    let hedge = one(p.on_fill(&fill, 5_000));
    assert_eq!(hedge.sz, d("0.1416"));
    p.on_exec_result(
        hedge.req_id,
        filled("0.1416", "2000.5"),
        Timing::default(),
        5_020,
    );
    assert!(p.on_tick(22_000).is_empty() || p.state() == PairState::Closing);
    // 20 s after the start: the passive order is pulled...
    let cmds = p.on_tick(23_100);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 701, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        23_120,
    );
    assert!(p.on_tick(23_200).is_empty(), "settle window");
    // ...and the remainder of both legs goes as IOC.
    let cmds = p.on_tick(23_500);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_eq!((close_a.tif, close_a.sz), (Tif::Ioc, d("5.059")));
    assert_eq!((close_b.tif, close_b.sz), (Tif::Ioc, d("0.3584")));
    p.on_exec_result(
        close_a.req_id,
        filled("5.059", "141.64"),
        Timing::default(),
        23_520,
    );
    p.on_exec_result(
        close_b.req_id,
        filled("0.3584", "2000.5"),
        Timing::default(),
        23_525,
    );
    assert_eq!(p.state(), PairState::Closed);
}

/// After a maker close timed out, the taker IOC that finished leg A was counted twice (once from
/// its order response, once through the finished close chase), leaving the books short and the
/// pair unable to close.
#[test]
fn taker_finish_counted_once() {
    let mut p = fully_open(true);
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );
    let mut passive = fill_a(&p, 50, "141.66", "2", close_a.cloid);
    passive.is_buy = false;
    let hedge = one(p.on_fill(&passive, 5_000));
    p.on_exec_result(
        hedge.req_id,
        filled(&hedge.sz.to_string(), "2000.5"),
        Timing::default(),
        5_020,
    );
    // Timeout -> cancel -> settle -> taker IOCs for the rest.
    let cancel = p.on_tick(23_100);
    p.on_exec_result(
        cancel[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        23_120,
    );
    p.on_tick(23_200);
    let cmds = p.on_tick(23_500);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_ne!(
        crate::parse_cloid(&close_a.cloid).unwrap().1,
        LEG_A_CLOSE,
        "taker close has its own tag"
    );
    p.on_exec_result(
        close_a.req_id,
        filled("5.059", "141.64"),
        Timing::default(),
        23_520,
    );
    p.on_exec_result(
        close_b.req_id,
        filled(&close_b.sz.to_string(), "2000.5"),
        Timing::default(),
        23_525,
    );
    // The fills of both IOCs arrive afterwards on the fill stream, as they do live.
    let mut taker_a = fill_a(&p, 60, "141.64", "5.059", close_a.cloid);
    taker_a.is_buy = false;
    taker_a.fee = Some(0.06);
    p.on_fill(&taker_a, 23_600);
    let mut taker_b = fill_a(&p, 61, "2000.5", &close_b.sz.to_string(), close_b.cloid);
    taker_b.coin = "ETH".into();
    taker_b.is_buy = true;
    p.on_fill(&taker_b, 23_610);
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.position, "0", "counted once");
    assert_eq!(snap.leg_b.position, "0");
    assert_eq!(snap.state, PairState::Closed);
}

fn fill_b(tid: u64, px: &str, sz: &str, is_buy: bool, cloid: crate::Cloid) -> Fill {
    Fill {
        coin: "ETH".into(),
        oid: 0,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

#[test]
fn lost_hedge_answer_settled_from_fills() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    assert_eq!(hedge.sz, d("0.5"));
    // answer lost, but the IOC did fill on the exchange
    assert!(p
        .on_exec_result(
            hedge.req_id,
            ExecResult::transport("timeout"),
            Timing::default(),
            7_000
        )
        .is_empty());
    for t in [7_100, 8_000, 12_000] {
        assert!(
            p.on_tick(t).is_empty(),
            "no second hedge while the first is unconfirmed"
        );
    }
    // its fill arrives on the stream; the host confirms the stream is current past the send
    p.on_fill(&fill_b(5, "1999.5", "0.5", false, hedge.cloid), 12_100);
    assert!(
        p.set_fills_watermark(1_500, 12_200).is_empty(),
        "not yet: the stream is not past the send"
    );
    assert!(p.set_fills_watermark(3_100, 12_300).is_empty());
    let snap = p.snapshot();
    assert_eq!(
        snap.leg_b.position, "-0.5",
        "settled from the fill: exactly one hedge"
    );
    assert_eq!(snap.state, PairState::Open);
}

#[test]
fn unfilled_lost_hedge_is_resent() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        ExecResult::transport("connection reset"),
        Timing::default(),
        2_100,
    );
    // the stream is live past the send and shows no fill for it, so it never executed
    let again = one(p.set_fills_watermark(3_200, 3_300));
    assert_eq!((again.coin.as_str(), again.sz), ("ETH", d("0.5")));
    assert_ne!(again.cloid, hedge.cloid);
    assert_eq!(p.snapshot().leg_b.position, "0");
}

#[test]
fn rate_limited_hedge_is_retried() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    let refused = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429".into(),
    };
    assert!(p
        .on_exec_result(hedge.req_id, refused, Timing::default(), 2_010)
        .is_empty());
    let again = one(p.on_tick(2_400));
    assert_eq!(
        again.sz,
        d("0.5"),
        "definitely not sent: retried after the back-off"
    );
}

/// A fully open long-spread pair with the funding guard on (0% APR, 15 min).
fn open_with_funding_guard() -> PairsEngine {
    let mut cfg = config(true);
    cfg.funding_guard = Some(FundingGuardConfig {
        min_net_apr_pct: 0.0,
        sustain_ms: 15 * 60_000,
    });
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    assert!(p
        .on_exec_result(
            hedge.req_id,
            filled("0.5", "1999.5"),
            Timing::default(),
            2_030
        )
        .is_empty());
    assert_eq!(p.state(), PairState::Open);
    p
}

#[test]
fn net_funding_follows_leg_sides() {
    // Long A / short B: receives B's +0.02%/h, pays A's +0.01%/h -> +0.01%/h = +87.6% a year.
    assert!((pair_net_funding_apr(true, 1.0, 0.0001, 0.0002) - 87.6).abs() < 1e-9);
    // short spread is the mirror image
    assert!((pair_net_funding_apr(false, 1.0, 0.0001, 0.0002) + 87.6).abs() < 1e-9);
    // beta scales leg B's notional, and so its funding
    assert!((pair_net_funding_apr(true, 0.5, 0.0, 0.0002) - 87.6).abs() < 1e-9);
}

#[test]
fn funding_flip_waits_for_sustain() {
    let mut p = open_with_funding_guard();
    let minute = 60_000;
    assert!(
        p.on_funding(12.0, 10_000).is_empty(),
        "the pair collects: nothing to do"
    );
    // the rate flips at t = 20 s and stays negative
    for t in (20_000..20_000 + 15 * minute).step_by(30_000) {
        assert!(
            p.on_funding(-4.0, t).is_empty(),
            "no unwind before the full 15 minutes (t = {t})"
        );
    }
    assert_eq!(p.state(), PairState::Open);
    let guard = p.snapshot().funding_guard.unwrap();
    assert_eq!(guard.below_since_ms, Some(20_000));
    assert!(!guard.tripped);

    // 15 minutes after the flip the regular maker close starts on leg A (reduce-only, post-only)
    let commands = p.on_funding(-4.0, 20_000 + 15 * minute);
    let close = one(commands);
    assert_eq!(close.coin, "xyz:NVDA");
    assert!(
        close.reduce_only && close.tif == Tif::Alo,
        "maker close first, taker only as the fallback"
    );
    assert!(!close.is_buy, "selling the long leg A");
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closing);
    assert_eq!(snap.close_mode, CloseMode::Maker);
    assert!(snap.funding_guard.unwrap().tripped);
    let notes = p.take_notes();
    let note = notes
        .iter()
        .find(|n| n.kind == "funding")
        .expect("the reason goes to the execution log");
    assert!(
        note.text.contains("funding flip") && note.text.contains("-4.0% APR"),
        "{}",
        note.text
    );
    // fires once, later readings change nothing
    assert!(p.on_funding(-9.0, 20_000 + 20 * minute).is_empty());
}

/// A long-spread pair with the funding guard on (0% APR, a 90 s window), its entry resting.
fn opening_with_a_90s_guard() -> (PairsEngine, crate::Cloid) {
    let mut cfg = config(true);
    cfg.funding_guard = Some(FundingGuardConfig {
        min_net_apr_pct: 0.0,
        sustain_ms: 90_000,
    });
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    let cloid = opened(&mut p);
    assert_eq!(p.state(), PairState::Opening);
    (p, cloid)
}

/// 1.2.2 (the live run of 2026-12-08): the window of the Funding Guard runs from "both legs in
/// place". It used to run from the start of the task: a pair whose entry rested while the rate was
/// below the threshold was unwound the moment the window ran out, counted from before a leg was
/// on.
#[test]
fn funding_window_starts_when_both_legs_are_on() {
    let (mut p, cloid) = opening_with_a_90s_guard();
    // the rate is below the threshold all the time the entry rests: well past the 90 s
    for t in (2_000..=200_000).step_by(1_000) {
        assert!(
            p.on_funding(-4.0, t).is_empty(),
            "a pair that is still opening is not unwound (t = {t})"
        );
    }
    assert_eq!(p.state(), PairState::Opening);
    let guard = p.snapshot().funding_guard.unwrap();
    assert_eq!(
        (guard.below_since_ms, guard.tripped),
        (None, false),
        "the window has not started"
    );
    assert_eq!(guard.net_apr_pct, Some(-4.0), "the rate is shown meanwhile");

    // both legs on at t = 201 s
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 201_000));
    assert!(p
        .on_exec_result(
            hedge.req_id,
            filled("0.5", "1999.5"),
            Timing::default(),
            201_030
        )
        .is_empty());
    assert_eq!(p.state(), PairState::Open);
    assert_eq!(p.snapshot().funding_guard.unwrap().below_since_ms, None);

    // the clock starts with the first reading after that, and the whole window is waited for
    assert!(p.on_funding(-4.0, 202_000).is_empty());
    assert_eq!(
        p.snapshot().funding_guard.unwrap().below_since_ms,
        Some(202_000)
    );
    assert!(p.on_funding(-4.0, 202_000 + 89_000).is_empty());
    assert_eq!(p.state(), PairState::Open);
    let close = one(p.on_funding(-4.0, 202_000 + 90_000));
    assert!(close.reduce_only && close.coin == "xyz:NVDA");
    assert_eq!(p.state(), PairState::Closing);
}

/// 1.2.2 (the live run of 2026-12-08): the unwind names the window that was set. A 90 s window
/// read "for 2 min" (the minutes were rounded).
#[test]
fn funding_flip_names_its_window_exactly() {
    let (mut p, cloid) = opening_with_a_90s_guard();
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.5", "1999.5"),
        Timing::default(),
        2_030,
    );
    assert_eq!(p.state(), PairState::Open);
    assert!(p.on_funding(-4.0, 10_000).is_empty());
    one(p.on_funding(-4.0, 100_000));
    let notes = p.take_notes();
    let note = notes.iter().find(|n| n.kind == "funding").unwrap();
    assert!(
        note.text
            .contains("stayed below 0.0% for 1 min 30 s - auto-unwind"),
        "{}",
        note.text
    );
    assert!(!note.text.contains("2 min"), "{}", note.text);

    for (ms, words) in [
        (45_000, "45 s"),
        (60_000, "1 min"),
        (90_000, "1 min 30 s"),
        (120_000, "2 min"),
        (15 * 60_000, "15 min"),
        (86_400_000, "1440 min"),
    ] {
        assert_eq!(sustain_words(ms), words);
    }
}

#[test]
fn short_funding_dip_is_ignored() {
    let mut p = open_with_funding_guard();
    let minute = 60_000;
    // negative for 14 minutes, back above the threshold for one reading, negative again for 14
    for t in (0..14 * minute).step_by(minute as usize) {
        assert!(p.on_funding(-6.0, 10_000 + t).is_empty());
    }
    assert!(
        p.on_funding(0.5, 10_000 + 14 * minute).is_empty(),
        "back to positive: the window restarts"
    );
    assert_eq!(p.snapshot().funding_guard.unwrap().below_since_ms, None);
    for t in (15 * minute..29 * minute).step_by(minute as usize) {
        assert!(p.on_funding(-6.0, 10_000 + t).is_empty());
    }
    assert!(
        p.on_funding(f64::NAN, 10_000 + 29 * minute).is_empty(),
        "a missing rate is no reading"
    );
    assert_eq!(
        p.state(),
        PairState::Open,
        "two 14-minute dips are not one 15-minute flip"
    );

    // without the guard the same rates never close a pair
    let mut plain = fully_open(true);
    for t in (0..60 * minute).step_by(minute as usize) {
        assert!(plain.on_funding(-50.0, 10_000 + t).is_empty());
    }
    assert_eq!(plain.state(), PairState::Open);
    assert!(plain.snapshot().funding_guard.is_none());
}

#[test]
fn funding_guard_restarts_on_recovery() {
    let cfg = FundingGuardConfig {
        min_net_apr_pct: 5.0,
        sustain_ms: 1_000,
    };
    let mut guard = FundingFlipGuard::default();
    assert!(!guard.update(&cfg, 4.9, 0));
    assert!(!guard.update(&cfg, 4.0, 999));
    assert!(
        !guard.update(&cfg, 5.0, 1_000),
        "exactly at the threshold is not below it"
    );
    assert!(!guard.update(&cfg, 1.0, 1_500));
    assert!(
        guard.update(&cfg, 1.0, 2_500),
        "1 s below the threshold without a break"
    );
    assert!(!guard.update(&cfg, -1.0, 9_000), "only once");
    assert!(guard.tripped());
}

/// The hedge's fill reaches the stream while its request is still in flight (the usual order
/// when the answer times out after 15 s). It has to settle as filled, not go out again.
#[test]
fn hedge_filled_before_lost_answer() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    assert!(p
        .on_fill(&fill_b(5, "1999.5", "0.5", false, hedge.cloid), 2_040)
        .is_empty());
    // the host keeps confirming the stream is current (now - 1.5 s) until the answer times out
    for t in (3_000..17_000).step_by(1_000) {
        p.set_fills_watermark(t - 1_500, t);
    }
    let cmds = p.on_exec_result(
        hedge.req_id,
        ExecResult::transport("operation timed out"),
        Timing::default(),
        17_000,
    );
    assert!(cmds.is_empty(), "{cmds:?}");
    let snap = p.snapshot();
    assert_eq!(
        snap.leg_b.position, "-0.5",
        "settled from the fill it already had"
    );
    assert_eq!(snap.state, PairState::Open);
}

/// Same for a taker close: leg A is already flat, so no more reduce-only IOCs go out and the
/// pair does not end in "POSITION STILL OPEN".
#[test]
fn close_filled_before_lost_answer() {
    let mut p = fully_open(true);
    let cmds = p.close("manual", Some(CloseMode::Taker), 3_000);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_030,
    );
    let mut fill = fill_a(&p, 60, "141.64", "7.059", close_a.cloid);
    fill.is_buy = false;
    p.on_fill(&fill, 3_040);
    for t in (4_000..18_000).step_by(1_000) {
        p.set_fills_watermark(t - 1_500, t);
    }
    let cmds = p.on_exec_result(
        close_a.req_id,
        ExecResult::transport("operation timed out"),
        Timing::default(),
        18_000,
    );
    assert!(cmds.is_empty(), "{cmds:?}");
    assert_eq!(p.snapshot().leg_a.position, "0");
    assert_eq!(p.state(), PairState::Closed);
}

/// A maker close in seven tranches; each in-step buy-back of leg B fills in two goes (half, then
/// the rest). Returns the pair right after the maker close timed out and the taker fallback ran,
/// with that call's commands.
fn maker_close_with_split_in_step_fills() -> (PairsEngine, Vec<ExecCmd>) {
    let mut p = fully_open(true); // long 7.059 NVDA, short 0.5 ETH
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );
    let mut t = 3_100;
    for k in 0..7u64 {
        let mut fill = fill_a(&p, 50 + k, "141.66", "0.5", close_a.cloid);
        fill.is_buy = false;
        let first = one(p.on_fill(&fill, t));
        assert!(first.reduce_only && first.coin == "ETH" && first.tif == Tif::Ioc);
        let half = px::round_sz(first.sz / Decimal::TWO, 4);
        let rest = one(p.on_exec_result(
            first.req_id,
            filled(&half.to_string(), "2000.5"),
            Timing::default(),
            t + 20,
        ));
        assert_eq!(
            rest.sz,
            first.sz - half,
            "the rest of the tranche goes out at once"
        );
        assert!(p
            .on_exec_result(
                rest.req_id,
                filled(&rest.sz.to_string(), "2000.5"),
                Timing::default(),
                t + 40
            )
            .is_empty());
        t += 1_000;
    }
    let snap = p.snapshot();
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("3.559", "-0.2521"),
        "legs in step"
    );
    let cancel = p.on_tick(23_100);
    assert!(
        matches!(cancel.as_slice(), [ExecCmd::Cancel { oid: 701, .. }]),
        "{cancel:?}"
    );
    p.on_exec_result(
        cancel[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        23_120,
    );
    assert!(p.on_tick(23_200).is_empty());
    let cmds = p.on_tick(23_500);
    (p, cmds)
}

/// Each in-step close is a new order, not a retry of the last one. Counting the split fills as
/// failed attempts would fail the taker fallback ("POSITION STILL OPEN") before it sent anything.
#[test]
fn split_closes_keep_taker_fallback() {
    let (mut p, cmds) = maker_close_with_split_in_step_fills();
    assert_ne!(p.state(), PairState::Failed, "{}", p.snapshot().reason);
    assert_eq!(cmds.len(), 2, "both legs go as taker IOCs: {cmds:?}");
    for cmd in &cmds {
        let close = placed(cmd);
        p.on_exec_result(
            close.req_id,
            filled(&close.sz.to_string(), &close.px.to_string()),
            Timing::default(),
            23_520,
        );
    }
    assert_eq!(p.state(), PairState::Closed);
}

/// A maker close where leg B finds no liquidity for its in-step buy-backs until the maker close
/// times out. The eighth answer is slow (20.9 s), so leg B's back-off ends at 23.3 s, between the
/// timeout (23.0 s) and the taker fallback (23.5 s). Returns the pair right after the fallback
/// ran, with that call's commands.
fn maker_close_with_rejected_in_step_closes() -> (PairsEngine, Vec<ExecCmd>) {
    let mut p = fully_open(true);
    let close_a = alo(&p.close("manual", Some(CloseMode::Maker), 3_000));
    p.on_exec_result(
        close_a.req_id,
        ExecResult::Resting { oid: 701 },
        Timing::default(),
        3_010,
    );
    let mut fill = fill_a(&p, 50, "141.66", "1", close_a.cloid);
    fill.is_buy = false;
    let mut pending = p.on_fill(&fill, 3_100);
    let none =
        || ExecResult::rejected("Order could not immediately match against any resting orders.");
    let (mut t, mut rejected, mut held) = (3_100, 0, None);
    while t < 22_900 {
        for cmd in std::mem::take(&mut pending) {
            let close = placed(&cmd);
            assert_eq!(
                (close.coin.as_str(), close.tif, close.reduce_only),
                ("ETH", Tif::Ioc, true)
            );
            if rejected < 7 {
                pending.extend(p.on_exec_result(close.req_id, none(), Timing::default(), t + 20));
                rejected += 1;
            } else {
                held = Some(close.req_id);
            }
        }
        t += 100;
        if t == 20_900 {
            if let Some(req_id) = held.take() {
                pending.extend(p.on_exec_result(req_id, none(), Timing::default(), t));
                rejected += 1;
            }
        }
        pending.extend(p.on_tick(t));
    }
    assert_eq!(rejected, 8);
    assert!(pending.is_empty(), "{pending:?}");
    let cancel = p.on_tick(23_100);
    assert!(
        matches!(cancel.as_slice(), [ExecCmd::Cancel { oid: 701, .. }]),
        "{cancel:?}"
    );
    p.on_exec_result(
        cancel[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        23_120,
    );
    assert!(p.on_tick(23_200).is_empty());
    let cmds = p.on_tick(23_500);
    (p, cmds)
}

/// Leg B is out of attempts when the taker fallback runs, so the pair fails. The IOC already
/// built for leg A in the same pass is registered as in flight and still has to be sent, or leg
/// A could never be closed again.
#[test]
fn failed_close_still_sends_other_leg_ioc() {
    let (p, cmds) = maker_close_with_rejected_in_step_closes();
    assert_eq!(p.state(), PairState::Failed, "{}", p.snapshot().reason);
    let in_flight = p.a.close_inflight.expect("leg A's IOC is in flight");
    assert!(cmds.iter().any(|c| c.req_id() == in_flight), "{cmds:?}");
}

/// "Close Pair" after that failure flattens both legs instead of sitting in Closing forever
/// (which FLATTEN ALL skips).
#[test]
fn close_after_failed_close() {
    let (mut p, mut queue) = maker_close_with_rejected_in_step_closes();
    queue.extend(p.close("closed by user", Some(CloseMode::Taker), 24_000));
    let mut sent = Vec::new();
    let mut t = 24_000;
    while t < 60_000 && p.state() != PairState::Closed {
        for cmd in std::mem::take(&mut queue) {
            let close = placed(&cmd);
            sent.push(close.coin.clone());
            queue.extend(p.on_exec_result(
                close.req_id,
                filled(&close.sz.to_string(), &close.px.to_string()),
                Timing::default(),
                t + 10,
            ));
        }
        t += 100;
        queue.extend(p.on_tick(t));
    }
    assert!(sent.iter().any(|c| c == "xyz:NVDA"), "{sent:?}");
    assert_eq!(p.state(), PairState::Closed);
}

/// A stop loss closes as a taker. Asking for a maker close while its IOCs are in flight must not
/// post a passive close of leg A next to the IOC already closing it.
#[test]
fn maker_request_during_taker_close() {
    let mut p = fully_open(true);
    p.on_book(&book("ETH", "2011.5", "2012.5"), 3_000);
    assert_eq!(p.on_tick(3_750).len(), 2, "stop loss: two IOCs");
    assert!(p
        .close("closed by user", Some(CloseMode::Maker), 3_760)
        .is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.close_mode, CloseMode::Taker);
    assert!(snap.close_chase.is_none());
}

/// `unhedged_usd` is the notional of leg A not covered by leg B, with no beta scaling: at beta
/// 0.6 a naked $7.08 of leg A shows as $7.08, not $4.25.
#[test]
fn unhedged_usd_ignores_beta() {
    let mut cfg = config(true);
    cfg.beta = 0.6;
    let mut p = PairsEngine::new(3, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).unwrap();
    let cloid = opened(&mut p);
    // 0.05 shares: the hedge would be a crumb below $10, so leg B holds nothing yet
    assert!(p
        .on_fill(&fill_a(&p, 1, "141.64", "0.05", cloid), 2_000)
        .is_empty());
    assert!(
        (p.snapshot().unhedged_usd - 0.05 * 141.65).abs() < 0.01,
        "{}",
        p.snapshot().unhedged_usd
    );
    // Fully hedged: 7.059 shares against 0.3 ETH ($600 covers $1,000 at beta 0.6).
    let hedge = one(p.on_fill(&fill_a(&p, 2, "141.64", "7.009", cloid), 2_100));
    assert_eq!(hedge.sz, d("0.3"));
    p.on_exec_result(
        hedge.req_id,
        filled("0.3", "1999.5"),
        Timing::default(),
        2_130,
    );
    assert!(
        p.snapshot().unhedged_usd.abs() < 1.0,
        "{}",
        p.snapshot().unhedged_usd
    );
}

/// A NaN or infinite mid must not get past the "no price yet" check (`NaN <= 0` is false) and
/// size leg B at zero, which would build a naked leg A.
#[test]
fn unusable_mids_and_sizes_are_refused() {
    for (a, b) in [
        (141.65, f64::NAN),
        (141.65, f64::INFINITY),
        (f64::NAN, 2_000.0),
        (f64::INFINITY, 2_000.0),
    ] {
        assert!(
            PairsEngine::new(1, config(true), spec_a(), spec_b(), a, b, 0).is_err(),
            "{a} {b}"
        );
    }
    for (usd, beta) in [
        (f64::NAN, 1.0),
        (1_000.0, f64::NAN),
        (f64::INFINITY, 1.0),
        (1_000.0, f64::INFINITY),
    ] {
        let mut cfg = config(true);
        (cfg.usd_per_leg, cfg.beta) = (usd, beta);
        assert!(
            PairsEngine::new(1, cfg, spec_a(), spec_b(), 141.65, 2_000.0, 0).is_err(),
            "{usd} {beta}"
        );
    }
}

/// The user stream stalls while the rest of the entry fills, and the user closes: the pair
/// closes what it knows of and ends Closed. The late fill must then be closed too, not left open
/// and unhedged on leg A.
#[test]
fn late_entry_fill_after_close() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3", cloid), 2_000));
    assert!(p
        .on_exec_result(
            hedge.req_id,
            filled("0.2124", "1999.5"),
            Timing::default(),
            2_020
        )
        .is_empty());
    let cmds = p.close("manual", None, 4_000);
    let gone = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    assert!(p
        .on_exec_result(cmds[0].req_id(), gone, Timing::default(), 4_050)
        .is_empty());
    for t in (4_100..8_000).step_by(100) {
        for cmd in p.on_tick(t) {
            let close = placed(&cmd);
            p.on_exec_result(
                close.req_id,
                filled(&close.sz.to_string(), &close.px.to_string()),
                Timing::default(),
                t + 20,
            );
        }
    }
    assert_eq!(p.state(), PairState::Closed);
    // the stream catches up and the fill of the rest of the entry arrives...
    let close = one(p.on_fill(&fill_a(&p, 2, "141.64", "4.059", cloid), 9_000));
    assert_eq!(
        (
            close.coin.as_str(),
            close.is_buy,
            close.sz,
            close.reduce_only
        ),
        ("xyz:NVDA", false, d("4.059"), true)
    );
    assert_eq!(p.state(), PairState::Closing);
    // ...and is closed.
    p.on_exec_result(
        close.req_id,
        filled("4.059", "141.64"),
        Timing::default(),
        9_020,
    );
    assert_eq!(p.state(), PairState::Closed);
    assert_eq!(p.snapshot().leg_a.position, "0");
}

/// The entry can end (here: the re-post of its rest is refused) while a fill of it is still on
/// its way. Once the pair is open, that late fill has to be hedged.
#[test]
fn late_entry_fill_is_hedged() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.2124", "1999.5"),
        Timing::default(),
        2_020,
    );
    // The rest of the order fills on the exchange, its fill held up on the way. The book moves
    // and the chase re-quotes, but the order is gone.
    let cmds = p.on_book(&book("xyz:NVDA", "141.70", "141.72"), 2_500);
    let modify = cmds
        .iter()
        .find(|c| matches!(c, ExecCmd::Modify { .. }))
        .expect("re-quote");
    p.on_exec_result(
        modify.req_id(),
        ExecResult::rejected("Cannot modify canceled or filled order"),
        Timing::default(),
        2_550,
    );
    assert!(p.on_tick(3_300).is_empty());
    let repost = one(p.on_tick(4_100));
    assert_eq!(repost.tif, Tif::Alo);
    p.on_exec_result(
        repost.req_id,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        4_150,
    );
    assert_eq!(
        p.state(),
        PairState::Open,
        "the entry is over: 3 of 7.059 shares, hedged"
    );
    // the held-up fill arrives and leg B follows it
    let late = one(p.on_fill(&fill_a(&p, 2, "141.64", "4.059", cloid), 6_000));
    assert_eq!(
        (late.coin.as_str(), late.is_buy, late.sz, late.reduce_only),
        ("ETH", false, d("0.2876"), false)
    );
}

/// A close of a crumb below $10 is refused as dust. If a late fill grew the position while that
/// order was in flight, the leg must not stay marked as dust (counted as flat) with a real
/// position on it.
#[test]
fn dust_answer_after_position_grew() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("0.5", "1999.5"),
        Timing::default(),
        2_030,
    );
    let cmds = p.close("manual", Some(CloseMode::Taker), 3_000);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_020,
    );
    let crumb = one(p.on_exec_result(
        close_a.req_id,
        filled("7.009", "141.64"),
        Timing::default(),
        3_030,
    ));
    assert_eq!(crumb.sz, d("0.05"));
    // a late fill of the entry (2 shares) arrives while the crumb is in flight...
    assert!(p
        .on_fill(&fill_a(&p, 7, "141.64", "2", cloid), 3_040)
        .is_empty());
    // ...then the crumb is refused as below $10, and the 2.05 shares now there are closed next
    let below = ExecResult::rejected("Order must have minimum value of $10.");
    let rest = one(p.on_exec_result(crumb.req_id, below, Timing::default(), 3_050));
    assert_eq!(rest.sz, d("2.05"));
    p.on_exec_result(
        rest.req_id,
        filled("2.05", "141.64"),
        Timing::default(),
        3_070,
    );
    assert_eq!(p.state(), PairState::Closed);
    assert_eq!(p.snapshot().leg_a.position, "0");
}

/// A rate limit or a local refusal means the order never went out, so it must not use up one of
/// the seven close attempts or widen the price. Otherwise a burst of 429s fails the close.
#[test]
fn rate_limited_closes_use_up_no_attempt() {
    let mut p = fully_open(true);
    let cmds = p.close("manual", Some(CloseMode::Taker), 3_000);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_020,
    );
    let (mut pending, mut t) = (close_a.req_id, 3_030);
    for _ in 0..12 {
        let limited = ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message: "HTTP 429".into(),
        };
        assert!(
            p.on_exec_result(pending, limited, Timing::default(), t)
                .is_empty(),
            "it backs off"
        );
        let retry = (0..100)
            .find_map(|_| {
                t += 100;
                let cmds = p.on_tick(t);
                (!cmds.is_empty()).then(|| one(cmds))
            })
            .expect("retried after the back-off");
        assert_eq!(
            (retry.sz, retry.px),
            (close_a.sz, close_a.px),
            "the same order: the price is not widened"
        );
        pending = retry.req_id;
    }
    assert_eq!(p.state(), PairState::Closing);
    p.on_exec_result(
        pending,
        filled("7.059", "141.64"),
        Timing::default(),
        t + 20,
    );
    assert_eq!(p.state(), PairState::Closed);
}

/// A close the host held back (the cancels of the resting orders that held the tokens were not
/// confirmed yet) is tried the moment the host says the wait is over - not at the end of its
/// back-off - and as the same order. The word does nothing for a pair that is not waiting.
#[test]
fn a_held_close_goes_the_moment_the_host_says_so() {
    let mut p = fully_open(true);
    assert!(p.retry_close_now(2_990).is_empty(), "not closing");
    let cmds = p.close("manual", Some(CloseMode::Taker), 3_000);
    let (close_a, close_b) = (placed(&cmds[0]), placed(&cmds[1]));
    assert!(
        p.retry_close_now(3_010).is_empty(),
        "in flight, not waiting"
    );
    p.on_exec_result(
        close_b.req_id,
        filled("0.5", "2000.5"),
        Timing::default(),
        3_020,
    );
    let held = ExecResult::blocked("waiting for the cancel of the resting spot sells");
    assert!(p
        .on_exec_result(close_a.req_id, held, Timing::default(), 3_030)
        .is_empty());
    assert!(p.on_tick(3_040).is_empty(), "inside the back-off");
    let retry = one(p.retry_close_now(3_050));
    assert_eq!(
        (retry.sz, retry.px),
        (close_a.sz, close_a.px),
        "the same order: no attempt used up, the price not widened"
    );
    assert!(
        p.retry_close_now(3_060).is_empty(),
        "once: it is in flight again"
    );
    p.on_exec_result(
        retry.req_id,
        filled("7.059", "141.64"),
        Timing::default(),
        3_080,
    );
    assert_eq!(p.state(), PairState::Closed);
    assert!(p.retry_close_now(3_090).is_empty(), "closed");
}

/// Same for hedges: no attempt used up, no wider price. A hedge that cannot be sent at all for
/// HEDGE_BLOCKED_MAX_MS still fails the pair, as the entry may keep filling meanwhile.
#[test]
fn refused_hedges_keep_price() {
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let first = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    let (mut pending, mut t) = (first.req_id, 2_010);
    loop {
        p.on_exec_result(
            pending,
            ExecResult::blocked("HIP-3 Guard: ETH is reduce-only"),
            Timing::default(),
            t,
        );
        let next = (0..100).find_map(|_| {
            t += 100;
            let cmds = p.on_tick(t);
            (p.state() != PairState::Opening || !cmds.is_empty()).then_some(cmds)
        });
        let Some(cmds) = next.filter(|_| p.state() == PairState::Opening) else {
            break;
        };
        let retry = one(cmds);
        assert_eq!(
            (retry.sz, retry.px),
            (first.sz, first.px),
            "never sent, so the price is not widened"
        );
        pending = retry.req_id;
    }
    assert_eq!(p.state(), PairState::Failed);
    assert!(
        p.snapshot().reason.contains("could not be sent"),
        "{}",
        p.snapshot().reason
    );
    assert!(
        t >= 2_010 + HEDGE_BLOCKED_MAX_MS,
        "not before the limit: {t}"
    );
}

/// The entry's cancel never goes through: refused for an unknown reason, or never answered.
/// "Close Pair" must not wait for it forever; after ENTRY_STOP_WAIT_MS the legs are closed as
/// takers (and a late fill of the entry is closed too).
#[test]
fn uncancelable_entry_does_not_block_close() {
    for answer in [
        ExecResult::rejected("Asset 110002 is not tradable right now."),
        ExecResult::transport("operation timed out"),
    ] {
        let mut p = pair(true);
        let cloid = opened(&mut p);
        let hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "3.5", cloid), 2_000));
        assert!(p
            .on_exec_result(
                hedge.req_id,
                filled(&hedge.sz.to_string(), "1999.5"),
                Timing::default(),
                2_030
            )
            .is_empty());
        let (mut cmds, mut t, mut closes) = (p.close("user", None, 3_000), 3_000u64, Vec::new());
        while closes.is_empty() {
            for cmd in std::mem::take(&mut cmds) {
                match &cmd {
                    ExecCmd::Cancel { req_id, .. } => {
                        cmds.extend(p.on_exec_result(*req_id, answer.clone(), Timing::default(), t))
                    }
                    ExecCmd::Place {
                        tif: Tif::Ioc,
                        reduce_only: true,
                        coin,
                        ..
                    } => closes.push(coin.clone()),
                    other => panic!("{other:?}"),
                }
            }
            t += 100;
            assert!(
                t <= 3_000 + ENTRY_STOP_WAIT_MS + 1_000,
                "{answer:?}: still no close at {t}"
            );
            cmds.extend(p.on_tick(t));
        }
        closes.sort();
        assert_eq!(
            closes,
            ["ETH", "xyz:NVDA"],
            "{answer:?}: both legs are closed"
        );
    }
}

/// Every state message carries the finished pairs too (up to a dozen), so once a pair is over
/// its chart is thinned to 60 points, first and latest kept. An active pair keeps 200.
#[test]
fn finished_pair_has_shorter_chart() {
    let mut p = fully_open(true);
    let mut t = 3_000;
    for _ in 0..1_000 {
        p.on_tick(t);
        t += 1_000;
    }
    assert_eq!(p.snapshot().series.len(), 200, "active");
    for cmd in p.close("user", None, t) {
        let ioc = placed(&cmd);
        let px = if ioc.coin == "ETH" {
            "2000.5"
        } else {
            "141.64"
        };
        p.on_exec_result(
            ioc.req_id,
            filled(&ioc.sz.to_string(), px),
            Timing::default(),
            t + 20,
        );
    }
    assert!(p.is_terminal());
    let snap = p.snapshot();
    assert_eq!(snap.series.len(), 60);
    assert_eq!(
        snap.series.first().map(|s| s.t_ms),
        p.series.front().map(|s| s.t_ms),
        "first point kept"
    );
    assert_eq!(
        snap.series.last().map(|s| s.t_ms),
        p.series.back().map(|s| s.t_ms),
        "latest point kept"
    );
    let bytes = serde_json::to_string(&snap.series).unwrap().len();
    assert!(bytes < 5 * 1024, "{bytes} bytes");
}

/// The exchange's final order status goes to the passive leg that owns the order: the entry leg
/// learns its resting order ended after 3 filled and waits for them. A final status of another
/// engine's order changes nothing.
#[test]
fn order_final_reaches_entry_leg() {
    let mut p = pair(true).with_await_order_final(true);
    assert!(p.awaits_order_final());
    let cloid = opened(&mut p);
    assert!(p
        .on_order_final(&crate::make_cloid(99, LEG_A_ENTRY, 1), d("1"), 1_400)
        .is_empty());
    assert_eq!(p.snapshot().chase.phase, "resting");
    assert!(p.on_order_final(&cloid, d("3"), 1_500).is_empty());
    assert_eq!(p.snapshot().chase.phase, "settling");
    assert!(
        !pair(true).awaits_order_final(),
        "off unless the host turns it on"
    );
}

/// Live: public trade prints reach the passive entry leg. A print at its price that none of its
/// fills explains makes the next re-price a cancel + replace instead of a `batchModify`.
#[test]
fn trade_print_reaches_entry_leg() {
    let mut p = pair(true).with_await_order_final(true);
    opened(&mut p);
    let print = hl_core::ws::Trade {
        coin: "xyz:NVDA".into(),
        side: "A".into(),
        px: d("141.64"),
        sz: d("1"),
        time: 1_400,
        tid: 9,
        users: None,
    };
    p.on_trade(&print, 1_400);
    let cmds = p.on_book(&book("xyz:NVDA", "141.70", "141.72"), 2_500);
    assert!(
        cmds.iter().any(|c| matches!(c, ExecCmd::Cancel { .. })),
        "{cmds:?}"
    );
    assert!(
        !cmds.iter().any(|c| matches!(c, ExecCmd::Modify { .. })),
        "{cmds:?}"
    );
    assert_eq!(p.snapshot().chase.stats.cancel_reprices, 1);
}

/// HYPE/USDC (`@107`): spot, lot 0.01, fees 7 / 4 bps.
fn spot_hype() -> MarketSpec {
    MarketSpec {
        coin: "@107".into(),
        asset_id: 10_107,
        sz_decimals: 2,
        taker_fee: 0.0007,
        maker_fee: 0.0004,
        spot: true,
    }
}

/// The HYPE perp, lot 0.01.
fn perp_hype() -> MarketSpec {
    MarketSpec {
        coin: "HYPE".into(),
        asset_id: 159,
        sz_decimals: 2,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn carry_config() -> PairConfig {
    PairConfig {
        kind: PairKind::Carry,
        entry: PairEntry::Passive,
        leg_a: "@107".into(),
        leg_b: "HYPE".into(),
        tp_pct: None,
        sl_pct: None,
        ..config(true)
    }
}

/// $1,000 at 60.51: 16.52 HYPE bought on spot, 16.52 shorted on the perp.
fn carry() -> PairsEngine {
    PairsEngine::new(7, carry_config(), spot_hype(), perp_hype(), 60.51, 60.60, 0).unwrap()
}

fn spot_fill(tid: u64, px: &str, sz: &str, is_buy: bool, cloid: crate::Cloid) -> Fill {
    Fill {
        coin: "@107".into(),
        oid: 0,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: 0,
    }
}

/// Feeds both books and rests the spot buy at the best bid; returns its cloid.
fn carry_opened(p: &mut PairsEngine) -> crate::Cloid {
    assert!(p.on_book(&book("HYPE", "60.58", "60.62"), 1_000).is_empty());
    let entry = one(p.on_book(&book("@107", "60.50", "60.52"), 1_000));
    assert_eq!(
        (
            entry.coin.as_str(),
            entry.is_buy,
            entry.tif,
            entry.reduce_only
        ),
        ("@107", true, Tif::Alo, false)
    );
    assert_eq!((entry.px, entry.sz), (d("60.5"), d("16.52")));
    assert!(p
        .on_exec_result(
            entry.req_id,
            ExecResult::Resting { oid: 801 },
            Timing::default(),
            1_010
        )
        .is_empty());
    entry.cloid
}

/// The whole entry filled at 60.50 (fee assumed from the schedule: 16.52 x 4 bps = 0.006608 HYPE
/// kept) and hedged at 60.58.
fn carry_open() -> PairsEngine {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "16.52", true, cloid), 2_000));
    assert!(p
        .on_exec_result(
            hedge.req_id,
            filled("16.52", "60.58"),
            Timing::default(),
            2_030
        )
        .is_empty());
    assert_eq!(p.state(), PairState::Open);
    p
}

/// One side of a book only.
fn one_sided(coin: &str, side: &str, px: &str) -> L2Book {
    let level = json!([{ "px": px, "sz": "1000", "n": 1 }]);
    let levels = if side == "bid" {
        json!([level, []])
    } else {
        json!([[], level])
    };
    L2Book::from_wire(json!({ "coin": coin, "time": 1, "levels": levels })).unwrap()
}

/// A perp with no bid to sell the hedge into (a testnet book can be empty) leaves the
/// filled spot unhedged. The pair shows that gap and waits 10 s at most for a book, then sells the
/// spot back (there is no short to buy back) and ends REVERTED, instead of waiting in OPENING for
/// ever with an unhedged spot and a gap of $0.
#[test]
fn no_perp_bid_sells_spot_back() {
    let mut p = carry();
    assert!(p
        .on_book(&one_sided("HYPE", "ask", "60.62"), 1_000)
        .is_empty());
    let entry = one(p.on_book(&book("@107", "60.50", "60.52"), 1_000));
    p.on_exec_result(
        entry.req_id,
        ExecResult::Resting { oid: 801 },
        Timing::default(),
        1_010,
    );
    assert!(
        p.on_fill(&spot_fill(1, "60.5", "16.52", true, entry.cloid), 2_000)
            .is_empty(),
        "no bid, no hedge"
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Opening);
    assert!(
        snap.unhedged_usd > 990.0,
        "the gap is the whole spot leg: {}",
        snap.unhedged_usd
    );
    assert!(p.on_tick(9_000).is_empty());
    assert_eq!(p.state(), PairState::Opening, "a book may still come");
    // the entry is complete, so nothing waits for it: the spot goes back at once
    let sell = one(p.on_tick(12_100));
    assert_eq!(p.state(), PairState::Closing);
    assert_eq!(
        (
            sell.coin.as_str(),
            sell.is_buy,
            sell.sz,
            sell.tif,
            sell.reduce_only
        ),
        ("@107", false, d("16.51"), Tif::Ioc, false)
    );
    let events = p.snapshot().events;
    assert!(
        events.iter().any(|e| e.kind == "revert"
            && e.text
                .starts_with("no price on HYPE to hedge at for 10 s - selling the spot back")),
        "{events:?}"
    );
    p.on_exec_result(
        sell.req_id,
        filled("16.51", "60.5"),
        Timing::default(),
        12_150,
    );
    assert!(p.set_fills_watermark(13_200, 13_300).is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Reverted);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.003392", "0")
    );
    assert!(
        snap.reason
            .starts_with("hedge refused: spot sold back, pair reverted, net -$"),
        "{}",
        snap.reason
    );
    assert!(
        snap.reason
            .ends_with("(no price on HYPE to hedge at for 10 s)"),
        "{}",
        snap.reason
    );
}

#[test]
fn carry_hedges_the_same_base_quantity() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    // 5.3 HYPE bought: 5.3 shorted at once, whatever the fee kept out of the 5.3
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "5.3", true, cloid), 2_000));
    assert_eq!(
        (
            hedge.coin.as_str(),
            hedge.is_buy,
            hedge.tif,
            hedge.reduce_only
        ),
        ("HYPE", false, Tif::Ioc, false)
    );
    assert_eq!(hedge.sz, d("5.3"));
    // 10 bps through the perp bid: 60.58 x 0.999 = 60.51942 -> 60.519
    assert_eq!(hedge.px, d("60.519"));
    p.on_exec_result(
        hedge.req_id,
        filled("5.3", "60.58"),
        Timing::default(),
        2_030,
    );
    let hedge = one(p.on_fill(&spot_fill(2, "60.5", "11.22", true, cloid), 3_000));
    assert_eq!(hedge.sz, d("11.22"));
    p.on_exec_result(
        hedge.req_id,
        filled("11.22", "60.58"),
        Timing::default(),
        3_030,
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Open);
    assert_eq!(snap.leg_b.position, "-16.52");
    // the spot holds what it received: 16.52 less 4 bps kept in HYPE
    assert_eq!(snap.leg_a.position, "16.513392");
    // a spot buy pays no builder fee: 4 bps, nothing more
    assert!(
        (snap.leg_a.fees_usd - 16.52 * 60.5 * 0.0004).abs() < 1e-9,
        "{}",
        snap.leg_a.fees_usd
    );
    // all the short does not cover is that fee, at the spot mid
    assert!(
        (snap.unhedged_usd + 0.006608 * 60.51).abs() < 1e-9,
        "{}",
        snap.unhedged_usd
    );
}

#[test]
fn fee_in_kind_counted_once_and_never_sold() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    // the exchange reports the fee in the token bought, and what it is worth
    let mut fill = spot_fill(1, "60.5", "16.52", true, cloid);
    (fill.fee_base, fill.fee) = (Some(d("0.006608")), Some(0.399784));
    let hedge = one(p.on_fill(&fill, 2_000));
    assert_eq!(hedge.sz, d("16.52"), "the hedge follows what was bought");
    p.on_exec_result(
        hedge.req_id,
        filled("16.52", "60.58"),
        Timing::default(),
        2_030,
    );
    let snap = p.snapshot();
    assert_eq!(snap.leg_a.position, "16.513392");
    assert!(
        (snap.leg_a.fees_usd - 0.399784).abs() < 1e-9,
        "still shown as a fee"
    );
    // marked at the spot mid, the smaller position already carries the fee: not charged twice
    let marked = -16.52 * 60.5 + 16.513392 * 60.51;
    assert!(
        (snap.leg_a.pnl_usd.unwrap() - marked).abs() < 1e-9,
        "{:?} vs {marked}",
        snap.leg_a.pnl_usd
    );

    // The short covers all of the spot, so the perp is bought back first and nothing is sold yet.
    let buy = one(p.close("manual", Some(CloseMode::Taker), 5_000));
    assert_eq!(
        (
            buy.coin.as_str(),
            buy.is_buy,
            buy.sz,
            buy.tif,
            buy.reduce_only
        ),
        ("HYPE", true, d("16.52"), Tif::Ioc, true)
    );
    // Then the close sells what is held, down to the lot: 16.51, not 16.52 and not 16.513392.
    let sell = one(p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        5_020,
    ));
    assert_eq!(
        (sell.coin.as_str(), sell.is_buy, sell.sz, sell.tif),
        ("@107", false, d("16.51"), Tif::Ioc)
    );
    assert!(
        !sell.reduce_only,
        "spot has no reduce-only orders: the size alone keeps the sell within what is held"
    );
    assert_eq!(
        sell.px,
        d("60.439"),
        "10 bps through the bid, on the spot grid"
    );
    p.on_exec_result(
        sell.req_id,
        filled("16.51", "60.5"),
        Timing::default(),
        5_025,
    );
    // the sell's fill arrives without a fee: a spot sell pays taker and builder fees in USDC
    let mut sold = spot_fill(2, "60.5", "16.51", false, sell.cloid);
    sold.crossed = true;
    p.on_fill(&sold, 5_100);
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.003392", "0"),
        "less than a lot stays behind"
    );
    let sell_fee = 16.51 * 60.5 * (0.0007 + BUILDER);
    assert!(
        (snap.leg_a.fees_usd - (0.399784 + sell_fee)).abs() < 1e-9,
        "{}",
        snap.leg_a.fees_usd
    );
    let realized = -16.52 * 60.5 + 16.51 * 60.5 + 0.003392 * 60.51 - sell_fee;
    assert!(
        (snap.leg_a.pnl_usd.unwrap() - realized).abs() < 1e-9,
        "{:?} vs {realized}",
        snap.leg_a.pnl_usd
    );
}

/// A maker close of a carry buys the perp back first (as a taker, reduce-only, as always) and only
/// then works the spot passively: no spot is sold while the short still covers it, so a short is
/// never left naked between a spot fill and its buy-back.
#[test]
fn carry_maker_close_buys_the_perp_back_first() {
    let mut p = carry_open();
    let buy = one(p.close("manual", Some(CloseMode::Maker), 3_000));
    assert_eq!(
        (
            buy.coin.as_str(),
            buy.is_buy,
            buy.sz,
            buy.tif,
            buy.reduce_only
        ),
        ("HYPE", true, d("16.52"), Tif::Ioc, true)
    );
    assert_eq!(
        (p.state(), p.snapshot().close_mode),
        (PairState::Closing, CloseMode::Maker)
    );
    let close = alo(&p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        3_005,
    ));
    assert_eq!(
        (close.coin.as_str(), close.is_buy, close.sz, close.px),
        ("@107", false, d("16.51"), d("60.52"))
    );
    assert!(!close.reduce_only);
    assert_eq!(crate::parse_cloid(&close.cloid).unwrap().1, LEG_A_CLOSE);
    p.on_exec_result(
        close.req_id,
        ExecResult::Resting { oid: 802 },
        Timing::default(),
        3_010,
    );
    // the spot sells passively, nothing is left to buy back
    assert!(p
        .on_fill(&spot_fill(50, "60.52", "8", false, close.cloid), 3_500)
        .is_empty());
    let snap = p.snapshot();
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("8.513392", "0")
    );
    assert!(p
        .on_fill(&spot_fill(51, "60.52", "8.51", false, close.cloid), 4_000)
        .is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.003392", "0")
    );
    // in: 4 bps kept in HYPE; out: maker 4 bps plus the builder fee, in USDC
    let fees = 16.52 * 60.5 * 0.0004 + 16.51 * 60.52 * (0.0004 + BUILDER);
    assert!(
        (snap.leg_a.fees_usd - fees).abs() < 1e-9,
        "{}",
        snap.leg_a.fees_usd
    );
}

/// A passive close that sold most of the spot is finished as a taker: the spot left (0.11 HYPE,
/// about $6.65) cannot be sold under the $10 minimum and stays as dust. The short was bought back
/// before any spot was sold.
#[test]
fn spot_remainder_below_ten_dollars_is_dust() {
    let mut p = carry_open();
    let buy = one(p.close("manual", Some(CloseMode::Maker), 3_000));
    let close = alo(&p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        3_005,
    ));
    p.on_exec_result(
        close.req_id,
        ExecResult::Resting { oid: 802 },
        Timing::default(),
        3_010,
    );
    assert!(p
        .on_fill(&spot_fill(50, "60.52", "16.4", false, close.cloid), 3_500)
        .is_empty());
    let cmds = p.close("manual", Some(CloseMode::Taker), 4_000);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 802, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        4_020,
    );
    assert!(
        p.on_tick(4_100).is_empty(),
        "settle window of the close chase"
    );
    assert!(
        p.on_tick(4_400).is_empty(),
        "the spot waits for the fill stream (see spot_sale_waits_for_the_fill_stream)"
    );
    assert_eq!(p.state(), PairState::Closing);
    assert!(
        p.set_fills_watermark(4_400, 4_500).is_empty(),
        "nothing is sent for the spot left"
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.113392", "0")
    );
    assert!(
        snap.events
            .iter()
            .any(|e| e.text.contains("below the $10 minimum - left as dust")),
        "{:?}",
        snap.events
    );
}

/// The passive close of the spot is pulled while a fill of it is still on its way. A reduce-only
/// close of a perp could not oversell; a spot sell sized on the old position would sell 5 HYPE
/// the pair no longer holds (other HYPE of the account, if there is any). So the spot is sold
/// only once the fill stream is complete past the end of the passive close (the perp was bought
/// back before it started).
#[test]
fn spot_sale_waits_for_the_fill_stream() {
    let mut p = carry_open();
    let buy = one(p.close("manual", Some(CloseMode::Maker), 3_000));
    let close = alo(&p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        3_005,
    ));
    assert_eq!(
        p.snapshot().close_chase.unwrap().reprice_mode,
        RepriceMode::CancelReplace,
        "a spot sell is never re-priced with batchModify"
    );
    p.on_exec_result(
        close.req_id,
        ExecResult::Resting { oid: 802 },
        Timing::default(),
        3_010,
    );
    assert!(p
        .on_fill(&spot_fill(50, "60.52", "8", false, close.cloid), 3_500)
        .is_empty());
    let cmds = p.close("manual", Some(CloseMode::Taker), 4_000);
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        4_020,
    );
    assert!(p.on_tick(4_100).is_empty());
    // the passive close is over: the spot waits
    assert!(p.on_tick(4_400).is_empty());
    assert!(
        p.set_fills_watermark(4_300, 4_600).is_empty(),
        "not past the end of the passive close yet"
    );
    // 5 more had sold before the cancel; that fill arrives now
    assert!(p
        .on_fill(&spot_fill(51, "60.52", "5", false, close.cloid), 5_000)
        .is_empty());
    let sell = one(p.set_fills_watermark(4_500, 5_100));
    assert_eq!(
        (sell.coin.as_str(), sell.is_buy, sell.sz, sell.reduce_only),
        ("@107", false, d("3.51"), false),
        "what is held, not 8.51"
    );
    p.on_exec_result(
        sell.req_id,
        filled("3.51", "60.5"),
        Timing::default(),
        5_120,
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.003392", "0")
    );
}

/// The user stream stalls during a passive close of the spot: once the fill stream is more than
/// 3 s behind, the resting sell is pulled, and it goes back up only when the stream has caught
/// up, sized on every fill (a fill made before the stall arrives in between).
#[test]
fn spot_close_held_while_fills_are_behind() {
    let mut p = carry_open();
    assert!(p.set_fills_watermark(1_500, 3_000).is_empty());
    let buy = one(p.close("manual", Some(CloseMode::Maker), 3_000));
    let close = alo(&p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        3_005,
    ));
    p.on_exec_result(
        close.req_id,
        ExecResult::Resting { oid: 802 },
        Timing::default(),
        3_010,
    );
    assert!(p.on_tick(4_000).is_empty(), "2.5 s behind is the usual lag");
    let cmds = p.on_tick(4_600);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 802, .. }]),
        "3.1 s behind: pulled {cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        4_620,
    );
    assert!(
        p.on_tick(5_000).is_empty(),
        "nothing goes back up while the stream is behind"
    );
    // 5 HYPE sold before the cancel; the short is already bought back
    assert!(p
        .on_fill(&spot_fill(50, "60.52", "5", false, close.cloid), 6_000)
        .is_empty());
    let again = alo(&p.set_fills_watermark(5_000, 6_100));
    assert_eq!(
        (
            again.coin.as_str(),
            again.is_buy,
            again.sz,
            again.reduce_only
        ),
        ("@107", false, d("11.51"), false),
        "16.51 less the 5 sold"
    );
}

/// Hyperliquid refuses the perp short for want of margin: the spot buy is pulled at once and, once
/// it is confirmed gone, what the spot leg holds goes back with an IOC (down to the lot, never
/// reduce-only). The pair ends REVERTED, its reason giving the net of the round trip once the fill
/// stream has brought the sale's fee, and the host is told.
#[test]
fn margin_refused_carry_hedge_sells_the_spot_back() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "6", true, cloid), 2_000));
    let margin = ExecResult::rejected("Insufficient margin to place order.");
    let cmds = p.on_exec_result(hedge.req_id, margin, Timing::default(), 2_020);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 801, .. }]),
        "the spot buy is pulled: {cmds:?}"
    );
    let snap = p.snapshot();
    assert_eq!(
        (snap.state, snap.close_mode),
        (PairState::Closing, CloseMode::Taker),
        "unwinding, not failed"
    );
    // 5.9976 HYPE held (6 less the fee), nothing shorted
    assert!(
        (snap.unhedged_usd - 5.9976 * 60.51).abs() < 1e-9,
        "{}",
        snap.unhedged_usd
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        2_040,
    );
    let sell = one(p.on_tick(2_400));
    assert_eq!(
        (
            sell.coin.as_str(),
            sell.is_buy,
            sell.sz,
            sell.tif,
            sell.reduce_only
        ),
        ("@107", false, d("5.99"), Tif::Ioc, false)
    );
    assert_eq!(sell.px, d("60.439"), "10 bps through the bid");
    assert_eq!(
        crate::parse_cloid(&sell.cloid).unwrap().1,
        LEG_A_CLOSE_TAKER
    );
    assert!(p
        .on_exec_result(
            sell.req_id,
            filled("5.99", "60.5"),
            Timing::default(),
            2_450
        )
        .is_empty());
    let mut sold = spot_fill(2, "60.5", "5.99", false, sell.cloid);
    sold.crossed = true;
    assert!(p.on_fill(&sold, 2_500).is_empty());
    assert_eq!(
        p.state(),
        PairState::Closing,
        "flat, waiting for the fill stream to be complete past the sale"
    );
    assert!(p.set_fills_watermark(3_000, 3_100).is_empty());
    assert_eq!(p.state(), PairState::Closing);
    assert!(p.set_fills_watermark(3_400, 3_500).is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Reverted);
    assert!(p.is_terminal() && !p.holds_position());
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.0076", "0")
    );
    // -363 + 362.395 for the tokens, 0.0076 left at the mid, the sale's taker and builder fees
    let net = -6.0 * 60.5 + 5.99 * 60.5 + 0.0076 * 60.51 - 5.99 * 60.5 * (0.0007 + BUILDER);
    assert!(
        (snap.pnl_usd.unwrap() - net).abs() < 1e-9,
        "{:?} vs {net}",
        snap.pnl_usd
    );
    let reason = "hedge refused: spot sold back, pair reverted, net -$0.42 (hedge rejected: Insufficient margin to place order.)";
    assert_eq!(snap.reason, reason);
    let notes = p.take_notes();
    assert!(
        notes
            .iter()
            .any(|n| n.kind == "reverted" && n.text == reason),
        "{notes:?}"
    );
    assert!(p.on_tick(5_000).is_empty(), "a reverted pair is silent");
}

/// The other ways a hedge is refused for good end the same way: a refusal other than margin, no
/// liquidity within the cap on all seven tries, no way to send it for 10 s. The spot goes back and
/// the pair ends REVERTED, its reason naming the refusal.
#[test]
fn refused_hedge_sells_spot_back() {
    let cases = [
        (
            ExecResult::rejected("Asset 159 is not tradable right now."),
            "(hedge rejected: Asset 159 is not tradable right now.)",
        ),
        (
            ExecResult::rejected("Order could not immediately match against any resting orders."),
            "(hedge could not be filled)",
        ),
        (
            ExecResult::blocked("HIP-3 Guard: market is reduce-only"),
            "(hedge could not be sent for 10 s)",
        ),
    ];
    for (answer, refusal) in cases {
        let mut p = carry();
        let cloid = carry_opened(&mut p);
        let (mut order, mut t, mut hedges) = (
            one(p.on_fill(&spot_fill(1, "60.5", "16.52", true, cloid), 2_000)),
            2_020,
            0,
        );
        while order.coin == "HYPE" {
            hedges += 1;
            let mut cmds = p.on_exec_result(order.req_id, answer.clone(), Timing::default(), t);
            while cmds.is_empty() {
                t += 100;
                assert!(t < 30_000, "{refusal}: nothing sent by {t}");
                cmds = p.on_tick(t);
            }
            order = one(cmds);
            t += 20;
        }
        assert_eq!(
            (order.coin.as_str(), order.is_buy, order.sz),
            ("@107", false, d("16.51")),
            "{refusal}"
        );
        assert!(
            hedges == 1 || refusal != "(hedge rejected: Asset 159 is not tradable right now.)",
            "a hard refusal is not tried again"
        );
        p.on_exec_result(order.req_id, filled("16.51", "60.5"), Timing::default(), t);
        assert!(p.set_fills_watermark(t + 1_000, t + 1_100).is_empty());
        let snap = p.snapshot();
        assert_eq!(snap.state, PairState::Reverted, "{refusal}");
        assert!(
            snap.reason
                .starts_with("hedge refused: spot sold back, pair reverted, net -$")
                && snap.reason.ends_with(refusal),
            "{}",
            snap.reason
        );
    }
}

/// The spot bought is worth less than $10 at the bid once rounded to the lot (0.16 of the
/// 0.169932 HYPE held): the exchange would refuse its sale, so none is sent. The pair fails out
/// loud with the exact dollars left unhedged.
#[test]
fn refused_hedge_with_dust_reports_gap() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    // 0.17 HYPE bought: the hedge is worth $10.29, what is held after the fee $9.68 at the bid
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "0.17", true, cloid), 2_000));
    assert_eq!(hedge.sz, d("0.17"));
    let cmds = p.on_exec_result(
        hedge.req_id,
        ExecResult::rejected("Order has invalid size."),
        Timing::default(),
        2_020,
    );
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 801, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        2_040,
    );
    assert!(
        p.on_tick(2_400).is_empty(),
        "no order the exchange would refuse"
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Failed);
    assert!(
        (snap.unhedged_usd - 0.169932 * 60.51).abs() < 1e-9,
        "{}",
        snap.unhedged_usd
    );
    let reason = "hedge rejected: Order has invalid size. - could not sell the spot back: the 0.169932 @107 held is worth $9.68 at the bid, below the $10 minimum - LEGS ARE IMBALANCED, $10.28 unhedged";
    assert_eq!(snap.reason, reason);
    let notes = p.take_notes();
    assert!(
        notes.iter().any(|n| n.kind == "failed" && n.text == reason),
        "{notes:?}"
    );
}

/// The spot book loses its bids during the unwind: the sale waits 10 s at most for one, then the
/// pair fails with the gap valued at the price that is left (the ask), not at $0 for want of a mid.
#[test]
fn unwind_without_spot_bid_fails() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "16.52", true, cloid), 2_000));
    assert!(p
        .on_book(&one_sided("@107", "ask", "60.52"), 2_010)
        .is_empty());
    let margin = ExecResult::rejected("Insufficient margin to place order.");
    assert!(
        p.on_exec_result(hedge.req_id, margin, Timing::default(), 2_020)
            .is_empty(),
        "no bid to sell at"
    );
    assert_eq!(p.state(), PairState::Closing);
    assert!(p.on_tick(11_000).is_empty());
    assert_eq!(p.state(), PairState::Closing, "a bid may still come");
    assert!(p.on_tick(12_100).is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Failed);
    assert!(
        (snap.unhedged_usd - 16.513392 * 60.52).abs() < 1e-9,
        "{}",
        snap.unhedged_usd
    );
    let tail = "could not sell the spot back: no bid on @107 to close at for 10 s - LEGS ARE IMBALANCED, $999.39 unhedged";
    assert!(snap.reason.ends_with(tail), "{}", snap.reason);
}

/// The sale of the spot is refused on every try (wider each time up to three times the slippage,
/// as for any taker close): after the seventh the pair fails with the exact gap, and the user
/// unwinds it from the card.
#[test]
fn refused_unwind_fails_with_exact_gap() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "16.52", true, cloid), 2_000));
    let margin = ExecResult::rejected("Insufficient margin to place order.");
    let mut cmds = p.on_exec_result(hedge.req_id, margin, Timing::default(), 2_020);
    let (mut t, mut prices) = (2_020, Vec::new());
    while p.state() == PairState::Closing {
        for cmd in std::mem::take(&mut cmds) {
            let sell = placed(&cmd);
            assert_eq!(
                (sell.coin.as_str(), sell.is_buy, sell.sz),
                ("@107", false, d("16.51"))
            );
            prices.push(sell.px);
            cmds.extend(p.on_exec_result(
                sell.req_id,
                ExecResult::rejected("Spot trading is halted for this pair."),
                Timing::default(),
                t,
            ));
        }
        t += 100;
        cmds.extend(p.on_tick(t));
        assert!(t < 30_000, "still unwinding at {t}");
    }
    // 10, 20, then 30 bps through the 60.50 bid: never more than three times the slippage
    let capped = [
        d("60.439"),
        d("60.379"),
        d("60.318"),
        d("60.318"),
        d("60.318"),
        d("60.318"),
        d("60.318"),
    ];
    assert_eq!(prices, capped);
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Failed);
    let tail = "could not sell the spot back: @107 not filled after 7 tries - LEGS ARE IMBALANCED, $999.23 unhedged";
    assert!(snap.reason.ends_with(tail), "{}", snap.reason);
    // Unwind from the card: the user's taker close sells it like any close
    let sell = one(p.close("manual", Some(CloseMode::Taker), t + 100));
    assert_eq!((sell.coin.as_str(), sell.sz), ("@107", d("16.51")));
}

/// The user closes a carry (Unwind as a taker) and its perp buy-back finds part of the short, then
/// nothing on every try: the 7.99 of spot that part covered is sold, the rest stays against the
/// rest of the short, and the pair fails with the legs matched - never a naked short - and the
/// exact gap. The buy-back's retries reach no further than three times the slippage.
#[test]
fn failing_buy_back_leaves_legs_matched() {
    let mut p = carry_open();
    let buy = one(p.close("manual", Some(CloseMode::Taker), 3_000));
    assert_eq!(
        (buy.coin.as_str(), buy.is_buy, buy.sz, buy.reduce_only),
        ("HYPE", true, d("16.52"), true)
    );
    let cmds = p.on_exec_result(buy.req_id, filled("8", "60.62"), Timing::default(), 3_020);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    let (sell, mut buy) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_eq!(
        (sell.coin.as_str(), sell.is_buy, sell.sz),
        ("@107", false, d("7.99")),
        "what the 8 bought back covered"
    );
    assert_eq!(
        (buy.coin.as_str(), buy.is_buy, buy.sz),
        ("HYPE", true, d("8.52"))
    );
    assert!(p
        .on_exec_result(
            sell.req_id,
            filled("7.99", "60.5"),
            Timing::default(),
            3_030
        )
        .is_empty());
    let (mut t, mut prices) = (3_040, vec![buy.px]);
    loop {
        let none =
            ExecResult::rejected("Order could not immediately match against any resting orders.");
        let mut cmds = p.on_exec_result(buy.req_id, none, Timing::default(), t);
        while cmds.is_empty() && p.state() == PairState::Closing {
            t += 100;
            assert!(t < 30_000, "still closing at {t}");
            cmds = p.on_tick(t);
        }
        if p.state() != PairState::Closing {
            break;
        }
        buy = one(cmds);
        assert_eq!(
            (buy.coin.as_str(), buy.sz),
            ("HYPE", d("8.52")),
            "no more spot is sold"
        );
        prices.push(buy.px);
    }
    // 20 bps through the 60.62 ask for the second try, then 30 bps on every try after it
    assert_eq!(
        prices,
        [
            d("60.742"),
            d("60.802"),
            d("60.802"),
            d("60.802"),
            d("60.802"),
            d("60.802")
        ]
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Failed);
    // 8.523392 held against 8.52 short: matched up to the fee kept in the token
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("8.523392", "-8.52")
    );
    assert!(
        snap.reason
            .ends_with("could not close HYPE - POSITION STILL OPEN, $0.21 unhedged"),
        "{}",
        snap.reason
    );
    assert!(
        p.take_notes()
            .iter()
            .any(|n| n.kind == "failed" && n.text == snap.reason),
        "the host is told"
    );
}

/// A hedge that comes back unfilled is sent again wider, but never further than three times the
/// pair's slippage through the best, and never more than 1000 bps whatever the setting: a retry
/// cannot reach 35% into the book.
#[test]
fn hedge_retries_widen_three_times_at_most() {
    let none =
        || ExecResult::rejected("Order could not immediately match against any resting orders.");
    let mut p = pair(true);
    let cloid = opened(&mut p);
    let mut hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    let mut prices = vec![hedge.px];
    for k in 0..6 {
        hedge = one(p.on_exec_result(hedge.req_id, none(), Timing::default(), 2_010 + k * 10));
        prices.push(hedge.px);
    }
    // 10, 20, then 30 bps through the 1999.5 bid
    assert_eq!(
        prices,
        [
            d("1997.5"),
            d("1995.5"),
            d("1993.5"),
            d("1993.5"),
            d("1993.5"),
            d("1993.5"),
            d("1993.5")
        ]
    );
    // 500 bps of slippage: 5%, then 10% at most (not 15%, 20%, ... 35%)
    let mut p = PairsEngine::new(
        3,
        PairConfig {
            hedge_slippage_bps: 500.0,
            ..config(true)
        },
        spec_a(),
        spec_b(),
        141.65,
        2_000.0,
        0,
    )
    .unwrap();
    let cloid = opened(&mut p);
    let mut hedge = one(p.on_fill(&fill_a(&p, 1, "141.64", "7.059", cloid), 2_000));
    let mut prices = vec![hedge.px];
    for k in 0..6 {
        hedge = one(p.on_exec_result(hedge.req_id, none(), Timing::default(), 2_010 + k * 10));
        prices.push(hedge.px);
    }
    assert_eq!(
        prices,
        [
            d("1899.5"),
            d("1799.5"),
            d("1799.5"),
            d("1799.5"),
            d("1799.5"),
            d("1799.5"),
            d("1799.5")
        ]
    );
    assert_eq!(retry_slippage_bps(60.0, 0), 60.0);
    assert_eq!(retry_slippage_bps(60.0, 9), 180.0);
    assert_eq!(retry_slippage_bps(500.0, 2), MAX_SLIPPAGE_BPS);
}

/// The entry filled twice and only the first hedge went through: 6 HYPE short against 9.996 held.
/// The unwind buys the 6 back and sells only the 3.99 the short does not cover; the rest of the
/// spot goes once the short is gone, so a buy-back that fails leaves the legs matched, never the
/// short naked.
#[test]
fn unwind_never_sells_below_open_short() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "6", true, cloid), 2_000));
    p.on_exec_result(hedge.req_id, filled("6", "60.58"), Timing::default(), 2_030);
    let hedge = one(p.on_fill(&spot_fill(2, "60.5", "4", true, cloid), 3_000));
    assert_eq!(hedge.sz, d("4"));
    let cmds = p.on_exec_result(
        hedge.req_id,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        3_020,
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        3_040,
    );
    let cmds = p.on_tick(3_400);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    let (sell, buy) = (placed(&cmds[0]), placed(&cmds[1]));
    assert_eq!(
        (sell.coin.as_str(), sell.is_buy, sell.sz),
        ("@107", false, d("3.99"))
    );
    assert_eq!(
        (buy.coin.as_str(), buy.is_buy, buy.sz, buy.reduce_only),
        ("HYPE", true, d("6"), true)
    );
    p.on_exec_result(
        sell.req_id,
        filled("3.99", "60.5"),
        Timing::default(),
        3_420,
    );
    assert!(
        p.on_tick(3_500).is_empty(),
        "the buy-back is still in flight: nothing more is sold"
    );
    let rest = one(p.on_exec_result(buy.req_id, filled("6", "60.62"), Timing::default(), 3_520));
    assert_eq!(
        (rest.coin.as_str(), rest.is_buy, rest.sz),
        ("@107", false, d("6"))
    );
    p.on_exec_result(rest.req_id, filled("6", "60.5"), Timing::default(), 3_540);
    assert!(p.set_fills_watermark(4_600, 4_700).is_empty());
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Reverted);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("0.006", "0")
    );
}

/// A fill of the entry that was still on its way when the pair reverted is sold back as well.
#[test]
fn late_entry_fill_is_sold_back() {
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "6", true, cloid), 2_000));
    let cmds = p.on_exec_result(
        hedge.req_id,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        2_020,
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        2_040,
    );
    let sell = one(p.on_tick(2_400));
    p.on_exec_result(
        sell.req_id,
        filled("5.99", "60.5"),
        Timing::default(),
        2_450,
    );
    p.set_fills_watermark(3_500, 3_600);
    assert_eq!(p.state(), PairState::Reverted);
    let again = one(p.on_fill(&spot_fill(3, "60.5", "2", true, cloid), 4_000));
    assert_eq!(p.state(), PairState::Closing);
    assert_eq!(
        (
            again.coin.as_str(),
            again.is_buy,
            again.sz,
            again.reduce_only
        ),
        ("@107", false, d("2"), false),
        "0.0076 + 1.9992 held"
    );
    p.on_exec_result(again.req_id, filled("2", "60.5"), Timing::default(), 4_020);
    p.set_fills_watermark(5_100, 5_200);
    assert_eq!(p.state(), PairState::Reverted);
    assert_eq!(p.snapshot().leg_a.position, "0.0068");
}

#[test]
fn funding_flip_unwinds_a_carry() {
    let mut cfg = carry_config();
    cfg.funding_guard = Some(FundingGuardConfig {
        min_net_apr_pct: 0.0,
        sustain_ms: 15 * 60_000,
    });
    let mut p = PairsEngine::new(7, cfg, spot_hype(), perp_hype(), 60.51, 60.60, 0).unwrap();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "16.52", true, cloid), 2_000));
    p.on_exec_result(
        hedge.req_id,
        filled("16.52", "60.58"),
        Timing::default(),
        2_030,
    );
    // the short collects the perp's funding; the spot leg has none, whatever it is given
    assert!((p.net_funding_apr(0.5, 0.000_012_5) - 10.95).abs() < 1e-9);
    let paying = p.net_funding_apr(0.0, -0.000_01);
    assert!((paying + 8.76).abs() < 1e-9);
    assert!(p.on_funding(paying, 10_000).is_empty());
    assert!(p.on_funding(paying, 10_000 + 14 * 60_000).is_empty());
    // 15 minutes of paying: a maker close (taker fallback), the perp bought back first
    let t = 10_000 + 15 * 60_000;
    let buy = one(p.on_funding(paying, t));
    assert_eq!(
        (
            buy.coin.as_str(),
            buy.is_buy,
            buy.tif,
            buy.reduce_only,
            buy.sz
        ),
        ("HYPE", true, Tif::Ioc, true, d("16.52"))
    );
    let snap = p.snapshot();
    assert_eq!(
        (snap.state, snap.close_mode),
        (PairState::Closing, CloseMode::Maker)
    );
    assert!(snap.funding_guard.unwrap().tripped);
    // then the spot is sold passively
    let close = one(p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        t + 20,
    ));
    assert_eq!(
        (
            close.coin.as_str(),
            close.is_buy,
            close.tif,
            close.reduce_only,
            close.sz
        ),
        ("@107", false, Tif::Alo, false, d("16.51"))
    );
}

#[test]
fn keep_spot_closes_only_the_perp() {
    let mut p = carry_open();
    let buy = one(p.close_perp_only("flatten all", 5_000));
    assert_eq!(
        (
            buy.coin.as_str(),
            buy.is_buy,
            buy.sz,
            buy.tif,
            buy.reduce_only
        ),
        ("HYPE", true, d("16.52"), Tif::Ioc, true)
    );
    p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        5_030,
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("16.513392", "0")
    );
    assert!(
        snap.reason.starts_with("flatten all") && snap.reason.contains("spot kept"),
        "{}",
        snap.reason
    );
    assert!(p.is_terminal());

    // During the entry: the spot buy is pulled and only the short is bought back.
    let mut p = carry();
    let cloid = carry_opened(&mut p);
    let hedge = one(p.on_fill(&spot_fill(1, "60.5", "6", true, cloid), 2_000));
    p.on_exec_result(hedge.req_id, filled("6", "60.58"), Timing::default(), 2_030);
    let cmds = p.close_perp_only("flatten all", 2_500);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 801, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        2_520,
    );
    assert!(p.on_tick(2_600).is_empty());
    let buy = one(p.on_tick(2_800));
    assert_eq!(
        (buy.coin.as_str(), buy.is_buy, buy.sz, buy.reduce_only),
        ("HYPE", true, d("6"), true)
    );
    p.on_exec_result(buy.req_id, filled("6", "60.62"), Timing::default(), 2_820);
    assert_eq!(p.state(), PairState::Closed);
    // a fill of the entry that was still on its way stays with the spot: nothing is sent
    assert!(p
        .on_fill(&spot_fill(2, "60.5", "2", true, cloid), 3_000)
        .is_empty());
    let snap = p.snapshot();
    assert_eq!(
        (snap.state, snap.leg_a.position.as_str()),
        (PairState::Closed, "7.9968")
    );
}

/// FLATTEN ALL keeping the spot while a passive close is selling it: the spot sale stops where
/// it is (the perp was bought back before it started).
#[test]
fn keep_spot_stops_a_passive_spot_sale() {
    let mut p = carry_open();
    let buy = one(p.close("manual", Some(CloseMode::Maker), 3_000));
    let close = alo(&p.on_exec_result(
        buy.req_id,
        filled("16.52", "60.62"),
        Timing::default(),
        3_005,
    ));
    p.on_exec_result(
        close.req_id,
        ExecResult::Resting { oid: 802 },
        Timing::default(),
        3_010,
    );
    assert!(p
        .on_fill(&spot_fill(50, "60.52", "8", false, close.cloid), 3_500)
        .is_empty());
    let cmds = p.close_perp_only("flatten all", 6_000);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Cancel { oid: 802, .. }]),
        "{cmds:?}"
    );
    p.on_exec_result(
        cmds[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        6_020,
    );
    assert!(p.on_tick(6_100).is_empty());
    assert!(
        p.on_tick(6_400).is_empty(),
        "the short was bought back before the spot sale started"
    );
    let snap = p.snapshot();
    assert_eq!(snap.state, PairState::Closed);
    assert_eq!(
        (snap.leg_a.position.as_str(), snap.leg_b.position.as_str()),
        ("8.513392", "0")
    );
    assert!(snap.reason.contains("spot kept"), "{}", snap.reason);
}

/// A spread has no spot leg: keeping the spot closes both perps like any FLATTEN ALL.
#[test]
fn keep_spot_on_a_spread_closes_both_legs() {
    let mut p = fully_open(true);
    let cmds = p.close_perp_only("flatten all", 3_000);
    assert_eq!(cmds.len(), 2, "{cmds:?}");
    assert!(cmds.iter().all(|c| matches!(
        c,
        ExecCmd::Place {
            tif: Tif::Ioc,
            reduce_only: true,
            ..
        }
    )));
}

#[test]
fn carry_constructor_refusals() {
    let new = |cfg: PairConfig, a: MarketSpec, b: MarketSpec| {
        PairsEngine::new(1, cfg, a, b, 60.51, 60.60, 0)
            .err()
            .unwrap_or_default()
    };
    let short = PairConfig {
        long_spread: false,
        ..carry_config()
    };
    assert_eq!(
        new(short, spot_hype(), perp_hype()),
        "a carry buys the spot and shorts the perp: spot cannot be sold short"
    );
    let swapped = PairConfig {
        leg_a: "HYPE".into(),
        leg_b: "@107".into(),
        ..carry_config()
    };
    assert_eq!(
        new(swapped, perp_hype(), spot_hype()),
        "a carry buys the token on spot: leg A must be a spot market, HYPE is a perp"
    );
    let ueth = MarketSpec {
        coin: "@151".into(),
        asset_id: 10_151,
        sz_decimals: 4,
        ..spot_hype()
    };
    let two_spots = PairConfig {
        leg_b: "@151".into(),
        ..carry_config()
    };
    assert_eq!(
        new(two_spots, spot_hype(), ueth),
        "a carry hedges with a perp short: leg B must be a perp, @151 is a spot market"
    );
    // a spread trades perps only, on either leg
    let spread = PairConfig {
        kind: PairKind::Spread,
        ..carry_config()
    };
    assert!(new(spread.clone(), spot_hype(), perp_hype()).starts_with("@107 is a spot market"));
    let spread_b = PairConfig {
        leg_a: "HYPE".into(),
        leg_b: "@107".into(),
        ..spread
    };
    assert!(new(spread_b, perp_hype(), spot_hype()).starts_with("@107 is a spot market"));
    // each leg worth $10 at its own price: 0.17 HYPE is $10.29 on spot and $9.86 on the perp
    let ten = PairConfig {
        usd_per_leg: 10.0,
        ..carry_config()
    };
    assert_eq!(
        PairsEngine::new(1, ten, spot_hype(), perp_hype(), 60.51, 58.0, 0)
            .err()
            .unwrap_or_default(),
        "each leg must be worth at least $10"
    );
    assert_eq!(
        new(
            PairConfig {
                usd_per_leg: 9.0,
                ..carry_config()
            },
            spot_hype(),
            perp_hype()
        ),
        "each leg must be worth at least $10"
    );

    // USOL (lot 0.001) against SOL (lot 0.01): both legs 6.61, the coarser lot, not 6.611 vs 6.61
    let usol = MarketSpec {
        coin: "@156".into(),
        asset_id: 10_156,
        sz_decimals: 3,
        ..spot_hype()
    };
    let sol = MarketSpec {
        coin: "SOL".into(),
        asset_id: 5,
        ..perp_hype()
    };
    let cfg = PairConfig {
        leg_a: "@156".into(),
        leg_b: "SOL".into(),
        ..carry_config()
    };
    let snap = PairsEngine::new(1, cfg, usol, sol, 151.25, 151.4, 0)
        .unwrap()
        .snapshot();
    assert_eq!(
        (snap.leg_a.target_sz.as_str(), snap.leg_b.target_sz.as_str()),
        ("6.61", "6.61")
    );
    // beta does not apply: the same base quantity, and the snapshot says what the pair does
    let snap = PairsEngine::new(
        1,
        PairConfig {
            beta: 0.3,
            ..carry_config()
        },
        spot_hype(),
        perp_hype(),
        60.51,
        60.60,
        0,
    )
    .unwrap()
    .snapshot();
    assert_eq!(
        (
            snap.leg_a.target_sz.as_str(),
            snap.leg_b.target_sz.as_str(),
            snap.config.beta
        ),
        ("16.52", "16.52", 1.0)
    );
    let json = serde_json::to_value(&snap).unwrap();
    assert_eq!(
        (
            json["config"]["kind"].as_str(),
            serde_json::to_value(pair(true).snapshot()).unwrap()["config"]["kind"].as_str()
        ),
        (Some("carry"), Some("spread"))
    );
}
