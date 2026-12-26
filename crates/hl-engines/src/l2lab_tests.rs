// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The replay on tapes made by hand (every number can be checked on paper) and on a synthetic
//! market (the real Smart Maker, driven end to end).

use super::*;
use crate::l2sim::decimal_of;
use std::cell::RefCell;
use std::rc::Rc;

/// A market of two decimals of price and two of size: 100.00 is 10000 steps, 1.00 is 100 lots.
fn market() -> Market {
    Market {
        coin: "SIM".into(),
        asset_id: 0,
        sz_decimals: 2,
        px_decimals: 2,
        spot: false,
        growth_mode: false,
        maker_fee: 0.00015,
        taker_fee: 0.00045,
        levels: 20,
    }
}

fn book(t: u64, bid: i64, bid_sz: i64, ask: i64, ask_sz: i64) -> Event {
    Event::Book {
        t_ms: t,
        bids: vec![(bid, bid_sz), (bid - 1, 2_000), (bid - 2, 2_000)],
        asks: vec![(ask, ask_sz), (ask + 1, 2_000), (ask + 2, 2_000)],
    }
}

fn sell_print(t: u64, px: i64, sz: i64, tid: u64) -> Event {
    Event::Trade {
        t_ms: t,
        px,
        sz,
        buy: false,
        tid,
    }
}

fn params(latency_ms: u64) -> Params {
    Params {
        latency_ms,
        ..Params::default()
    }
}

fn go(market: &Market, params: &Params, events: Vec<Event>) -> Report {
    run(market, params, &mut VecTape::new(events), &mut |_| true).expect("a run")
}

// ---- a scripted strategy, to put exact requests on the exchange ----

#[derive(Default)]
struct Log {
    results: Vec<ExecResult>,
    fills: Vec<Fill>,
    finals: Vec<(Cloid, Decimal)>,
}

/// Places one buy at the first book and cancels it at the first book at or after `cancel_at`.
struct Scripted {
    px: i64,
    sz: i64,
    cancel_at: Option<u64>,
    log: Rc<RefCell<Log>>,
    placed: bool,
    canceled: bool,
    oid: Option<u64>,
    req: u64,
    seq: u64,
    is_buy: bool,
    /// shield retreats the strategy says it made (a claim, to see what the run keeps of it)
    claimed: u32,
}

impl Scripted {
    fn new(px: i64, sz: i64, cancel_at: Option<u64>, log: Rc<RefCell<Log>>) -> Self {
        Scripted {
            px,
            sz,
            cancel_at,
            log,
            placed: false,
            canceled: false,
            oid: None,
            req: 0,
            seq: 0,
            is_buy: true,
            claimed: 0,
        }
    }
}

impl Strategy for Scripted {
    fn on_book(&mut self, _raw: &Book, _view: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        if !self.placed {
            self.placed = true;
            self.req += 1;
            self.seq += 1;
            return vec![ExecCmd::Place {
                req_id: self.req,
                coin: "SIM".into(),
                asset: 0,
                is_buy: self.is_buy,
                px: decimal_of(self.px, 2),
                sz: decimal_of(self.sz, 2),
                tif: Tif::Alo,
                reduce_only: false,
                cloid: make_cloid(77, 0, self.seq),
            }];
        }
        if let (Some(at), Some(oid), false) = (self.cancel_at, self.oid, self.canceled) {
            if now_ms >= at {
                self.canceled = true;
                self.req += 1;
                return vec![ExecCmd::Cancel {
                    req_id: self.req,
                    coin: "SIM".into(),
                    asset: 0,
                    oid,
                }];
            }
        }
        Vec::new()
    }
    fn on_tick(&mut self, _now_ms: u64) -> Vec<ExecCmd> {
        Vec::new()
    }
    fn on_trade(&mut self, _trade: &Trade, _now_ms: u64) {}
    fn on_exec_result(&mut self, _req_id: u64, result: ExecResult, _now_ms: u64) -> Vec<ExecCmd> {
        if let ExecResult::Resting { oid } = &result {
            self.oid = Some(*oid);
        }
        self.log.borrow_mut().results.push(result);
        Vec::new()
    }
    fn on_fill(&mut self, fill: &Fill, _now_ms: u64) -> Vec<ExecCmd> {
        self.log.borrow_mut().fills.push(fill.clone());
        Vec::new()
    }
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, _now_ms: u64) -> Vec<ExecCmd> {
        self.log.borrow_mut().finals.push((*cloid, filled));
        Vec::new()
    }
    fn set_paused(&mut self, _paused: bool, _now_ms: u64) -> Vec<ExecCmd> {
        Vec::new()
    }
    fn state(&self) -> RoundState {
        RoundState::Working
    }
    fn counts(&self) -> RoundCounts {
        RoundCounts {
            requotes: 0,
            shield_retreats: self.claimed,
            edge: Default::default(),
        }
    }
}

fn scripted(
    market: &Market,
    params: &Params,
    events: Vec<Event>,
    px: i64,
    sz: i64,
    cancel_at: Option<u64>,
) -> (Report, Rc<RefCell<Log>>) {
    let log = Rc::new(RefCell::new(Log::default()));
    let handed = log.clone();
    let mut factory = move |_: &RoundCtx<'_>| -> Box<dyn Strategy> {
        Box::new(Scripted::new(px, sz, cancel_at, handed.clone()))
    };
    let report = simulate(
        market,
        params,
        &mut VecTape::new(events),
        &mut |_: f64| true,
        &mut factory,
    )
    .expect("a run");
    (report, log)
}

// ---- the exchange as the strategy meets it ----

