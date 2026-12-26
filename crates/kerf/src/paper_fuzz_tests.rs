// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized run of the paper exchange on its own: random books, prints, orders of every kind
//! (sometimes with sizes the exchange refuses), modifies, stops and cancels on two markets, with
//! the bookkeeping checked after every step, final statuses included (every order that leaves
//! the book gets exactly one, saying what its fills add up to).
//!
//! `KERF_PAPER_FUZZ_STEPS=1000000 KERF_PAPER_FUZZ_SEEDS=3` for a long run.

use super::*;
use hl_core::book::Level;
use hl_core::px;
use hl_engines::{make_cloid, BatchOrder};
use std::collections::HashSet;
use std::str::FromStr;

const FEES: PaperFees = PaperFees {
    taker: 0.00045,
    maker: 0.00015,
    builder: 0.0001,
    spot: false,
};
const COINS: [&str; 2] = ["ETH", "SOL"];
const TICK: f64 = 0.5;

/// xorshift64*: deterministic, so a failure replays from its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
    fn flag(&mut self) -> bool {
        self.next() & 1 == 1
    }
}

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// An order the exchange accepted, as the test placed it.
#[derive(Debug, Clone)]
struct Known {
    coin: String,
    is_buy: bool,
    limit: Decimal,
    reduce_only: bool,
    size: Decimal,
    filled: Decimal,
}

#[derive(Default)]
struct Violations(BTreeMap<String, (u64, String)>);

impl Violations {
    fn add(&mut self, kind: &str, example: String) {
        self.0.entry(kind.to_string()).or_insert((0, example)).0 += 1;
    }
}

/// A book around `mid`, sometimes one-sided, crossed or with empty levels.
fn random_book(rng: &mut Rng, coin: &str, mid: f64) -> L2Book {
    let level = |px: f64, sz: f64| Level {
        px: px::from_f64(px),
        sz: px::from_f64(sz),
        n: 1,
    };
    let base_bid = (mid / TICK).floor() * TICK;
    let size = |rng: &mut Rng| {
        if rng.chance(3) {
            0.0
        } else {
            (1 + rng.below(50)) as f64 / 10.0
        }
    };
    let mut bids: Vec<Level> = (0..6)
        .map(|k| level(base_bid - TICK * k as f64, size(rng)))
        .collect();
    let mut asks: Vec<Level> = (0..6)
        .map(|k| level(base_bid + TICK * (k as f64 + 1.0), size(rng)))
        .collect();
    match rng.below(50) {
        0 => bids.clear(),
        1 => asks.clear(),
        2 => std::mem::swap(&mut bids, &mut asks),
        _ => {}
    }
    L2Book {
        coin: coin.to_string(),
        time_ms: 1,
        bids,
        asks,
    }
}

fn near(rng: &mut Rng, mid: f64, ticks: u64) -> Decimal {
    let k = rng.below(2 * ticks + 1) as f64 - ticks as f64;
    px::from_f64(((mid / TICK).round() + k) * TICK)
}

/// Usually a sane size; now and then one the exchange refuses (zero, negative).
fn size(rng: &mut Rng) -> Decimal {
    if rng.chance(1) {
        [Decimal::ZERO, d("-0.3")][rng.below(2) as usize]
    } else {
        Decimal::new(1 + rng.below(30) as i64, 1)
    }
}

