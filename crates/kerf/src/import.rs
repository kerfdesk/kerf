// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Offline bars for the Backtester and Bar Replay: a CSV or Parquet file of OHLCV bars imported
//! into the config folder (`imports/<id>.json`) and run like a market's own history.
//!
//! The file needs a time column and open, high, low and close (a lone `close` or `price` stands
//! for all four); volume, buy and sell volume, open interest and funding are taken when present.
//! Columns are found by name, whatever their case: time (`time`, `timestamp`, `date`, `datetime`,
//! `open_time`, `t`, `ts`: unix seconds, milliseconds, microseconds or nanoseconds by their size,
//! or ISO 8601 text in UTC), `open`/`o`, `high`/`h`, `low`/`l`, `close`/`c`/`price`,
//! `volume`/`vol`/`v`, `buy_volume`, `sell_volume`, `oi`/`open_interest`, `funding`/
//! `funding_rate`. Rows that cannot be read (a missing or non-positive price, a high under its
//! low, an unreadable time) are skipped and counted; the bars are sorted by time and a time given
//! twice keeps its last row. Nothing in an imported file reaches the network.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::parquet::{Column, TimeUnit};
use crate::schema::Loaded;

pub const IMPORT_DIR: &str = "imports";
pub const MAX_IMPORT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_BARS: usize = 200_000;
pub const MAX_DATASETS: usize = 32;
const SCHEMA: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Csv,
    Parquet,
}

impl Format {
    pub fn parse(text: &str) -> Result<Format, String> {
        match text.trim().to_ascii_lowercase().as_str() {
            "csv" | "txt" => Ok(Format::Csv),
            "parquet" | "pq" => Ok(Format::Parquet),
            other => Err(format!("a file is csv or parquet, not {other:?}")),
        }
    }

