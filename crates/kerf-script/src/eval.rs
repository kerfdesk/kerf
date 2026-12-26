// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Running the statements of a script over the bars.

use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use crate::parser::{Expr, Statement, Stmt};
use crate::{
    funcs, ops_limit, time, Alert, Bars, InputValue, Output, Pane, Plot, PlotKind, ScriptError,
    Settings, Signals, MAX_ALERTS, MAX_INPUTS, MAX_LENGTH, MAX_PLOTS, MAX_SERIES,
};

/// A value: one number for every bar, a series, or a text (names, colors).
#[derive(Debug, Clone)]
pub enum Value {
    Num(f64),
    Series(Rc<Vec<f64>>),
    Str(String),
}

/// An error before it learns where it happened.
pub type Fail = String;

pub const SERIES_NAMES: [&str; 26] = [
    "open",
    "high",
    "low",
    "close",
    "volume",
    "time",
    "hour",
    "minute",
    "dayofweek",
    "day",
    "month",
    "year",
    "bar_index",
    "hl2",
    "hlc3",
    "ohlc4",
    "delta",
    "buy_vol",
    "sell_vol",
    "cvd",
    "oi",
    "funding",
    "mark",
    "oracle",
    "tr",
    "na",
];

pub const ACTIONS: [&str; 14] = [
    "plot_line",
    "plot_histogram",
    "plot_band",
    "plot_marker",
    "alert",
    "enter_long",
    "exit_long",
    "enter_short",
    "exit_short",
    "stop_loss_pct",
    "take_profit_pct",
    "order_usd",
    "urgency",
    "pane",
];

/// What `urgency` takes: how hard a strategy's Smart Maker entries push for their fill.
pub const URGENCIES: [&str; 4] = ["passive", "normal", "urgent", "now"];

const PALETTE: [&str; 8] = [
    "#4f8cff", "#f5a524", "#17c964", "#f31260", "#9353d3", "#06b7db", "#ff7a45", "#a3a3a3",
];

pub struct Ctx<'a> {
    pub n: usize,
    pub bars: &'a Bars,
    vars: HashMap<String, Value>,
    named_series: usize,
    pub ops: u64,
    pub limit: u64,
    cache: HashMap<&'static str, Rc<Vec<f64>>>,
    inputs: Vec<InputValue>,
    plots: Vec<Plot>,
    alerts: Vec<Alert>,
    signals: Signals,
    settings: Settings,
    pane: Pane,
}

/// `Some(true)` / `Some(false)`, or `None` for "no value".
pub fn truth(v: f64) -> Option<bool> {
    if v.is_nan() {
        None
    } else {
        Some(v != 0.0)
    }
}

fn bool_num(b: bool) -> f64 {
    if b {
        1.0
    } else {
        0.0
    }
}

pub fn run(statements: &[Statement], bars: &Bars, inputs: &BTreeMap<String, f64>) -> Output {
    let n = bars.len();
    let mut ctx = Ctx {
        n,
        bars,
        vars: HashMap::new(),
        named_series: 0,
        ops: 0,
        limit: ops_limit(n),
        cache: HashMap::new(),
        inputs: Vec::new(),
        plots: Vec::new(),
        alerts: Vec::new(),
        signals: Signals::default(),
        settings: Settings::default(),
        pane: Pane::default(),
    };
    for statement in statements {
        if let Err(message) = ctx.statement(statement, inputs) {
            // a failure inside a call names its place; others take the statement's
            let (message, line, col) = split_place(&message, statement.line, statement.col);
            return Output {
                ok: false,
                error: Some(ScriptError { message, line, col }),
                inputs: ctx.inputs,
                ops: ctx.ops,
                ops_limit: ctx.limit,
                bars: n,
                ..Output::default()
            };
        }
    }
    for list in [
        &mut ctx.signals.enter_long,
        &mut ctx.signals.exit_long,
        &mut ctx.signals.enter_short,
        &mut ctx.signals.exit_short,
    ] {
        list.sort_unstable();
        list.dedup();
    }
    Output {
        ok: true,
        error: None,
        inputs: ctx.inputs,
        plots: ctx.plots,
        alerts: ctx.alerts,
        signals: ctx.signals,
        settings: ctx.settings,
        pane: ctx.pane,
        ops: ctx.ops,
        ops_limit: ctx.limit,
        bars: n,
    }
}