/// 1000 lots stand ahead of the order when it arrives; prints eat them and then fill the order.
#[test]
fn an_order_waits_for_the_queue_ahead_and_is_then_filled() {
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_150, 10_000, 1_000, 10_002, 1_000),
        // exactly the queue ahead: nothing for us
        sell_print(1_200, 10_000, 1_000, 1),
        book(1_250, 10_000, 1, 10_002, 1_000),
        // 50 lots for us, of 200
        sell_print(1_300, 10_000, 50, 2),
        book(1_400, 10_000, 1, 10_002, 1_000),
        book(9_000, 10_000, 1, 10_002, 1_000),
    ];
    let (report, log) = scripted(&market(), &params(100), events, 10_000, 200, None);
    assert_eq!(report.fills_total, 1, "{report:#?}");
    let fill = &report.fills[0];
    assert_eq!((fill.px, fill.sz, fill.usd), (100.0, 0.5, 50.0));
    assert_eq!((fill.t_ms, fill.wait_ms, fill.kind), (1_300, 200, "queue"));
    assert_eq!(fill.ahead_usd, 1_000.0);
    // the engine heard of it after the latency, with the fee the exchange took
    let log = log.borrow();
    assert_eq!(log.fills.len(), 1);
    assert_eq!(log.fills[0].time_ms, 1_300);
    // the exchange's maker fee alone: the run is a person's own Smart Maker (no parent), and KERF takes its fee of
    // the parents that pay it only - the number here had KERF's 0.5 bps in it while the live Smart Maker pays none
    let fee = 50.0 * 0.00015;
    assert!((log.fills[0].fee.unwrap() - fee).abs() < 1e-12);
    assert!((report.fees.total_usd - fee).abs() < 1e-12);
    // the answer to the placement was a resting order
    assert!(matches!(log.results[0], ExecResult::Resting { oid: 1 }));
    assert_eq!(report.orders.posted, 1);
    assert_eq!(report.orders.filled, 1);
    assert_eq!(report.pnl.position, 0.5);
    // 1.3.0: against taking the same 0.5 at the ask of 100.02 that moment, at the taker rate
    let taker = market().taker_fee;
    let expected =
        ((100.0 - 100.02) * 0.5 + fee - 100.02 * 0.5 * taker) / (100.02 * 0.5) * 10_000.0;
    let got = report
        .pnl
        .cost_vs_taker_bps
        .expect("a fill has a cost against the taker");
    assert!((got - expected).abs() < 1e-9, "{got} vs {expected}");
    assert!(got < 0.0, "resting beat taking");
    assert_eq!(report.queue.p90_wait_ms, Some(200));
}

/// A cancel that is decided before a fill and arrives after it loses the race: it is answered
/// "already filled", and the fill stands. With no latency the same cancel wins.
#[test]
fn a_cancel_can_lose_the_race_to_a_fill() {
    let events = || {
        vec![
            book(1_000, 10_000, 1_000, 10_002, 1_000),
            sell_print(1_200, 10_000, 1_000, 1), // the queue ahead
            book(1_500, 10_000, 1, 10_002, 1_000),
            // the cancel is decided at this book (2000) ...
            book(2_000, 10_000, 1, 10_002, 1_000),
            // ... and a seller takes the whole order before it arrives (2100 with 100 ms)
            sell_print(2_050, 10_000, 300, 2),
            book(2_200, 10_000, 1, 10_002, 1_000),
            book(9_000, 10_000, 1, 10_002, 1_000),
        ]
    };
    let (slow, log) = scripted(&market(), &params(100), events(), 10_000, 200, Some(2_000));
    assert_eq!(slow.fills_total, 1);
    assert_eq!(slow.orders.lost_cancel_races, 1);
    assert_eq!(slow.orders.cancels, 0);
    let log = log.borrow();
    assert!(
        matches!(
            &log.results[1],
            ExecResult::Rejected {
                kind: crate::RejectKind::MissingOrder,
                ..
            }
        ),
        "{:?}",
        log.results
    );
    // its final status says it filled in full
    assert_eq!(log.finals.len(), 1);
    assert_eq!(log.finals[0].1, Decimal::from(2));

    let (instant, _) = scripted(&market(), &params(0), events(), 10_000, 200, Some(2_000));
    assert_eq!(instant.fills_total, 0, "{instant:#?}");
    assert_eq!(instant.orders.lost_cancel_races, 0);
    assert_eq!(instant.orders.cancels, 1);
}

#[test]
fn an_order_that_would_cross_is_refused_post_only() {
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_500, 10_000, 1_000, 10_002, 1_000),
    ];
    // a buy at the ask
    let (report, log) = scripted(&market(), &params(50), events, 10_002, 200, None);
    assert_eq!(report.orders.post_only_rejects, 1);
    assert_eq!(report.orders.posted, 0);
    let log = log.borrow();
    assert!(
        matches!(
            &log.results[0],
            ExecResult::Rejected { kind: crate::RejectKind::WouldCross, message } if message.contains("10.002") || message.contains("100.02")
        ),
        "{:?}",
        log.results
    );
}

/// Without a setting an order fills by no more than the size that came through its price: a print of
/// half the order fills half of it, and the rest waits for the book that moved through.
#[test]
fn by_default_a_small_print_through_the_price_does_not_fill_a_larger_order_whole() {
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_500, 10_000, 1_000, 10_002, 1_000),
        sell_print(2_000, 9_950, 100, 1),
        book(3_000, 9_940, 500, 9_942, 500),
        book(9_000, 9_940, 500, 9_942, 500),
    ];
    let whole = Params {
        fills_by_size: false,
        ..params(50)
    };
    let (report, _) = scripted(&market(), &whole, events.clone(), 10_000, 200, None);
    assert_eq!((report.fills_total, report.fills[0].sz), (1, 2.0));
    let (report, _) = scripted(&market(), &params(50), events, 10_000, 200, None);
    let fills: Vec<_> = report.fills.iter().map(|f| (f.sz, f.kind)).collect();
    assert_eq!(fills, [(1.0, "through"), (1.0, "book_through")]);
}