    /// From a file name's extension.
    pub fn of_name(name: &str) -> Option<Format> {
        let ext = name.rsplit_once('.')?.1;
        Format::parse(ext).ok()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dataset {
    pub id: String,
    pub name: String,
    pub format: Format,
    pub bars: usize,
    pub first_ms: i64,
    pub last_ms: i64,
    /// the usual gap between two bars
    pub interval_ms: i64,
    /// which column of the file each field came from
    pub columns: BTreeMap<String, String>,
    pub skipped_rows: usize,
    pub imported_ms: u64,
    pub has_volume: bool,
    pub has_flow: bool,
}

/// The bars of a file; a field the file lacks is empty.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Bars {
    pub t: Vec<i64>,
    pub o: Vec<f64>,
    pub h: Vec<f64>,
    pub l: Vec<f64>,
    pub c: Vec<f64>,
    #[serde(default)]
    pub v: Vec<f64>,
    #[serde(default)]
    pub buy: Vec<f64>,
    #[serde(default)]
    pub sell: Vec<f64>,
    #[serde(default)]
    pub oi: Vec<f64>,
    #[serde(default)]
    pub funding: Vec<f64>,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    dataset: Dataset,
    bars: Bars,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Role {
    Time,
    Open,
    High,
    Low,
    Close,
    Volume,
    Buy,
    Sell,
    Oi,
    Funding,
}

impl Role {
    fn key(self) -> &'static str {
        match self {
            Role::Time => "time",
            Role::Open => "open",
            Role::High => "high",
            Role::Low => "low",
            Role::Close => "close",
            Role::Volume => "volume",
            Role::Buy => "buy_volume",
            Role::Sell => "sell_volume",
            Role::Oi => "oi",
            Role::Funding => "funding",
        }
    }
}

fn normalized(name: &str) -> String {
    name.trim()
        .trim_start_matches('\u{feff}')
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

fn role_of(name: &str) -> Option<Role> {
    Some(match normalized(name).as_str() {
        "time" | "timestamp" | "date" | "datetime" | "opentime" | "t" | "ts" | "timems" => {
            Role::Time
        }
        "open" | "o" => Role::Open,
        "high" | "h" => Role::High,
        "low" | "l" => Role::Low,
        "close" | "c" | "price" | "last" => Role::Close,
        "volume" | "vol" | "v" | "basevolume" => Role::Volume,
        "buyvolume" | "buyvol" | "takerbuyvolume" | "takerbuybaseassetvolume" => Role::Buy,
        "sellvolume" | "sellvol" => Role::Sell,
        "oi" | "openinterest" => Role::Oi,
        "funding" | "fundingrate" => Role::Funding,
        _ => return None,
    })
}

/// Days from 1970-01-01 to a civil date (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// ISO 8601 (or "YYYY-MM-DD HH:MM[:SS[.fff]]") in UTC, an offset honored; unix milliseconds.
pub fn parse_iso(text: &str) -> Option<i64> {
    let s = text.trim().trim_matches('"');
    let num = |a: usize, b: usize| -> Option<i64> {
        let part = s.get(a..b)?;
        part.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| part.parse().ok())?
    };
    if s.len() < 10 || s.as_bytes()[4] != b'-' || s.as_bytes()[7] != b'-' {
        return None;
    }
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let mut ms = days_from_civil(y, mo, d) * 86_400_000;
    if s.len() == 10 {
        return Some(ms);
    }
    let sep = s.as_bytes()[10];
    if sep != b'T' && sep != b' ' && sep != b't' {
        return None;
    }
    let (h, mi) = (num(11, 13)?, num(14, 16)?);
    if s.as_bytes().get(13) != Some(&b':') || h > 23 || mi > 59 {
        return None;
    }
    ms += (h * 60 + mi) * 60_000;
    let mut rest = s.get(16..)?;
    if let Some(after) = rest.strip_prefix(':') {
        let sec: i64 = after.get(..2)?.parse().ok()?;
        if sec > 60 {
            return None;
        }
        ms += sec * 1_000;
        rest = &after[2..];
        if let Some(frac) = rest.strip_prefix('.').or_else(|| rest.strip_prefix(',')) {
            let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits.is_empty() {
                return None;
            }
            let padded = format!("{digits:0<3}");
            ms += padded[..3].parse::<i64>().ok()?;
            rest = &frac[digits.len()..];
        }
    }
    let rest = rest.trim();
    match rest {
        "" | "Z" | "z" => Some(ms),
        _ => {
            let sign = match rest.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let body = rest[1..].replace(':', "");
            if body.len() != 4 || !body.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let oh: i64 = body[..2].parse().ok()?;
            let om: i64 = body[2..].parse().ok()?;
            Some(ms - sign * (oh * 60 + om) * 60_000)
        }
    }
}

/// A unix time of unknown unit, by its size: seconds, milliseconds, microseconds or nanoseconds.
pub fn unix_ms(value: f64) -> Option<i64> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let ms = if value < 1e11 {
        value * 1_000.0
    } else if value < 1e14 {
        value
    } else if value < 1e17 {
        value / 1_000.0
    } else {
        value / 1_000_000.0
    };
    Some(ms.round() as i64)
}

fn time_of_text(text: &str) -> Option<i64> {
    let t = text.trim().trim_matches('"');
    t.parse::<f64>()
        .ok()
        .and_then(unix_ms)
        .or_else(|| parse_iso(t))
}