/// Failures raised inside a call carry `@line:col@` in front.
fn at(place: (u32, u32), message: impl std::fmt::Display) -> Fail {
    format!("@{}:{}@{message}", place.0, place.1)
}

fn split_place(message: &str, line: u32, col: u32) -> (String, u32, u32) {
    if let Some(rest) = message.strip_prefix('@') {
        if let Some((place, text)) = rest.split_once('@') {
            if let Some((l, c)) = place.split_once(':') {
                if let (Ok(l), Ok(c)) = (l.parse(), c.parse()) {
                    return (text.to_string(), l, c);
                }
            }
        }
    }
    (message.to_string(), line, col)
}

impl Ctx<'_> {
    /// Spends `units` operations, refusing past the limit.
    pub fn charge(&mut self, units: u64) -> Result<(), Fail> {
        self.ops = self.ops.saturating_add(units);
        if self.ops > self.limit {
            return Err(format!(
                "the script needs more than {} operations over {} bars; use fewer or shorter \
                 calculations",
                self.limit, self.n
            ));
        }
        Ok(())
    }

    /// Spends one operation per bar.
    pub fn charge_bars(&mut self, per_bar: u64) -> Result<(), Fail> {
        self.charge(per_bar.saturating_mul(self.n as u64).max(1))
    }

    fn statement(
        &mut self,
        statement: &Statement,
        given: &BTreeMap<String, f64>,
    ) -> Result<(), Fail> {
        self.charge(1)?;
        match &statement.stmt {
            Stmt::Input { name, default } => {
                if self.inputs.len() >= MAX_INPUTS {
                    return Err(format!("a script has at most {MAX_INPUTS} inputs"));
                }
                self.check_new_name(name)?;
                if !default.is_finite() {
                    return Err(format!("the default of {name} is not a number"));
                }
                let value = given.get(name).copied().unwrap_or(*default);
                if !value.is_finite() {
                    return Err(format!("the value given for {name} is not a number"));
                }
                self.inputs.push(InputValue {
                    name: name.clone(),
                    default: *default,
                    value,
                });
                self.vars.insert(name.clone(), Value::Num(value));
                Ok(())
            }
            Stmt::Let { name, value } => {
                self.check_new_name(name)?;
                let v = self.eval(&value.expr)?;
                if matches!(v, Value::Series(_)) {
                    self.named_series += 1;
                    if self.named_series > MAX_SERIES {
                        return Err(format!("a script keeps at most {MAX_SERIES} named series"));
                    }
                }
                self.vars.insert(name.clone(), v);
                Ok(())
            }
            Stmt::Do(node) => match &node.expr {
                Expr::Call(name, args, place) => {
                    if ACTIONS.contains(&name.as_str()) {
                        self.action(name, args).map_err(|e| {
                            if e.starts_with('@') {
                                e
                            } else {
                                at(*place, e)
                            }
                        })
                    } else {
                        Err(at(
                            *place,
                            format!(
                                "the value of {name}(...) is not used: name it with let or plot it"
                            ),
                        ))
                    }
                }
                _ => Err("a statement is let, input or a call such as plot_line(...)".into()),
            },
        }
    }

    fn check_new_name(&self, name: &str) -> Result<(), Fail> {
        if SERIES_NAMES.contains(&name) {
            return Err(format!("{name} is a built-in series; pick another name"));
        }
        if self.vars.contains_key(name) {
            return Err(format!("{name} is already defined; names are given once"));
        }
        Ok(())
    }

    // ---- values ----

    /// `v` as a series of n values (a number is repeated).
    pub fn series(&mut self, v: &Value) -> Result<Rc<Vec<f64>>, Fail> {
        match v {
            Value::Series(s) => Ok(s.clone()),
            Value::Num(x) => {
                self.charge_bars(1)?;
                Ok(Rc::new(vec![*x; self.n]))
            }
            Value::Str(_) => Err("a text is not a number".into()),
        }
    }

    fn num_of(&self, v: &Value, what: &str) -> Result<f64, Fail> {
        match v {
            Value::Num(x) => Ok(*x),
            Value::Series(_) => Err(format!("{what} is one number, not a series")),
            Value::Str(_) => Err(format!("{what} is a number, not a text")),
        }
    }

    /// A whole number of bars, 1 to [`MAX_LENGTH`] (0 allowed with `zero`).
    pub fn length(&self, v: &Value, what: &str, zero: bool) -> Result<usize, Fail> {
        let x = self.num_of(v, what)?;
        let low = if zero { 0.0 } else { 1.0 };
        if !(x.is_finite() && x.fract() == 0.0 && x >= low && x <= MAX_LENGTH as f64) {
            return Err(format!(
                "{what} is a whole number of bars from {low} to {MAX_LENGTH}, not {x}"
            ));
        }
        Ok(x as usize)
    }

    pub fn number(&self, v: &Value, what: &str) -> Result<f64, Fail> {
        let x = self.num_of(v, what)?;
        if !x.is_finite() {
            return Err(format!("{what} must be a number"));
        }
        Ok(x)
    }

    fn text<'v>(&self, v: &'v Value, what: &str) -> Result<&'v str, Fail> {
        match v {
            Value::Str(s) => Ok(s),
            _ => Err(format!("{what} is a text in quotes")),
        }
    }

    /// Applies `f` bar by bar; two numbers give a number.
    pub fn map2(
        &mut self,
        a: &Value,
        b: &Value,
        f: impl Fn(f64, f64) -> f64,
    ) -> Result<Value, Fail> {
        match (a, b) {
            (Value::Num(x), Value::Num(y)) => {
                self.charge(1)?;
                Ok(Value::Num(f(*x, *y)))
            }
            (Value::Str(_), _) | (_, Value::Str(_)) => Err("a text is not a number".into()),
            _ => {
                self.charge_bars(1)?;
                let n = self.n;
                let get = |v: &Value, i: usize| match v {
                    Value::Num(x) => *x,
                    Value::Series(s) => s[i],
                    Value::Str(_) => f64::NAN,
                };
                Ok(Value::Series(Rc::new(
                    (0..n).map(|i| f(get(a, i), get(b, i))).collect(),
                )))
            }
        }
    }

    pub fn map1(&mut self, a: &Value, f: impl Fn(f64) -> f64) -> Result<Value, Fail> {
        match a {
            Value::Num(x) => {
                self.charge(1)?;
                Ok(Value::Num(f(*x)))
            }
            Value::Series(s) => {
                self.charge_bars(1)?;
                Ok(Value::Series(Rc::new(s.iter().map(|&x| f(x)).collect())))
            }
            Value::Str(_) => Err("a text is not a number".into()),
        }
    }

    /// A built-in series by name.
    fn builtin(&mut self, name: &str) -> Result<Option<Value>, Fail> {
        let key: &'static str = match SERIES_NAMES.iter().find(|s| **s == name) {
            Some(k) => k,
            None => return Ok(None),
        };
        if key == "na" {
            return Ok(Some(Value::Num(f64::NAN)));
        }
        if let Some(s) = self.cache.get(key) {
            return Ok(Some(Value::Series(s.clone())));
        }
        self.charge_bars(1)?;
        let b = self.bars;
        let n = self.n;
        let opt = |v: &Vec<f64>| -> Vec<f64> {
            if v.is_empty() {
                vec![f64::NAN; n]
            } else {
                v.clone()
            }
        };
        let times = |f: &dyn Fn(i64) -> f64| -> Vec<f64> { b.time.iter().map(|&t| f(t)).collect() };
        let series: Vec<f64> = match key {
            "open" => b.open.clone(),
            "high" => b.high.clone(),
            "low" => b.low.clone(),
            "close" => b.close.clone(),
            "volume" => b.volume.clone(),
            "time" => times(&|t| t as f64),
            "hour" => times(&|t| f64::from(time::hour(t))),
            "minute" => times(&|t| f64::from(time::minute(t))),
            "dayofweek" => times(&|t| f64::from(time::weekday(t))),
            "day" => times(&|t| f64::from(time::civil(time::day_number(t)).2)),
            "month" => times(&|t| f64::from(time::civil(time::day_number(t)).1)),
            "year" => times(&|t| time::civil(time::day_number(t)).0 as f64),
            "bar_index" => (0..n).map(|i| i as f64).collect(),
            "hl2" => (0..n).map(|i| (b.high[i] + b.low[i]) / 2.0).collect(),
            "hlc3" => (0..n)
                .map(|i| (b.high[i] + b.low[i] + b.close[i]) / 3.0)
                .collect(),
            "ohlc4" => (0..n)
                .map(|i| (b.open[i] + b.high[i] + b.low[i] + b.close[i]) / 4.0)
                .collect(),
            "buy_vol" => opt(&b.buy_vol),
            "sell_vol" => opt(&b.sell_vol),
            "delta" => {
                let (buy, sell) = (opt(&b.buy_vol), opt(&b.sell_vol));
                (0..n).map(|i| buy[i] - sell[i]).collect()
            }
            "cvd" => {
                let (buy, sell) = (opt(&b.buy_vol), opt(&b.sell_vol));
                let mut sum = 0.0;
                (0..n)
                    .map(|i| {
                        let d = buy[i] - sell[i];
                        if d.is_nan() {
                            f64::NAN
                        } else {
                            sum += d;
                            sum
                        }
                    })
                    .collect()
            }
            "oi" => opt(&b.oi),
            "funding" => opt(&b.funding),
            "mark" => opt(&b.mark),
            "oracle" => opt(&b.oracle),
            "tr" => funcs::true_range(b),
            _ => unreachable!("every name of SERIES_NAMES is handled"),
        };
        let series = Rc::new(series);
        self.cache.insert(key, series.clone());
        Ok(Some(Value::Series(series)))
    }

    pub fn eval(&mut self, expr: &Expr) -> Result<Value, Fail> {
        match expr {
            Expr::Num(v) => Ok(Value::Num(*v)),
            Expr::Str(s) => Ok(Value::Str(s.clone())),
            Expr::Var(name, place) => {
                if let Some(v) = self.vars.get(name) {
                    return Ok(v.clone());
                }
                match self.builtin(name).map_err(|e| at(*place, e))? {
                    Some(v) => Ok(v),
                    None => Err(at(*place, format!("{name} is not defined"))),
                }
            }
            Expr::Call(name, args, place) => {
                if ACTIONS.contains(&name.as_str()) {
                    return Err(at(
                        *place,
                        format!("{name}(...) is a statement of its own, not a value"),
                    ));
                }
                let mut values = Vec::with_capacity(args.len());
                for a in args {
                    values.push(self.eval(a)?);
                }
                funcs::call(self, name, &values).map_err(|e| {
                    if e.starts_with('@') {
                        e
                    } else {
                        at(*place, e)
                    }
                })
            }
            Expr::Index(target, back) => {
                let v = self.eval(target)?;
                let back = self.eval(back)?;
                let k = self.length(&back, "the bars back in x[n]", true)?;
                match v {
                    Value::Num(_) => Ok(v),
                    Value::Str(_) => Err("a text has no earlier bars".into()),
                    Value::Series(s) => {
                        if k == 0 {
                            return Ok(Value::Series(s));
                        }
                        self.charge_bars(1)?;
                        Ok(Value::Series(Rc::new(funcs::shift(&s, k))))
                    }
                }
            }
            Expr::Unary(op, inner) => {
                let v = self.eval(inner)?;
                match *op {
                    "-" => self.map1(&v, |x| -x),
                    _ => self.map1(&v, |x| truth(x).map_or(f64::NAN, |b| bool_num(!b))),
                }
            }
            Expr::Binary(op, left, right) => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                binary(self, op, &a, &b)
            }
            Expr::Cond(cond, yes, no) => {
                let c = self.eval(cond)?;
                match c {
                    Value::Num(x) => match truth(x) {
                        Some(true) => self.eval(yes),
                        Some(false) => self.eval(no),
                        None => {
                            // still checks both sides
                            self.eval(yes)?;
                            self.eval(no)?;
                            Ok(Value::Num(f64::NAN))
                        }
                    },
                    Value::Str(_) => Err("a condition is a number, not a text".into()),
                    Value::Series(cs) => {
                        let a = self.eval(yes)?;
                        let b = self.eval(no)?;
                        let (a, b) = (self.series(&a)?, self.series(&b)?);
                        self.charge_bars(1)?;
                        Ok(Value::Series(Rc::new(
                            (0..self.n)
                                .map(|i| match truth(cs[i]) {
                                    Some(true) => a[i],
                                    Some(false) => b[i],
                                    None => f64::NAN,
                                })
                                .collect(),
                        )))
                    }
                }
            }
        }
    }

    // ---- statements that draw, alert and trade ----

    /// The bars where `v` is true.
    fn true_bars(&mut self, v: &Value) -> Result<Vec<usize>, Fail> {
        match v {
            Value::Num(x) => Ok(if truth(*x) == Some(true) {
                (0..self.n).collect()
            } else {
                Vec::new()
            }),
            Value::Series(s) => {
                self.charge_bars(1)?;
                Ok(s.iter()
                    .enumerate()
                    .filter(|(_, x)| truth(**x) == Some(true))
                    .map(|(i, _)| i)
                    .collect())
            }
            Value::Str(_) => Err("a condition is a number, not a text".into()),
        }
    }

    fn color(&self, v: Option<&Value>) -> Result<String, Fail> {
        let Some(v) = v else {
            return Ok(PALETTE[self.plots.len() % PALETTE.len()].to_string());
        };
        let c = self.text(v, "a color")?;
        let hex = c.strip_prefix('#').unwrap_or("");
        if !matches!(hex.len(), 3 | 6 | 8) || !hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
            return Err(format!("{c:?} is not a color such as \"#4f8cff\""));
        }
        Ok(c.to_ascii_lowercase())
    }

    fn plot_name(&self, v: &Value) -> Result<String, Fail> {
        let name = self.text(v, "a plot's name")?;
        if name.is_empty() || name.chars().count() > 64 {
            return Err("a plot's name is 1 to 64 characters".into());
        }
        Ok(name.to_string())
    }

    fn action(&mut self, name: &str, args: &[Expr]) -> Result<(), Fail> {
        let mut values = Vec::with_capacity(args.len());
        for a in args {
            values.push(self.eval(a)?);
        }
        let arity = |lo: usize, hi: usize| -> Result<(), Fail> {
            if values.len() < lo || values.len() > hi {
                let want = if lo == hi {
                    format!("{lo}")
                } else {
                    format!("{lo} to {hi}")
                };
                return Err(format!(
                    "{name} takes {want} arguments, not {}",
                    values.len()
                ));
            }
            Ok(())
        };
        match name {
            "plot_line" | "plot_histogram" => {
                arity(2, 3)?;
                self.room_for_plot()?;
                let plot_name = self.plot_name(&values[0])?;
                let series = self.series(&values[1])?;
                let color = self.color(values.get(2))?;
                let kind = if name == "plot_line" {
                    PlotKind::Line
                } else {
                    PlotKind::Histogram
                };
                self.plots.push(Plot {
                    name: plot_name,
                    kind,
                    color,
                    values: series.as_ref().clone(),
                    lower: Vec::new(),
                    marker: None,
                    bars: Vec::new(),
                });
            }
            "plot_band" => {
                arity(3, 4)?;
                self.room_for_plot()?;
                let plot_name = self.plot_name(&values[0])?;
                let upper = self.series(&values[1])?;
                let lower = self.series(&values[2])?;
                let color = self.color(values.get(3))?;
                self.plots.push(Plot {
                    name: plot_name,
                    kind: PlotKind::Band,
                    color,
                    values: upper.as_ref().clone(),
                    lower: lower.as_ref().clone(),
                    marker: None,
                    bars: Vec::new(),
                });
            }
            "plot_marker" => {
                arity(3, 4)?;
                self.room_for_plot()?;
                let plot_name = self.plot_name(&values[0])?;
                let bars = self.true_bars(&values[1])?;
                let side = self.text(&values[2], "a marker's side")?;
                if side != "up" && side != "down" {
                    return Err(format!(
                        "a marker's side is \"up\" or \"down\", not {side:?}"
                    ));
                }
                let side = side.to_string();
                let color = self.color(values.get(3))?;
                self.plots.push(Plot {
                    name: plot_name,
                    kind: PlotKind::Marker,
                    color,
                    values: Vec::new(),
                    lower: Vec::new(),
                    marker: Some(side),
                    bars,
                });
            }
            "alert" => {
                arity(2, 2)?;
                if self.alerts.len() >= MAX_ALERTS {
                    return Err(format!("a script has at most {MAX_ALERTS} alerts"));
                }
                let alert_name = self.plot_name(&values[0])?;
                let bars = self.true_bars(&values[1])?;
                self.alerts.push(Alert {
                    name: alert_name,
                    bars,
                });
            }
            "enter_long" | "exit_long" | "enter_short" | "exit_short" => {
                arity(1, 1)?;
                let bars = self.true_bars(&values[0])?;
                let list = match name {
                    "enter_long" => &mut self.signals.enter_long,
                    "exit_long" => &mut self.signals.exit_long,
                    "enter_short" => &mut self.signals.enter_short,
                    _ => &mut self.signals.exit_short,
                };
                list.extend(bars);
            }
            "stop_loss_pct" | "take_profit_pct" => {
                arity(1, 1)?;
                let pct = self.number(&values[0], "the percent")?;
                if !(pct > 0.0 && pct <= 100.0) {
                    return Err(format!("{name} is above 0 and at most 100, not {pct}"));
                }
                if name == "stop_loss_pct" {
                    self.settings.stop_loss_pct = Some(pct);
                } else {
                    self.settings.take_profit_pct = Some(pct);
                }
            }
            "order_usd" => {
                arity(1, 1)?;
                let usd = self.number(&values[0], "the order size")?;
                if !(10.0..=10_000_000.0).contains(&usd) {
                    return Err(format!("order_usd is $10 to $10,000,000, not {usd}"));
                }
                self.settings.order_usd = Some(usd);
            }
            "urgency" => {
                arity(1, 1)?;
                let word = self.text(&values[0], "the urgency")?.to_string();
                if !URGENCIES.contains(&word.as_str()) {
                    return Err(format!(
                        "the urgency is \"passive\", \"normal\", \"urgent\" or \"now\", not {word:?}"
                    ));
                }
                self.settings.urgency = Some(word);
            }
            "pane" => {
                arity(1, 1)?;
                self.pane = match self.text(&values[0], "the pane")? {
                    "price" => Pane::Price,
                    "below" => Pane::Below,
                    other => {
                        return Err(format!("the pane is \"price\" or \"below\", not {other:?}"))
                    }
                };
            }
            _ => unreachable!("every action is handled"),
        }
        Ok(())
    }

    fn room_for_plot(&self) -> Result<(), Fail> {
        if self.plots.len() >= MAX_PLOTS {
            return Err(format!("a script draws at most {MAX_PLOTS} plots"));
        }
        Ok(())
    }
}