#[test]
fn an_order_the_market_runs_through_is_filled_at_its_price() {
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_500, 10_000, 1_000, 10_002, 1_000),
        // the market falls through it: sellers at 99.50, then a book far below
        sell_print(2_000, 9_950, 200, 1),
        book(2_100, 9_940, 500, 9_942, 500),
        book(9_000, 9_940, 500, 9_942, 500),
    ];
    let (report, _) = scripted(&market(), &params(50), events, 10_000, 200, None);
    assert_eq!(report.fills_total, 1);
    assert_eq!(
        (report.fills[0].px, report.fills[0].sz, report.fills[0].kind),
        (100.0, 2.0, "through")
    );
    // bought at 100.00, the mid fell to 99.41: the markout at +5 s is -59 bps
    let m5 = report.markout_5s.bps.expect("measured");
    assert!(
        (m5 - (99.41 - 100.0) / 100.0 * 10_000.0).abs() < 1e-6,
        "{m5}"
    );
    assert_eq!(report.markout_30s.measured, 0, "past the end of the tape");
}

// ---- fees and the tier ----

#[test]
fn kerfs_fee_follows_the_tier_and_the_referral() {
    let events = || {
        vec![
            book(1_000, 10_000, 1, 10_002, 1_000),
            book(1_500, 10_000, 1, 10_002, 1_000),
            sell_print(2_000, 10_000, 1_000, 1),
            book(2_200, 10_000, 1, 10_002, 1_000),
            book(9_000, 10_000, 1, 10_002, 1_000),
        ]
    };
    // The fee is KERF's for the work it is paid for: a large order worked over a set time (Passive TWAP), here one
    // slice of the whole size worked by the Smart Maker.
    let worked = ParentPlan {
        way: ParentWay::SmartMaker,
        duration_ms: 3_600_000,
        ..ParentPlan::default()
    };
    let builder = |tier: Tier, referral: bool| {
        let p = Params {
            tier,
            referral,
            parent: Some(worked),
            ..params(50)
        };
        let (report, _) = scripted(&market(), &p, events(), 10_000, 200, None);
        assert_eq!(report.fills_total, 1);
        (report.fees.builder_usd, report.fees.maker_usd)
    };
    // (L-13) The Smart Maker a person starts pays KERF nothing on the desk (`hl_core::builder`: a free algorithm),
    // and the replay of it charged the fee all the same: the same order looked 0.5 bps dearer in Replay than from the
    // ticket. The same fill, the exchange's maker fee alone.
    let own = Params {
        tier: Tier::Standard,
        ..params(50)
    };
    assert!(!own.pays_kerf());
    let (report, _) = scripted(&market(), &own, events(), 10_000, 200, None);
    assert_eq!(report.fills_total, 1);
    assert_eq!(
        (report.fees.builder_usd, report.fees.builder_bps),
        (0.0, 0.0)
    );
    assert!((report.fees.maker_usd - 200.0 * 0.00015).abs() < 1e-12);
    assert!((report.fees.total_usd - report.fees.maker_usd).abs() < 1e-12);
    // who pays and who does not, as the desk's rule has it
    let run = |strategy: StrategyKind, way: Option<ParentWay>| Params {
        strategy,
        parent: way.map(|way| ParentPlan { way, ..worked }),
        ..params(50)
    };
    assert!(!run(StrategyKind::Join, None).pays_kerf());
    assert!(!run(StrategyKind::ChaseHl, None).pays_kerf());
    assert!(!run(StrategyKind::ChaseHl, Some(ParentWay::Twap)).pays_kerf());
    assert!(run(StrategyKind::SmartMaker, Some(ParentWay::Twap)).pays_kerf());
    assert!(run(StrategyKind::SmartMaker, Some(ParentWay::TwapCarry)).pays_kerf());
    assert!(!run(StrategyKind::SmartMaker, Some(ParentWay::Iceberg)).pays_kerf());
    assert!(!run(StrategyKind::SmartMaker, Some(ParentWay::Ladder)).pays_kerf());
    // $200 filled: 0.5 bps, 0.2 bps, 0.1 bps; the referral waives it from Pro up and not below
    let (standard, maker) = builder(Tier::Standard, false);
    assert!((standard - 200.0 * 0.00005).abs() < 1e-12);
    assert!((maker - 200.0 * 0.00015).abs() < 1e-12);
    assert!((builder(Tier::Standard, true).0 - standard).abs() < 1e-12);
    assert!((builder(Tier::Pro, false).0 - 200.0 * 0.00002).abs() < 1e-12);
    assert_eq!(builder(Tier::Pro, true).0, 0.0);
    assert!((builder(Tier::Desk, false).0 - 200.0 * 0.00001).abs() < 1e-12);
    assert_eq!(builder(Tier::Desk, true).0, 0.0);
}

// ---- the whole machine on a synthetic market ----

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// A market on the exchange's own price grid: two decimals of size, so four of price, and at
/// prices of 1000 to 9999 the tick is 0.1, which is 1000 steps of the recording.
fn grid_market() -> Market {
    Market {
        px_decimals: 4,
        ..market()
    }
}

const TICK: i64 = 1_000;

