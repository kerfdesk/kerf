// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use serde_json::json;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// Lot 0.01, tick 0.01 between 100 and 1000, 0.001 just below 100.
fn spec() -> MarketSpec {
    MarketSpec {
        coin: "xyz:TEST".into(),
        asset_id: 110_005,
        sz_decimals: 2,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn book(coin: &str, bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    let side = |levels: &[(&str, &str)]| -> Vec<serde_json::Value> {
        levels
            .iter()
            .map(|(px, sz)| json!({ "px": px, "sz": sz, "n": 1 }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": coin, "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

fn default_book() -> L2Book {
    book(
        "xyz:TEST",
        &[("100.00", "50"), ("99.99", "80")],
        &[("100.02", "40"), ("100.03", "70")],
    )
}

fn config(
    is_buy: bool,
    total: f64,
    orders: u32,
    start: f64,
    end: f64,
    profile: Profile,
) -> LadderConfig {
    LadderConfig {
        coin: "xyz:TEST".into(),
        is_buy,
        total_usd: total,
        orders,
        start_bps: start,
        end_bps: end,
        start_px: None,
        end_px: None,
        profile,
        skew: 3.0,
        tp_bps: None,
        tif: Tif::Alo,
        fee: hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Growth),
    }
}

fn grid(cfg: &LadderConfig) -> Result<Vec<GridLevel>, String> {
    let book = default_book();
    build_grid(
        cfg,
        book.best_bid().map(|l| l.px),
        book.best_ask().map(|l| l.px),
        2,
    )
}

fn fill(cloid: Cloid, tid: u64, px: &str, sz: &str, is_buy: bool) -> Fill {
    Fill {
        coin: "xyz:TEST".into(),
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

/// Starts a ladder and returns it with the request id and the orders of its single batch.
fn start(cfg: LadderConfig) -> (Ladder, u64, Vec<BatchOrder>) {
    let (ladder, cmds) = Ladder::new(42, cfg, spec(), &default_book(), 0).unwrap();
    match cmds.as_slice() {
        [ExecCmd::PlaceBatch {
            req_id,
            coin,
            asset,
            orders,
        }] => {
            assert_eq!((coin.as_str(), *asset), ("xyz:TEST", 110_005));
            (ladder, *req_id, orders.clone())
        }
        other => panic!("expected exactly one batch, got {other:?}"),
    }
}

/// The take-profits of a ladder are reduce-only orders, which spot does not have: refused.
#[test]
fn ladder_refused_on_spot() {
    let spot = MarketSpec {
        spot: true,
        ..spec()
    };
    let error = Ladder::new(
        42,
        config(true, 100.0, 4, 10.0, 100.0, Profile::Flat),
        spot,
        &default_book(),
        0,
    )
    .err()
    .unwrap_or_default();
    assert_eq!(
        error,
        "a ladder is not available on a spot market (xyz:TEST)"
    );
}

fn resting_all(ladder: &mut Ladder, req_id: u64, n: usize) {
    let results = (0..n)
        .map(|i| ExecResult::Resting { oid: 11 + i as u64 })
        .collect();
    let cmds = ladder.on_exec_result(req_id, ExecResult::Batch(results), Timing::default(), 1);
    assert!(cmds.is_empty());
}

fn single_place(cmds: &[ExecCmd]) -> (u64, bool, Decimal, Decimal, Tif, bool, Cloid) {
    match cmds {
        [ExecCmd::Place {
            req_id,
            is_buy,
            px,
            sz,
            tif,
            reduce_only,
            cloid,
            ..
        }] => (*req_id, *is_buy, *px, *sz, *tif, *reduce_only, *cloid),
        other => panic!("expected one Place, got {other:?}"),
    }
}

fn cancels(cmds: &[ExecCmd]) -> (u64, Vec<(u32, u64)>) {
    match cmds {
        [ExecCmd::CancelBatch {
            req_id, cancels, ..
        }] => (*req_id, cancels.clone()),
        other => panic!("expected one CancelBatch, got {other:?}"),
    }
}

#[test]
fn flat_grid_lands_on_the_tick_grid() {
    let levels = grid(&config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat)).unwrap();
    let prices: Vec<Decimal> = levels.iter().map(|l| l.px).collect();
    // 10, 20, 30, 40, 50 bps below the best bid of 100.00 - exact, despite 100 x 0.999 = 99.8999... in f64.
    assert_eq!(
        prices,
        [d("99.9"), d("99.8"), d("99.7"), d("99.6"), d("99.5")]
    );
    let sizes: Vec<Decimal> = levels.iter().map(|l| l.sz).collect();
    assert_eq!(
        sizes,
        [d("2"), d("2"), d("2"), d("2"), d("2.01")],
        "$200 each, rounded down to the 0.01 lot"
    );
    for level in &levels {
        assert!(px::is_valid_px(level.px, 2));
        assert!(level.usd >= 199.0 && level.usd <= 200.0, "{}", level.usd);
    }
    assert!((levels[0].dist_bps - 10.0).abs() < 1e-6 && (levels[4].dist_bps - 50.0).abs() < 1e-6);
}

#[test]
fn profiles_shape_the_size_distribution() {
    let w = weights(Profile::Exponential, 4, 3.0);
    assert!((w[0] - 1.0).abs() < 1e-12 && (w[3] - 3.0).abs() < 1e-12);
    assert!(
        w.windows(2).all(|p| p[1] > p[0]),
        "exponential grows with depth"
    );
    let front = weights(Profile::FrontLoaded, 4, 3.0);
    assert!((front[0] - 3.0).abs() < 1e-12 && (front[3] - 1.0).abs() < 1e-12);
    assert_eq!(weights(Profile::Flat, 3, 3.0), [1.0, 1.0, 1.0]);

    // Wick hunter: the deepest order is ~3x the nearest one (up to lot rounding).
    let exp = grid(&config(true, 3_000.0, 6, 5.0, 80.0, Profile::Exponential)).unwrap();
    let ratio = exp[5].usd / exp[0].usd;
    assert!((ratio - 3.0).abs() < 0.05, "{ratio}");
    assert!((exp.iter().map(|l| l.usd).sum::<f64>() - 3_000.0).abs() < 6.0);
    // Front-loaded: the mirror image.
    let front = grid(&config(true, 3_000.0, 6, 5.0, 80.0, Profile::FrontLoaded)).unwrap();
    assert!((front[0].usd / front[5].usd - 3.0).abs() < 0.05);
}

#[test]
fn sell_ladder_rounds_up_on_a_coarse_tick() {
    // BTC at 56,000: 5 significant figures -> whole-dollar tick. A sell ladder rounds *up*.
    let b = book("BTC", &[("56000", "1")], &[("56001", "1")]);
    let mut cfg = config(false, 3_000.0, 3, 5.0, 25.0, Profile::Flat);
    cfg.coin = "BTC".into();
    let levels = build_grid(
        &cfg,
        b.best_bid().map(|l| l.px),
        b.best_ask().map(|l| l.px),
        5,
    )
    .unwrap();
    let prices: Vec<Decimal> = levels.iter().map(|l| l.px).collect();
    // 56001 x 1.0005 = 56029.0005 -> 56030; 56085.0015 -> 56086; 56141.0025 -> 56142.
    assert_eq!(prices, [d("56030"), d("56086"), d("56142")]);
    assert_eq!(
        levels[0].sz,
        d("0.01784"),
        "$1,000 at 56,030 rounded down to the 0.00001 lot"
    );
    assert!(levels.iter().all(|l| px::is_valid_px(l.px, 5)));
    // Exact on the grid: absolute prices from a click are honoured.
    let mut clicked = cfg.clone();
    clicked.start_px = Some(56_050.0);
    clicked.end_px = Some(56_250.0);
    let levels = build_grid(
        &clicked,
        b.best_bid().map(|l| l.px),
        b.best_ask().map(|l| l.px),
        5,
    )
    .unwrap();
    assert_eq!(
        levels.iter().map(|l| l.px).collect::<Vec<_>>(),
        [d("56050"), d("56150"), d("56250")]
    );
}

#[test]
fn refuses_grids_that_cannot_be_placed() {
    // 12 orders inside 2 bps of 150.00 (tick 0.01 = 0.67 bp): prices collide.
    let b = book("xyz:TEST", &[("150.00", "5")], &[("150.02", "5")]);
    let error = build_grid(
        &config(true, 5_000.0, 12, 0.0, 2.0, Profile::Flat),
        b.best_bid().map(|l| l.px),
        b.best_ask().map(|l| l.px),
        2,
    )
    .unwrap_err();
    assert!(error.contains("round to"), "{error}");
    // $50 over 6 orders is $8.33 each.
    let error = grid(&config(true, 50.0, 6, 10.0, 60.0, Profile::Flat)).unwrap_err();
    assert!(error.contains("$10"), "{error}");
    // A buy price clicked above the best ask would cross.
    let mut cfg = config(true, 1_000.0, 3, 0.0, 30.0, Profile::Flat);
    cfg.start_px = Some(100.05);
    let error = grid(&cfg).unwrap_err();
    assert!(error.contains("cross"), "{error}");
    assert!(grid(&config(true, 1_000.0, 1, 0.0, 30.0, Profile::Flat)).is_err());
    assert!(grid(&config(true, 1_000.0, 21, 0.0, 30.0, Profile::Flat)).is_err());
    let mut ioc = config(true, 1_000.0, 5, 0.0, 30.0, Profile::Flat);
    ioc.tif = Tif::Ioc;
    assert!(grid(&ioc).unwrap_err().contains("not IOC"));
    assert!(
        grid(&config(true, 1_000.0, 5, -5.0, 30.0, Profile::Flat)).is_err(),
        "post-only levels sit away from the market"
    );
    assert!(
        grid(&config(true, 1_000.0, 5, 20.0, 20.0, Profile::Flat)).is_err(),
        "a ladder needs a range"
    );
    let one_sided = book("xyz:TEST", &[], &[("100.02", "40")]);
    assert!(build_grid(
        &config(true, 1_000.0, 5, 0.0, 30.0, Profile::Flat),
        None,
        one_sided.best_ask().map(|l| l.px),
        2
    )
    .is_err());
}

#[test]
fn one_batch_then_tp_per_fill() {
    let mut cfg = config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat);
    cfg.tp_bps = Some(30.0);
    let (mut ladder, req, orders) = start(cfg);
    assert_eq!(orders.len(), 5);
    assert!(orders
        .iter()
        .all(|o| o.is_buy && o.tif == Tif::Alo && !o.reduce_only));
    let mut cloids: Vec<Cloid> = orders.iter().map(|o| o.cloid).collect();
    assert!(cloids
        .iter()
        .all(|c| matches!(parse_cloid(c), Some((42, LEG_ENTRY, _)))));
    cloids.dedup();
    assert_eq!(cloids.len(), 5, "every order has its own client id");
    assert_eq!(ladder.snapshot().phase, "placing");

    resting_all(&mut ladder, req, 5);
    let snapshot = ladder.snapshot();
    assert_eq!((snapshot.resting, snapshot.phase), (5, "working"));

    // Level 2 (99.80) fills completely: a reduce-only sell 30 bps above, rounded up.
    let cmds = ladder.on_fill(&fill(orders[1].cloid, 1, "99.8", "2", true), 2);
    let (tp_req, is_buy, px, sz, tif, reduce_only, tp_cloid) = single_place(&cmds);
    assert!(!is_buy && reduce_only && tif == Tif::Alo);
    assert_eq!(
        (px, sz),
        (d("100.1"), d("2")),
        "99.80 x 1.003 = 100.0994 -> 100.10"
    );
    assert!(matches!(parse_cloid(&tp_cloid), Some((42, LEG_TP, _))));
    assert!(ladder
        .on_exec_result(
            tp_req,
            ExecResult::Resting { oid: 99 },
            Timing::default(),
            3
        )
        .is_empty());
    assert_eq!(ladder.snapshot().tp_resting, 1);

    // The take-profit fills: +0.30 x 2 = +$0.60 before fees.
    ladder.on_fill(&fill(tp_cloid, 2, "100.1", "2", false), 4);
    let snapshot = ladder.snapshot();
    assert_eq!((snapshot.tp_filled, snapshot.filled_levels), (1, 1));
    assert!(
        (snapshot.realized_usd - 0.6).abs() < 1e-9,
        "{}",
        snapshot.realized_usd
    );

    // PULL LADDER: the four resting entries go in one cancel request.
    let (cancel_req, list) = cancels(&ladder.pull(5));
    assert_eq!(
        list,
        [(110_005, 11), (110_005, 13), (110_005, 14), (110_005, 15)]
    );
    assert!(!ladder.is_terminal());
    ladder.on_exec_result(
        cancel_req,
        ExecResult::Batch(vec![ExecResult::Canceled; 4]),
        Timing::default(),
        6,
    );
    assert!(ladder.is_terminal());
    assert_eq!(ladder.snapshot().phase, "pulled");
}

#[test]
fn small_partial_fills_are_grouped() {
    let mut cfg = config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat);
    cfg.tp_bps = Some(30.0);
    let (mut ladder, req, orders) = start(cfg);
    resting_all(&mut ladder, req, 5);
    // $5.99 filled: not worth a separate order yet.
    assert!(ladder
        .on_fill(&fill(orders[0].cloid, 1, "99.9", "0.06", true), 2)
        .is_empty());
    // Another $5.99: one take-profit for both, 30 bps above their average price.
    let (_, _, px, sz, _, reduce_only, _) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 2, "99.9", "0.06", true), 3));
    assert_eq!(
        (px, sz, reduce_only),
        (d("100.2"), d("0.12"), true),
        "99.90 x 1.003 = 100.1997 -> 100.20"
    );
    // $2.99 on level 3, then the ladder is pulled: the remainder still gets its take-profit.
    assert!(ladder
        .on_fill(&fill(orders[2].cloid, 3, "99.7", "0.03", true), 4)
        .is_empty());
    let (cancel_req, list) = cancels(&ladder.pull(5));
    assert_eq!(list.len(), 5, "partially filled levels are still resting");
    let cmds = ladder.on_exec_result(
        cancel_req,
        ExecResult::Batch(vec![ExecResult::Canceled; 5]),
        Timing::default(),
        6,
    );
    let (_, is_buy, _, sz, _, reduce_only, _) = single_place(&cmds);
    assert_eq!((is_buy, sz, reduce_only), (false, d("0.03"), true));
    assert!(!ladder.is_terminal(), "two take-profits still work");
}

#[test]
fn crossing_take_profit_goes_out_as_a_limit() {
    let mut cfg = config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat);
    cfg.tp_bps = Some(10.0);
    let (mut ladder, req, orders) = start(cfg);
    resting_all(&mut ladder, req, 3);
    let (tp_req, _, _, _, _, _, first_cloid) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 2));
    let reject = ExecResult::rejected(
        "Post only order would have immediately matched, bbo was 100.2@100.21.",
    );
    let (_, is_buy, _, _, tif, reduce_only, cloid) =
        single_place(&ladder.on_exec_result(tp_req, reject, Timing::default(), 3));
    assert_eq!((is_buy, tif, reduce_only), (false, Tif::Gtc, true));
    assert_ne!(cloid, first_cloid, "a new order gets a new client id");
}

