// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF Script: a small vectorized language for indicators and strategies over price bars.
//!
//! A script runs once over the whole history: every value is a series with one number per bar
//! (a plain number stands for the same value on every bar) and `NaN` means "no value". The crate
//! has no I/O of any kind; the desk and the browser hand it bars and get plots, alerts and
//! strategy signals back, and [`backtest`] turns the signals into trades.
//!
//! ```
//! let bars = kerf_script::Bars::from_closes(&[1.0, 2.0, 3.0, 4.0]);
//! let out = kerf_script::run("plot_line(\"avg\", sma(close, 2))", &bars, &Default::default());
//! assert!(out.ok);
//! assert_eq!(out.plots[0].values[1], 1.5);
//! ```

#![forbid(unsafe_code)]

mod backtest;
mod eval;
mod funcs;
mod lexer;
mod library;
mod parser;
mod time;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub use backtest::{backtest, trades_csv, BacktestConfig, FundingRate, Metrics, Report, Trade};
pub use library::{library, Builtin, Kind as BuiltinKind};

/// The functions a script can call, for an editor's completion list.
pub fn functions() -> &'static [&'static str] {
    &funcs::FUNCTIONS
}

/// The built-in series (`close`, `cvd`, `oi`...), for an editor's completion list.
pub fn series_names() -> &'static [&'static str] {
    &eval::SERIES_NAMES
}

/// The statements that draw, alert and trade (`plot_line`, `enter_long`...).
pub fn statements() -> &'static [&'static str] {
    &eval::ACTIONS
}

/// The schema of a saved `.kerf` file: its first line is `// schema_version: 1`.
pub const SCHEMA_VERSION: u32 = 1;
/// The first line of a saved script.
pub const SCHEMA_LINE: &str = "// schema_version: 1";

pub const MAX_SOURCE_BYTES: usize = 64 * 1024;
pub const MAX_STATEMENTS: usize = 512;
/// How many levels an expression may nest.
pub const MAX_DEPTH: usize = 64;
/// Operations a script may spend: this many per bar plus [`OPS_FIXED`].
pub const OPS_PER_BAR: u64 = 400;
pub const OPS_FIXED: u64 = 10_000;
/// Series a script may keep under names at once (memory: this many x bars x 8 bytes).
pub const MAX_SERIES: usize = 256;
pub const MAX_PLOTS: usize = 32;
pub const MAX_ALERTS: usize = 32;
pub const MAX_INPUTS: usize = 32;
pub const MAX_BARS: usize = 20_000;
/// The longest window a function takes (`sma(close, 5000)`).
pub const MAX_LENGTH: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScriptError {
    pub message: String,
    pub line: u32,
    pub col: u32,
}

impl std::fmt::Display for ScriptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}: {}", self.line, self.col, self.message)
    }
}

impl std::error::Error for ScriptError {}

/// Numbers that travel as JSON: `NaN` and infinities are `null`.
pub(crate) mod nan {
    use serde::ser::SerializeSeq;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(values: &[f64], s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(values.len()))?;
        for v in values {
            if v.is_finite() {
                seq.serialize_element(v)?;
            } else {
                seq.serialize_element(&None::<f64>)?;
            }
        }
        seq.end()
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<f64>, D::Error> {
        let values: Vec<Option<f64>> = Vec::deserialize(d)?;
        Ok(values.into_iter().map(|v| v.unwrap_or(f64::NAN)).collect())
    }
}

/// The bars a script runs over, oldest first. The flow and market series are optional: an empty
/// list (or `null` entries) means "not known" and reads as `NaN`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Bars {
    /// the open time of each bar, ms since the epoch (UTC)
    pub time: Vec<i64>,
    #[serde(with = "nan")]
    pub open: Vec<f64>,
    #[serde(with = "nan")]
    pub high: Vec<f64>,
    #[serde(with = "nan")]
    pub low: Vec<f64>,
    #[serde(with = "nan")]
    pub close: Vec<f64>,
    #[serde(with = "nan")]
    pub volume: Vec<f64>,
    /// base volume bought by takers in the bar, from the desk's own recording
    #[serde(with = "nan", default)]
    pub buy_vol: Vec<f64>,
    #[serde(with = "nan", default)]
    pub sell_vol: Vec<f64>,
    /// open interest at the bar's close (recording)
    #[serde(with = "nan", default)]
    pub oi: Vec<f64>,
    /// the hourly funding rate in force during the bar (fundingHistory)
    #[serde(with = "nan", default)]
    pub funding: Vec<f64>,
    #[serde(with = "nan", default)]
    pub mark: Vec<f64>,
    #[serde(with = "nan", default)]
    pub oracle: Vec<f64>,
}

impl Bars {
    pub fn len(&self) -> usize {
        self.time.len()
    }

    pub fn is_empty(&self) -> bool {
        self.time.is_empty()
    }

    /// Hourly bars at the given closes (open = previous close), for examples and tests.
    pub fn from_closes(closes: &[f64]) -> Bars {
        let mut bars = Bars::default();
        for (i, &c) in closes.iter().enumerate() {
            let open = if i == 0 { c } else { closes[i - 1] };
            bars.time.push(i as i64 * 3_600_000);
            bars.open.push(open);
            bars.high.push(open.max(c));
            bars.low.push(open.min(c));
            bars.close.push(c);
            bars.volume.push(1.0);
        }
        bars
    }

