// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Model-based and property tests: the book tracker against a simulated exchange, px rounding
//! against an independent implementation of the exchange rules, and a few regressions.

use crate::book::L2Book;
use crate::fuzz::Rng;
use crate::px::{self, Round};
use crate::ratelimit::{ActionClass, ActionLimiter, Verdict};
use crate::ws::{parse_frame, BookTracker, WsEvent};
use rust_decimal::prelude::*;

fn feed(tracker: &mut BookTracker, text: &str) -> Option<L2Book> {
    match tracker.apply(parse_frame(text).expect("frame decodes")) {
        Some(WsEvent::Book(book)) => Some(book),
        _ => None,
    }
}

fn side(levels: &[crate::book::Level]) -> Vec<String> {
    levels
        .iter()
        .map(|l| format!("{}x{}", l.px, l.sz))
        .collect()
}

const SNAPSHOT: &str = r#"{"channel":"l2","data":{"s":{"coin":"X","time":10,"levels":[[{"px":"100","sz":"1","n":1},{"px":"99","sz":"2","n":1},{"px":"98","sz":"3","n":1}],[{"px":"101","sz":"1","n":1},{"px":"102","sz":"2","n":1},{"px":"103","sz":"3","n":1}]]}}}"#;

// l2 diffs remove levels by index in the previous l2 push. A bbo in between must not shift them.
#[test]
fn bbo_then_diff_keeps_best_bid() {
    let bbo = r#"{"channel":"bbo","data":{"coin":"X","time":11,"bbo":[{"px":"99","sz":"2","n":1},{"px":"101","sz":"1","n":1}]}}"#;
    let diff = r#"{"channel":"l2","data":{"u":{"c":"X","t":12,"l":[[],[]],"r":[[0],[]]}}}"#;

    let mut l2_only = BookTracker::default();
    feed(&mut l2_only, SNAPSHOT);
    let truth = feed(&mut l2_only, diff).unwrap();
    assert_eq!(side(&truth.bids), ["99x2", "98x3"]);

    let mut tracker = BookTracker::default();
    feed(&mut tracker, SNAPSHOT);
    let after_bbo = feed(&mut tracker, bbo).unwrap();
    assert_eq!(side(&after_bbo.bids), ["99x2", "98x3"]);
    let book = feed(&mut tracker, diff).unwrap();
    assert_eq!(side(&book.bids), side(&truth.bids));
    assert_eq!(book.best_bid().map(|l| l.px), Some(Decimal::from(99)));
}

#[test]
fn bbo_then_diff_keeps_depth() {
    let bbo = r#"{"channel":"bbo","data":{"coin":"X","time":11,"bbo":[{"px":"100.5","sz":"4","n":1},{"px":"101","sz":"1","n":1}]}}"#;
    // server book went from [100, 99, 98] to [100.5, 100, 98]: remove #1 (99), add 100.5
    let diff = r#"{"channel":"l2","data":{"u":{"c":"X","t":12,"l":[[{"p":"100.5","s":"4"}],[]],"r":[[1],[]]}}}"#;

    let mut l2_only = BookTracker::default();
    feed(&mut l2_only, SNAPSHOT);
    let truth = feed(&mut l2_only, diff).unwrap();
    assert_eq!(side(&truth.bids), ["100.5x4", "100x1", "98x3"]);

    let mut tracker = BookTracker::default();
    feed(&mut tracker, SNAPSHOT);
    feed(&mut tracker, bbo);
    let book = feed(&mut tracker, diff).unwrap();
    assert_eq!(side(&book.bids), side(&truth.bids));
}

// A simulated exchange book pushes protocol-exact l2 diffs (and bbo on every top change); after
// every l2 push the tracker's book must equal the exchange's.
mod book_model {
    use super::*;
    use serde_json::{json, Value};
    use std::collections::BTreeMap;

    const DEPTH: usize = 20;

    #[derive(Default)]
    struct Exchange {
        bids: BTreeMap<i64, i64>, // price in ticks -> size
        asks: BTreeMap<i64, i64>,
    }

    impl Exchange {
        fn top(&self, bids: bool) -> Vec<(i64, i64)> {
            if bids {
                self.bids
                    .iter()
                    .rev()
                    .take(DEPTH)
                    .map(|(p, s)| (*p, *s))
                    .collect()
            } else {
                self.asks
                    .iter()
                    .take(DEPTH)
                    .map(|(p, s)| (*p, *s))
                    .collect()
            }
        }