#[test]
fn pull_during_placement_cancels_on_arrival() {
    let (mut ladder, req, _) = start(config(false, 1_000.0, 4, 5.0, 40.0, Profile::FrontLoaded));
    assert!(ladder.pull(1).is_empty(), "no order ids yet");
    let results = (0..4)
        .map(|i| ExecResult::Resting { oid: 11 + i })
        .collect();
    let (_, list) =
        cancels(&ladder.on_exec_result(req, ExecResult::Batch(results), Timing::default(), 2));
    assert_eq!(list.len(), 4);
}

#[test]
fn rejected_levels_are_reported() {
    let (mut ladder, req, _) = start(config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat));
    let results = vec![
        ExecResult::Resting { oid: 11 },
        ExecResult::rejected("Post only order would have immediately matched, bbo was 99.8@99.81."),
        ExecResult::Resting { oid: 13 },
        ExecResult::Resting { oid: 14 },
        ExecResult::Resting { oid: 15 },
    ];
    ladder.on_exec_result(req, ExecResult::Batch(results), Timing::default(), 1);
    let snapshot = ladder.snapshot();
    assert_eq!(snapshot.resting, 4);
    assert_eq!(snapshot.levels[1].state, OrderState::Rejected);
    assert!(snapshot.levels[1].message.contains("Post only"));
    assert_eq!(snapshot.phase, "working");
}