/// A random walk of the mid (around 2000.0) with ten levels a side, prints at the touch (now and
/// then through several levels), cancellations and refills: the same tape for the same seed.
fn synthetic(seed: u64, seconds: u64) -> Vec<Event> {
    let mut rng = Rng(seed | 1);
    let mut events = Vec::new();
    let (mut t, mut mid) = (1_000_000u64, 20_000_000i64);
    let end = t + seconds * 1_000;
    let mut tid = 0u64;
    let mut depth: Vec<i64> = vec![800; 10];
    while t < end {
        t += 100 + rng.below(200);
        match rng.below(10) {
            0 => mid += TICK,
            1 => mid -= TICK,
            _ => {}
        }
        for d in depth.iter_mut() {
            *d = (*d + rng.below(300) as i64 - 150).clamp(100, 3_000);
        }
        // prints first: the tape's order within a millisecond
        if rng.below(10) < 7 {
            let buy = rng.below(2) == 0;
            let sz = 20 + rng.below(400) as i64;
            tid += 1;
            events.push(Event::Trade {
                t_ms: t,
                px: if buy { mid + TICK } else { mid - TICK },
                sz,
                buy,
                tid,
            });
        }
        if rng.below(60) == 0 {
            // a sweep: through three levels
            let buy = rng.below(2) == 0;
            for level in 0..3 {
                tid += 1;
                events.push(Event::Trade {
                    t_ms: t,
                    px: if buy {
                        mid + (1 + level) * TICK
                    } else {
                        mid - (1 + level) * TICK
                    },
                    sz: depth[level as usize] + 50,
                    buy,
                    tid,
                });
            }
            mid += if buy { 2 * TICK } else { -2 * TICK };
        }
        events.push(Event::Book {
            t_ms: t,
            bids: (0..10)
                .map(|i| (mid - (1 + i as i64) * TICK, depth[i]))
                .collect(),
            asks: (0..10)
                .map(|i| (mid + (1 + i as i64) * TICK, depth[i]))
                .collect(),
        });
    }
    events
}

#[test]
fn the_smart_maker_runs_end_to_end_on_a_synthetic_tape() {
    let tape = synthetic(7, 900);
    let p = Params {
        side: SideKind::Both,
        size_usd: 300.0,
        ..params(50)
    };
    let report = go(&grid_market(), &p, tape);
    assert!(report.fills_total > 0, "{report:#?}");
    assert!(
        report.orders.posted > 0 && report.orders.requotes > 0,
        "{:#?}",
        report.orders
    );
    assert!(
        report.orders.rounds_started >= 2 && report.orders.rounds_failed == 0,
        "{:#?} {:?}",
        report.orders,
        report.notes
    );
    // the books agree with each other
    assert_eq!(report.pnl.buys + report.pnl.sells, report.fills_total);
    let listed: f64 = report.fills.iter().map(|f| f.usd).sum();
    assert!((listed - report.pnl.volume_usd).abs() < 1e-6);
    assert!((report.orders.filled_usd - report.pnl.volume_usd).abs() < 1e-6);
    let signed: f64 = report
        .fills
        .iter()
        .map(|f| if f.side == "buy" { f.sz } else { -f.sz })
        .sum();
    assert!((signed - report.pnl.position).abs() < 1e-9);
    // gross and net differ by the fees, and the curve ends at the net result
    assert!((report.pnl.gross_usd - report.pnl.net_usd - report.fees.total_usd).abs() < 1e-9);
    assert!((report.curve.last().unwrap().1 - report.pnl.net_usd).abs() < 1e-9);
    assert!(report.curve.len() <= 300);
    assert!(report.pnl.max_drawdown_usd >= 0.0);
    // fill rates are shares
    let rate = report.orders.fill_rate_orders.unwrap();
    assert!((0.0..=1.0).contains(&rate), "{rate}");
    // every fill is of an order at the price it rested at, and none of them crossed the book
    assert!(report
        .fills
        .iter()
        .all(|f| f.wait_ms < 3_600_000 && f.px > 0.0));
    assert!(report.markout_5s.measured > 0);
}

/// The same tape and parameters give the same bytes: twice in a thread, and in another thread.
#[test]
fn the_same_tape_and_parameters_give_the_same_bytes() {
    let tape = || synthetic(11, 600);
    let p = Params {
        side: SideKind::Both,
        size_usd: 250.0,
        offset_ticks: 1,
        ..params(80)
    };
    let first = serde_json::to_string(&go(&grid_market(), &p, tape())).unwrap();
    let second = serde_json::to_string(&go(&grid_market(), &p, tape())).unwrap();
    assert_eq!(first, second);
    let there = {
        let p = p.clone();
        std::thread::spawn(move || serde_json::to_string(&go(&grid_market(), &p, tape())).unwrap())
            .join()
            .unwrap()
    };
    assert_eq!(first, there);
    // and a different parameter really is a different result
    let slower = Params {
        latency_ms: 400,
        ..p
    };
    assert_ne!(
        first,
        serde_json::to_string(&go(&grid_market(), &slower, tape())).unwrap()
    );
}

#[test]
fn the_cancel_models_all_run_and_the_optimistic_one_never_fills_less_in_the_queue() {
    let tape = || synthetic(23, 900);
    let fills = |model: CancelModel| {
        let p = Params {
            cancel_model: model,
            side: SideKind::Both,
            ..params(50)
        };
        go(&grid_market(), &p, tape())
    };
    let (pess, prop, opt) = (
        fills(CancelModel::Pessimistic),
        fills(CancelModel::Proportional),
        fills(CancelModel::Optimistic),
    );
    assert!(pess.fills_total > 0 && prop.fills_total > 0 && opt.fills_total > 0);
    assert!(
        opt.pnl.volume_usd >= pess.pnl.volume_usd * 0.8,
        "optimistic {} against pessimistic {}",
        opt.pnl.volume_usd,
        pess.pnl.volume_usd
    );
    assert_eq!(prop.params.cancel_model, CancelModel::Proportional);
}

#[test]
fn the_join_reference_trades_the_same_tape() {
    let tape = synthetic(31, 900);
    let p = Params {
        strategy: StrategyKind::Join,
        side: SideKind::Both,
        size_usd: 300.0,
        ..params(50)
    };
    let report = go(&grid_market(), &p, tape);
    assert!(report.fills_total > 0, "{report:#?}");
    assert!(report.orders.posted > 0 && report.orders.cancels > 0);
    assert_eq!(report.orders.shield_retreats, 0);
    let signed: f64 = report
        .fills
        .iter()
        .map(|f| if f.side == "buy" { f.sz } else { -f.sz })
        .sum();
    assert!((signed - report.pnl.position).abs() < 1e-9);
}

