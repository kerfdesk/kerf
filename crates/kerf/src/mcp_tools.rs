//! The tools of the MCP server (`crate::mcp`). Each one reads what the desk already has: the
//! core's view of a market, the recording, X-Ray, the Execution Journal, the positions. None of
//! them can place, change or cancel an order; `run_script_backtest` only runs a script over
//! history.

use serde_json::{json, Map, Value};

use crate::api::Shared;
use crate::core::ApiRequest;
use crate::mcp::ToolSpec;
use hl_core::candles::Interval;
use hl_core::now_ms;

pub static TOOLS: [ToolSpec; 6] = [
    ToolSpec {
        name: "get_market_microstructure",
        title: "Market microstructure",
        description: "The live order book of one Hyperliquid market as KERF computes it: mid, spread, the top levels with their size, \
the weighted book imbalance (OBI, -1 all asks .. +1 all bids, levels weighted by distance from the mid), VPIN (how one-sided the \
aggressive flow is over the last buckets of volume, 0..1), the latest absorptions (aggressive volume held at the best bid or ask), \
mark, oracle, funding and open interest. A market the desk does not follow yet is followed for 10 minutes from the first call: \
VPIN then needs about a minute of trades.",
        schema: schema_microstructure,
        backtest: false,
    },
    ToolSpec {
        name: "get_orderflow_profile",
        title: "Order flow profile",
        description: "The order flow KERF recorded for one market over the last minutes: aggressive buying and selling, the cumulative \
delta by minute, the volume profile (point of control, 70% value area, the heaviest levels with their delta) and the open interest \
profile (new longs, new shorts, longs closing, shorts closing by price). Computed only from the desk's own recording: where it was \
not recording there is no data, and the coverage says so.",
        schema: schema_orderflow,
        backtest: false,
    },
    ToolSpec {
        name: "get_whale_activity",
        title: "Whale activity (X-Ray)",
        description: "The large taker orders X-Ray saw with the account behind each and what it did with its position (OPEN, ADD or \
CLOSE LONG / SHORT, FLIP, LIQUIDATION; 'est.' until the account was read again), the large accounts found with their positions and \
liquidation prices, and the liquidation zones of the positions read. Only the accounts X-Ray read: not the whole market.",
        schema: schema_whales,
        backtest: false,
    },
    ToolSpec {
        name: "analyze_trade_journal",
        title: "Trade journal analytics",
        description: "The Execution Journal of this desk over a range: realized P&L, fees and builder fees, win rate, profit factor, \
expectancy, drawdown, the equity curve, the P&L by day and by market, and the execution quality (maker share, markouts).",
        schema: schema_journal,
        backtest: false,
    },
    ToolSpec {
        name: "get_portfolio_risk",
        title: "Portfolio risk",
        description: "The account's risk now: equity, margin in use, every position with its size, notional, entry, mark, unrealized \
P&L, liquidation price and distance, its exchange stop and take-profit, what works orders on it, and a stress test of every mark \
moved by -20% to +20%.",
        schema: schema_risk,
        backtest: false,
    },
    ToolSpec {
        name: "run_script_backtest",
        title: "Backtest a KERF Script",
        description: "Runs a KERF Script strategy over a market's Hyperliquid candles (and the recorded flow where the desk has it) and \
answers the backtest: trades, net P&L after fees and funding, win rate, profit factor, drawdown and the script's errors. History \
only: it never places an order.",
        schema: schema_backtest,
        backtest: true,
    },
];

fn schema_microstructure() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "the market as Hyperliquid names it: BTC, ETH, HYPE, xyz:NVDA, kPEPE, HYPE/USDC" },
            "levels": { "type": "integer", "minimum": 1, "maximum": 20, "default": 10, "description": "book levels a side" }
        },
        "required": ["coin"],
        "additionalProperties": false
    })
}