#[test]
fn a_failed_request_rejects_every_level() {
    let (mut ladder, req, _) = start(config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat));
    // A definite refusal of the whole request (a lost answer is cleared instead: see below).
    ladder.on_exec_result(
        req,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        1,
    );
    assert!(ladder.is_terminal());
    let snapshot = ladder.snapshot();
    assert_eq!(snapshot.phase, "failed");
    assert!(
        snapshot.reason.contains("Insufficient margin"),
        "{}",
        snapshot.reason
    );
}

#[test]
fn cancel_all_is_one_request() {
    let mut cfg = config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat);
    cfg.tp_bps = Some(30.0);
    let (mut ladder, req, orders) = start(cfg);
    resting_all(&mut ladder, req, 5);
    let (tp_req, ..) =
        single_place(&ladder.on_fill(&fill(orders[4].cloid, 1, "99.5", "2.01", true), 2));
    ladder.on_exec_result(
        tp_req,
        ExecResult::Resting { oid: 77 },
        Timing::default(),
        3,
    );
    let (cancel_req, list) = cancels(&ladder.cancel_all(4));
    assert_eq!(list.len(), 5, "four entries and the take-profit");
    assert!(list.contains(&(110_005, 77)));
    ladder.on_exec_result(
        cancel_req,
        ExecResult::Batch(vec![ExecResult::Canceled; 5]),
        Timing::default(),
        5,
    );
    assert!(ladder.is_terminal());
    // A fill that was already in flight still counts, but no new take-profit is placed.
    assert!(ladder
        .on_fill(&fill(orders[0].cloid, 9, "99.9", "2", true), 6)
        .is_empty());
}