#[test]
fn the_exchanges_chase_order_stands_a_tick_inside_moves_by_modify_and_pays_no_builder_fee() {
    // the spread is two ticks: there is room inside; then the bid rises a tick
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_500, 10_000, 1_000, 10_002, 1_000),
        book(2_500, 10_001, 1_000, 10_004, 1_000),
        book(3_500, 10_001, 1_000, 10_004, 1_000),
    ];
    let p = Params {
        strategy: StrategyKind::ChaseHl,
        ..params(50)
    };
    let report = go(&market(), &p, events);
    assert_eq!(report.orders.modifies, 1, "{report:#?}");
    assert_eq!(report.orders.cancels, 0);
    assert_eq!(report.orders.posted, 2);
    let report = go(
        &grid_market(),
        &Params {
            side: SideKind::Both,
            size_usd: 300.0,
            ..p
        },
        synthetic(31, 900),
    );
    assert!(report.fills_total > 0, "{report:#?}");
    assert!(report.orders.modifies > 0 && report.orders.rounds_done > 0);
    assert_eq!(report.orders.rounds_failed, 0);
    assert_eq!(
        (report.fees.builder_usd, report.fees.builder_bps),
        (0.0, 0.0)
    );
    assert_eq!(report.fees.taker_usd, 0.0, "it never takes");
    for row in &report.execution.rounds_table {
        assert!(row.filled <= 1.0 + 1e-9, "more than the order: {row:?}");
    }
}

#[test]
fn a_chase_waits_before_it_starts_or_rests_deeper_first_and_is_judged_from_the_start() {
    let events = || {
        vec![
            book(1_000, 10_100, 1_000, 10_101, 1_000),
            // through 100.98: only an order that already rests there (or above) has it
            sell_print(1_500, 10_097, 100_000, 1),
            book(2_000, 10_103, 1_000, 10_104, 1_000),
            book(3_200, 10_103, 1_000, 10_104, 1_000),
            sell_print(3_600, 10_102, 100_000, 2),
            book(4_000, 10_103, 1_000, 10_104, 1_000),
        ]
    };
    let chase = Params {
        strategy: StrategyKind::ChaseHl,
        ..params(50)
    };
    let first = |p: &Params| go(&market(), p, events()).fills[0].px;
    assert_eq!(first(&chase), 101.0);
    let deep = Params {
        deep_ticks: 2,
        deep_ms: 2_000,
        ..chase.clone()
    };
    assert_eq!(first(&deep), 100.98);
    // it does not follow the price while it is deep, and chases after that
    let quiet = |p: &Params| {
        let mut events = events();
        events.remove(1);
        go(&market(), p, events)
    };
    let report = quiet(&deep);
    assert_eq!(report.orders.modifies, 1, "{report:#?}");
    assert_eq!(report.fills[0].px, 101.03);
    let late = Params {
        start_after_ms: 2_000,
        ..chase
    };
    let report = go(&market(), &late, events());
    assert_eq!(report.fills[0].px, 101.03);
    let row = &report.execution.rounds_table[0];
    assert_eq!((row.t_ms, row.fill_ms), (1_000, Some(2_600)));
    // 3 cents and half the spread over the mid of the start, on 101
    assert!(row.shortfall_bps.is_some_and(|bps| bps > 2.4), "{row:?}");
}

#[test]
fn the_latency_slows_the_requotes_and_the_shield_is_a_setting() {
    let tape = || synthetic(41, 900);
    let with = |latency: u64, shield: bool| {
        go(
            &grid_market(),
            &Params {
                anti_snipe: shield,
                side: SideKind::Buy,
                ..params(latency)
            },
            tape(),
        )
    };
    let (fast, slow) = (with(0, true), with(400, true));
    assert!(
        fast.orders.requests > slow.orders.requests,
        "{} vs {}",
        fast.orders.requests,
        slow.orders.requests
    );
    let (on, off) = (with(50, true), with(50, false));
    assert_eq!(off.orders.shield_retreats, 0);
    assert!(on.orders.shield_retreats >= off.orders.shield_retreats);
}

// ---- the edges ----

#[test]
fn a_gap_in_the_data_pulls_the_orders_and_is_said() {
    let events = vec![
        book(1_000, 10_000, 1_000, 10_002, 1_000),
        book(1_500, 10_000, 1_000, 10_002, 1_000),
        Event::Gap {
            t_ms: 2_000,
            up: false,
        },
        Event::Dropped {
            t_ms: 2_100,
            count: 3,
        },
        Event::Gap {
            t_ms: 5_000,
            up: true,
        },
        book(5_100, 10_000, 1_000, 10_002, 1_000),
        book(9_000, 10_000, 1_000, 10_002, 1_000),
    ];
    let report = go(&grid_market(), &params(50), events);
    assert_eq!(report.tape.gaps, 1);
    assert_eq!(report.tape.dropped, 3);
    assert!(report.orders.cancels >= 1, "{:#?}", report.orders);
    assert!(report.notes.iter().any(|n| n.contains("dropped")));
    assert!(report.notes.iter().any(|n| n.contains("lost 3 records")));
}

#[test]
fn bad_parameters_and_empty_tapes_are_refused_and_a_run_can_be_cancelled() {
    let tape = synthetic(5, 60);
    for bad in [
        Params {
            size_usd: 5.0,
            ..Params::default()
        },
        Params {
            size_usd: f64::NAN,
            ..Params::default()
        },
        Params {
            offset_ticks: 50,
            ..Params::default()
        },
        Params {
            latency_ms: 60_000,
            ..Params::default()
        },
        Params {
            min_requote_ms: 1,
            ..Params::default()
        },
        Params {
            max_chase_bps: -1.0,
            ..Params::default()
        },
    ] {
        assert!(bad.clone().checked().is_err(), "{bad:?}");
        assert!(matches!(
            run(
                &grid_market(),
                &bad,
                &mut VecTape::new(tape.clone()),
                &mut |_| true
            ),
            Err(RunError::Invalid(_))
        ));
    }
    assert!(Params::default().checked().is_ok());
    assert!(matches!(
        run(
            &grid_market(),
            &Params::default(),
            &mut VecTape::new(Vec::new()),
            &mut |_| true
        ),
        Err(RunError::Invalid(_))
    ));
    // the control sees the progress and can stop the run
    let long = synthetic(5, 600);
    let mut seen = Vec::new();
    let stopped = run(
        &grid_market(),
        &Params::default(),
        &mut VecTape::new(long),
        &mut |fraction: f64| {
            seen.push(fraction);
            seen.len() < 3
        },
    );
    assert_eq!(stopped.unwrap_err(), RunError::Cancelled);
    assert!(seen.windows(2).all(|w| w[0] <= w[1]) && seen[0] > 0.0 && seen[0] < 1.0);
}