fn schema_orderflow() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string" },
            "minutes": { "type": "integer", "minimum": 5, "maximum": 1440, "default": 60 },
            "bucket": { "type": "number", "exclusiveMinimum": 0, "description": "price step of the profiles (default about 5 bps of the price)" }
        },
        "required": ["coin"],
        "additionalProperties": false
    })
}

fn schema_whales() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "a market (default: the one selected in the desk)" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
            "min_usd": { "type": "number", "minimum": 0, "description": "only orders at least this large" }
        },
        "additionalProperties": false
    })
}

fn schema_journal() -> Value {
    json!({
        "type": "object",
        "properties": {
            "range": { "type": "string", "enum": ["session", "7d", "30d", "all"], "default": "30d" },
            "coin": { "type": "string", "description": "also answer this market's row of the per-market table" }
        },
        "additionalProperties": false
    })
}

fn schema_risk() -> Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

fn schema_backtest() -> Value {
    json!({
        "type": "object",
        "properties": {
            "source": { "type": "string", "description": "the KERF Script (docs/kerf-script.md)" },
            "coin": { "type": "string" },
            "interval": { "type": "string", "enum": ["1m", "5m", "15m", "30m", "1h", "4h"], "default": "15m" },
            "bars": { "type": "integer", "minimum": 50, "maximum": 5000, "default": 500 },
            "inputs": { "type": "object", "additionalProperties": { "type": "number" } },
            "config": {
                "type": "object",
                "properties": {
                    "order_usd": { "type": "number" },
                    "initial_equity": { "type": "number" },
                    "slippage_bps": { "type": "number" },
                    "use_funding": { "type": "boolean" },
                    "stop_loss_pct": { "type": "number" },
                    "take_profit_pct": { "type": "number" }
                },
                "additionalProperties": false
            }
        },
        "required": ["source", "coin"],
        "additionalProperties": false
    })
}

/// The arguments a tool takes; anything else is refused by name.
fn only(args: &Value, allowed: &[&str]) -> Result<(), String> {
    if let Some(map) = args.as_object() {
        if let Some(key) = map.keys().find(|k| !allowed.contains(&k.as_str())) {
            return Err(format!(
                "unknown argument '{key}' (this tool takes: {})",
                allowed.join(", ")
            ));
        }
    }
    Ok(())
}

fn coin_arg(args: &Value, required: bool) -> Result<Option<String>, String> {
    match &args["coin"] {
        Value::Null if !required => Ok(None),
        Value::String(s) if !s.trim().is_empty() && s.len() <= 40 => Ok(Some(s.trim().to_string())),
        _ => Err("coin is a market name such as BTC, ETH or xyz:NVDA".into()),
    }
}

fn int_arg(args: &Value, key: &str, lo: u64, hi: u64, default: u64) -> Result<u64, String> {
    match &args[key] {
        Value::Null => Ok(default),
        v => v
            .as_u64()
            .filter(|n| (lo..=hi).contains(n))
            .ok_or_else(|| format!("{key} is a whole number from {lo} to {hi}")),
    }
}

fn num_arg(args: &Value, key: &str, lo: f64) -> Result<Option<f64>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        v => v
            .as_f64()
            .filter(|n| n.is_finite() && *n >= lo)
            .map(Some)
            .ok_or_else(|| format!("{key} is a number of at least {lo}")),
    }
}