#[test]
fn lost_grid_answer_is_cleared_by_cloid() {
    let (mut ladder, req, orders) = start(config(true, 1_000.0, 4, 10.0, 40.0, Profile::Flat));
    let cmds = ladder.on_exec_result(req, ExecResult::transport("timeout"), Timing::default(), 10);
    let (clear_req, cloids) = match cmds.as_slice() {
        [ExecCmd::CancelByCloidBatch { req_id, cloids, .. }] => (*req_id, cloids.clone()),
        other => panic!("expected one cancel-by-cloid batch, got {other:?}"),
    };
    assert_eq!(
        cloids,
        orders.iter().map(|o| o.cloid).collect::<Vec<_>>(),
        "every level of the grid"
    );
    assert_eq!(ladder.claimed_cloids().len(), 4, "still ours until cleared");
    assert!(!ladder.is_terminal());
    // Two had landed (now canceled), two never did.
    let answers = vec![
        ExecResult::Canceled,
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        ExecResult::Canceled,
        ExecResult::rejected("never placed"),
    ];
    assert!(ladder
        .on_exec_result(clear_req, ExecResult::Batch(answers), Timing::default(), 20)
        .is_empty());
    assert!(ladder.is_terminal());
    let snap = ladder.snapshot();
    assert!(snap.reason.contains("network error"), "{}", snap.reason);
    assert_eq!(
        snap.levels
            .iter()
            .filter(|l| l.state == OrderState::Canceled)
            .count(),
        2
    );
    assert_eq!(
        snap.levels
            .iter()
            .filter(|l| l.state == OrderState::Rejected)
            .count(),
        2
    );
}

#[test]
fn unconfirmed_take_profit_resends_the_rest() {
    let mut cfg = config(true, 1_000.0, 5, 10.0, 50.0, Profile::Flat);
    cfg.tp_bps = Some(30.0);
    let (mut ladder, req, orders) = start(cfg);
    resting_all(&mut ladder, req, 5);
    let (tp_req, _, _, sz, _, _, tp_cloid) =
        single_place(&ladder.on_fill(&fill(orders[1].cloid, 1, "99.8", "2", true), 2));
    assert_eq!(sz, d("2"));
    let clear = ladder.on_exec_result(tp_req, ExecResult::transport("reset"), Timing::default(), 3);
    let clear_req = match clear.as_slice() {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] => {
            assert_eq!(*cloid, tp_cloid);
            *req_id
        }
        other => panic!("{other:?}"),
    };
    // It was resting and half of it filled before the cancel.
    ladder.on_fill(&fill(tp_cloid, 2, "100.1", "1", false), 4);
    assert!(ladder
        .on_exec_result(clear_req, ExecResult::Canceled, Timing::default(), 5)
        .is_empty());
    let (_, is_buy, _, rest, _, reduce_only, fresh) = single_place(&ladder.on_tick(2_000));
    assert!(!is_buy && reduce_only);
    assert_eq!(rest, d("1"), "only what is still unfilled");
    assert_ne!(fresh, tp_cloid);
}

#[test]
fn level_gone_at_resync_is_not_replaced() {
    let (mut ladder, req, orders) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
    resting_all(&mut ladder, req, 3);
    assert_eq!(ladder.resting_cloids().len(), 3);
    assert!(ladder.on_order_gone(orders[0].cloid, 50).is_empty());
    let snap = ladder.snapshot();
    assert_eq!(snap.levels[0].state, OrderState::Canceled);
    assert!(snap.levels[0].message.contains("re-sync"));
    assert_eq!(ladder.resting_cloids().len(), 2);
}

fn with_tp(tp_bps: f64) -> LadderConfig {
    let mut cfg = config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat);
    cfg.tp_bps = Some(tp_bps);
    cfg
}

fn rate_limited() -> ExecResult {
    ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    }
}

/// A level found gone at re-sync after a fill under $10 gets its take-profit at once, so the
/// ladder can finish instead of sitting in "settling".
#[test]
fn gone_partial_level_gets_its_take_profit() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    assert!(
        ladder
            .on_fill(&fill(orders[0].cloid, 1, "99.9", "0.06", true), 2)
            .is_empty(),
        "$5.99: grouped"
    );
    // The dead man's switch canceled the grid during an outage; the re-sync finds it gone.
    let (tp_req, is_buy, _, sz, _, reduce_only, tp_cloid) =
        single_place(&ladder.on_order_gone(orders[0].cloid, 50));
    assert_eq!((is_buy, sz, reduce_only), (false, d("0.06"), true));
    assert!(ladder.on_order_gone(orders[1].cloid, 51).is_empty());
    assert!(ladder.on_order_gone(orders[2].cloid, 52).is_empty());
    ladder.on_exec_result(
        tp_req,
        ExecResult::Resting { oid: 70 },
        Timing::default(),
        60,
    );
    ladder.on_fill(&fill(tp_cloid, 2, "100.2", "0.06", false), 70);
    assert!(ladder.is_terminal());
}

/// The last partial fill of a pulled level can arrive after the cancel answer: it is covered at
/// once, since nothing would flush it later.
#[test]
fn late_small_fill_after_pull_is_covered() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (cancel_req, list) = cancels(&ladder.pull(5));
    ladder.on_exec_result(
        cancel_req,
        ExecResult::Batch(vec![ExecResult::Canceled; list.len()]),
        Timing::default(),
        6,
    );
    assert!(ladder.is_terminal());
    let (_, is_buy, _, sz, _, reduce_only, _) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "0.06", true), 7));
    assert_eq!((is_buy, sz, reduce_only), (false, d("0.06"), true));
}

