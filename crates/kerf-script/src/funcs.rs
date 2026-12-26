// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The functions of KERF Script. Windowed functions give "no value" (NaN) until their window is
//! full and while it holds a bar without a value.

use std::collections::VecDeque;
use std::rc::Rc;

use crate::eval::{truth, Ctx, Fail, Value};
use crate::{time, Bars};

/// Every function name, for the editor's completion list.
pub const FUNCTIONS: [&str; 45] = [
    "sma",
    "ema",
    "wma",
    "rma",
    "stdev",
    "highest",
    "lowest",
    "sum",
    "change",
    "roc",
    "rising",
    "falling",
    "crossover",
    "crossunder",
    "tr",
    "atr",
    "rsi",
    "stoch",
    "abs",
    "sqrt",
    "log",
    "exp",
    "pow",
    "round",
    "floor",
    "ceil",
    "sign",
    "max",
    "min",
    "nz",
    "na",
    "fixnan",
    "cum",
    "valuewhen",
    "barssince",
    "highest_since",
    "lowest_since",
    "supertrend",
    "supertrend_dir",
    "adx",
    "plus_di",
    "minus_di",
    "zscore",
    "vwap",
    "avg",
];

fn arity(name: &str, args: &[Value], lo: usize, hi: usize) -> Result<(), Fail> {
    if args.len() < lo || args.len() > hi {
        let want = if lo == hi {
            format!("{lo}")
        } else {
            format!("{lo} to {hi}")
        };
        return Err(format!(
            "{name} takes {want} argument{}, not {}",
            if hi == 1 { "" } else { "s" },
            args.len()
        ));
    }
    Ok(())
}

fn series(v: Vec<f64>) -> Value {
    Value::Series(Rc::new(v))
}

