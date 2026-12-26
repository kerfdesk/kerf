// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF Script as the browser reaches it: a script run over a market's history (candles and
//! funding from Hyperliquid, the trade flow and the market context from the desk's own recording),
//! backtests, the built-in library, the saved `.kerf` files and the strategies the desk runs.

use super::*;
use crate::core::script_data::SCRIPT_BARS_MAX;
use crate::desks::DeskLink;
use kerf_script::{BacktestConfig, Bars, FundingRate};
use std::collections::BTreeMap;

/// Bars a script runs over when the page does not say.
pub const DEFAULT_BARS: usize = 500;
pub const MIN_BARS: usize = 50;
/// A settled funding rate older than this is not taken for a bar.
const FUNDING_MAX_AGE_MS: u64 = 2 * 3_600_000;

/// A market's history made into script bars.
pub(crate) struct ScriptBars {
    pub bars: Bars,
    pub funding: Vec<FundingRate>,
    /// what the page shows about the data: name, fees, what the recording covers
    pub market: Value,
    /// bars whose interval has ended (the last one may still be forming)
    pub closed: usize,
    pub taker_bps: f64,
    pub builder_bps: f64,
}

impl ScriptBars {
    /// Only the bars that have closed.
    pub fn closed_only(mut self) -> ScriptBars {
        let n = self.closed;
        let b = &mut self.bars;
        for series in [
            &mut b.open,
            &mut b.high,
            &mut b.low,
            &mut b.close,
            &mut b.volume,
            &mut b.buy_vol,
            &mut b.sell_vol,
            &mut b.oi,
            &mut b.funding,
            &mut b.mark,
            &mut b.oracle,
        ] {
            series.truncate(n);
        }
        b.time.truncate(n);
        self
    }
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(f64::NAN)
}

/// The rate settled last before the end of a bar, when it is recent enough.
fn funding_for(rows: &[(u64, f64)], end_ms: u64) -> f64 {
    let i = rows.partition_point(|r| r.0 <= end_ms);
    if i == 0 {
        return f64::NAN;
    }
    let (t, rate) = rows[i - 1];
    if end_ms.saturating_sub(t) <= FUNDING_MAX_AGE_MS {
        rate
    } else {
        f64::NAN
    }
}

/// Whether the recording covers the whole of a bar (up to now for the forming one).
fn covered(intervals: &[(u64, u64)], open: u64, end: u64) -> bool {
    intervals.iter().any(|(a, b)| *a <= open && *b >= end)
}