    /// Why these bars cannot be used, if they cannot.
    pub fn problem(&self) -> Option<String> {
        let n = self.time.len();
        if n > MAX_BARS {
            return Some(format!("at most {MAX_BARS} bars"));
        }
        let required = [
            ("open", &self.open),
            ("high", &self.high),
            ("low", &self.low),
            ("close", &self.close),
            ("volume", &self.volume),
        ];
        for (name, series) in required {
            if series.len() != n {
                return Some(format!("{name} has {} values for {n} bars", series.len()));
            }
        }
        let optional = [
            ("buy_vol", &self.buy_vol),
            ("sell_vol", &self.sell_vol),
            ("oi", &self.oi),
            ("funding", &self.funding),
            ("mark", &self.mark),
            ("oracle", &self.oracle),
        ];
        for (name, series) in optional {
            if !series.is_empty() && series.len() != n {
                return Some(format!("{name} has {} values for {n} bars", series.len()));
            }
        }
        if self.time.windows(2).any(|w| w[1] <= w[0]) {
            return Some("bar times must increase".into());
        }
        None
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InputValue {
    pub name: String,
    pub default: f64,
    pub value: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlotKind {
    Line,
    Histogram,
    Band,
    Marker,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Plot {
    pub name: String,
    pub kind: PlotKind,
    pub color: String,
    /// one value per bar (`null` = nothing drawn); empty for markers
    #[serde(with = "nan")]
    pub values: Vec<f64>,
    /// the band's lower edge
    #[serde(with = "nan", default, skip_serializing_if = "Vec::is_empty")]
    pub lower: Vec<f64>,
    /// a marker's direction: "up" (below the bar) or "down" (above the bar)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    /// the bars a marker is drawn on
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bars: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Alert {
    pub name: String,
    /// the bars whose close made the condition true
    pub bars: Vec<usize>,
}

/// The bars whose close raised each strategy signal.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Signals {
    pub enter_long: Vec<usize>,
    pub exit_long: Vec<usize>,
    pub enter_short: Vec<usize>,
    pub exit_short: Vec<usize>,
}

impl Signals {
    pub fn is_empty(&self) -> bool {
        self.enter_long.is_empty()
            && self.exit_long.is_empty()
            && self.enter_short.is_empty()
            && self.exit_short.is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_loss_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub take_profit_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_usd: Option<f64>,
    /// how hard the strategy's Smart Maker entries push for their fill: passive, normal, urgent
    /// or now (the desk's own default when the script does not say)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency: Option<String>,
}

/// Where the plots are drawn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Pane {
    /// on the price chart
    Price,
    /// in a pane of its own under the chart
    #[default]
    Below,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Output {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ScriptError>,
    pub inputs: Vec<InputValue>,
    pub plots: Vec<Plot>,
    pub alerts: Vec<Alert>,
    pub signals: Signals,
    pub settings: Settings,
    pub pane: Pane,
    /// operations spent and allowed
    pub ops: u64,
    pub ops_limit: u64,
    pub bars: usize,
}

/// The operations a script over `bars` bars may spend.
pub fn ops_limit(bars: usize) -> u64 {
    OPS_FIXED + OPS_PER_BAR * bars as u64
}

/// Runs `source` over `bars`; `inputs` override the script's `input` defaults by name.
pub fn run(source: &str, bars: &Bars, inputs: &BTreeMap<String, f64>) -> Output {
    let fail = |error: ScriptError| Output {
        ok: false,
        error: Some(error),
        bars: bars.len(),
        ops_limit: ops_limit(bars.len()),
        ..Output::default()
    };
    if source.len() > MAX_SOURCE_BYTES {
        return fail(ScriptError {
            message: format!("a script is at most {} KiB", MAX_SOURCE_BYTES / 1024),
            line: 1,
            col: 1,
        });
    }
    if let Some(problem) = bars.problem() {
        return fail(ScriptError {
            message: format!("the bars: {problem}"),
            line: 1,
            col: 1,
        });
    }
    let statements = match lexer::tokens(source).and_then(|t| parser::parse(&t)) {
        Ok(s) => s,
        Err(e) => return fail(e),
    };
    eval::run(&statements, bars, inputs)
}

/// The inputs a script declares, with their defaults, without running it.
pub fn inputs_of(source: &str) -> Result<Vec<InputValue>, ScriptError> {
    let statements = lexer::tokens(source).and_then(|t| parser::parse(&t))?;
    Ok(statements
        .iter()
        .filter_map(|s| match &s.stmt {
            parser::Stmt::Input { name, default } => Some(InputValue {
                name: name.clone(),
                default: *default,
                value: *default,
            }),
            _ => None,
        })
        .collect())
}

/// `source` as a saved file: the schema line first, then the script (an older schema line is
/// replaced).
pub fn to_file(source: &str) -> String {
    let body = strip_schema_line(source);
    format!("{SCHEMA_LINE}\n{body}")
}

/// The script inside a saved file, refused when the file is of a newer schema than this desk's.
pub fn from_file(text: &str) -> Result<String, String> {
    let first = text.lines().next().unwrap_or("").trim();
    if let Some(version) = first.strip_prefix("// schema_version:") {
        let version: u32 = version
            .trim()
            .parse()
            .map_err(|_| format!("{first:?} is not a schema line"))?;
        if version > SCHEMA_VERSION {
            return Err(format!(
                "the file is of schema {version}; this desk reads up to {SCHEMA_VERSION}"
            ));
        }
    }
    Ok(strip_schema_line(text).to_string())
}

fn strip_schema_line(text: &str) -> &str {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match text.split_once('\n') {
        Some((first, rest)) if first.trim().starts_with("// schema_version:") => rest,
        None if text.trim().starts_with("// schema_version:") => "",
        _ => text,
    }
}

#[cfg(test)]
mod tests;