fn number(text: &str) -> Option<f64> {
    let t = text.trim().trim_matches('"');
    if t.is_empty() {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// One row as numbers: the time and each field (NaN where the file has none).
struct Row {
    t: i64,
    fields: [f64; 9],
}

fn finish(
    mut rows: Vec<Row>,
    mut skipped: usize,
    columns: BTreeMap<String, String>,
    has: [bool; 9],
) -> Result<(Bars, BTreeMap<String, String>, usize), String> {
    rows.sort_by_key(|r| r.t);
    // a time given twice keeps its last row
    let before = rows.len();
    rows.reverse();
    rows.dedup_by_key(|r| r.t);
    rows.reverse();
    skipped += before - rows.len();
    if rows.len() > MAX_BARS {
        return Err(format!(
            "{} bars: at most {MAX_BARS} are imported (cut the file to the part you test)",
            rows.len()
        ));
    }
    if rows.len() < 2 {
        return Err("fewer than two bars could be read from the file".into());
    }
    let mut bars = Bars::default();
    let col = |i: usize| -> Vec<f64> { rows.iter().map(|r| r.fields[i]).collect() };
    bars.t = rows.iter().map(|r| r.t).collect();
    bars.o = col(0);
    bars.h = col(1);
    bars.l = col(2);
    bars.c = col(3);
    if has[4] {
        bars.v = col(4);
    }
    if has[5] {
        bars.buy = col(5);
    }
    if has[6] {
        bars.sell = col(6);
    }
    if has[7] {
        bars.oi = col(7);
    }
    if has[8] {
        bars.funding = col(8);
    }
    Ok((bars, columns, skipped))
}

/// Checks a row's prices; fills open, high and low from close when the file has only a price.
fn checked(mut fields: [f64; 9], only_close: bool) -> Option<[f64; 9]> {
    if only_close {
        fields[0] = fields[3];
        fields[1] = fields[3];
        fields[2] = fields[3];
    }
    let ok = fields[..4].iter().all(|p| p.is_finite() && *p > 0.0) && fields[1] >= fields[2];
    ok.then_some(fields)
}

const FIELDS: [Role; 9] = [
    Role::Open,
    Role::High,
    Role::Low,
    Role::Close,
    Role::Volume,
    Role::Buy,
    Role::Sell,
    Role::Oi,
    Role::Funding,
];

/// Which column holds each role; refuses a file without a time and a price.
fn assign(names: &[String]) -> Result<(BTreeMap<Role, usize>, bool), String> {
    let mut by_role: BTreeMap<Role, usize> = BTreeMap::new();
    for (i, name) in names.iter().enumerate() {
        if let Some(role) = role_of(name) {
            by_role.entry(role).or_insert(i);
        }
    }
    if !by_role.contains_key(&Role::Time) {
        return Err(format!(
            "no time column: name one time, timestamp, date, datetime, open_time, t or ts (the columns are: {})",
            names.join(", ")
        ));
    }
    if !by_role.contains_key(&Role::Close) {
        return Err(format!(
            "no close column: name one close, c or price (the columns are: {})",
            names.join(", ")
        ));
    }
    let ohl = [Role::Open, Role::High, Role::Low];
    let some = ohl.iter().filter(|r| by_role.contains_key(r)).count();
    if some != 0 && some != 3 {
        return Err("open, high and low come together (or none of them, with close alone)".into());
    }
    Ok((by_role, some == 0))
}

fn column_names(
    by_role: &BTreeMap<Role, usize>,
    names: &[String],
    only_close: bool,
) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = by_role
        .iter()
        .map(|(role, i)| (role.key().to_string(), names[*i].trim().to_string()))
        .collect();
    if only_close {
        let close = out.get("close").cloned().unwrap_or_default();
        for key in ["open", "high", "low"] {
            out.insert(key.into(), format!("({close})"));
        }
    }
    out
}

/// Splits one CSV line (quotes and doubled quotes inside them honored).
fn split_line(line: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    quoted = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' {
            quoted = true;
        } else if c == sep {
            out.push(std::mem::take(&mut field));
        } else {
            field.push(c);
        }
    }
    out.push(field);
    out
}