/// The newest `count` bars of `coin` with everything a script reads.
pub(crate) async fn load_bars(
    link: &DeskLink,
    coin: &str,
    interval: Interval,
    count: usize,
    now: u64,
) -> Result<ScriptBars, String> {
    let asked = std::time::Instant::now();
    let data = link
        .request(ApiRequest::ScriptData {
            coin: coin.to_string(),
            interval,
            count: count.clamp(2, SCRIPT_BARS_MAX),
        })
        .await?;
    let iv = interval.ms();
    let mut bars = Bars::default();
    for c in data["candles"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let Some(t) = c["t"].as_u64() else { continue };
        if bars.time.last().is_some_and(|last| *last >= t as i64) {
            continue;
        }
        bars.time.push(t as i64);
        bars.open.push(num(&c["o"]));
        bars.high.push(num(&c["h"]));
        bars.low.push(num(&c["l"]));
        bars.close.push(num(&c["c"]));
        bars.volume.push(num(&c["v"]));
    }
    if bars.is_empty() {
        return Err(format!("Hyperliquid has no {interval} bars of this market"));
    }
    let rows: Vec<(u64, f64)> = data["funding"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|r| Some((r[0].as_u64()?, r[1].as_f64()?)))
                .collect()
        })
        .unwrap_or_default();
    let spot = data["spot"].as_bool().unwrap_or(false);
    if !spot {
        bars.funding = bars
            .time
            .iter()
            .map(|&t| funding_for(&rows, t as u64 + iv))
            .collect();
    }
    let funding: Vec<FundingRate> = rows
        .iter()
        .map(|&(time, rate)| FundingRate {
            time: time as i64,
            rate,
        })
        .collect();
    // the bars may be the desk's own copy of an earlier read: a bar is closed only when it was read after its close,
    // else it is what it was in its first seconds
    let read_at = (now + asked.elapsed().as_millis() as u64)
        .saturating_sub(data["age_ms"].as_u64().unwrap_or(0));
    let closed = bars
        .time
        .iter()
        .filter(|&&t| t as u64 + iv <= read_at)
        .count();

    // the flow and the context, from the desk's own recording only
    let mut recorded = json!(null);
    if let Some(dir) = data["recording"].as_str().map(std::path::PathBuf::from) {
        let live = data["recording_on"]
            .as_bool()
            .unwrap_or(false)
            .then_some(now);
        let from = *bars.time.first().unwrap_or(&0) as u64;
        let to = *bars.time.last().unwrap_or(&0) as u64 + iv;
        let coin = coin.to_string();
        let read = tokio::task::spawn_blocking(move || {
            let flow = crate::recorder::read_flow(&dir, &coin, from, to, iv, 0.0, live);
            let context = crate::recorder::read_context(&dir, &coin, from, to, iv, live);
            (flow, context)
        })
        .await
        .map_err(|_| "the recording could not be read".to_string())?;
        if let (Ok(flow), Ok(context)) = read {
            let by_time: BTreeMap<u64, (f64, f64)> = flow
                .bars
                .iter()
                .map(|b| (b.t_ms, (b.buy, b.sell)))
                .collect();
            let ctx: BTreeMap<u64, crate::recorder::ContextBar> =
                context.bars.iter().map(|b| (b.t_ms, *b)).collect();
            let intervals = &flow.coverage.intervals;
            let n = bars.len();
            let (mut buy, mut sell) = (vec![f64::NAN; n], vec![f64::NAN; n]);
            let (mut oi, mut mark, mut oracle) =
                (vec![f64::NAN; n], vec![f64::NAN; n], vec![f64::NAN; n]);
            let (mut flow_bars, mut ctx_bars) = (0, 0);
            for (i, &t) in bars.time.iter().enumerate() {
                let open = t as u64;
                if covered(intervals, open, (open + iv).min(now)) {
                    let (b, s) = by_time.get(&open).copied().unwrap_or((0.0, 0.0));
                    buy[i] = b;
                    sell[i] = s;
                    flow_bars += 1;
                }
                if let Some(c) = ctx.get(&open) {
                    oi[i] = c.oi;
                    mark[i] = c.mark;
                    oracle[i] = c.oracle;
                    ctx_bars += 1;
                }
            }
            if flow_bars > 0 {
                bars.buy_vol = buy;
                bars.sell_vol = sell;
            }
            if ctx_bars > 0 {
                bars.oi = oi;
                bars.mark = mark;
                bars.oracle = oracle;
            }
            let inside: Vec<(u64, u64)> = intervals
                .iter()
                .filter(|(a, b)| *b > from && *a < to)
                .map(|(a, b)| ((*a).max(from), (*b).min(to)))
                .collect();
            recorded = json!({
                "intervals": inside,
                "flow_bars": flow_bars,
                "context_bars": ctx_bars,
                "dropped": flow.dropped,
            });
        }
    }
    let taker_bps = data["taker_bps"].as_f64().unwrap_or(4.5);
    let builder_bps = data["builder_bps"].as_f64().unwrap_or(0.0);
    let market = json!({
        "coin": data["coin"],
        "name": data["name"],
        "interval": interval,
        "spot": spot,
        "complete": data["complete"],
        "taker_bps": taker_bps,
        "maker_bps": data["maker_bps"],
        "builder_bps": builder_bps,
        "fees_source": data["fees_source"],
        "recorded": recorded,
        "funding_rows": funding.len(),
    });
    Ok(ScriptBars {
        bars,
        funding,
        market,
        closed,
        taker_bps,
        builder_bps,
    })
}

/// How two markets make one synthetic series.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SpreadMode {
    /// A / B (HYPE/SOL)
    Ratio,
    /// A - beta x B (ETH - 0.05 x BTC)
    Diff,
    /// (A - B) / B in bps (a perp against its spot pair)
    BasisBps,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SpreadSpec {
    pub leg_b: String,
    pub mode: SpreadMode,
    #[serde(default)]
    pub beta: Option<f64>,
}