        fn best(&self, bids: bool) -> Option<(i64, i64)> {
            self.top(bids).first().copied()
        }

        fn add(&mut self, bids: bool, px: i64, sz: i64) {
            let ok = if bids {
                self.asks.keys().next().is_none_or(|a| px < *a)
            } else {
                self.bids.keys().next_back().is_none_or(|b| px > *b)
            };
            if ok && px > 0 {
                (if bids { &mut self.bids } else { &mut self.asks }).insert(px, sz);
            }
        }

        // one block: adds, cancels, partial and full fills at the top
        fn block(&mut self, rng: &mut Rng) {
            for _ in 0..1 + rng.below(3) {
                let bids = rng.chance(50);
                let mid = match (self.best(true), self.best(false)) {
                    (Some(b), Some(a)) => (b.0 + a.0) / 2,
                    (Some(b), None) => b.0 + 1,
                    (None, Some(a)) => a.0 - 1,
                    (None, None) => 10_000,
                };
                let side_len = if bids {
                    self.bids.len()
                } else {
                    self.asks.len()
                };
                match rng.below(10) {
                    _ if side_len < 4 => {
                        let off = 1 + rng.below(40) as i64;
                        self.add(
                            bids,
                            if bids { mid - off } else { mid + off },
                            1 + rng.below(50) as i64,
                        );
                    }
                    0..=3 => {
                        let off = rng.below(30) as i64;
                        let px = if bids { mid - off } else { mid + off };
                        self.add(bids, px, 1 + rng.below(50) as i64);
                    }
                    4 | 5 => {
                        let levels = self.top(bids);
                        let (px, _) = levels[rng.below(levels.len())];
                        (if bids { &mut self.bids } else { &mut self.asks }).remove(&px);
                    }
                    6 | 7 => {
                        let (px, _) = self.best(bids).unwrap();
                        (if bids { &mut self.bids } else { &mut self.asks }).remove(&px);
                    }
                    _ => {
                        let (px, sz) = self.best(bids).unwrap();
                        if sz > 1 {
                            (if bids { &mut self.bids } else { &mut self.asks }).insert(px, sz - 1);
                        }
                    }
                }
            }
        }
    }

    fn dec(ticks: i64) -> String {
        Decimal::new(ticks, 1).to_string()
    }

    fn snapshot(ex: &Exchange, t: u64) -> String {
        let side = |v: Vec<(i64, i64)>| {
            v.into_iter()
                .map(|(p, s)| json!({ "px": dec(p), "sz": s.to_string(), "n": 1 }))
                .collect::<Vec<_>>()
        };
        json!({ "channel": "l2", "data": { "s": { "coin": "X", "time": t, "levels": [side(ex.top(true)), side(ex.top(false))] } } }).to_string()
    }

    // indexes (in the previous push) of levels that are gone, then every new or resized level
    fn diff(prev: &[(i64, i64)], new: &[(i64, i64)]) -> (Vec<usize>, Vec<Value>) {
        let removed = prev
            .iter()
            .enumerate()
            .filter(|(_, (p, _))| !new.iter().any(|(q, _)| q == p))
            .map(|(i, _)| i)
            .collect();
        let changed = new
            .iter()
            .filter(|(p, s)| !prev.iter().any(|(q, t)| q == p && t == s))
            .map(|(p, s)| json!({ "p": dec(*p), "s": s.to_string() }))
            .collect();
        (removed, changed)
    }

    fn bbo(ex: &Exchange, t: u64) -> String {
        let level = |l: Option<(i64, i64)>| {
            l.map(|(p, s)| json!({ "px": dec(p), "sz": s.to_string(), "n": 1 }))
                .unwrap_or(Value::Null)
        };
        json!({ "channel": "bbo", "data": { "coin": "X", "time": t, "bbo": [level(ex.best(true)), level(ex.best(false))] } }).to_string()
    }

    fn as_ticks(levels: &[crate::book::Level]) -> Vec<(i64, i64)> {
        levels
            .iter()
            .map(|l| {
                (
                    (l.px * Decimal::TEN).to_i64().unwrap(),
                    l.sz.to_i64().unwrap(),
                )
            })
            .collect()
    }

    pub struct Outcome {
        pub pushes: u64,
        pub mismatches: u64,
        pub first: Option<String>,
    }