pub fn call(ctx: &mut Ctx, name: &str, args: &[Value]) -> Result<Value, Fail> {
    let n = ctx.n;
    match name {
        "sma" | "ema" | "wma" | "rma" | "stdev" | "sum" | "zscore" => {
            arity(name, args, 2, 2)?;
            let src = ctx.series(&args[0])?;
            let len = ctx.length(&args[1], "the length", false)?;
            ctx.charge_bars(4)?;
            Ok(series(match name {
                "sma" => sma(&src, len),
                "ema" => smoothed(&src, len, 2.0 / (len as f64 + 1.0)),
                "rma" => smoothed(&src, len, 1.0 / len as f64),
                "wma" => wma(&src, len),
                "stdev" => stdev(&src, len),
                "sum" => window_sum(&src, len),
                _ => {
                    let (mean, sd) = (sma(&src, len), stdev(&src, len));
                    (0..n)
                        .map(|i| {
                            if sd[i] > 0.0 {
                                (src[i] - mean[i]) / sd[i]
                            } else {
                                f64::NAN
                            }
                        })
                        .collect()
                }
            }))
        }
        "highest" | "lowest" => {
            arity(name, args, 1, 2)?;
            let (src, len) = if args.len() == 1 {
                let s = if name == "highest" {
                    ctx.bars.high.clone()
                } else {
                    ctx.bars.low.clone()
                };
                (Rc::new(s), ctx.length(&args[0], "the length", false)?)
            } else {
                (
                    ctx.series(&args[0])?,
                    ctx.length(&args[1], "the length", false)?,
                )
            };
            ctx.charge_bars(4)?;
            Ok(series(extreme(&src, len, name == "highest")))
        }
        "change" | "roc" => {
            arity(name, args, 1, 2)?;
            let src = ctx.series(&args[0])?;
            let len = match args.get(1) {
                Some(v) => ctx.length(v, "the length", false)?,
                None => 1,
            };
            ctx.charge_bars(2)?;
            let back = shift(&src, len);
            Ok(series(
                (0..n)
                    .map(|i| {
                        let d = src[i] - back[i];
                        if name == "change" {
                            d
                        } else if back[i] == 0.0 {
                            f64::NAN
                        } else {
                            100.0 * d / back[i]
                        }
                    })
                    .collect(),
            ))
        }
        "rising" | "falling" => {
            arity(name, args, 2, 2)?;
            let src = ctx.series(&args[0])?;
            let len = ctx.length(&args[1], "the length", false)?;
            ctx.charge_bars(2)?;
            let mut run = 0usize;
            Ok(series(
                (0..n)
                    .map(|i| {
                        if i == 0 || src[i].is_nan() || src[i - 1].is_nan() {
                            run = 0;
                            return f64::NAN;
                        }
                        let step = if name == "rising" {
                            src[i] > src[i - 1]
                        } else {
                            src[i] < src[i - 1]
                        };
                        run = if step { run + 1 } else { 0 };
                        if run >= len {
                            1.0
                        } else {
                            0.0
                        }
                    })
                    .collect(),
            ))
        }
        "crossover" | "crossunder" => {
            arity(name, args, 2, 2)?;
            let a = ctx.series(&args[0])?;
            let b = ctx.series(&args[1])?;
            ctx.charge_bars(2)?;
            let over = name == "crossover";
            Ok(series(
                (0..n)
                    .map(|i| {
                        if i == 0 {
                            return f64::NAN;
                        }
                        let (x0, y0, x1, y1) = (a[i - 1], b[i - 1], a[i], b[i]);
                        if x0.is_nan() || y0.is_nan() || x1.is_nan() || y1.is_nan() {
                            return f64::NAN;
                        }
                        let crossed = if over {
                            x1 > y1 && x0 <= y0
                        } else {
                            x1 < y1 && x0 >= y0
                        };
                        if crossed {
                            1.0
                        } else {
                            0.0
                        }
                    })
                    .collect(),
            ))
        }
        "tr" => {
            arity(name, args, 0, 0)?;
            ctx.charge_bars(2)?;
            Ok(series(true_range(ctx.bars)))
        }
        "atr" => {
            arity(name, args, 1, 1)?;
            let len = ctx.length(&args[0], "the length", false)?;
            ctx.charge_bars(5)?;
            Ok(series(atr(ctx.bars, len)))
        }
        "rsi" => {
            arity(name, args, 2, 2)?;
            let src = ctx.series(&args[0])?;
            let len = ctx.length(&args[1], "the length", false)?;
            ctx.charge_bars(8)?;
            Ok(series(rsi(&src, len)))
        }
        "stoch" => {
            arity(name, args, 4, 4)?;
            let src = ctx.series(&args[0])?;
            let high = ctx.series(&args[1])?;
            let low = ctx.series(&args[2])?;
            let len = ctx.length(&args[3], "the length", false)?;
            ctx.charge_bars(8)?;
            let (hi, lo) = (extreme(&high, len, true), extreme(&low, len, false));
            Ok(series(
                (0..n)
                    .map(|i| {
                        let range = hi[i] - lo[i];
                        if range > 0.0 {
                            100.0 * (src[i] - lo[i]) / range
                        } else {
                            f64::NAN
                        }
                    })
                    .collect(),
            ))
        }
        "abs" | "sqrt" | "log" | "exp" | "floor" | "ceil" | "sign" => {
            arity(name, args, 1, 1)?;
            let f: fn(f64) -> f64 = match name {
                "abs" => f64::abs,
                "sqrt" => |x| if x < 0.0 { f64::NAN } else { x.sqrt() },
                "log" => |x| if x <= 0.0 { f64::NAN } else { x.ln() },
                "exp" => |x| {
                    let y = x.exp();
                    if y.is_finite() {
                        y
                    } else {
                        f64::NAN
                    }
                },
                "floor" => f64::floor,
                "ceil" => f64::ceil,
                _ => |x| {
                    if x.is_nan() {
                        f64::NAN
                    } else if x > 0.0 {
                        1.0
                    } else if x < 0.0 {
                        -1.0
                    } else {
                        0.0
                    }
                },
            };
            ctx.map1(&args[0], f)
        }
        "round" => {
            arity(name, args, 1, 2)?;
            let digits = match args.get(1) {
                Some(v) => {
                    let d = ctx.number(v, "the digits")?;
                    if !(d.fract() == 0.0 && (0.0..=12.0).contains(&d)) {
                        return Err("round takes 0 to 12 digits".into());
                    }
                    d as i32
                }
                None => 0,
            };
            let scale = 10f64.powi(digits);
            ctx.map1(&args[0], move |x| (x * scale).round() / scale)
        }
        "pow" => {
            arity(name, args, 2, 2)?;
            ctx.map2(&args[0], &args[1], |x, y| {
                let v = x.powf(y);
                if v.is_finite() {
                    v
                } else {
                    f64::NAN
                }
            })
        }
        "max" | "min" | "avg" => {
            if args.len() < 2 || args.len() > 16 {
                return Err(format!(
                    "{name} takes 2 to 16 arguments, not {}",
                    args.len()
                ));
            }
            let mut acc = args[0].clone();
            let count = args.len() as f64;
            for v in &args[1..] {
                acc = match name {
                    "max" => ctx.map2(&acc, v, |x, y| {
                        if x.is_nan() || y.is_nan() {
                            f64::NAN
                        } else {
                            x.max(y)
                        }
                    })?,
                    "min" => ctx.map2(&acc, v, |x, y| {
                        if x.is_nan() || y.is_nan() {
                            f64::NAN
                        } else {
                            x.min(y)
                        }
                    })?,
                    _ => ctx.map2(&acc, v, |x, y| x + y)?,
                };
            }
            if name == "avg" {
                acc = ctx.map1(&acc, move |x| x / count)?;
            }
            Ok(acc)
        }
        "nz" => {
            arity(name, args, 1, 2)?;
            let replacement = args.get(1).cloned().unwrap_or(Value::Num(0.0));
            ctx.map2(
                &args[0],
                &replacement,
                |x, r| if x.is_nan() { r } else { x },
            )
        }
        "na" => {
            arity(name, args, 1, 1)?;
            ctx.map1(&args[0], |x| if x.is_nan() { 1.0 } else { 0.0 })
        }
        "fixnan" | "cum" => {
            arity(name, args, 1, 1)?;
            let src = ctx.series(&args[0])?;
            ctx.charge_bars(1)?;
            let mut last = f64::NAN;
            let mut sum = f64::NAN;
            Ok(series(
                src.iter()
                    .map(|&x| {
                        if name == "fixnan" {
                            if !x.is_nan() {
                                last = x;
                            }
                            last
                        } else {
                            if !x.is_nan() {
                                sum = if sum.is_nan() { x } else { sum + x };
                            }
                            sum
                        }
                    })
                    .collect(),
            ))
        }
        "valuewhen" => {
            arity(name, args, 2, 3)?;
            let cond = ctx.series(&args[0])?;
            let src = ctx.series(&args[1])?;
            let occurrence = match args.get(2) {
                Some(v) => ctx.length(v, "the occurrence", true)?.min(100),
                None => 0,
            };
            ctx.charge_bars(2)?;
            let mut seen: VecDeque<f64> = VecDeque::new();
            Ok(series(
                (0..n)
                    .map(|i| {
                        if truth(cond[i]) == Some(true) {
                            seen.push_back(src[i]);
                            if seen.len() > occurrence + 1 {
                                seen.pop_front();
                            }
                        }
                        if seen.len() > occurrence {
                            seen[seen.len() - 1 - occurrence]
                        } else {
                            f64::NAN
                        }
                    })
                    .collect(),
            ))
        }
        "barssince" => {
            arity(name, args, 1, 1)?;
            let cond = ctx.series(&args[0])?;
            ctx.charge_bars(1)?;
            let mut since: Option<usize> = None;
            Ok(series(
                cond.iter()
                    .map(|&c| {
                        since = if truth(c) == Some(true) {
                            Some(0)
                        } else {
                            since.map(|s| s + 1)
                        };
                        since.map_or(f64::NAN, |s| s as f64)
                    })
                    .collect(),
            ))
        }
        "highest_since" | "lowest_since" => {
            arity(name, args, 2, 2)?;
            let src = ctx.series(&args[0])?;
            let cond = ctx.series(&args[1])?;
            ctx.charge_bars(2)?;
            let high = name == "highest_since";
            let mut best = f64::NAN;
            let mut started = false;
            Ok(series(
                (0..n)
                    .map(|i| {
                        if truth(cond[i]) == Some(true) {
                            started = true;
                            best = src[i];
                        } else if started && !src[i].is_nan() {
                            best = if best.is_nan() {
                                src[i]
                            } else if high {
                                best.max(src[i])
                            } else {
                                best.min(src[i])
                            };
                        }
                        if started {
                            best
                        } else {
                            f64::NAN
                        }
                    })
                    .collect(),
            ))
        }
        "supertrend" | "supertrend_dir" => {
            arity(name, args, 2, 2)?;
            let factor = ctx.number(&args[0], "the factor")?;
            if !(factor > 0.0 && factor <= 100.0) {
                return Err("the factor is above 0 and at most 100".into());
            }
            let len = ctx.length(&args[1], "the length", false)?;
            ctx.charge_bars(12)?;
            let (line, dir) = supertrend(ctx.bars, factor, len);
            Ok(series(if name == "supertrend" { line } else { dir }))
        }
        "adx" | "plus_di" | "minus_di" => {
            arity(name, args, 1, 1)?;
            let len = ctx.length(&args[0], "the length", false)?;
            ctx.charge_bars(16)?;
            let (plus, minus, adx) = dmi(ctx.bars, len);
            Ok(series(match name {
                "adx" => adx,
                "plus_di" => plus,
                _ => minus,
            }))
        }
        "vwap" => {
            arity(name, args, 0, 1)?;
            let src: Vec<f64> = match args.first() {
                Some(v) => ctx.series(v)?.as_ref().clone(),
                None => {
                    let b = ctx.bars;
                    (0..n)
                        .map(|i| (b.high[i] + b.low[i] + b.close[i]) / 3.0)
                        .collect()
                }
            };
            ctx.charge_bars(3)?;
            Ok(series(session_vwap(ctx.bars, &src)))
        }
        _ => Err(format!("{name} is not a function of KERF Script")),
    }
}