/// Runs a tool by name.
pub async fn call(state: &Shared, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "get_market_microstructure" => {
            only(args, &["coin", "levels"])?;
            let coin = coin_arg(args, true)?.unwrap_or_default();
            let levels = int_arg(args, "levels", 1, 20, 10)? as usize;
            core(state, ApiRequest::McpMarket { coin, levels }).await
        }
        "get_orderflow_profile" => {
            only(args, &["coin", "minutes", "bucket"])?;
            let coin = coin_arg(args, true)?.unwrap_or_default();
            let minutes = int_arg(args, "minutes", 5, 1_440, 60)?;
            let bucket = num_arg(args, "bucket", f64::MIN_POSITIVE)?;
            orderflow(state, coin, minutes, bucket).await
        }
        "get_whale_activity" => {
            only(args, &["coin", "limit", "min_usd"])?;
            let coin = coin_arg(args, false)?;
            let limit = int_arg(args, "limit", 1, 100, 20)? as usize;
            let min_usd = num_arg(args, "min_usd", 0.0)?.unwrap_or(0.0);
            core(
                state,
                ApiRequest::McpWhales {
                    coin,
                    limit,
                    min_usd,
                },
            )
            .await
        }
        "analyze_trade_journal" => {
            only(args, &["range", "coin"])?;
            let range = match &args["range"] {
                Value::Null => "30d".to_string(),
                Value::String(s) => s.clone(),
                _ => return Err("range is session, 7d, 30d or all".into()),
            };
            let coin = coin_arg(args, false)?;
            journal(state, &range, coin).await
        }
        "get_portfolio_risk" => {
            only(args, &[])?;
            core(state, ApiRequest::McpRisk).await
        }
        "run_script_backtest" => {
            only(
                args,
                &["source", "coin", "interval", "bars", "inputs", "config"],
            )?;
            backtest(state, args).await
        }
        other => Err(format!("there is no tool {other:?}")),
    }
}

async fn core(state: &Shared, request: ApiRequest) -> Result<Value, String> {
    state.core.read().await.request(request).await
}

/// A round price step of about 5 bps of `px`, not under the tick.
pub fn profile_bucket(px: f64, tick: f64) -> f64 {
    if !(px.is_finite() && px > 0.0) {
        return tick.max(f64::MIN_POSITIVE);
    }
    let raw = px * 0.000_5;
    let power = 10f64.powf(raw.log10().floor());
    let step = [1.0, 2.0, 2.5, 5.0, 10.0]
        .iter()
        .map(|m| m * power)
        .find(|s| *s >= raw)
        .unwrap_or(10.0 * power);
    if tick > 0.0 {
        (step / tick).round().max(1.0) * tick
    } else {
        step
    }
}

/// The point of control and the 70% value area of a profile `[level, buy, sell]`.
pub fn value_area(profile: &[(f64, f64, f64)], bucket: f64) -> Option<(f64, f64, f64)> {
    let volumes: Vec<f64> = profile.iter().map(|(_, b, s)| b + s).collect();
    let total: f64 = volumes.iter().sum();
    if profile.is_empty() || total <= 0.0 {
        return None;
    }
    let poc = volumes
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(i, _)| i)?;
    let (mut lo, mut hi, mut inside) = (poc, poc, volumes[poc]);
    while inside < total * 0.7 && (lo > 0 || hi + 1 < volumes.len()) {
        let below = if lo > 0 { volumes[lo - 1] } else { -1.0 };
        let above = if hi + 1 < volumes.len() {
            volumes[hi + 1]
        } else {
            -1.0
        };
        if above >= below {
            hi += 1;
            inside += above;
        } else {
            lo -= 1;
            inside += below;
        }
    }
    Some((
        profile[poc].0 + bucket / 2.0,
        profile[lo].0,
        profile[hi].0 + bucket,
    ))
}