/// After an unconfirmed take-profit is cleared, its fills still count during the grace window:
/// the re-send covers only what is left and the PnL is kept.
#[test]
fn fill_inside_the_grace_window_is_counted() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp_req, _, _, sz, _, _, tp_cloid) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 2));
    assert_eq!(sz, d("3.33"));
    let clear_req = match ladder
        .on_exec_result(tp_req, ExecResult::transport("reset"), Timing::default(), 3)
        .as_slice()
    {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] if *cloid == tp_cloid => *req_id,
        other => panic!("{other:?}"),
    };
    // The cancel answer comes first, the fill of 1 made before it 100 ms later.
    assert!(ladder
        .on_exec_result(clear_req, ExecResult::Canceled, Timing::default(), 5)
        .is_empty());
    ladder.on_fill(&fill(tp_cloid, 2, "100.2", "1", false), 105);
    let (_, _, _, resent, _, reduce_only, fresh) = single_place(&ladder.on_tick(2_000));
    assert!(reduce_only);
    assert_eq!(resent, d("2.33"), "only what is still unfilled");
    assert_ne!(fresh, tp_cloid);
    assert!(
        (ladder.snapshot().realized_usd - 0.3).abs() < 1e-9,
        "{}",
        ladder.snapshot().realized_usd
    );
}

/// PULL LADDER refused by a rate limit is sent again, otherwise the entries keep resting (and
/// filling) after the user pulled the ladder.
#[test]
fn a_rate_limited_pull_is_retried() {
    let (mut ladder, req, _) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
    resting_all(&mut ladder, req, 3);
    let (cancel_req, list) = cancels(&ladder.pull(5));
    assert!(ladder
        .on_exec_result(cancel_req, rate_limited(), Timing::default(), 6)
        .is_empty());
    assert!(ladder.on_tick(500).is_empty(), "after a short pause");
    let (retry_req, again) = cancels(&ladder.on_tick(1_100));
    assert_eq!(again, list, "the same orders, canceled again");
    ladder.on_exec_result(
        retry_req,
        ExecResult::Batch(vec![ExecResult::Canceled; 3]),
        Timing::default(),
        1_200,
    );
    assert!(ladder.is_terminal());
}

/// The same for one order canceled from its `x` in the book, here with a lost answer.
#[test]
fn unanswered_single_cancel_is_retried() {
    let (mut ladder, req, _) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
    resting_all(&mut ladder, req, 3);
    let (cancel_req, list) = cancels(&ladder.cancel_order(12, None, 5));
    assert_eq!(list, [(110_005, 12)]);
    ladder.on_exec_result(
        cancel_req,
        ExecResult::transport("timeout"),
        Timing::default(),
        6,
    );
    let (_, again) = cancels(&ladder.on_tick(1_100));
    assert_eq!(again, [(110_005, 12)]);
}

/// After CANCEL ALL (also FLATTEN ALL and shutdown) a take-profit whose placement was in flight
/// and comes back "would cross" is not re-sent as a marketable limit order.
#[test]
fn no_resend_after_cancel_all() {
    let (mut ladder, req, orders) = start(with_tp(10.0));
    resting_all(&mut ladder, req, 3);
    let (tp_req, ..) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 2));
    let _ = ladder.cancel_all(3);
    let reject = ExecResult::rejected(
        "Post only order would have immediately matched, bbo was 100.2@100.21.",
    );
    assert!(
        ladder
            .on_exec_result(tp_req, reject, Timing::default(), 4)
            .is_empty(),
        "nothing new after CANCEL ALL"
    );
    assert_eq!(ladder.snapshot().tps[0].state, OrderState::Canceled);
}

/// CANCEL ALL while an unconfirmed take-profit waits to retry its clearing cancel: it may rest,
/// so it stays claimed and is still cleared by client id.
#[test]
fn cancel_all_still_clears_an_unconfirmed_tp() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp_req, _, _, _, _, _, tp_cloid) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 2));
    let clear_req = match ladder
        .on_exec_result(
            tp_req,
            ExecResult::transport("timeout"),
            Timing::default(),
            3,
        )
        .as_slice()
    {
        [ExecCmd::CancelByCloid { req_id, .. }] => *req_id,
        other => panic!("{other:?}"),
    };
    ladder.on_exec_result(clear_req, rate_limited(), Timing::default(), 4);
    let _ = ladder.cancel_all(5);
    assert!(
        ladder.claimed_cloids().contains(&tp_cloid),
        "it may rest: still ours"
    );
    let again = ladder.on_tick(2_000);
    assert!(
        again
            .iter()
            .any(|c| matches!(c, ExecCmd::CancelByCloid { cloid, .. } if *cloid == tp_cloid)),
        "{again:?}"
    );
}

/// A take-profit distance that leaves no positive price (a sell ladder at >= 10,000 bps, which
/// the API accepts) is refused instead of sent at a price of zero or below.
#[test]
fn nonpositive_take_profit_price_is_refused() {
    for tp_bps in [10_000.0, 15_000.0] {
        let mut cfg = config(false, 1_000.0, 3, 10.0, 30.0, Profile::Flat);
        cfg.tp_bps = Some(tp_bps);
        let (mut ladder, req, orders) = start(cfg);
        resting_all(&mut ladder, req, 3);
        let sz = orders[0].sz.to_string();
        assert!(
            ladder
                .on_fill(
                    &fill(orders[0].cloid, 1, &orders[0].px.to_string(), &sz, false),
                    2
                )
                .is_empty(),
            "tp_bps {tp_bps}"
        );
        let tp = &ladder.snapshot().tps[0];
        assert_eq!(tp.state, OrderState::Rejected, "tp_bps {tp_bps}");
    }
}