/// `s` moved `k` bars later (the first k bars have no value).
pub fn shift(s: &[f64], k: usize) -> Vec<f64> {
    let n = s.len();
    (0..n)
        .map(|i| if i >= k { s[i - k] } else { f64::NAN })
        .collect()
}

/// Rolling sum and sum of squares over a full window without missing values: `f(sum, sum_sq)`.
fn rolling(src: &[f64], len: usize, f: impl Fn(f64, f64) -> f64) -> Vec<f64> {
    let n = src.len();
    let mut out = vec![f64::NAN; n];
    let (mut sum, mut sq, mut missing) = (0.0f64, 0.0f64, 0usize);
    for i in 0..n {
        let x = src[i];
        if x.is_nan() {
            missing += 1;
        } else {
            sum += x;
            sq += x * x;
        }
        if i >= len {
            let old = src[i - len];
            if old.is_nan() {
                missing -= 1;
            } else {
                sum -= old;
                sq -= old * old;
            }
        }
        if i + 1 >= len && missing == 0 {
            out[i] = f(sum, sq);
        }
    }
    out
}

pub fn sma(src: &[f64], len: usize) -> Vec<f64> {
    rolling(src, len, |sum, _| sum / len as f64)
}

pub fn window_sum(src: &[f64], len: usize) -> Vec<f64> {
    rolling(src, len, |sum, _| sum)
}