    pub fn run(with_bbo: bool, sequences: u64, blocks: u64) -> Outcome {
        let mut rng = Rng::new(0xB00C);
        let mut out = Outcome {
            pushes: 0,
            mismatches: 0,
            first: None,
        };
        for seq in 0..sequences {
            let mut ex = Exchange::default();
            for _ in 0..60 {
                ex.block(&mut rng);
            }
            let mut tracker = BookTracker::default();
            let mut t = 1_000u64;
            feed(&mut tracker, &snapshot(&ex, t));
            let (mut pushed_bids, mut pushed_asks) = (ex.top(true), ex.top(false));
            let mut last_top = (ex.best(true), ex.best(false));
            let mut next_push = 1 + rng.below(6) as u64;
            for block in 0..blocks {
                t += 1;
                ex.block(&mut rng);
                let top = (ex.best(true), ex.best(false));
                if with_bbo && top != last_top {
                    let book = feed(&mut tracker, &bbo(&ex, t)).unwrap();
                    assert_eq!(
                        (
                            as_ticks(&book.bids).first().copied(),
                            as_ticks(&book.asks).first().copied()
                        ),
                        top,
                        "bbo shows the top"
                    );
                }
                last_top = top;
                next_push -= 1;
                if next_push == 0 {
                    next_push = 1 + rng.below(6) as u64; // l2 every ~0.5 s, bbo every block
                    let (new_bids, new_asks) = (ex.top(true), ex.top(false));
                    let (rb, lb) = diff(&pushed_bids, &new_bids);
                    let (ra, la) = diff(&pushed_asks, &new_asks);
                    let frame = json!({ "channel": "l2", "data": { "u": { "c": "X", "t": t, "l": [lb, la], "r": [rb, ra] } } }).to_string();
                    let book = feed(&mut tracker, &frame).unwrap();
                    out.pushes += 1;
                    let (got_b, got_a) = (as_ticks(&book.bids), as_ticks(&book.asks));
                    if got_b != new_bids || got_a != new_asks {
                        out.mismatches += 1;
                        if out.first.is_none() {
                            out.first = Some(format!(
                                "seq {seq} block {block}: truth {:?} / {:?}, got {:?} / {:?}",
                                new_bids.first(),
                                new_asks.first(),
                                got_b.first(),
                                got_a.first()
                            ));
                        }
                        tracker.forget("X");
                        feed(&mut tracker, &snapshot(&ex, t));
                    }
                    pushed_bids = new_bids;
                    pushed_asks = new_asks;
                }
            }
        }
        out
    }
}

#[test]
fn book_model_l2_only() {
    let o = book_model::run(false, 400, 300);
    assert!(o.pushes > 20_000);
    assert_eq!(o.mismatches, 0, "{:?}", o.first);
}

#[test]
fn book_model_l2_with_bbo() {
    let o = book_model::run(true, 400, 300);
    assert_eq!(
        o.mismatches, 0,
        "{} of {} pushes wrong, first: {:?}",
        o.mismatches, o.pushes, o.first
    );
}

// Windows time sync can step the clock back in the middle of a push-back.
#[test]
fn clock_step_back_keeps_exits_flowing() {
    let mut limiter = ActionLimiter::new();
    let t0 = 1_795_000_000_000u64;
    for _ in 0..7 {
        limiter.on_rate_limited(t0); // 60 s push-back, exits every 10 s
    }
    assert_eq!(
        limiter.check(ActionClass::Essential, t0 + 1_000),
        Verdict::Send
    );
    let stepped = t0 + 1_000 - 120_000;
    let sent = (0..12u64)
        .filter(|i| limiter.check(ActionClass::Essential, stepped + 10_000 * i) == Verdict::Send)
        .count();
    assert!(sent >= 10, "exits spaced, never blocked: {sent} sent");
}

#[test]
fn unset_mode_counts_hip3_margin() {
    use crate::account::{aggregate, AccountMode};
    use serde_json::json;
    let perps = |v: &str, w: &str| json!({ "marginSummary": { "accountValue": v, "totalNtlPos": "0.0" }, "withdrawable": w, "assetPositions": [] });
    let spot = json!({ "balances": [{ "coin": "USDC", "token": 0, "total": "50.0", "hold": "0.0", "entryNtl": "0.0" }] });
    let states = vec![
        (String::new(), perps("0.0", "0.0")),
        ("xyz".to_string(), perps("5000.0", "4200.0")),
    ];
    let balance = aggregate(AccountMode::Default, &states, Some(&spot));
    assert_eq!(balance.effective, AccountMode::Manual);
    assert_eq!(
        (balance.collateral_usd, balance.available_usd),
        (Some(5000.0), Some(4200.0))
    );
}