/// A recording whose clock steps back is replayed as if it had not: time only goes forward.
#[test]
fn a_tape_whose_times_step_back_does_not_break_the_run() {
    let mut tape = synthetic(9, 120);
    let n = tape.len();
    if let Some(Event::Book { t_ms, .. }) = tape.get_mut(n / 2) {
        *t_ms -= 5_000;
    }
    let report = go(&grid_market(), &params(50), tape);
    assert!(report.to_ms >= report.from_ms);
}

// ---- the Anti-snipe shield switch, and the notes that belong to a result ----

/// The same tape (seed 37, both sides, fifteen minutes) with the switch on and off.
fn shield_pair(model: CancelModel, strategy: StrategyKind) -> (Report, Report) {
    let with = |shield: bool| {
        go(
            &grid_market(),
            &Params {
                anti_snipe: shield,
                side: SideKind::Both,
                cancel_model: model,
                strategy,
                ..params(50)
            },
            synthetic(37, 900),
        )
    };
    (with(true), with(false))
}

#[test]
fn the_shield_switch_off_gives_no_retreats_where_on_gives_some() {
    // on this tape the real Smart Maker's shield steps back 13 times with the switch on
    let (on, off) = shield_pair(CancelModel::Proportional, StrategyKind::SmartMaker);
    assert!(on.orders.shield_retreats > 0, "{:#?}", on.orders);
    assert_eq!(off.orders.shield_retreats, 0, "{:#?}", off.orders);
    assert!(!off.params.anti_snipe && on.params.anti_snipe);
    // the same for every queue model: the switch, not the model, decides
    for model in [CancelModel::Pessimistic, CancelModel::Optimistic] {
        let (_, off) = shield_pair(model, StrategyKind::SmartMaker);
        assert_eq!(off.orders.shield_retreats, 0, "{model:?}");
    }
    // the same data and settings give the same count again
    let (again, _) = shield_pair(CancelModel::Proportional, StrategyKind::SmartMaker);
    assert_eq!(again.orders.shield_retreats, on.orders.shield_retreats);
    // the join reference has no shield at all, whatever the switch says
    let (join_on, join_off) = shield_pair(CancelModel::Proportional, StrategyKind::Join);
    assert_eq!(join_on.orders.shield_retreats, 0);
    assert_eq!(join_off.orders.shield_retreats, 0);
}

#[test]
fn the_run_keeps_no_retreat_an_engine_claims_while_the_switch_is_off() {
    let claimed = |shield: bool| {
        let log = Rc::new(RefCell::new(Log::default()));
        let mut factory = move |_: &RoundCtx<'_>| -> Box<dyn Strategy> {
            let mut s = Scripted::new(10_000, 100, None, log.clone());
            s.claimed = 5;
            Box::new(s)
        };
        simulate(
            &market(),
            &Params {
                anti_snipe: shield,
                ..params(0)
            },
            &mut VecTape::new(vec![
                book(1_000, 10_000, 1_000, 10_002, 1_000),
                book(9_000, 10_000, 1_000, 10_002, 1_000),
            ]),
            &mut |_: f64| true,
            &mut factory,
        )
        .expect("a run")
        .orders
        .shield_retreats
    };
    assert_eq!(claimed(true), 5, "counted while the switch is on");
    assert_eq!(claimed(false), 0, "not counted while it is off");
}

#[test]
fn the_note_of_a_report_follows_the_queue_model_it_ran_with() {
    let events = || {
        vec![
            book(1_000, 10_000, 1_000, 10_002, 1_000),
            book(9_000, 10_000, 1_000, 10_002, 1_000),
        ]
    };
    let run_with = |model: CancelModel| {
        let report = go(
            &market(),
            &Params {
                cancel_model: model,
                ..params(0)
            },
            events(),
        );
        assert_eq!(
            report.params.cancel_model, model,
            "the report carries the model it ran with"
        );
        report
    };
    let pess = run_with(CancelModel::Pessimistic);
    let prop = run_with(CancelModel::Proportional);
    let opt = run_with(CancelModel::Optimistic);
    assert_eq!(
        pess.queue_model_note,
        "Fill-through model: adverse selection shown is an upper bound"
    );
    let estimate = "Queue-position estimate (PROP/OPT): L2 approximation \u{2014} actual adverse selection may be higher than shown";
    assert_eq!(prop.queue_model_note, estimate);
    assert_eq!(opt.queue_model_note, estimate);
    // only the pure fill-through model may say "upper bound"
    assert!(!prop.queue_model_note.contains("upper bound"));
    assert!(!opt.queue_model_note.contains("upper bound"));
    // the same in the report's JSON, which the page and a program read
    for (report, expected) in [
        (&pess, NOTE_FILL_THROUGH),
        (&prop, NOTE_QUEUE_ESTIMATE),
        (&opt, NOTE_QUEUE_ESTIMATE),
    ] {
        let json = serde_json::to_value(report).unwrap();
        assert_eq!(json["queue_model_note"], expected);
        assert_eq!(
            json["params"]["cancel_model"],
            report.params.cancel_model.name()
        );
    }
}