/// Every fill against what the order allowed; the position after each fill against the fills.
fn check_fills(
    fills: &[Fill],
    known: &mut HashMap<u64, Known>,
    shadow: &mut HashMap<String, Decimal>,
    print: Option<&Trade>,
    v: &mut Violations,
) {
    let mut at_print = Decimal::ZERO;
    for fill in fills {
        let Some(order) = known.get_mut(&fill.oid) else {
            v.add(
                "fill of an order the exchange never accepted",
                format!("{fill:?}"),
            );
            continue;
        };
        if fill.sz <= Decimal::ZERO {
            v.add("fill with a size <= 0", format!("{fill:?}"));
        }
        if fill.is_buy != order.is_buy || fill.coin != order.coin {
            v.add(
                "fill on the wrong side or market",
                format!("{fill:?} vs {order:?}"),
            );
        }
        if (order.is_buy && fill.px > order.limit) || (!order.is_buy && fill.px < order.limit) {
            v.add(
                "fill beyond the order's limit",
                format!("{fill:?} limit {}", order.limit),
            );
        }
        order.filled += fill.sz;
        if order.filled > order.size {
            v.add(
                "order filled beyond its size",
                format!("{} of {} ({order:?})", order.filled, order.size),
            );
        }
        let notional = px::to_f64(fill.px) * px::to_f64(fill.sz);
        let rate = if fill.crossed { FEES.taker } else { FEES.maker };
        let tolerance = 1e-9 * notional.abs().max(1.0);
        if fill
            .fee
            .is_none_or(|fee| (fee - notional * (rate + FEES.builder)).abs() > tolerance)
        {
            v.add("fee differs from the schedule", format!("{fill:?}"));
        }
        if fill
            .builder_fee
            .is_none_or(|fee| (fee - notional * FEES.builder).abs() > tolerance)
        {
            v.add("builder fee differs from the schedule", format!("{fill:?}"));
        }
        let position = shadow.entry(fill.coin.clone()).or_default();
        let before = *position;
        *position += if fill.is_buy { fill.sz } else { -fill.sz };
        let after = *position;
        if order.reduce_only {
            let flipped = !after.is_zero()
                && !before.is_zero()
                && (after > Decimal::ZERO) != (before > Decimal::ZERO);
            if after.abs() > before.abs() || flipped || (before.is_zero() && !after.is_zero()) {
                v.add(
                    "reduce-only fill opened, grew or flipped the position",
                    format!("{before} -> {after} by {fill:?}"),
                );
            }
        }
        if let Some(trade) = print {
            if fill.px == trade.px && !fill.crossed {
                at_print += fill.sz;
            }
        }
    }
    if let Some(trade) = print {
        if at_print > trade.sz {
            v.add(
                "one print filled more than its size at its price",
                format!("print {} @ {} filled {at_print}", trade.sz, trade.px),
            );
        }
    }
}