#[test]
fn lot_survives_absurd_sz_decimals() {
    for szd in [28u32, 29, 255] {
        assert!(
            std::panic::catch_unwind(|| px::lot(szd)).is_ok(),
            "lot({szd})"
        );
    }
}

#[test]
fn nan_and_inf_are_not_prices() {
    let mids = r#"{"channel":"allMids","data":{"mids":{"BTC":"NaN","ETH":"inf","SOL":"150.5"}}}"#;
    match parse_frame(mids) {
        Some(crate::ws::Frame::Event(WsEvent::Mids { mids, .. })) => {
            let coins: Vec<&str> = mids.keys().map(|c| c.as_str()).collect();
            assert_eq!(coins, ["SOL"]);
        }
        other => panic!("unexpected {other:?}"),
    }
}

// px rounding and wire format against a reference written from the documented rules

fn strip(v: Decimal) -> (i128, u32) {
    let (mut m, mut s) = (v.mantissa(), v.scale());
    while s > 0 && m % 10 == 0 {
        m /= 10;
        s -= 1;
    }
    (m, s)
}

fn digit_count(m: i128) -> u32 {
    let mut m = m.unsigned_abs();
    let mut n = 1;
    while m >= 10 {
        m /= 10;
        n += 1;
    }
    n
}

fn max_dp(szd: u32) -> u32 {
    6u32.saturating_sub(szd)
}

// integers always; otherwise <= 5 significant figures and <= 6 - szDecimals decimals
fn ref_valid(v: Decimal, szd: u32) -> bool {
    if v <= Decimal::ZERO {
        return false;
    }
    let (m, s) = strip(v);
    s == 0 || (s <= max_dp(szd) && digit_count(m) <= 5)
}

fn pow10(j: u32) -> Decimal {
    Decimal::from_i128_with_scale(10i128.pow(j), 0)
}

fn floor_to(v: Decimal, j: u32) -> Decimal {
    (v * pow10(j)).floor() / pow10(j)
}

fn ceil_to(v: Decimal, j: u32) -> Decimal {
    (v * pow10(j)).ceil() / pow10(j)
}

fn ref_down(p: Decimal, szd: u32) -> Decimal {
    (0..=max_dp(szd))
        .map(|j| floor_to(p, j))
        .filter(|c| ref_valid(*c, szd))
        .max()
        .unwrap_or(Decimal::ZERO)
}

fn ref_up(p: Decimal, szd: u32) -> Decimal {
    (0..=max_dp(szd))
        .map(|j| ceil_to(p, j))
        .filter(|c| ref_valid(*c, szd))
        .min()
        .expect("an integer is valid")
}

fn ref_nearest(p: Decimal, szd: u32) -> Decimal {
    let (lo, hi) = (ref_down(p, szd), ref_up(p, szd));
    if hi - p <= p - lo {
        hi
    } else {
        lo
    }
}

fn ref_next_above(r: Decimal, szd: u32) -> Decimal {
    (0..=max_dp(szd))
        .map(|j| floor_to(r, j) + Decimal::new(1, j))
        .filter(|c| ref_valid(*c, szd))
        .min()
        .unwrap()
}

fn ref_prev_below(r: Decimal, szd: u32) -> Option<Decimal> {
    (0..=max_dp(szd))
        .map(|j| ceil_to(r, j) - Decimal::new(1, j))
        .filter(|c| ref_valid(*c, szd))
        .max()
}

// what the Python SDK's float_to_wire produces
fn ref_wire(v: Decimal) -> String {
    let (m, s) = strip(v);
    if m == 0 {
        return "0".into();
    }
    let digits = m.unsigned_abs().to_string();
    let body = if s == 0 {
        digits
    } else {
        let s = s as usize;
        let padded = if digits.len() <= s {
            format!("{}{}", "0".repeat(s + 1 - digits.len()), digits)
        } else {
            digits
        };
        let (int, frac) = padded.split_at(padded.len() - s);
        format!("{int}.{frac}")
    };
    if m < 0 {
        format!("-{body}")
    } else {
        body
    }
}

fn check_wire(v: Decimal) {
    let w = px::wire(v);
    assert_eq!(w, ref_wire(v), "wire({v:?})");
    assert!(!w.contains(['e', 'E', '+']), "exponent or sign in {w}");
    assert!(
        w != "-0" && !w.starts_with("-0.") || v < Decimal::ZERO,
        "negative zero: {w}"
    );
    if w.contains('.') {
        assert!(
            !w.ends_with('0') && !w.ends_with('.'),
            "trailing zero in {w}"
        );
    }
    assert_eq!(Decimal::from_str(&w).unwrap(), v, "round trip {w}");
}