async fn orderflow(
    state: &Shared,
    coin: String,
    minutes: u64,
    bucket: Option<f64>,
) -> Result<Value, String> {
    let market = core(
        state,
        ApiRequest::McpMarket {
            coin: coin.clone(),
            levels: 1,
        },
    )
    .await?;
    let (dir, live) = crate::api::record_place(state).await?;
    let mid = market["mid"].as_f64().unwrap_or(f64::NAN);
    let tick = market["tick"].as_f64().unwrap_or(0.0);
    let bucket = bucket.unwrap_or_else(|| profile_bucket(mid, tick));
    let to = now_ms();
    let from = to.saturating_sub(minutes * 60_000);
    let name = coin.clone();
    let (flow, oi) = tokio::task::spawn_blocking(move || {
        (
            crate::recorder::read_flow(&dir, &name, from, to, 60_000, bucket, live),
            crate::recorder::read_oi_profile(&dir, &name, from, to, bucket, live),
        )
    })
    .await
    .map_err(|_| "the recording could not be read".to_string())?;
    let flow = flow.map_err(|e| format!("the recording could not be read: {e}"))?;
    let (buy, sell, buy_usd, sell_usd, trades) =
        flow.bars
            .iter()
            .fold((0.0, 0.0, 0.0, 0.0, 0u64), |(b, s, bu, su, n), bar| {
                (
                    b + bar.buy,
                    s + bar.sell,
                    bu + bar.buy_usd,
                    su + bar.sell_usd,
                    n + bar.trades,
                )
            });
    let mut cvd = 0.0;
    let cvd_by_minute: Vec<Value> = flow
        .bars
        .iter()
        .map(|bar| {
            cvd += bar.buy - bar.sell;
            json!([bar.t_ms, round(cvd, 6)])
        })
        .collect();
    let covered: u64 = flow
        .coverage
        .intervals
        .iter()
        .map(|(a, b)| b.min(&to).saturating_sub(*a.max(&from)))
        .sum();
    let mut heavy: Vec<&(f64, f64, f64)> = flow.profile.iter().collect();
    heavy.sort_by(|a, b| (b.1 + b.2).total_cmp(&(a.1 + a.2)));
    let levels: Vec<Value> = heavy
        .iter()
        .take(12)
        .map(|(level, b, s)| {
            json!({ "level": level, "buy": round(*b, 6), "sell": round(*s, 6), "delta": round(b - s, 6) })
        })
        .collect();
    let area = value_area(&flow.profile, bucket);
    let oi = match oi {
        Ok(read) => {
            let t = &read.totals;
            let mut by_net: Vec<&crate::recorder::OiLevel> = read.levels.iter().collect();
            by_net.sort_by(|a, b| {
                let net = |l: &crate::recorder::OiLevel| {
                    (l.new_longs - l.longs_closing).abs() + (l.new_shorts - l.shorts_closing).abs()
                };
                net(b).total_cmp(&net(a))
            });
            json!({
                "new_longs": round(t.new_longs, 6),
                "new_shorts": round(t.new_shorts, 6),
                "longs_closing": round(t.longs_closing, 6),
                "shorts_closing": round(t.shorts_closing, 6),
                "net_longs": round(t.new_longs - t.longs_closing, 6),
                "net_shorts": round(t.new_shorts - t.shorts_closing, 6),
                "unplaced_oi": round(read.unplaced_oi, 6),
                "intervals": read.intervals,
                "skipped_intervals": read.skipped,
                "levels": by_net.iter().take(8).map(|l| json!({
                    "level": l.level,
                    "new_longs": round(l.new_longs, 6),
                    "new_shorts": round(l.new_shorts, 6),
                    "longs_closing": round(l.longs_closing, 6),
                    "shorts_closing": round(l.shorts_closing, 6),
                })).collect::<Vec<_>>(),
                "units": "coins",
            })
        }
        Err(e) => json!({ "error": e.to_string() }),
    };
    Ok(json!({
        "coin": coin,
        "from_ms": from,
        "to_ms": to,
        "bucket": bucket,
        "mid": market["mid"],
        "totals": {
            "buy": round(buy, 6),
            "sell": round(sell, 6),
            "delta": round(buy - sell, 6),
            "buy_usd": round(buy_usd, 2),
            "sell_usd": round(sell_usd, 2),
            "delta_usd": round(buy_usd - sell_usd, 2),
            "trades": trades,
            "units": "coins and USD",
        },
        "cvd_by_minute": cvd_by_minute,
        "volume_profile": {
            "poc": area.map(|a| a.0),
            "value_area_low": area.map(|a| a.1),
            "value_area_high": area.map(|a| a.2),
            "heaviest_levels": levels,
        },
        "open_interest_profile": oi,
        "coverage": {
            "recorded_share": if to > from { round(covered as f64 / (to - from) as f64, 3) } else { 0.0 },
            "intervals": flow.coverage.intervals,
            "first_record_ms": flow.coverage.first_ms,
            "dropped_records": flow.dropped,
            "truncated": flow.truncated,
        },
        "note": "from this desk's own recording of Hyperliquid's trades and open interest; where it was not recording there is no data",
    }))
}