#[test]
fn the_report_says_how_a_fill_is_modelled_and_not_that_it_is_l3() {
    let report = go(
        &market(),
        &params(0),
        vec![
            book(1_000, 10_000, 1_000, 10_002, 1_000),
            book(9_000, 10_000, 1_000, 10_002, 1_000),
        ],
    );
    let note = report.fill_model_note;
    assert!(
        note.contains("partial fills") && note.contains("not L3 precision"),
        "{note}"
    );
    let json = serde_json::to_value(&report).unwrap();
    assert_eq!(json["fill_model_note"], note);
    assert_eq!(json["schema_version"], REPORT_VERSION);
}

/// Orders start at the moments given, and what the engine sees is as late as the feed is.
#[test]
fn a_late_feed_and_given_moments() {
    // the bid steps up at 40 s; the buys are due at 35 s and at 60 s
    let events: Vec<Event> = (0..200u64)
        .map(|i| {
            let t = 1_000 + i * 500;
            let up = if t >= 40_000 { 10 } else { 0 };
            book(t, 10_000 + up, 1_000, 10_100 + up, 1_000)
        })
        .collect();
    let run_with = |feed_ms: u64| {
        let params = Params {
            strategy: StrategyKind::Join,
            feed_ms,
            answer_ms: Some(0),
            latency_ms: 0,
            arrivals: vec![(35_000, true), (60_000, true)],
            ..params(0)
        };
        run(
            &market(),
            &params,
            &mut VecTape::new(events.clone()),
            &mut |_| true,
        )
        .unwrap()
    };
    for feed in [0, 2_000] {
        let report = run_with(feed);
        assert_eq!(report.orders.rounds_started, 2, "feed {feed}");
        // one move: when the engine has seen the step
        assert_eq!(report.orders.cancels, 1, "feed {feed}");
    }
    // the delays of each moment, in place of the constant ones
    let changing = Params {
        delays: vec![[0, 10, 20, 30], [50_000, 40, 50, 60]],
        ..params(900)
    };
    assert_eq!(changing.delays_at(49_999), (10, 20, 30));
    assert_eq!(changing.delays_at(50_000), (40, 50, 60));
    assert_eq!(params(900).delays_at(50_000), (900, 900, 0));
    assert!(Params {
        feed_ms: 9_000,
        ..Params::default()
    }
    .checked()
    .is_err());
    assert!(Params {
        unseen_join: -1.0,
        ..Params::default()
    }
    .checked()
    .is_err());
}

/// Every way of a large order ends whole and in time, and never trades more than its size.
#[test]
fn a_large_order_is_worked_to_its_whole_size() {
    let tape = synthetic(11, 900);
    let start = 1_060_000;
    let work = |way: ParentWay, slice_ms: u64, carry: bool| {
        let params = Params {
            side: SideKind::Both,
            size_usd: 100_000.0,
            arrivals: vec![(start, true), (start, false)],
            feed_ms: 50,
            parent: Some(ParentPlan {
                way,
                duration_ms: 600_000,
                slice_ms,
                carry,
                ..ParentPlan::default()
            }),
            ..params(50)
        };
        let report = go(&market(), &params, tape.clone());
        assert_eq!(report.execution.rounds_table.len(), 2, "{way:?}");
        report.execution.rounds_table
    };
    for (way, slice_ms, carry) in [
        (ParentWay::Take, 0, false),
        (ParentWay::HlTwap, 0, false),
        (ParentWay::Chase, 0, false),
        (ParentWay::Chase, 60_000, false),
        (ParentWay::Chase, 60_000, true),
        (ParentWay::SmartMaker, 60_000, false),
        (ParentWay::SmartMaker, 60_000, true),
        (ParentWay::Twap, 0, false),
        (ParentWay::TwapCatchUp, 0, false),
        (ParentWay::TwapCarry, 0, false),
    ] {
        for row in work(way, slice_ms, carry) {
            let name = format!("{way:?} {slice_ms} {carry} {}", row.side);
            let sum: f64 = row.fills.iter().map(|f| f.2).sum();
            let usd: f64 = row.fills.iter().map(|f| f.1 * f.2).sum();
            assert!((row.maker_usd + row.taker_usd - usd).abs() < 0.01, "{name}");
            assert!(sum > 0.0 && row.filled > 0.999, "{name}: {}", row.filled);
            assert!((usd - 100_000.0).abs() < 2_000.0, "{name}: {usd}");
            let last = row.fills.last().unwrap().0 - row.t_ms;
            assert!(last < 606_000, "{name}: {last}");
            match way {
                ParentWay::Take => assert!(last < 6_000 && row.maker_usd == 0.0, "{name}"),
                ParentWay::HlTwap => {
                    assert!(row.maker_usd == 0.0, "{name}");
                    let mut at: Vec<u64> = row.fills.iter().map(|f| f.0).collect();
                    at.dedup();
                    assert_eq!(at.len(), 20, "{name}");
                    assert!((570_000..572_000).contains(&last), "{name}: {last}");
                }
                _ => assert!(row.maker_usd > 0.0, "{name}"),
            }
        }
    }
}

/// What is left of a Chase order under the exchange's minimum is not moved (it would be refused,
/// and the order would be waited for as if it were gone): it stays and fills where it is.
#[test]
fn a_chase_leaves_a_remainder_under_the_minimum_where_it_is() {
    let events = vec![
        book(1_000, 10_000, 100, 10_001, 1_000),
        // through the price: 0.95 of the 1.00
        sell_print(2_000, 9_999, 95, 1),
        book(3_000, 10_010, 100, 10_011, 1_000),
        book(4_000, 10_010, 100, 10_011, 1_000),
        sell_print(5_000, 9_999, 500, 2),
        book(6_000, 10_010, 100, 10_011, 1_000),
        book(7_000, 10_010, 100, 10_011, 1_000),
    ];
    let params = Params {
        strategy: StrategyKind::ChaseHl,
        round_every_ms: 60_000,
        ..params(50)
    };
    let mut warm: Vec<Event> = (0..100u64)
        .map(|i| book(i * 500, 10_000, 100, 10_001, 1_000))
        .collect();
    let start = 50_000;
    warm.extend(events.into_iter().map(|e| match e {
        Event::Book { t_ms, bids, asks } => Event::Book {
            t_ms: start + t_ms,
            bids,
            asks,
        },
        Event::Trade {
            t_ms,
            px,
            sz,
            buy,
            tid,
        } => Event::Trade {
            t_ms: start + t_ms,
            px,
            sz,
            buy,
            tid,
        },
        other => other,
    }));
    let report = go(&market(), &params, warm);
    assert_eq!(report.orders.modifies, 0);
    assert_eq!(report.orders.other_rejects, 0);
    assert!((report.orders.fill_rate_size.unwrap() - 1.0).abs() < 0.001);
}