/// Population standard deviation over the window (0 for a flat window).
pub fn stdev(src: &[f64], len: usize) -> Vec<f64> {
    // values relative to the first one, for precision in the squares
    let base = src.iter().copied().find(|x| !x.is_nan()).unwrap_or(0.0);
    let centred: Vec<f64> = src.iter().map(|x| x - base).collect();
    let l = len as f64;
    rolling(&centred, len, |sum, sq| {
        let mean = sum / l;
        let mean_sq = sq / l;
        let var = mean_sq - mean * mean;
        if var <= mean_sq * 1e-12 {
            0.0
        } else {
            var.sqrt()
        }
    })
}
/// Linearly weighted: the newest bar weighs `len`, the oldest 1.
pub fn wma(src: &[f64], len: usize) -> Vec<f64> {
    let n = src.len();
    let mut out = vec![f64::NAN; n];
    let denom = (len * (len + 1)) as f64 / 2.0;
    let (mut sum, mut num, mut missing) = (0.0f64, 0.0f64, 0usize);
    let v = |x: f64| if x.is_nan() { 0.0 } else { x };
    for i in 0..n {
        let x = src[i];
        if x.is_nan() {
            missing += 1;
        }
        if i >= len {
            // slide: every weight drops by one, the oldest leaves, the new one weighs len
            num = num - sum + len as f64 * v(x);
            let old = src[i - len];
            if old.is_nan() {
                missing -= 1;
            }
            sum = sum - v(old) + v(x);
        } else {
            num += (i + 1) as f64 * v(x);
            sum += v(x);
        }
        if i + 1 >= len && missing == 0 {
            out[i] = num / denom;
        }
    }
    out
}