/// A grid of $10 rungs (the exchange minimum) must not be refused when a rung rounds down to
/// the lot at $9.99.
#[test]
fn ten_dollar_rungs_are_accepted() {
    let levels = grid(&config(true, 50.0, 5, 10.0, 50.0, Profile::Flat)).unwrap();
    assert_eq!(levels.len(), 5);
    for level in &levels {
        assert!(
            level.usd >= MIN_ORDER_NOTIONAL && level.usd <= 11.0,
            "{} @ {} = ${}",
            level.sz,
            level.px,
            level.usd
        );
    }
}

/// Grids that cross a power of ten ($9.999 / $10.000, $99.99 / $100.00, $999.9 / $1000.0) keep
/// every rung on the exchange's grid, in order, without duplicates, on both sides of the book.
#[test]
fn power_of_ten_grids_stay_on_grid() {
    let ladder = |is_buy: bool, from: f64, to: f64, bid: &str, ask: &str| {
        let mut cfg = config(is_buy, 600.0, 6, 0.0, 0.0, Profile::Flat);
        cfg.start_px = Some(from);
        cfg.end_px = Some(to);
        build_grid(&cfg, Some(d(bid)), Some(d(ask)), 2)
            .unwrap_or_else(|e| panic!("{from} -> {to}: {e}"))
    };
    // (power of ten, buy book bid/ask, buy from/to, sell book bid/ask, sell from/to)
    for (power, buy_book, buy, sell_book, sell) in [
        (
            10.0,
            ("10.005", "10.007"),
            (10.004, 9.994),
            ("9.993", "9.995"),
            (9.996, 10.006),
        ),
        (
            100.0,
            ("100.05", "100.07"),
            (100.04, 99.94),
            ("99.93", "99.95"),
            (99.96, 100.06),
        ),
        (
            1000.0,
            ("1000.5", "1000.7"),
            (1000.4, 999.4),
            ("999.3", "999.5"),
            (999.6, 1000.6),
        ),
    ] {
        for (is_buy, (bid, ask), (from, to)) in [(true, buy_book, buy), (false, sell_book, sell)] {
            let levels = ladder(is_buy, from, to, bid, ask);
            assert_eq!(levels.len(), 6);
            for pair in levels.windows(2) {
                let (a, b) = (pair[0].px, pair[1].px);
                assert!(
                    if is_buy { b < a } else { b > a },
                    "rungs out of order around {power}: {a} then {b}"
                );
            }
            for level in &levels {
                assert!(px::is_valid_px(level.px, 2), "{} is off the grid", level.px);
                assert!(level.usd >= MIN_ORDER_NOTIONAL);
            }
            let (above, below) = levels.iter().fold((0, 0), |(a, b), l| {
                if to_f64(l.px) >= power {
                    (a + 1, b)
                } else {
                    (a, b + 1)
                }
            });
            assert!(above > 0 && below > 0, "the grid crosses {power}");
        }
    }
}

/// Maker + builder in, taker + builder out (standard market).
const ENTRY_FEE: f64 = 0.00015 + 0.00005;
const EXIT_FEE: f64 = 0.00045 + 0.00005;

fn risk_plan(
    cfg: &LadderConfig,
    stop: &crate::bracket::BracketConfig,
    risk: f64,
) -> Result<(Vec<GridLevel>, RiskPlan), String> {
    let book = default_book();
    plan_for_risk(
        cfg,
        book.best_bid().map(|l| l.px),
        book.best_ask().map(|l| l.px),
        2,
        stop,
        risk,
        ENTRY_FEE,
        EXIT_FEE,
    )
}

#[test]
fn risk_sizing_caps_the_loss_at_the_stop() {
    use crate::bracket::BracketConfig;
    let stop = BracketConfig {
        stop_px: Some(97.0),
        ..BracketConfig::default()
    };
    let mut totals = Vec::new();
    for profile in [Profile::Flat, Profile::Exponential, Profile::FrontLoaded] {
        // Buy 6 levels 10...150 bps under 100.00, stop at 97, $50 at risk.
        let cfg = config(true, 0.0, 6, 10.0, 150.0, profile);
        let (levels, plan) = risk_plan(&cfg, &stop, 50.0).unwrap();
        assert_eq!(levels.len(), 6);
        // Recompute the worst case independently: all levels filled, stopped out at 97, fees in and out.
        let size: f64 = levels.iter().map(|l| to_f64(l.sz)).sum();
        let notional: f64 = levels.iter().map(|l| to_f64(l.sz) * to_f64(l.px)).sum();
        let loss = notional - 97.0 * size + ENTRY_FEE * notional + EXIT_FEE * 97.0 * size;
        assert!(
            (loss - plan.loss_usd).abs() < 1e-6,
            "{profile:?}: {loss} vs {}",
            plan.loss_usd
        );
        assert!(
            loss <= 50.0 + 1e-9,
            "{profile:?}: the loss at the stop must not exceed the risk ({loss})"
        );
        assert!(
            loss >= 50.0 * 0.97,
            "{profile:?}: and should use (almost) all of it ({loss})"
        );
        assert!((plan.avg_entry_px - notional / size).abs() < 1e-9);
        assert_eq!(plan.stop_px, 97.0);
        assert!((plan.total_usd - notional).abs() < 1e-6);
        assert!(
            levels.iter().all(|l| l.usd >= MIN_ORDER_NOTIONAL),
            "{profile:?}: every order is worth $10"
        );
        totals.push(plan.total_usd);
    }
    // Deeper weighting = a lower average entry = less loss per dollar to the same stop = a
    // bigger grid for the same risk.
    let (flat, exp, front) = (totals[0], totals[1], totals[2]);
    assert!(
        exp > flat && flat > front,
        "exponential {exp} > flat {flat} > front-loaded {front}"
    );
}