/// The bid falls at 3 000; a chase that knows it 500 ms before is down there when it happens, and one
/// that does not is filled above.
#[test]
fn a_chase_told_the_prices_to_come_moves_before_they_are_there() {
    let quote = |t: u64, bid: i64| Event::Reference {
        t_ms: t,
        source: 0,
        bid,
        ask: bid + 1,
    };
    let events = |peek: u64| {
        vec![
            quote(1_000 - peek, 10_200),
            book(1_000, 10_200, 100, 10_201, 1_000),
            book(1_500, 10_200, 100, 10_201, 1_000),
            quote(3_000 - peek, 10_190),
            sell_print(2_990, 10_200, 100_000, 1),
            book(3_000, 10_190, 100, 10_191, 1_000),
            book(3_500, 10_190, 100, 10_191, 1_000),
            sell_print(4_000, 10_190, 100_000, 2),
            book(4_500, 10_190, 100, 10_191, 1_000),
        ]
    };
    let price = |peek_ms: u64| {
        let p = Params {
            strategy: StrategyKind::ChaseHl,
            peek_ms: Some(peek_ms),
            ..params(50)
        };
        go(&market(), &p, events(peek_ms)).fills[0].px
    };
    assert_eq!(price(500), 101.90);
    assert_eq!(price(0), 102.0);
}

/// The ways that show a part of the size, or several orders at once, end whole too, and their
/// orders together never trade more than the size.
#[test]
fn a_large_order_shown_in_parts_is_worked_to_its_whole_size() {
    let tape = synthetic(11, 900);
    let start = 1_060_000;
    let strikes: Vec<Strike> = (0..60)
        .map(|i| Strike {
            known_ms: start + i * 15_000,
            due_ms: start + i * 15_000 + 30_000,
            buy: i % 2 == 0,
            usd: 3_000.0,
        })
        .collect();
    let plan = |way: ParentWay| ParentPlan {
        way,
        duration_ms: 600_000,
        clip_pct: 1,
        hit_parts: 1,
        pace_pct: 1,
        rungs: 5,
        ..ParentPlan::default()
    };
    let slices = ParentPlan {
        slice_ms: 120_000,
        carry: true,
        ..plan(ParentWay::Chase)
    };
    let run_of = |parent: ParentPlan| {
        let params = Params {
            side: SideKind::Both,
            size_usd: 100_000.0,
            arrivals: vec![(start, true), (start, false)],
            feed_ms: 50,
            strikes: std::sync::Arc::new(strikes.clone()),
            parent: Some(parent),
            ..params(50)
        };
        go(&market(), &params, tape.clone())
    };
    let alone = run_of(slices).orders.posted;
    for way in [
        ParentWay::Iceberg,
        ParentWay::Hunter,
        ParentWay::Pace,
        ParentWay::Ladder,
        ParentWay::Meet,
    ] {
        let report = run_of(if way == ParentWay::Meet {
            ParentPlan { way, ..slices }
        } else {
            plan(way)
        });
        if way == ParentWay::Meet {
            assert!(report.orders.posted > alone, "no order for a TWAP's part");
        }
        assert_eq!(report.execution.rounds_table.len(), 2, "{way:?}");
        for row in report.execution.rounds_table {
            let name = format!("{way:?} {}", row.side);
            let usd: f64 = row.fills.iter().map(|f| f.1 * f.2).sum();
            assert!(row.filled > 0.999, "{name}: {}", row.filled);
            assert!((usd - 100_000.0).abs() < 2_000.0, "{name}: {usd}");
            assert!(row.maker_usd > 0.0, "{name}");
            let last = row.fills.last().unwrap().0 - row.t_ms;
            assert!(last < 606_000, "{name}: {last}");
        }
    }
}

/// The hunter takes a part where many parts stand a tick away, waits, and takes again; with a
/// limit it leaves a price over the mid of the start alone.
#[test]
fn the_hunter_takes_where_a_large_size_stands() {
    let tape: Vec<Event> = (0..400u64)
        .map(|i| book(1_000_000 + i * 200, 10_200, 100, 10_201, 100_000))
        .collect();
    let takes = |hit_capped: bool| {
        let params = Params {
            size_usd: 10_000.0,
            arrivals: vec![(1_005_000, true)],
            feed_ms: 50,
            parent: Some(ParentPlan {
                way: ParentWay::Hunter,
                duration_ms: 60_000,
                clip_pct: 100,
                hit_parts: 1,
                hit_capped,
                ..ParentPlan::default()
            }),
            ..params(50)
        };
        let report = go(&market(), &params, tape.clone());
        report.execution.rounds_table[0].fills.clone()
    };
    let free = takes(false);
    let gaps: Vec<u64> = free.windows(2).map(|w| w[1].0 - w[0].0).collect();
    assert!(free.len() >= 10 && free.iter().all(|f| f.3), "{free:?}");
    assert!(
        gaps[..9].iter().all(|g| (5_000..5_600).contains(g)),
        "{gaps:?}"
    );
    assert!((free[0].1 * free[0].2 - 500.0).abs() < 5.0, "{free:?}");
    // nothing but what is left at the end
    assert!(takes(true)[0].0 >= 1_065_000);
}