/// The value of the spread of two prices.
fn spread_of(mode: SpreadMode, beta: f64, a: f64, b: f64) -> f64 {
    let v = match mode {
        SpreadMode::Ratio => a / b,
        SpreadMode::Diff => a - beta * b,
        SpreadMode::BasisBps => (a - b) / b * 10_000.0,
    };
    if v.is_finite() {
        v
    } else {
        f64::NAN
    }
}

/// A synthetic market from two: the bars both have, the spread of their opens and closes (its
/// high and low are the higher and lower of the two: two legs' highs are not reached at the same
/// moment), no volume or flow, and the funding of A less beta x the funding of B. A backtest of
/// it charges both legs' fees on every fill.
pub(crate) async fn load_spread(
    link: &DeskLink,
    coin: &str,
    spread: &SpreadSpec,
    interval: Interval,
    count: usize,
    now: u64,
) -> Result<ScriptBars, String> {
    if spread.leg_b == coin {
        return Err("a spread needs two different markets".into());
    }
    let beta = spread.beta.unwrap_or(1.0);
    if !(beta.is_finite() && beta > 0.0 && beta <= 1e6) {
        return Err("beta is a positive number".into());
    }
    let a = load_bars(link, coin, interval, count, now).await?;
    let b = load_bars(link, &spread.leg_b, interval, count, now).await?;
    let at_b: BTreeMap<i64, usize> = b
        .bars
        .time
        .iter()
        .enumerate()
        .map(|(i, &t)| (t, i))
        .collect();
    let mut bars = Bars::default();
    let has_funding = !a.bars.funding.is_empty();
    for (i, &t) in a.bars.time.iter().enumerate() {
        let Some(&j) = at_b.get(&t) else { continue };
        let o = spread_of(spread.mode, beta, a.bars.open[i], b.bars.open[j]);
        let c = spread_of(spread.mode, beta, a.bars.close[i], b.bars.close[j]);
        bars.time.push(t);
        bars.open.push(o);
        bars.close.push(c);
        bars.high.push(o.max(c));
        bars.low.push(o.min(c));
        bars.volume.push(f64::NAN);
        if has_funding {
            let fb = b.bars.funding.get(j).copied().unwrap_or(0.0);
            let fa = a.bars.funding[i];
            bars.funding.push(match spread.mode {
                SpreadMode::BasisBps => fa,
                _ => fa - beta * if fb.is_nan() { 0.0 } else { fb },
            });
        }
    }
    if bars.time.len() < 2 {
        return Err("the two markets have no bars in common".into());
    }
    let closed = bars
        .time
        .iter()
        .filter(|&&t| t as u64 + interval.ms() <= now)
        .count();
    let name = format!(
        "{} {} {}",
        a.market["name"].as_str().unwrap_or(coin),
        match spread.mode {
            SpreadMode::Ratio => "/".to_string(),
            SpreadMode::Diff if beta == 1.0 => "-".to_string(),
            SpreadMode::Diff => format!("- {beta} x"),
            SpreadMode::BasisBps => "basis bps vs".to_string(),
        },
        b.market["name"].as_str().unwrap_or(&spread.leg_b)
    );
    let taker_bps = a.taker_bps + b.taker_bps;
    let builder_bps = a.builder_bps + b.builder_bps;
    let market = json!({
        "coin": coin,
        "name": name,
        "interval": interval,
        "spot": false,
        "complete": false,
        "taker_bps": taker_bps,
        "maker_bps": num(&a.market["maker_bps"]) + num(&b.market["maker_bps"]),
        "builder_bps": builder_bps,
        "fees_source": a.market["fees_source"],
        "recorded": null,
        "funding_rows": 0,
        "spread": { "leg_a": coin, "leg_b": spread.leg_b, "mode": spread.mode, "beta": beta,
                    "legs": [a.market, b.market] },
    });
    Ok(ScriptBars {
        bars,
        funding: Vec::new(),
        market,
        closed,
        taker_bps,
        builder_bps,
    })
}