#[test]
fn risk_sizing_sell_ladder_with_stop_distance() {
    use crate::bracket::BracketConfig;
    // Sell 5 levels 5...80 bps above 100.02, stop 2% above the average entry, $30 at risk.
    let stop = BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    };
    let cfg = config(false, 0.0, 5, 5.0, 80.0, Profile::FrontLoaded);
    let (levels, plan) = risk_plan(&cfg, &stop, 30.0).unwrap();
    let size: f64 = levels.iter().map(|l| to_f64(l.sz)).sum();
    let notional: f64 = levels.iter().map(|l| to_f64(l.sz) * to_f64(l.px)).sum();
    let avg = notional / size;
    assert!(
        (plan.stop_px - avg * 1.02).abs() < 1e-9,
        "the stop follows the grid's average entry"
    );
    let loss = avg * 1.02 * size - notional + ENTRY_FEE * notional + EXIT_FEE * avg * 1.02 * size;
    assert!((30.0 * 0.97..=30.0 + 1e-9).contains(&loss), "{loss}");
}

#[test]
fn risk_sizing_refuses_bad_input() {
    use crate::bracket::BracketConfig;
    let cfg = config(true, 0.0, 6, 10.0, 150.0, Profile::Flat);
    // A stop inside the grid would fire before the ladder is filled.
    let inside = BracketConfig {
        stop_px: Some(99.0),
        ..BracketConfig::default()
    };
    assert!(risk_plan(&cfg, &inside, 50.0)
        .unwrap_err()
        .contains("below the deepest level"));
    // No stop: Max Risk has nothing to size from.
    assert!(risk_plan(&cfg, &BracketConfig::default(), 50.0)
        .unwrap_err()
        .contains("Exchange SL"));
    // A risk too small for six $10 orders says what the minimum is.
    let stop = BracketConfig {
        stop_px: Some(97.0),
        ..BracketConfig::default()
    };
    let error = risk_plan(&cfg, &stop, 1.0).unwrap_err();
    assert!(
        error.contains("too small") && error.contains("minimum"),
        "{error}"
    );
    for bad in [0.0, -5.0, f64::NAN, f64::INFINITY] {
        assert!(risk_plan(&cfg, &stop, bad).is_err(), "{bad}");
    }
}

/// Two to twenty levels; the linear profile grows by equal steps from the nearest level to the
/// deepest; a limit ladder places plain limit orders.
#[test]
fn linear_profile_and_limit_orders_from_two_to_twenty_levels() {
    let w = weights(Profile::Linear, 5, 3.0);
    let steps: Vec<f64> = w.windows(2).map(|p| p[1] - p[0]).collect();
    assert!(steps.iter().all(|s| (s - 0.5).abs() < 1e-12), "{w:?}");
    assert_eq!((w[0], w[4]), (1.0, 3.0));
    for orders in [2, 20] {
        let levels = grid(&config(true, 10_000.0, orders, 0.0, 200.0, Profile::Linear)).unwrap();
        assert_eq!(levels.len(), orders as usize);
        assert!(
            levels.windows(2).all(|p| p[1].usd >= p[0].usd),
            "deeper is larger"
        );
    }
    let mut cfg = config(true, 1_000.0, 4, 5.0, 40.0, Profile::Flat);
    cfg.tif = Tif::Gtc;
    let (_, cmds) = Ladder::new(5, cfg, spec(), &default_book(), 0).unwrap();
    match cmds.as_slice() {
        [ExecCmd::PlaceBatch { orders, .. }] => {
            assert_eq!(orders.len(), 4);
            assert!(orders.iter().all(|o| o.tif == Tif::Gtc));
        }
        other => panic!("{other:?}"),
    }
}

fn missing() -> ExecResult {
    ExecResult::rejected("Order was never placed, already canceled, or filled.")
}

/// The client id and the request of the one cancel by client id of `cmds`.
fn cleared(cmds: &[ExecCmd]) -> (u64, Cloid) {
    match cmds {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] => (*req_id, *cloid),
        other => panic!("expected one CancelByCloid, got {other:?}"),
    }
}

/// A ladder whose first level (3.33) filled: its take-profit got no answer, was cleared, and is
/// sent again. Returns the client id of the earlier one and the request, client id of the new.
fn replaced_tp() -> (Ladder, Cloid, u64, Cloid) {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let list = cancels(&ladder.pull(2));
    ladder.on_exec_result(
        list.0,
        ExecResult::Batch(vec![ExecResult::Canceled; 3]),
        Timing::default(),
        3,
    );
    let (tp_req, _, _, sz, _, _, old) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 4));
    assert_eq!(sz, d("3.33"));
    let (clear, _) = cleared(&ladder.on_exec_result(
        tp_req,
        ExecResult::transport("reset"),
        Timing::default(),
        5,
    ));
    ladder.on_exec_result(clear, missing(), Timing::default(), 6);
    let (req, _, _, sz, _, _, new) = single_place(&ladder.on_tick(2_000));
    assert_eq!(sz, d("3.33"));
    (ladder, old, req, new)
}

/// The earlier take-profit filled after all, and its fill comes when the new one rests: the new
/// one closes nothing any more. It is taken off the book before the ladder ends.
#[test]
fn late_fill_of_a_replaced_take_profit_takes_the_new_one_off() {
    let (mut ladder, old, req, new) = replaced_tp();
    ladder.on_exec_result(
        req,
        ExecResult::Resting { oid: 70 },
        Timing::default(),
        2_010,
    );
    let cmds = ladder.on_fill(&fill(old, 2, "100.2", "3.33", false), 2_100);
    assert!(
        !ladder.is_terminal(),
        "its order rests: {:?}",
        ladder.snapshot().tps
    );
    let (clear, cloid) = cleared(&cmds);
    assert_eq!(cloid, new);
    assert!(ladder.claimed_cloids().contains(&new));
    ladder.on_exec_result(clear, ExecResult::Canceled, Timing::default(), 2_200);
    assert!(ladder.on_tick(4_000).is_empty(), "nothing left to sell");
    assert!(ladder.is_terminal());
    assert_eq!(ladder.snapshot().tps[0].state, OrderState::Filled);
}