/// Exponential smoothing with factor `alpha`, seeded by the average of the first `len`
/// consecutive values; a bar without a value gives none and leaves the state.
pub fn smoothed(src: &[f64], len: usize, alpha: f64) -> Vec<f64> {
    let n = src.len();
    let mut out = vec![f64::NAN; n];
    let mut state: Option<f64> = None;
    let (mut run, mut run_sum) = (0usize, 0.0f64);
    for i in 0..n {
        let x = src[i];
        if x.is_nan() {
            run = 0;
            run_sum = 0.0;
            continue;
        }
        match state {
            Some(s) => {
                let next = alpha * x + (1.0 - alpha) * s;
                state = Some(next);
                out[i] = next;
            }
            None => {
                run += 1;
                run_sum += x;
                if run > len {
                    run_sum -= src[i - len];
                }
                if run >= len {
                    let seed = run_sum / len as f64;
                    state = Some(seed);
                    out[i] = seed;
                }
            }
        }
    }
    out
}

/// The highest (or lowest) value of the window.
pub fn extreme(src: &[f64], len: usize, highest: bool) -> Vec<f64> {
    let n = src.len();
    let mut out = vec![f64::NAN; n];
    let mut window: VecDeque<usize> = VecDeque::new();
    let mut missing = 0usize;
    let better = |a: f64, b: f64| if highest { a >= b } else { a <= b };
    for i in 0..n {
        let x = src[i];
        if x.is_nan() {
            missing += 1;
        } else {
            while let Some(&j) = window.back() {
                if better(x, src[j]) {
                    window.pop_back();
                } else {
                    break;
                }
            }
            window.push_back(i);
        }
        if i >= len {
            if src[i - len].is_nan() {
                missing -= 1;
            }
            while window.front().is_some_and(|&j| j + len <= i) {
                window.pop_front();
            }
        }
        if i + 1 >= len && missing == 0 {
            if let Some(&j) = window.front() {
                out[i] = src[j];
            }
        }
    }
    out
}

/// The true range; the first bar's is its high - low.
pub fn true_range(b: &Bars) -> Vec<f64> {
    (0..b.len())
        .map(|i| {
            let hl = b.high[i] - b.low[i];
            if i == 0 || b.close[i - 1].is_nan() {
                hl
            } else {
                let pc = b.close[i - 1];
                hl.max((b.high[i] - pc).abs()).max((b.low[i] - pc).abs())
            }
        })
        .collect()
}

pub fn atr(b: &Bars, len: usize) -> Vec<f64> {
    smoothed(&true_range(b), len, 1.0 / len as f64)
}

pub fn rsi(src: &[f64], len: usize) -> Vec<f64> {
    let n = src.len();
    let change: Vec<f64> = (0..n)
        .map(|i| {
            if i == 0 {
                f64::NAN
            } else {
                src[i] - src[i - 1]
            }
        })
        .collect();
    let up: Vec<f64> = change
        .iter()
        .map(|&c| if c.is_nan() { c } else { c.max(0.0) })
        .collect();
    let down: Vec<f64> = change
        .iter()
        .map(|&c| if c.is_nan() { c } else { (-c).max(0.0) })
        .collect();
    let alpha = 1.0 / len as f64;
    let (up, down) = (smoothed(&up, len, alpha), smoothed(&down, len, alpha));
    (0..n)
        .map(|i| {
            let (u, d) = (up[i], down[i]);
            if u.is_nan() || d.is_nan() {
                f64::NAN
            } else if d == 0.0 {
                100.0
            } else if u == 0.0 {
                0.0
            } else {
                100.0 - 100.0 / (1.0 + u / d)
            }
        })
        .collect()
}