/// The newest `count` bars of an imported file, as a market's would be: every bar closed, the
/// default fee rates (an imported file belongs to no market of the account).
fn load_imported(dir: &std::path::Path, id: &str, count: usize) -> Result<ScriptBars, String> {
    let (dataset, imported) = crate::import::load(dir, id)?;
    let n = imported.t.len();
    let from = n.saturating_sub(count.max(2));
    let cut = |v: &Vec<f64>| -> Vec<f64> {
        if v.len() == n {
            v[from..].to_vec()
        } else {
            Vec::new()
        }
    };
    let bars = Bars {
        time: imported.t[from..].to_vec(),
        open: imported.o[from..].to_vec(),
        high: imported.h[from..].to_vec(),
        low: imported.l[from..].to_vec(),
        close: imported.c[from..].to_vec(),
        volume: if imported.v.len() == n {
            cut(&imported.v)
        } else {
            vec![f64::NAN; n - from]
        },
        buy_vol: cut(&imported.buy),
        sell_vol: cut(&imported.sell),
        oi: cut(&imported.oi),
        funding: cut(&imported.funding),
        ..Bars::default()
    };
    let closed = bars.time.len();
    let (taker_bps, builder_bps) = (4.5, 0.0);
    let market = json!({
        "coin": dataset.id,
        "name": format!("{} (imported)", dataset.name),
        "interval": Value::Null,
        "interval_ms": dataset.interval_ms,
        "spot": false,
        "complete": from == 0,
        "taker_bps": taker_bps,
        "maker_bps": 1.5,
        "builder_bps": builder_bps,
        "fees_source": "default rates: an imported file belongs to no market of the account",
        "recorded": null,
        "funding_rows": 0,
        "imported": dataset,
    });
    Ok(ScriptBars {
        bars,
        funding: Vec::new(),
        market,
        closed,
        taker_bps,
        builder_bps,
    })
}

/// The bars of one market, of a spread when `spread` is given, or of an imported file when
/// `dataset` is (with the config folder it lives in).
async fn load_any(
    link: &DeskLink,
    coin: &str,
    spread: Option<&SpreadSpec>,
    interval: Interval,
    count: usize,
    now: u64,
    dataset: Option<(std::path::PathBuf, String)>,
) -> Result<ScriptBars, String> {
    if let Some((dir, id)) = dataset {
        return tokio::task::spawn_blocking(move || load_imported(&dir, &id, count))
            .await
            .map_err(|_| "the imported file could not be read".to_string())?;
    }
    match spread {
        Some(spread) => load_spread(link, coin, spread, interval, count, now).await,
        None => load_bars(link, coin, interval, count, now).await,
    }
}