fn binary(ctx: &mut Ctx, op: &str, a: &Value, b: &Value) -> Result<Value, Fail> {
    let cmp = |f: fn(f64, f64) -> bool| {
        move |x: f64, y: f64| {
            if x.is_nan() || y.is_nan() {
                f64::NAN
            } else {
                bool_num(f(x, y))
            }
        }
    };
    match op {
        "+" => ctx.map2(a, b, |x, y| x + y),
        "-" => ctx.map2(a, b, |x, y| x - y),
        "*" => ctx.map2(a, b, |x, y| x * y),
        "/" => ctx.map2(a, b, |x, y| if y == 0.0 { f64::NAN } else { x / y }),
        "%" => ctx.map2(a, b, |x, y| if y == 0.0 { f64::NAN } else { x % y }),
        "<" => ctx.map2(a, b, cmp(|x, y| x < y)),
        "<=" => ctx.map2(a, b, cmp(|x, y| x <= y)),
        ">" => ctx.map2(a, b, cmp(|x, y| x > y)),
        ">=" => ctx.map2(a, b, cmp(|x, y| x >= y)),
        "==" => ctx.map2(a, b, cmp(|x, y| x == y)),
        "!=" => ctx.map2(a, b, cmp(|x, y| x != y)),
        "and" => ctx.map2(a, b, |x, y| match (truth(x), truth(y)) {
            (Some(false), _) | (_, Some(false)) => 0.0,
            (Some(true), Some(true)) => 1.0,
            _ => f64::NAN,
        }),
        "or" => ctx.map2(a, b, |x, y| match (truth(x), truth(y)) {
            (Some(true), _) | (_, Some(true)) => 1.0,
            (Some(false), Some(false)) => 0.0,
            _ => f64::NAN,
        }),
        _ => unreachable!("the parser makes only these operators"),
    }
}