/// Supertrend line and direction (1 up, -1 down).
pub fn supertrend(b: &Bars, factor: f64, len: usize) -> (Vec<f64>, Vec<f64>) {
    let n = b.len();
    let atr = atr(b, len);
    let mut line = vec![f64::NAN; n];
    let mut dir = vec![f64::NAN; n];
    // (lower band, upper band, line) of the bar before
    let mut prev: Option<(f64, f64, f64)> = None;
    for i in 0..n {
        if atr[i].is_nan() {
            prev = None;
            continue;
        }
        let mid = (b.high[i] + b.low[i]) / 2.0;
        let mut lower = mid - factor * atr[i];
        let mut upper = mid + factor * atr[i];
        let pc = if i > 0 { b.close[i - 1] } else { f64::NAN };
        let up = match prev {
            None => false,
            Some((pl, pu, pline)) => {
                if !(lower > pl || pc < pl) {
                    lower = pl;
                }
                if !(upper < pu || pc > pu) {
                    upper = pu;
                }
                if pline == pu {
                    b.close[i] > upper
                } else {
                    b.close[i] >= lower
                }
            }
        };
        let value = if up { lower } else { upper };
        line[i] = value;
        dir[i] = if up { 1.0 } else { -1.0 };
        prev = Some((lower, upper, value));
    }
    (line, dir)
}

/// +DI, -DI and ADX with one length for both smoothings.
pub fn dmi(b: &Bars, len: usize) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
    let n = b.len();
    let mut plus_dm = vec![f64::NAN; n];
    let mut minus_dm = vec![f64::NAN; n];
    for i in 1..n {
        let up = b.high[i] - b.high[i - 1];
        let down = b.low[i - 1] - b.low[i];
        if up.is_nan() || down.is_nan() {
            continue;
        }
        plus_dm[i] = if up > down && up > 0.0 { up } else { 0.0 };
        minus_dm[i] = if down > up && down > 0.0 { down } else { 0.0 };
    }
    let alpha = 1.0 / len as f64;
    // the true range from the second bar, like the movements
    let mut tr = true_range(b);
    if let Some(first) = tr.first_mut() {
        *first = f64::NAN;
    }
    let trur = smoothed(&tr, len, alpha);
    let (sp, sm) = (
        smoothed(&plus_dm, len, alpha),
        smoothed(&minus_dm, len, alpha),
    );
    let mut plus = vec![f64::NAN; n];
    let mut minus = vec![f64::NAN; n];
    let (mut last_p, mut last_m) = (f64::NAN, f64::NAN);
    for i in 0..n {
        let t = trur[i];
        if t > 0.0 && !sp[i].is_nan() && !sm[i].is_nan() {
            last_p = 100.0 * sp[i] / t;
            last_m = 100.0 * sm[i] / t;
        }
        plus[i] = last_p;
        minus[i] = last_m;
    }
    let dx: Vec<f64> = (0..n)
        .map(|i| {
            let s = plus[i] + minus[i];
            if s.is_nan() {
                f64::NAN
            } else {
                (plus[i] - minus[i]).abs() / if s == 0.0 { 1.0 } else { s }
            }
        })
        .collect();
    let adx = smoothed(&dx, len, alpha)
        .into_iter()
        .map(|v| 100.0 * v)
        .collect();
    (plus, minus, adx)
}

/// The volume-weighted average of `src` since the start of each UTC day.
pub fn session_vwap(b: &Bars, src: &[f64]) -> Vec<f64> {
    let mut day = i64::MIN;
    let (mut pv, mut vol) = (0.0, 0.0);
    (0..b.len())
        .map(|i| {
            let d = time::day_number(b.time[i]);
            if d != day {
                day = d;
                pv = 0.0;
                vol = 0.0;
            }
            let (x, v) = (src[i], b.volume[i]);
            if !x.is_nan() && !v.is_nan() {
                pv += x * v;
                vol += v;
            }
            if vol > 0.0 {
                pv / vol
            } else {
                f64::NAN
            }
        })
        .collect()
}