/// The config folder and the dataset, when a request names one.
fn dataset_of(
    state: &Shared,
    id: &Option<String>,
) -> Result<Option<(std::path::PathBuf, String)>, String> {
    match id {
        None => Ok(None),
        Some(id) => {
            let dir = state
                .cfg
                .read()
                .map(|c| c.dir())
                .map_err(|_| "config lock poisoned".to_string())?;
            Ok(Some((dir, id.clone())))
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct RunBody {
    source: String,
    coin: String,
    interval: Interval,
    #[serde(default)]
    bars: Option<usize>,
    #[serde(default)]
    inputs: BTreeMap<String, f64>,
    /// a synthetic market of `coin` and another one
    #[serde(default)]
    spread: Option<SpreadSpec>,
    /// an imported file (`crate::import`) instead of a market: `coin`, `interval` and `spread`
    /// are then not read
    #[serde(default)]
    dataset: Option<String>,
}

fn bars_of(body: &RunBody) -> usize {
    body.bars
        .unwrap_or(DEFAULT_BARS)
        .clamp(MIN_BARS, SCRIPT_BARS_MAX)
}

/// The script's output with the bar times and what the data is.
fn output_answer(out: &kerf_script::Output, loaded: &ScriptBars) -> Result<Value, String> {
    let mut answer = serde_json::to_value(out).map_err(|e| e.to_string())?;
    answer["time"] = json!(loaded.bars.time);
    answer["market"] = loaded.market.clone();
    answer["closed"] = json!(loaded.closed.min(loaded.bars.len()));
    Ok(answer)
}

pub(crate) async fn script_run(State(state): State<Shared>, Json(body): Json<RunBody>) -> Response {
    reply(run(&state, body).await)
}

async fn run(state: &Shared, body: RunBody) -> Result<Value, String> {
    let count = bars_of(&body);
    let link = state.core.read().await.link("");
    let loaded = load_any(
        &link,
        &body.coin,
        body.spread.as_ref(),
        body.interval,
        count,
        now_ms(),
        dataset_of(state, &body.dataset)?,
    )
    .await?;
    let (source, inputs) = (body.source, body.inputs);
    tokio::task::spawn_blocking(move || {
        let out = kerf_script::run(&source, &loaded.bars, &inputs);
        output_answer(&out, &loaded)
    })
    .await
    .map_err(|_| "the script stopped unexpectedly".to_string())?
}

#[derive(Deserialize)]
pub(crate) struct BarsBody {
    coin: String,
    interval: Interval,
    #[serde(default)]
    bars: Option<usize>,
    #[serde(default)]
    spread: Option<SpreadSpec>,
    #[serde(default)]
    dataset: Option<String>,
}

/// A market's history as a script sees it (Bar Replay plays it): OHLCV, the recorded flow and
/// context (`null` where not recorded), the hourly funding and what the data is.
pub(crate) async fn script_bars(
    State(state): State<Shared>,
    Json(body): Json<BarsBody>,
) -> Response {
    let count = body
        .bars
        .unwrap_or(DEFAULT_BARS)
        .clamp(MIN_BARS, SCRIPT_BARS_MAX);
    let dataset = match dataset_of(&state, &body.dataset) {
        Ok(dataset) => dataset,
        Err(error) => return reply(Err(error)),
    };
    let link = state.core.read().await.link("");
    let loaded = match load_any(
        &link,
        &body.coin,
        body.spread.as_ref(),
        body.interval,
        count,
        now_ms(),
        dataset,
    )
    .await
    {
        Ok(loaded) => loaded,
        Err(error) => return reply(Err(error)),
    };
    let mut answer = match serde_json::to_value(&loaded.bars) {
        Ok(v) => v,
        Err(e) => return reply(Err(e.to_string())),
    };
    answer["market"] = loaded.market;
    answer["closed"] = json!(loaded.closed);
    reply(Ok(answer))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct BacktestSettings {
    order_usd: Option<f64>,
    initial_equity: Option<f64>,
    slippage_bps: Option<f64>,
    use_funding: Option<bool>,
    /// "account" (the account's taker fee and the builder fee) or "custom"
    fee_mode: Option<String>,
    taker_bps: Option<f64>,
    builder_bps: Option<f64>,
    stop_loss_pct: Option<f64>,
    take_profit_pct: Option<f64>,
}

#[derive(Deserialize)]
pub(crate) struct BacktestBody {
    #[serde(flatten)]
    run: RunBody,
    #[serde(default)]
    config: BacktestSettings,
}

fn in_range(value: Option<f64>, lo: f64, hi: f64, what: &str) -> Result<Option<f64>, String> {
    match value {
        Some(v) if !(v.is_finite() && v >= lo && v <= hi) => {
            Err(format!("{what} is {lo} to {hi}, not {v}"))
        }
        other => Ok(other),
    }
}

/// The backtest's settings from the page's, with the fees of the account unless custom ones are
/// given.
fn backtest_config(
    s: &BacktestSettings,
    taker_bps: f64,
    builder_bps: f64,
) -> Result<BacktestConfig, String> {
    let custom = match s.fee_mode.as_deref() {
        None | Some("account") => false,
        Some("custom") => true,
        Some(other) => {
            return Err(format!(
                "fee_mode is \"account\" or \"custom\", not {other:?}"
            ))
        }
    };
    let defaults = BacktestConfig::default();
    Ok(BacktestConfig {
        order_usd: in_range(s.order_usd, 10.0, 10_000_000.0, "the order size ($)")?,
        initial_equity: in_range(s.initial_equity, 10.0, 1e9, "the starting equity ($)")?
            .unwrap_or(defaults.initial_equity),
        taker_bps: if custom {
            in_range(s.taker_bps, 0.0, 100.0, "the taker fee (bps)")?.unwrap_or(taker_bps)
        } else {
            taker_bps
        },
        builder_bps: if custom {
            in_range(s.builder_bps, 0.0, 100.0, "the builder fee (bps)")?.unwrap_or(builder_bps)
        } else {
            builder_bps
        },
        slippage_bps: in_range(s.slippage_bps, 0.0, 500.0, "the slippage (bps)")?
            .unwrap_or(defaults.slippage_bps),
        use_funding: s.use_funding.unwrap_or(true),
        stop_loss_pct: in_range(s.stop_loss_pct, 0.01, 100.0, "the stop (%)")?,
        take_profit_pct: in_range(s.take_profit_pct, 0.01, 1_000.0, "the target (%)")?,
    })
}

pub(crate) async fn script_backtest(
    State(state): State<Shared>,
    Json(body): Json<BacktestBody>,
) -> Response {
    reply(backtest(&state, body).await)
}

/// A backtest from a JSON body (the MCP tool's way in): the same checks and the same answer as
/// `POST /api/script/backtest`.
pub(crate) async fn backtest_value(state: &Shared, body: Value) -> Result<Value, String> {
    let body: BacktestBody =
        serde_json::from_value(body).map_err(|e| format!("not a backtest request: {e}"))?;
    backtest(state, body).await
}

async fn backtest(state: &Shared, body: BacktestBody) -> Result<Value, String> {
    let count = bars_of(&body.run);
    let link = state.core.read().await.link("");
    let loaded = load_any(
        &link,
        &body.run.coin,
        body.run.spread.as_ref(),
        body.run.interval,
        count,
        now_ms(),
        dataset_of(state, &body.run.dataset)?,
    )
    .await?
    .closed_only();
    let cfg = backtest_config(&body.config, loaded.taker_bps, loaded.builder_bps)?;
    let (source, inputs) = (body.run.source, body.run.inputs);
    tokio::task::spawn_blocking(move || {
        let out = kerf_script::run(&source, &loaded.bars, &inputs);
        let output = output_answer(&out, &loaded)?;
        if !out.ok {
            return Ok(json!({ "output": output, "report": null }));
        }
        let report = kerf_script::backtest(
            &loaded.bars,
            &out.signals,
            &out.settings,
            &loaded.funding,
            &cfg,
        );
        let csv = kerf_script::trades_csv(&report);
        Ok(json!({ "output": output, "report": report, "csv": csv }))
    })
    .await
    .map_err(|_| "the backtest stopped unexpectedly".to_string())?
}

/// The built-in scripts and what the language knows, for the editor.
pub(crate) async fn script_library() -> Response {
    reply(Ok(json!({
        "library": kerf_script::library(),
        "functions": kerf_script::functions(),
        "series": kerf_script::series_names(),
        "statements": kerf_script::statements(),
        "schema_version": kerf_script::SCHEMA_VERSION,
        "limits": {
            "source_bytes": kerf_script::MAX_SOURCE_BYTES,
            "statements": kerf_script::MAX_STATEMENTS,
            "ops_per_bar": kerf_script::OPS_PER_BAR,
            "ops_fixed": kerf_script::OPS_FIXED,
            "plots": kerf_script::MAX_PLOTS,
            "bars": SCRIPT_BARS_MAX,
        },
    })))
}

async fn scripts_answer(
    work: impl FnOnce() -> Result<Vec<crate::scripts::SavedScript>, String> + Send + 'static,
) -> Response {
    let done = tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|_| Err("the scripts could not be read".into()));
    reply(done.map(|scripts| json!({ "scripts": scripts })))
}

pub(crate) async fn scripts_list(State(state): State<Shared>) -> Response {
    match config_dir(&state) {
        Ok(dir) => {
            scripts_answer(move || crate::scripts::list(&dir).map_err(|e| e.to_string())).await
        }
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
pub(crate) struct ScriptFileBody {
    name: String,
    #[serde(default)]
    source: String,
}

pub(crate) async fn scripts_save(
    State(state): State<Shared>,
    Json(body): Json<ScriptFileBody>,
) -> Response {
    match config_dir(&state) {
        Ok(dir) => {
            scripts_answer(move || crate::scripts::save(&dir, &body.name, &body.source)).await
        }
        Err(error) => reply(Err(error)),
    }
}

pub(crate) async fn scripts_remove(
    State(state): State<Shared>,
    Json(body): Json<ScriptFileBody>,
) -> Response {
    match config_dir(&state) {
        Ok(dir) => scripts_answer(move || crate::scripts::remove(&dir, &body.name)).await,
        Err(error) => reply(Err(error)),
    }
}

pub(crate) async fn strategies_list(State(state): State<Shared>) -> Response {
    reply(Ok(
        json!({ "strategies": crate::script_runner::views(&state.strategies).await }),
    ))
}

pub(crate) async fn strategy_start(
    State(state): State<Shared>,
    Strict(request): Strict<crate::script_runner::StartRequest>,
) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err("the desk is shutting down".into()));
    }
    let link = state.core.read().await.link("");
    reply(crate::script_runner::start_as(&state.strategies, link, request.body, request.mode).await)
}

asked! {
    StrategyStopBody,
    crate::script_runner::Limits,
}

impl Asked for crate::script_runner::StartRequest {
    fn keys() -> Vec<&'static str> {
        let mut keys = strict::fields_of::<crate::script_runner::StartBody>();
        keys.push("mode");
        keys
    }
    fn parts() -> Vec<strict::Part> {
        vec![("limits", strict::check::<crate::script_runner::Limits>)]
    }
}

#[derive(Deserialize)]
pub(crate) struct StrategyStopBody {
    id: u32,
    #[serde(default)]
    flatten: bool,
}

pub(crate) async fn strategy_stop(
    State(state): State<Shared>,
    Strict(body): Strict<StrategyStopBody>,
) -> Response {
    reply(crate::script_runner::stop(&state.strategies, body.id, body.flatten).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spreads_of_two_prices() {
        assert_eq!(spread_of(SpreadMode::Ratio, 1.0, 30.0, 150.0), 0.2);
        assert_eq!(spread_of(SpreadMode::Diff, 0.05, 3_000.0, 60_000.0), 0.0);
        assert!((spread_of(SpreadMode::BasisBps, 1.0, 100.1, 100.0) - 10.0).abs() < 1e-9);
        assert!(spread_of(SpreadMode::Ratio, 1.0, 1.0, 0.0).is_nan());
        let spec: SpreadSpec =
            serde_json::from_value(json!({ "leg_b": "SOL", "mode": "basis_bps" })).unwrap();
        assert_eq!(spec.mode, SpreadMode::BasisBps);
        assert!(spec.beta.is_none());
    }

    #[test]
    fn funding_and_coverage_by_bar() {
        let rows = [(3_600_000, 0.0001), (7_200_000, 0.0002)];
        // an hourly bar opening at 1h ends at 2h: the rate settled at 2h
        assert_eq!(funding_for(&rows, 7_200_000), 0.0002);
        assert_eq!(funding_for(&rows, 3_600_000), 0.0001);
        assert!(funding_for(&rows, 3_599_999).is_nan());
        // too old
        assert!(funding_for(&rows, 7_200_000 + 3 * 3_600_000).is_nan());
        let intervals = [(1_000, 5_000), (8_000, 20_000)];
        assert!(covered(&intervals, 1_000, 2_000));
        assert!(!covered(&intervals, 500, 2_000));
        assert!(!covered(&intervals, 4_000, 6_000));
        assert!(covered(&intervals, 8_000, 20_000));
    }

    #[test]
    fn backtest_fees_come_from_the_account_unless_custom() {
        let s = BacktestSettings::default();
        let cfg = backtest_config(&s, 4.0, 1.0).unwrap();
        assert_eq!((cfg.taker_bps, cfg.builder_bps), (4.0, 1.0));
        assert!(cfg.use_funding);
        let custom = BacktestSettings {
            fee_mode: Some("custom".into()),
            taker_bps: Some(2.5),
            builder_bps: Some(0.0),
            ..BacktestSettings::default()
        };
        let cfg = backtest_config(&custom, 4.0, 1.0).unwrap();
        assert_eq!((cfg.taker_bps, cfg.builder_bps), (2.5, 0.0));
        // custom fees are ignored in account mode
        let ignored = BacktestSettings {
            taker_bps: Some(0.0),
            ..BacktestSettings::default()
        };
        assert_eq!(backtest_config(&ignored, 4.0, 1.0).unwrap().taker_bps, 4.0);
        let bad = BacktestSettings {
            slippage_bps: Some(9_000.0),
            ..BacktestSettings::default()
        };
        assert!(backtest_config(&bad, 4.0, 1.0)
            .unwrap_err()
            .contains("slippage"));
        let mode = BacktestSettings {
            fee_mode: Some("free".into()),
            ..BacktestSettings::default()
        };
        assert!(backtest_config(&mode, 4.0, 1.0).is_err());
    }
}