const BOUNDARIES: [&str; 26] = [
    "0.000012345",
    "99999.5",
    "123456",
    "0.000000001",
    "99999.4",
    "99999.9",
    "100000",
    "9.99995",
    "9.999949",
    "0.00099995",
    "0.0099999",
    "0.1",
    "1",
    "10",
    "100",
    "1000",
    "10000",
    "141.645",
    "141.6449",
    "61709.4",
    "0.000001",
    "0.0000005",
    "0.00000049",
    "0.12345",
    "0.123455",
    "1234.55",
];

fn random_px(rng: &mut Rng) -> Decimal {
    match rng.below(10) {
        0 => Decimal::from_str(BOUNDARIES[rng.below(BOUNDARIES.len())]).unwrap(),
        1 => {
            // a power of ten nudged by one unit of some precision
            let k = rng.below(14) as i64 - 8;
            let base = if k >= 0 {
                pow10(k as u32)
            } else {
                Decimal::new(1, (-k) as u32)
            };
            let nudge = Decimal::new(1 + rng.below(9) as i64, 1 + rng.below(12) as u32);
            let v = if rng.chance(50) {
                base + nudge
            } else {
                base - nudge
            };
            if v > Decimal::ZERO {
                v
            } else {
                base
            }
        }
        _ => {
            let digits = 1 + rng.below(12) as u32;
            let lo = 10i128.pow(digits - 1);
            let m = lo + (rng.next() as i128).rem_euclid(9 * lo);
            let e = rng.below(27) as i32 - 16;
            if e < 0 {
                Decimal::from_i128_with_scale(m, (-e) as u32)
            } else {
                Decimal::from_i128_with_scale(m * 10i128.pow(e as u32), 0)
            }
        }
    }
}

// KERF_PX_FUZZ_CASES=3000000 for a long run
#[test]
fn px_rounding_matches_reference() {
    let cases: u64 = std::env::var("KERF_PX_FUZZ_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(150_000);
    let mut rng = Rng::new(0x005E_ED0F_70C5);
    for case in 0..cases {
        let p = random_px(&mut rng);
        let szd = rng.below(8) as u32;
        let ctx = || format!("case {case}: px={p} szd={szd}");

        assert_eq!(
            px::is_valid_px(p, szd),
            ref_valid(p, szd),
            "is_valid_px {}",
            ctx()
        );
        check_wire(p);
        for (mode, want) in [
            (Round::Down, ref_down(p, szd)),
            (Round::Up, ref_up(p, szd)),
            (Round::Nearest, ref_nearest(p, szd)),
        ] {
            let got = px::round_px(p, szd, mode);
            assert_eq!(got, want, "round_px {mode:?} {}", ctx());
            match mode {
                Round::Down => assert!(got <= p),
                Round::Up => assert!(got >= p),
                Round::Nearest => {}
            }
            check_wire(got);
            if !got.is_zero() {
                assert!(px::is_valid_px(got, szd), "invalid result {got} {}", ctx());
                for again in [Round::Down, Round::Up, Round::Nearest] {
                    assert_eq!(
                        px::round_px(got, szd, again),
                        got,
                        "idempotent {again:?} {}",
                        ctx()
                    );
                }
                if case % 3 == 0 {
                    assert_eq!(
                        px::step_px(got, 1, szd),
                        ref_next_above(got, szd),
                        "step +1 from {got} {}",
                        ctx()
                    );
                    assert_eq!(
                        px::step_px(got, -1, szd),
                        ref_prev_below(got, szd).unwrap_or(got),
                        "step -1 from {got} {}",
                        ctx()
                    );
                }
            }
        }
        let sz = random_px(&mut rng);
        let sz_dec = rng.below(7) as u32;
        let rounded = px::round_sz(sz, sz_dec);
        assert!(
            rounded <= sz && sz - rounded < px::lot(sz_dec) && strip(rounded).1 <= sz_dec,
            "round_sz({sz}, {sz_dec}) = {rounded}"
        );
        check_wire(rounded);
    }
    for text in ["-0", "-0.000", "-0.0000000000000000000000000000"] {
        check_wire(Decimal::from_str(text).unwrap());
    }
    let mut neg = Decimal::new(0, 5);
    neg.set_sign_negative(true);
    check_wire(neg);
    check_wire(Decimal::from_f64(-0.0).unwrap());
}