async fn journal(state: &Shared, range: &str, coin: Option<String>) -> Result<Value, String> {
    let (info, data, range, from_ms) = crate::api::read_journal(state, Some(range)).await?;
    let report = crate::analytics::analytics(&data, from_ms, now_ms());
    let summary = data.summary(range, from_ms, info["dropped"].as_u64().unwrap_or(0));
    let mut answer = json!({
        "range": range.as_str(),
        "network": info["network"],
        "mode": info["mode"],
        "analytics": serde_json::to_value(report).map_err(|e| e.to_string())?,
        "by_market": serde_json::to_value(&summary).map_err(|e| e.to_string())?,
        "skipped_lines": data.skipped_lines,
    });
    if let Some(coin) = coin {
        let row = answer["by_market"]["rows"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["coin"] == coin.as_str()))
            .cloned();
        answer["market"] = row.unwrap_or_else(
            || json!({ "coin": coin, "note": "no fills of this market in the range" }),
        );
    }
    Ok(answer)
}

async fn backtest(state: &Shared, args: &Value) -> Result<Value, String> {
    let interval = match args["interval"].as_str().unwrap_or("15m") {
        "1m" => Interval::M1,
        "5m" => Interval::M5,
        "15m" => Interval::M15,
        "30m" => Interval::M30,
        "1h" => Interval::H1,
        "4h" => Interval::H4,
        other => {
            return Err(format!(
                "interval is 1m, 5m, 15m, 30m, 1h or 4h, not {other}"
            ))
        }
    };
    let source = args["source"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("source is the script's text")?;
    let coin = coin_arg(args, true)?.unwrap_or_default();
    let bars = int_arg(args, "bars", 50, 5_000, 500)?;
    let mut body = Map::new();
    body.insert("source".into(), json!(source));
    body.insert("coin".into(), json!(coin));
    body.insert("interval".into(), json!(interval));
    body.insert("bars".into(), json!(bars));
    if !args["inputs"].is_null() {
        body.insert("inputs".into(), args["inputs"].clone());
    }
    if !args["config"].is_null() {
        body.insert("config".into(), args["config"].clone());
    }
    let answer = crate::api::script_api::backtest_value(state, Value::Object(body)).await?;
    let mut report = answer["report"].clone();
    // the trade list is long: the totals carry the answer, the first trades show the shape
    if let Some(trades) = report.get_mut("trades").and_then(Value::as_array_mut) {
        let total = trades.len();
        trades.truncate(25);
        report["trades_shown"] = json!(trades.len());
        report["trades_total"] = json!(total);
    }
    for key in ["equity", "curve", "drawdown_curve"] {
        if let Some(series) = report.get_mut(key).and_then(Value::as_array_mut) {
            thin(series, 200);
        }
    }
    Ok(json!({
        "market": answer["output"]["market"],
        "ok": answer["output"]["ok"],
        "errors": answer["output"]["error"],
        "settings": answer["output"]["settings"],
        "report": report,
        "note": "a backtest over history: it placed no order",
    }))
}

fn round(value: f64, digits: i32) -> f64 {
    let p = 10f64.powi(digits);
    (value * p).round() / p
}

/// Keeps at most `keep` evenly spaced points of a series, the last one always.
fn thin(series: &mut Vec<Value>, keep: usize) {
    if series.len() <= keep || keep < 2 {
        return;
    }
    let n = series.len();
    let picked: Vec<Value> = (0..keep)
        .map(|i| series[i * (n - 1) / (keep - 1)].clone())
        .collect();
    *series = picked;
}

/// Cuts a tool's answer down to about `max_bytes`: the longest arrays are halved, newest or first
/// rows kept, until it fits, and the answer says it was cut.
pub fn fit(mut value: Value, max_bytes: usize) -> Value {
    let mut cut = false;
    for _ in 0..24 {
        if value.to_string().len() <= max_bytes {
            break;
        }
        if !halve_longest(&mut value) {
            break;
        }
        cut = true;
    }
    if cut {
        if let Some(map) = value.as_object_mut() {
            map.insert(
                "cut".into(),
                json!("the answer was longer than 256 KiB: the longest lists were shortened"),
            );
        }
    }
    value
}

fn longest(value: &mut Value) -> Option<&mut Vec<Value>> {
    let mut best: Option<&mut Vec<Value>> = None;
    let mut best_len = 1;
    let mut stack: Vec<&mut Value> = vec![value];
    while let Some(v) = stack.pop() {
        match v {
            Value::Array(items) => {
                if items.len() > best_len {
                    best_len = items.len();
                    best = Some(items);
                } else {
                    stack.extend(items.iter_mut());
                }
            }
            Value::Object(map) => stack.extend(map.values_mut()),
            _ => {}
        }
    }
    best
}

fn halve_longest(value: &mut Value) -> bool {
    match longest(value) {
        Some(items) => {
            let keep = items.len() / 2;
            items.truncate(keep.max(1));
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_steps_are_round_and_on_the_tick() {
        let near = |a: f64, b: f64| (a - b).abs() <= b.abs() * 1e-9;
        // 5 bps of 60,000 is 30: the next round step is 50
        assert!(near(profile_bucket(60_000.0, 1.0), 50.0));
        assert!(near(profile_bucket(3_000.0, 0.1), 2.0));
        assert!(near(profile_bucket(25.0, 0.001), 0.02));
        assert!(near(profile_bucket(0.0036, 0.000001), 0.000002));
        // never under the tick
        assert!(near(profile_bucket(25.0, 0.05), 0.05));
        assert!(near(profile_bucket(f64::NAN, 0.5), 0.5));
    }

    #[test]
    fn the_value_area_grows_from_the_point_of_control() {
        let profile = vec![
            (100.0, 1.0, 0.0),
            (101.0, 2.0, 2.0),
            (102.0, 10.0, 10.0),
            (103.0, 3.0, 3.0),
            (104.0, 1.0, 0.0),
        ];
        let (poc, lo, hi) = value_area(&profile, 1.0).unwrap();
        assert_eq!(poc, 102.5);
        // 20 of 32 at the POC, then the heavier neighbour (6 above against 4 below): 26 >= 70 %
        assert_eq!((lo, hi), (102.0, 104.0));
        assert!(value_area(&[], 1.0).is_none());
    }

    #[test]
    fn arguments_are_checked_by_name_and_range() {
        assert!(only(&json!({"coin": "BTC"}), &["coin"]).is_ok());
        assert!(only(&json!({"coin": "BTC", "x": 1}), &["coin"])
            .unwrap_err()
            .contains("unknown argument 'x'"));
        assert_eq!(
            coin_arg(&json!({"coin": " BTC "}), true)
                .unwrap()
                .as_deref(),
            Some("BTC")
        );
        assert!(coin_arg(&json!({}), true).is_err());
        assert_eq!(coin_arg(&json!({}), false).unwrap(), None);
        assert_eq!(int_arg(&json!({}), "limit", 1, 100, 20).unwrap(), 20);
        assert!(int_arg(&json!({"limit": 0}), "limit", 1, 100, 20).is_err());
        assert!(int_arg(&json!({"limit": 2.5}), "limit", 1, 100, 20).is_err());
        assert!(num_arg(&json!({"min_usd": -1}), "min_usd", 0.0).is_err());
    }

    #[test]
    fn long_answers_are_cut_and_say_so() {
        let rows: Vec<Value> = (0..10_000)
            .map(|i| json!({"i": i, "text": "x".repeat(40)}))
            .collect();
        let fitted = fit(json!({"rows": rows, "keep": "me"}), 64 * 1024);
        assert!(fitted.to_string().len() <= 64 * 1024);
        assert_eq!(fitted["keep"], "me");
        assert!(fitted["cut"].as_str().unwrap().contains("shortened"));
        let small = fit(json!({"a": [1, 2, 3]}), 1024);
        assert!(small.get("cut").is_none());
        let mut series: Vec<Value> = (0..1_000).map(|i| json!(i)).collect();
        thin(&mut series, 200);
        assert_eq!(series.len(), 200);
        assert_eq!(
            (series[0].clone(), series[199].clone()),
            (json!(0), json!(999))
        );
    }

    /// The lock on a "writing" MCP. Switching read-only off offers exactly one more tool, the
    /// backtest, and nothing that reaches the exchange: no tool is named for, described as, or
    /// takes the arguments of an order, a cancel, a close or a change of settings. There is no
    /// order path for an MCP client to raise a limit on - the notional of what it can trade is
    /// zero whatever the switches say, and no request of MCP or the local API can change that
    /// (a tool is code in this file, not configuration).
    #[test]
    fn no_tool_can_trade_or_change_the_desk_whatever_the_switches_say() {
        let names: Vec<&str> = TOOLS.iter().map(|t| t.name).collect();
        assert_eq!(
            names,
            [
                "get_market_microstructure",
                "get_orderflow_profile",
                "get_whale_activity",
                "analyze_trade_journal",
                "get_portfolio_risk",
                "run_script_backtest",
            ],
            "a new tool: check that it cannot trade, then add it here"
        );
        let trading = [
            "order_",
            "orders",
            "cancel",
            "place",
            "modify",
            "flatten",
            "close_position",
            "leverage",
            "withdraw",
            "transfer",
            "approve",
            "set_",
            "start_",
            "stop_",
            "arm",
        ];
        for tool in &TOOLS {
            for word in trading {
                assert!(!tool.name.contains(word), "{}: {word}", tool.name);
            }
            // only reads of the desk, or (the backtest) nothing of it at all
            assert!(
                tool.name.starts_with("get_") || tool.name.starts_with("analyze_") || tool.backtest,
                "{}",
                tool.name
            );
            let schema = (tool.schema)().to_string().to_lowercase();
            for argument in [
                "\"size\"",
                "\"notional",
                "\"side\"",
                "\"reduce_only\"",
                "\"limit_px\"",
                "\"leverage\"",
            ] {
                assert!(
                    tool.backtest || !schema.contains(argument),
                    "{} takes {argument}",
                    tool.name
                );
            }
        }
        // the only requests a tool sends to the core are reads
        let source = include_str!("mcp_tools.rs");
        let body = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
        let mut requests: Vec<&str> = body
            .match_indices("ApiRequest::")
            .map(|(at, _)| {
                let rest = &body[at + "ApiRequest::".len()..];
                &rest[..rest
                    .find(|c: char| !c.is_alphanumeric())
                    .unwrap_or(rest.len())]
            })
            .collect();
        requests.sort_unstable();
        requests.dedup();
        assert_eq!(requests, ["McpMarket", "McpRisk", "McpWhales"]);
    }

    #[test]
    fn every_tool_has_a_closed_schema_and_says_it_does_not_trade() {
        for tool in &TOOLS {
            let schema = (tool.schema)();
            assert_eq!(schema["type"], "object", "{}", tool.name);
            assert_eq!(schema["additionalProperties"], false, "{}", tool.name);
            assert!(!tool.description.to_lowercase().contains("place an order") || tool.backtest);
        }
        assert_eq!(TOOLS.iter().filter(|t| t.backtest).count(), 1);
    }
}