/// The same with a part of it: the new one is replaced by one of what is left.
#[test]
fn late_partial_fill_of_a_replaced_take_profit_resizes_the_new_one() {
    let (mut ladder, old, req, new) = replaced_tp();
    ladder.on_exec_result(
        req,
        ExecResult::Resting { oid: 70 },
        Timing::default(),
        2_010,
    );
    let (clear, cloid) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    assert_eq!(cloid, new);
    ladder.on_exec_result(clear, ExecResult::Canceled, Timing::default(), 2_200);
    let (_, _, _, sz, _, reduce_only, _) = single_place(&ladder.on_tick(4_000));
    assert_eq!((sz, reduce_only), (d("2.33"), true));
}

/// The late fill comes while the new one is still on its way to the exchange.
#[test]
fn late_fill_while_the_new_take_profit_is_in_flight() {
    // it rests: taken off
    let (mut ladder, old, req, new) = replaced_tp();
    assert!(ladder
        .on_fill(&fill(old, 2, "100.2", "3.33", false), 2_005)
        .is_empty());
    assert!(!ladder.is_terminal());
    assert!(ladder.claimed_cloids().contains(&new));
    let cmds = ladder.on_exec_result(
        req,
        ExecResult::Resting { oid: 70 },
        Timing::default(),
        2_010,
    );
    assert_eq!(cleared(&cmds).1, new);

    // the market is through its price: nothing is sent again
    let (mut ladder, old, req, _) = replaced_tp();
    ladder.on_fill(&fill(old, 2, "100.2", "3.33", false), 2_005);
    let cross = ExecResult::rejected(
        "Post only order would have immediately matched, bbo was 100.2@100.21.",
    );
    assert!(ladder
        .on_exec_result(req, cross, Timing::default(), 2_010)
        .is_empty());
    assert!(ladder.is_terminal());

    // refused by a rate limit after a part of it: only the rest is sent
    let (mut ladder, old, req, _) = replaced_tp();
    ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_005);
    ladder.on_exec_result(req, rate_limited(), Timing::default(), 2_010);
    let (_, _, _, sz, ..) = single_place(&ladder.on_tick(9_000));
    assert_eq!(sz, d("2.33"));
}

/// How long after each refusal of `refuse` the same request goes out again. The last one is
/// refused too.
fn pauses(ladder: &mut Ladder, mut req: u64, refuse: &ExecResult, times: usize) -> Vec<u64> {
    let (mut now, mut gaps) = (10_000, Vec::new());
    for _ in 0..times {
        ladder.on_exec_result(req, refuse.clone(), Timing::default(), now);
        let at = now;
        req = loop {
            now += 50;
            assert!(now - at < 600_000, "given up");
            if let Some(cmd) = ladder.on_tick(now).first() {
                break cmd.req_id();
            }
        };
        gaps.push(now - at);
    }
    ladder.on_exec_result(req, refuse.clone(), Timing::default(), now);
    gaps
}

/// A request the exchange keeps refusing is asked for with growing pauses, not every second for
/// ever (each costs a request of the account), and never given up: the orders are the ladder's.
#[test]
fn refused_requests_wait_longer_each_time() {
    let refused = ExecResult::rejected("Unknown asset for this account.");
    let grows = |gaps: &[u64], top: u64| {
        assert!(gaps[0] <= 1_500, "{gaps:?}");
        assert!(gaps.windows(2).all(|w| w[1] >= w[0]), "{gaps:?}");
        assert!(gaps[4] >= 4 * gaps[0], "{gaps:?}");
        assert_eq!(*gaps.last().unwrap(), top, "{gaps:?}");
    };
    // the pull of the grid
    for (answer, top) in [(refused.clone(), 30_000), (rate_limited(), 8_000)] {
        let (mut ladder, req, _) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
        resting_all(&mut ladder, req, 3);
        let (req, _) = cancels(&ladder.pull(5));
        grows(&pauses(&mut ladder, req, &answer, 9), top);
        // the person's own pull does not wait
        assert_eq!(cancels(&ladder.pull(900_000)).1.len(), 3);
    }
    // the clearing of a grid nobody confirmed
    let (mut ladder, req, _) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
    let cmds = ladder.on_exec_result(req, ExecResult::transport("x"), Timing::default(), 5);
    grows(&pauses(&mut ladder, cmds[0].req_id(), &refused, 9), 30_000);
    // a take-profit, and the clearing of one
    let tp = || {
        let (mut ladder, req, orders) = start(with_tp(30.0));
        resting_all(&mut ladder, req, 3);
        let (req, ..) =
            single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 2));
        (ladder, req)
    };
    let (mut ladder, req) = tp();
    grows(&pauses(&mut ladder, req, &rate_limited(), 9), 8_000);
    let (mut ladder, req) = tp();
    let (clear, _) =
        cleared(&ladder.on_exec_result(req, ExecResult::transport("x"), Timing::default(), 3));
    grows(&pauses(&mut ladder, clear, &refused, 9), 30_000);
}

/// The clock is set back by an hour: what waits to be sent again waits its second, not an hour.
#[test]
fn a_clock_set_back_does_not_hold_the_retries() {
    let hour = 3_600_000;
    let (mut ladder, req, _) = start(config(true, 1_000.0, 3, 10.0, 30.0, Profile::Flat));
    resting_all(&mut ladder, req, 3);
    let (cancel_req, _) = cancels(&ladder.pull(hour));
    ladder.on_exec_result(cancel_req, rate_limited(), Timing::default(), hour + 10);
    assert!(ladder.on_tick(20).is_empty());
    assert_eq!(cancels(&ladder.on_tick(1_100)).1.len(), 3);

    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp_req, ..) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), hour));
    ladder.on_exec_result(tp_req, rate_limited(), Timing::default(), hour + 10);
    assert!(ladder.on_tick(20).is_empty());
    single_place(&ladder.on_tick(1_100));
}

#[path = "ladder_review_tests.rs"]
mod review;