pub fn parse_csv(bytes: &[u8]) -> Result<(Bars, BTreeMap<String, String>, usize), String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "the file is not UTF-8 text".to_string())?;
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let header = lines.next().ok_or("the file is empty")?;
    let sep = [',', ';', '\t', '|']
        .into_iter()
        .max_by_key(|s| header.matches(*s).count())
        .unwrap_or(',');
    let names: Vec<String> = split_line(header, sep)
        .into_iter()
        .map(|n| n.trim().trim_start_matches('\u{feff}').to_string())
        .collect();
    let (by_role, only_close) = assign(&names)?;
    let time_col = by_role[&Role::Time];
    let mut rows = Vec::new();
    let mut skipped = 0;
    let mut has = [false; 9];
    for (k, role) in FIELDS.iter().enumerate() {
        has[k] = by_role.contains_key(role) || (only_close && k < 3);
    }
    for line in lines {
        let cells = split_line(line, sep);
        let Some(t) = cells.get(time_col).and_then(|c| time_of_text(c)) else {
            skipped += 1;
            continue;
        };
        let mut fields = [f64::NAN; 9];
        for (k, role) in FIELDS.iter().enumerate() {
            if let Some(i) = by_role.get(role) {
                fields[k] = cells.get(*i).and_then(|c| number(c)).unwrap_or(f64::NAN);
            }
        }
        match checked(fields, only_close) {
            Some(fields) => rows.push(Row { t, fields }),
            None => skipped += 1,
        }
        if rows.len() > MAX_BARS + 1 {
            return Err(format!(
                "more than {MAX_BARS} bars: cut the file to the part you test"
            ));
        }
    }
    finish(
        rows,
        skipped,
        column_names(&by_role, &names, only_close),
        has,
    )
}

fn time_values(column: &Column) -> Vec<Option<i64>> {
    match column {
        Column::Int { values, unit } => values
            .iter()
            .map(|v| {
                v.and_then(|v| match unit {
                    Some(TimeUnit::Millis) => Some(v),
                    Some(TimeUnit::Micros) => Some(v.div_euclid(1_000)),
                    Some(TimeUnit::Nanos) => Some(v.div_euclid(1_000_000)),
                    Some(TimeUnit::Days) => Some(v * 86_400_000),
                    None => unix_ms(v as f64),
                })
            })
            .collect(),
        Column::Float(values) => values.iter().map(|v| v.and_then(unix_ms)).collect(),
        Column::Text(values) => values
            .iter()
            .map(|v| v.as_deref().and_then(time_of_text))
            .collect(),
        Column::Bool(values) => vec![None; values.len()],
    }
}

fn number_values(column: &Column) -> Vec<f64> {
    match column {
        Column::Int { values, .. } => values
            .iter()
            .map(|v| v.map_or(f64::NAN, |v| v as f64))
            .collect(),
        Column::Float(values) => values.iter().map(|v| v.unwrap_or(f64::NAN)).collect(),
        Column::Text(values) => values
            .iter()
            .map(|v| v.as_deref().and_then(number).unwrap_or(f64::NAN))
            .collect(),
        Column::Bool(values) => vec![f64::NAN; values.len()],
    }
}

pub fn parse_parquet(bytes: &[u8]) -> Result<(Bars, BTreeMap<String, String>, usize), String> {
    // a name no column has: the footer is read, no column data
    let schema = crate::parquet::read(bytes, &["\u{0}"])?;
    let (by_role, only_close) = assign(&schema.names)?;
    let wanted: Vec<&str> = by_role
        .values()
        .map(|i| schema.names[*i].as_str())
        .collect();
    let table = crate::parquet::read(bytes, &wanted)?;
    let column = |role: Role| {
        by_role
            .get(&role)
            .and_then(|i| table.columns.get(&schema.names[*i]))
    };
    let times = time_values(column(Role::Time).ok_or("the time column has no data")?);
    let mut fields_by: Vec<Option<Vec<f64>>> = FIELDS
        .iter()
        .map(|r| column(*r).map(number_values))
        .collect();
    let n = times.len();
    if fields_by.iter().flatten().any(|v| v.len() != n) {
        return Err("the file's columns are not all the same length".into());
    }
    let mut has = [false; 9];
    for k in 0..9 {
        has[k] = fields_by[k].is_some() || (only_close && k < 3);
    }
    let mut rows = Vec::with_capacity(n.min(MAX_BARS + 1));
    let mut skipped = 0;
    for (i, t) in times.into_iter().enumerate() {
        let Some(t) = t else {
            skipped += 1;
            continue;
        };
        let mut fields = [f64::NAN; 9];
        for (k, values) in fields_by.iter_mut().enumerate() {
            if let Some(values) = values {
                fields[k] = values[i];
            }
        }
        match checked(fields, only_close) {
            Some(fields) => rows.push(Row { t, fields }),
            None => skipped += 1,
        }
    }
    finish(
        rows,
        skipped,
        column_names(&by_role, &schema.names, only_close),
        has,
    )
}