fn run(seed: u64, steps: u64, v: &mut Violations) {
    let mut rng = Rng(seed.max(1));
    let mut paper = PaperExchange::new();
    let mut mids: HashMap<&str, f64> = HashMap::from([("ETH", 2_000.0), ("SOL", 150.0)]);
    let mut books: HashMap<&str, L2Book> = COINS
        .iter()
        .map(|c| (*c, random_book(&mut rng, c, mids[c])))
        .collect();
    let mut known: HashMap<u64, Known> = HashMap::new();
    let mut shadow: HashMap<String, Decimal> = HashMap::new();
    let mut seq = 0u64;
    // orders that reported a final status (never twice)
    let mut ended: HashSet<u64> = HashSet::new();
    for step in 0..steps {
        let coin: &str = COINS[rng.below(2) as usize];
        let mid = mids[coin];
        let mut print = None;
        let live_before: HashSet<u64> = paper
            .orders()
            .map(|o| o.oid)
            .chain(paper.triggers().map(|t| t.oid))
            .collect();
        // orders accepted and filled at once: they end in this step
        let mut done_at_once: Vec<u64> = Vec::new();
        let fills: Vec<Fill> = match rng.below(100) {
            // A new frame: a random walk with the occasional jump.
            0..=24 => {
                let next = match rng.below(100) {
                    0 => mid * 0.95,
                    1 => mid * 1.05,
                    _ => mid + (rng.below(5) as f64 - 2.0) * TICK,
                }
                .max(10.0);
                mids.insert(coin, next);
                let fresh = random_book(&mut rng, coin, next);
                books.insert(coin, fresh.clone());
                paper.on_book(&fresh, FEES, step)
            }
            25..=44 => {
                let side = if rng.flag() { "A" } else { "B" };
                let trade = Trade {
                    coin: coin.into(),
                    side: side.into(),
                    px: near(&mut rng, mid, 4),
                    sz: Decimal::new(1 + rng.below(40) as i64, 1),
                    time: step,
                    tid: step,
                    users: None,
                };
                let fills = paper.on_trades(std::slice::from_ref(&trade), |_| FEES, step);
                print = Some(trade);
                fills
            }
            45..=74 => {
                seq += 1;
                let (is_buy, px, sz) = (rng.flag(), near(&mut rng, mid, 6), size(&mut rng));
                let tif = [Tif::Alo, Tif::Alo, Tif::Gtc, Tif::Ioc][rng.below(4) as usize];
                let reduce_only = rng.chance(30);
                let cmd = ExecCmd::Place {
                    req_id: seq,
                    coin: coin.into(),
                    asset: 1,
                    is_buy,
                    px,
                    sz,
                    tif,
                    reduce_only,
                    cloid: make_cloid(1, 0, seq),
                };
                let book = &books[coin];
                let (result, fills) = paper.execute(&cmd, Some(book), FEES, step);
                if let ExecResult::Filled { oid, .. } = result {
                    done_at_once.push(oid);
                }
                if let ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } = result {
                    known.insert(
                        oid,
                        Known {
                            coin: coin.into(),
                            is_buy,
                            limit: px,
                            reduce_only,
                            size: sz,
                            filled: Decimal::ZERO,
                        },
                    );
                    if sz <= Decimal::ZERO {
                        v.add("order with a size <= 0 accepted", format!("{cmd:?}"));
                    }
                    if tif == Tif::Alo
                        && matches!(result, ExecResult::Resting { .. })
                        && would_cross(book, is_buy, px)
                    {
                        v.add(
                            "post-only order accepted although it crosses the book",
                            format!("{cmd:?}"),
                        );
                    }
                }
                fills
            }
            75..=79 => {
                seq += 1;
                let orders: Vec<BatchOrder> = (0..1 + rng.below(4))
                    .map(|k| BatchOrder {
                        is_buy: rng.flag(),
                        px: near(&mut rng, mid, 6),
                        sz: size(&mut rng),
                        tif: Tif::Alo,
                        reduce_only: rng.chance(20),
                        cloid: make_cloid(3, 0, seq * 10 + k),
                    })
                    .collect();
                let cmd = ExecCmd::PlaceBatch {
                    req_id: seq,
                    coin: coin.into(),
                    asset: 1,
                    orders: orders.clone(),
                };
                let (result, fills) = paper.execute(&cmd, Some(&books[coin]), FEES, step);
                if let ExecResult::Batch(items) = result {
                    for (order, item) in orders.iter().zip(items) {
                        if let ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } = item {
                            known.insert(
                                oid,
                                Known {
                                    coin: coin.into(),
                                    is_buy: order.is_buy,
                                    limit: order.px,
                                    reduce_only: order.reduce_only,
                                    size: order.sz,
                                    filled: Decimal::ZERO,
                                },
                            );
                        }
                    }
                }
                fills
            }
            80..=86 => {
                // Modify a resting order of this market, sometimes to a size the exchange refuses.
                let target = paper
                    .orders()
                    .filter(|o| o.coin == coin)
                    .map(|o| (o.oid, o.is_buy, o.reduce_only))
                    .nth(rng.below(4) as usize);
                let Some((oid, is_buy, reduce_only)) = target else {
                    continue;
                };
                seq += 1;
                let (px, sz) = (near(&mut rng, mid, 6), size(&mut rng));
                let cmd = ExecCmd::Modify {
                    req_id: seq,
                    coin: coin.into(),
                    asset: 1,
                    oid,
                    is_buy,
                    px,
                    sz,
                    reduce_only,
                    tif: hl_core::actions::Tif::Alo,
                    cloid: make_cloid(1, 0, seq),
                };
                let (result, fills) = paper.execute(&cmd, Some(&books[coin]), FEES, step);
                if let ExecResult::Resting { oid: new_oid } = result {
                    known.insert(
                        new_oid,
                        Known {
                            coin: coin.into(),
                            is_buy,
                            limit: px,
                            reduce_only,
                            size: sz,
                            filled: Decimal::ZERO,
                        },
                    );
                    if would_cross(&books[coin], is_buy, px) {
                        v.add(
                            "post-only modify accepted although it crosses the book",
                            format!("{cmd:?}"),
                        );
                    }
                }
                fills
            }
            87..=91 => {
                // An exchange stop for (or against) the current position.
                seq += 1;
                let is_buy = rng.flag();
                let trigger_px = near(&mut rng, mid, 10);
                let limit_px = if is_buy {
                    trigger_px * d("1.1")
                } else {
                    trigger_px * d("0.9")
                };
                let sz = Decimal::new(1 + rng.below(30) as i64, 1);
                let tpsl = if rng.flag() { Tpsl::Sl } else { Tpsl::Tp };
                let cmd = ExecCmd::PlaceTrigger {
                    req_id: seq,
                    coin: coin.into(),
                    asset: 1,
                    is_buy,
                    trigger_px,
                    limit_px,
                    sz,
                    tpsl,
                    reduce_only: true,
                    cloid: make_cloid(4, 7, seq),
                };
                let (result, fills) = paper.execute(&cmd, Some(&books[coin]), FEES, step);
                if let ExecResult::Resting { oid } = result {
                    known.insert(
                        oid,
                        Known {
                            coin: coin.into(),
                            is_buy,
                            limit: limit_px,
                            reduce_only: true,
                            size: sz,
                            filled: Decimal::ZERO,
                        },
                    );
                }
                fills
            }
            _ => {
                // Cancels of every kind, of real and of unknown ids.
                seq += 1;
                let oids: Vec<u64> = paper
                    .orders()
                    .map(|o| o.oid)
                    .chain(paper.triggers().map(|t| t.oid))
                    .collect();
                let pick = |rng: &mut Rng| {
                    if !oids.is_empty() && rng.chance(80) {
                        oids[rng.below(oids.len() as u64) as usize]
                    } else {
                        rng.below(5_000)
                    }
                };
                let cmd = match rng.below(4) {
                    0 => ExecCmd::Cancel {
                        req_id: seq,
                        coin: coin.into(),
                        asset: 1,
                        oid: pick(&mut rng),
                    },
                    1 => ExecCmd::CancelBatch {
                        req_id: seq,
                        coin: coin.into(),
                        cancels: (0..1 + rng.below(3)).map(|_| (1, pick(&mut rng))).collect(),
                    },
                    2 => {
                        let cloid = paper
                            .orders()
                            .map(|o| o.cloid)
                            .nth(rng.below(3) as usize)
                            .unwrap_or(make_cloid(9, 9, seq));
                        ExecCmd::CancelByCloid {
                            req_id: seq,
                            coin: coin.into(),
                            asset: 1,
                            cloid,
                        }
                    }
                    _ => {
                        let cloids = paper
                            .triggers()
                            .map(|t| t.cloid)
                            .take(2)
                            .chain(std::iter::once(make_cloid(9, 9, seq)))
                            .collect();
                        ExecCmd::CancelByCloidBatch {
                            req_id: seq,
                            coin: coin.into(),
                            asset: 1,
                            cloids,
                        }
                    }
                };
                paper.execute(&cmd, Some(&books[coin]), FEES, step).1
            }
        };
        check_fills(&fills, &mut known, &mut shadow, print.as_ref(), v);
        // Final statuses: one per order that left the book (or was refused), with what its fills
        // add up to; none for an order still resting.
        let live_after: HashSet<u64> = paper
            .orders()
            .map(|o| o.oid)
            .chain(paper.triggers().map(|t| t.oid))
            .collect();
        let mut ended_now: HashSet<u64> = HashSet::new();
        for last in paper.take_finals() {
            if last.oid == 0 {
                if !last.filled.is_zero() || !last.status.ends_with("ejected") {
                    v.add(
                        "refused order with a fill or a status that is not a refusal",
                        format!("{last:?}"),
                    );
                }
                continue;
            }
            if live_after.contains(&last.oid) {
                v.add(
                    "final status of an order still resting",
                    format!("{last:?}"),
                );
            }
            if !ended.insert(last.oid) {
                v.add("two final statuses for one order", format!("{last:?}"));
            }
            match known.get(&last.oid) {
                Some(order) if order.filled != last.filled => v.add(
                    "final status differs from the order's fills",
                    format!("{last:?}: fills add up to {}", order.filled),
                ),
                Some(_) => {}
                None => v.add(
                    "final status of an order the exchange never accepted",
                    format!("{last:?}"),
                ),
            }
            ended_now.insert(last.oid);
        }
        for oid in live_before
            .difference(&live_after)
            .chain(done_at_once.iter())
        {
            if !ended_now.contains(oid) {
                v.add(
                    "order ended without a final status",
                    format!("oid {oid} at step {step}"),
                );
            }
        }
        for c in COINS {
            let expected = shadow.get(c).copied().unwrap_or_default();
            if paper.position(c) != expected {
                v.add(
                    "position differs from the sum of the fills",
                    format!("{c}: {} vs {expected}", paper.position(c)),
                );
                shadow.insert(c.to_string(), paper.position(c));
            }
        }
        for order in paper.orders() {
            if order.sz <= Decimal::ZERO || order.sz > order.orig_sz {
                v.add(
                    "resting order with a size <= 0 or above what was placed",
                    format!("{order:?}"),
                );
            }
        }
        // What the exchange reports as removed on its own is no longer there.
        let resting: HashSet<Cloid> = paper
            .orders()
            .map(|o| o.cloid)
            .chain(paper.triggers().map(|t| t.cloid))
            .collect();
        for cloid in paper.take_gone() {
            if resting.contains(&cloid) {
                v.add("order reported gone but still resting", cloid.to_hex());
            }
        }
        // Keep the tracker flat: forget orders that no longer rest.
        if step % 4_096 == 0 {
            let live: HashSet<u64> = paper
                .orders()
                .map(|o| o.oid)
                .chain(paper.triggers().map(|t| t.oid))
                .collect();
            known.retain(|oid, _| live.contains(oid));
            ended.clear();
        }
    }
}

/// One seed of 20,000 steps by default (the regular suite).
#[test]
fn random_sequences_keep_invariants() {
    let seeds: u64 = std::env::var("KERF_PAPER_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let steps: u64 = std::env::var("KERF_PAPER_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20_000);
    let mut violations = Violations::default();
    for seed in 0..seeds {
        run(
            0xFACE_B00C ^ seed.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            steps,
            &mut violations,
        );
    }
    let report: String = violations
        .0
        .iter()
        .map(|(kind, (count, first))| format!("  {count} x {kind}\n    first: {first}\n"))
        .collect();
    assert!(
        violations.0.is_empty(),
        "{seeds} seed(s) x {steps} steps:\n{report}"
    );
}