fn read_stored(path: &Path) -> Loaded<Stored> {
    crate::schema::read_json::<Stored>(path, SCHEMA, |_, data| Ok(data))
}

fn import_dir(dir: &Path) -> PathBuf {
    dir.join(IMPORT_DIR)
}

fn file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("there is no such imported file".into());
    }
    Ok(import_dir(dir).join(format!("{id}.json")))
}

fn median_gap(t: &[i64]) -> i64 {
    let mut gaps: Vec<i64> = t
        .windows(2)
        .map(|w| w[1] - w[0])
        .filter(|g| *g > 0)
        .collect();
    if gaps.is_empty() {
        return 0;
    }
    gaps.sort_unstable();
    gaps[gaps.len() / 2]
}

/// Reads a file and keeps it as a dataset of the config folder `dir`.
pub fn import(
    dir: &Path,
    name: &str,
    format: Format,
    bytes: &[u8],
    now_ms: u64,
) -> Result<Dataset, String> {
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err("the file is larger than 64 MiB".into());
    }
    let name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let name = if name.trim().is_empty() {
        "imported".to_string()
    } else {
        name
    };
    if list(dir).len() >= MAX_DATASETS {
        return Err(format!(
            "{MAX_DATASETS} imported files are kept at most: remove one first"
        ));
    }
    let (bars, columns, skipped_rows) = match format {
        Format::Csv => parse_csv(bytes)?,
        Format::Parquet => parse_parquet(bytes)?,
    };
    let has_volume = !bars.v.is_empty() && bars.v.iter().any(|v| v.is_finite());
    let has_flow = !bars.buy.is_empty() && !bars.sell.is_empty();
    let dataset = Dataset {
        id: format!("{now_ms:x}-{}", hl_core::random_hex(3)),
        name,
        format,
        bars: bars.t.len(),
        first_ms: bars.t[0],
        last_ms: *bars.t.last().unwrap_or(&0),
        interval_ms: median_gap(&bars.t),
        columns,
        skipped_rows,
        imported_ms: now_ms,
        has_volume,
        has_flow,
    };
    std::fs::create_dir_all(import_dir(dir))
        .map_err(|e| format!("the imports folder could not be made: {e}"))?;
    crate::schema::write_json(
        &file_of(dir, &dataset.id)?,
        SCHEMA,
        &Stored {
            dataset: dataset.clone(),
            bars,
        },
    )
    .map_err(|e| format!("the imported bars could not be saved: {e:#}"))?;
    Ok(dataset)
}

/// The datasets kept, newest first (without their bars).
pub fn list(dir: &Path) -> Vec<Dataset> {
    let Ok(entries) = std::fs::read_dir(import_dir(dir)) else {
        return Vec::new();
    };
    let mut out: Vec<Dataset> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| match read_stored(&e.path()) {
            Loaded::Read(stored) => Some(stored.dataset),
            _ => None,
        })
        .collect();
    out.sort_by_key(|d| std::cmp::Reverse(d.imported_ms));
    out
}

pub fn load(dir: &Path, id: &str) -> Result<(Dataset, Bars), String> {
    match read_stored(&file_of(dir, id)?) {
        Loaded::Read(stored) => Ok((stored.dataset, stored.bars)),
        Loaded::Missing => Err("there is no such imported file".into()),
        Loaded::SetAside(why) => Err(format!("the imported file could not be read: {why}")),
    }
}

pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let path = file_of(dir, id)?;
    if !path.exists() {
        return Err("there is no such imported file".into());
    }
    std::fs::remove_file(path).map_err(|e| format!("the imported file could not be removed: {e}"))
}

#[cfg(test)]
#[path = "import_tests.rs"]
mod tests;
