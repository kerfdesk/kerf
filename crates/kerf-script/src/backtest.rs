// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Turning a script's signals into trades over the same bars.
//!
//! A signal raised on a bar's close is filled at the next bar's open, with the taker and builder
//! fees and the slippage against the order. Stop-loss and take-profit levels are checked against
//! each bar's high and low; when both are inside one bar the stop is taken (the order a bar
//! cannot show is assumed to be the worse one). Funding is charged at every hour boundary the
//! position is held over, at the rate of that hour: a long pays a positive rate. One position at
//! a time; an entry against the open position closes it and opens the other side.

use serde::{Deserialize, Serialize};

use crate::{time, Bars, Settings, Signals};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct BacktestConfig {
    /// notional of each entry; the script's `order_usd` when not given
    pub order_usd: Option<f64>,
    pub initial_equity: f64,
    /// the exchange's taker fee, bps
    pub taker_bps: f64,
    /// the builder fee on every fill, bps
    pub builder_bps: f64,
    /// price given up on every fill, bps against the order
    pub slippage_bps: f64,
    pub use_funding: bool,
    /// override the script's stop and target, percent from the entry
    pub stop_loss_pct: Option<f64>,
    pub take_profit_pct: Option<f64>,
}

impl Default for BacktestConfig {
    fn default() -> Self {
        BacktestConfig {
            order_usd: None,
            initial_equity: 1_000.0,
            taker_bps: 4.5,
            builder_bps: 0.0,
            slippage_bps: 2.0,
            use_funding: true,
            stop_loss_pct: None,
            take_profit_pct: None,
        }
    }
}

/// One hour's funding rate (fundingHistory): `time` in ms, `rate` per hour (0.0001 = 1 bp).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FundingRate {
    pub time: i64,
    pub rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Trade {
    /// "long" or "short"
    pub side: String,
    pub entry_ms: i64,
    pub entry_px: f64,
    pub exit_ms: i64,
    pub exit_px: f64,
    pub size: f64,
    /// after fees and funding
    pub pnl: f64,
    pub fees: f64,
    /// funding received (negative when paid)
    pub funding: f64,
    pub bars_held: usize,
    pub entry_bar: usize,
    pub exit_bar: usize,
    /// "signal", "reverse", "stop", "take_profit" or "end"
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Metrics {
    pub net_pnl: f64,
    pub gross_pnl: f64,
    pub fees: f64,
    pub funding: f64,
    pub max_drawdown: f64,
    pub max_drawdown_pct: f64,
    pub sharpe: f64,
    pub sortino: f64,
    /// gross wins over gross losses; `None` without a losing trade
    pub profit_factor: Option<f64>,
    pub win_rate: f64,
    pub trades: usize,
    pub avg_bars_held: f64,
    pub avg_hold_ms: f64,
    pub exposure_pct: f64,
    pub return_pct: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub trades: Vec<Trade>,
    /// `[time, equity]` at each bar's close
    pub equity: Vec<(i64, f64)>,
    /// `[time, equity below its peak]` (0 or negative)
    pub drawdown: Vec<(i64, f64)>,
    pub metrics: Metrics,
    pub config: BacktestConfig,
    pub order_usd: f64,
    pub stop_loss_pct: Option<f64>,
    pub take_profit_pct: Option<f64>,
}

/// Hour boundaries charged between two bars at most (400 days).
const MAX_FUNDING_HOURS: i64 = 24 * 400;

struct Open {
    long: bool,
    size: f64,
    entry_px: f64,
    entry_bar: usize,
    entry_ms: i64,
    fees: f64,
    funding: f64,
    /// the last hour boundary already charged
    charged_to: i64,
}

fn exit_fill(px: f64, long: bool, slip: f64) -> f64 {
    if long {
        px * (1.0 - slip)
    } else {
        px * (1.0 + slip)
    }
}

/// The funding rate in force at `t` (the last rate at or before it).
fn rate_at(funding: &[FundingRate], t: i64) -> Option<f64> {
    let i = funding.partition_point(|f| f.time <= t);
    if i == 0 {
        return None;
    }
    let f = funding[i - 1];
    // a rate older than a day is not taken for this hour
    (t - f.time < time::DAY_MS).then_some(f.rate)
}

/// Runs the signals of a script over the bars.
pub fn backtest(
    bars: &Bars,
    signals: &Signals,
    settings: &Settings,
    funding: &[FundingRate],
    config: &BacktestConfig,
) -> Report {
    let n = bars.len();
    let order_usd = config
        .order_usd
        .or(settings.order_usd)
        .unwrap_or(100.0)
        .max(0.0);
    let stop = config.stop_loss_pct.or(settings.stop_loss_pct);
    let target = config.take_profit_pct.or(settings.take_profit_pct);
    let fee = (config.taker_bps + config.builder_bps).max(0.0) / 10_000.0;
    let slip = config.slippage_bps.max(0.0) / 10_000.0;
    let mut funding = funding.to_vec();
    funding.sort_by_key(|f| f.time);

    let mark = |list: &[usize]| {
        let mut on = vec![false; n];
        for &i in list {
            if i < n {
                on[i] = true;
            }
        }
        on
    };
    let (enter_long, exit_long) = (mark(&signals.enter_long), mark(&signals.exit_long));
    let (enter_short, exit_short) = (mark(&signals.enter_short), mark(&signals.exit_short));

    let mut trades: Vec<Trade> = Vec::new();
    let mut open: Option<Open> = None;
    let mut realized = 0.0;
    let mut equity = Vec::with_capacity(n);
    let mut bars_in = 0usize;

    let close = |o: Open, bar: usize, ms: i64, px: f64, reason: &str, trades: &mut Vec<Trade>| {
        let exit_px = exit_fill(px, o.long, slip);
        let fees = o.fees + o.size * exit_px * fee;
        let gross = if o.long {
            (exit_px - o.entry_px) * o.size
        } else {
            (o.entry_px - exit_px) * o.size
        };
        let pnl = gross - fees + o.funding;
        trades.push(Trade {
            side: if o.long { "long" } else { "short" }.into(),
            entry_ms: o.entry_ms,
            entry_px: o.entry_px,
            exit_ms: ms,
            exit_px,
            size: o.size,
            pnl,
            fees,
            funding: o.funding,
            bars_held: bar - o.entry_bar,
            entry_bar: o.entry_bar,
            exit_bar: bar,
            reason: reason.into(),
        });
        pnl
    };

    for i in 0..n {
        let (t, open_px) = (bars.time[i], bars.open[i]);
        // 1. what the previous bar's close asked for, at this bar's open
        if i > 0 && open_px.is_finite() && open_px > 0.0 {
            let p = i - 1;
            let wants_long = enter_long[p] && !enter_short[p];
            let wants_short = enter_short[p] && !enter_long[p];
            if let Some(o) = open.take() {
                let reverse = (o.long && wants_short) || (!o.long && wants_long);
                let exit = (o.long && exit_long[p]) || (!o.long && exit_short[p]);
                if reverse || exit {
                    let reason = if exit { "signal" } else { "reverse" };
                    realized += close(o, i, t, open_px, reason, &mut trades);
                } else {
                    open = Some(o);
                }
            }
            if open.is_none() && (wants_long || wants_short) && order_usd > 0.0 {
                let long = wants_long;
                // an exit and a new entry on one bar: the exit wins for that side
                let blocked = (long && exit_long[p]) || (!long && exit_short[p]);
                if !blocked {
                    let entry_px = if long {
                        open_px * (1.0 + slip)
                    } else {
                        open_px * (1.0 - slip)
                    };
                    let size = order_usd / entry_px;
                    open = Some(Open {
                        long,
                        size,
                        entry_px,
                        entry_bar: i,
                        entry_ms: t,
                        fees: size * entry_px * fee,
                        funding: 0.0,
                        charged_to: t,
                    });
                }
            }
        }
        // 2. the stop and the target inside this bar
        if let Some(o) = open.take() {
            let (hi, lo) = (bars.high[i], bars.low[i]);
            let stop_px = stop.map(|s| {
                if o.long {
                    o.entry_px * (1.0 - s / 100.0)
                } else {
                    o.entry_px * (1.0 + s / 100.0)
                }
            });
            let target_px = target.map(|s| {
                if o.long {
                    o.entry_px * (1.0 + s / 100.0)
                } else {
                    o.entry_px * (1.0 - s / 100.0)
                }
            });
            let stop_hit = stop_px.filter(|&s| if o.long { lo <= s } else { hi >= s });
            let target_hit = target_px.filter(|&s| if o.long { hi >= s } else { lo <= s });
            if let Some(s) = stop_hit {
                // a gap through the stop fills at the open
                let px = if o.long {
                    s.min(open_px)
                } else {
                    s.max(open_px)
                };
                realized += close(o, i, t, px, "stop", &mut trades);
            } else if let Some(s) = target_hit {
                let px = if o.long {
                    s.max(open_px)
                } else {
                    s.min(open_px)
                };
                realized += close(o, i, t, px, "take_profit", &mut trades);
            } else {
                open = Some(o);
            }
        }
        // 3. funding at the hour boundaries up to the next bar's open (a fill at an open comes
        //    just after that hour's boundary)
        if let Some(o) = open.as_mut() {
            bars_in += 1;
            let until = bars.time.get(i + 1).copied().unwrap_or(t);
            if config.use_funding {
                let mut h = (o.charged_to.div_euclid(time::HOUR_MS) + 1) * time::HOUR_MS;
                // a hole in the bars longer than this is not charged hour by hour
                let last = until.min(h.saturating_add(MAX_FUNDING_HOURS * time::HOUR_MS));
                while h <= last {
                    if let Some(rate) = rate_at(&funding, h) {
                        let px = bars.close[i];
                        let paid = o.size * px * rate;
                        o.funding += if o.long { -paid } else { paid };
                    }
                    o.charged_to = h;
                    h += time::HOUR_MS;
                }
                o.charged_to = o.charged_to.max(until);
            }
        }
        // 4. equity at the close
        let unrealized = open.as_ref().map_or(0.0, |o| {
            let px = bars.close[i];
            let gross = if o.long {
                (px - o.entry_px) * o.size
            } else {
                (o.entry_px - px) * o.size
            };
            gross - o.fees + o.funding
        });
        equity.push((t, config.initial_equity + realized + unrealized));
    }
    if let (Some(o), Some(&last)) = (open.take(), bars.time.last()) {
        let px = bars.close[n - 1];
        realized += close(o, n - 1, last, px, "end", &mut trades);
        if let Some(e) = equity.last_mut() {
            e.1 = config.initial_equity + realized;
        }
    }

    let metrics = metrics(bars, &trades, &equity, bars_in, config.initial_equity);
    let mut peak = f64::MIN;
    let drawdown = equity
        .iter()
        .map(|&(t, e)| {
            peak = peak.max(e);
            (t, e - peak)
        })
        .collect();
    Report {
        trades,
        equity,
        drawdown,
        metrics,
        config: config.clone(),
        order_usd,
        stop_loss_pct: stop,
        take_profit_pct: target,
    }
}

fn metrics(
    bars: &Bars,
    trades: &[Trade],
    equity: &[(i64, f64)],
    bars_in: usize,
    initial: f64,
) -> Metrics {
    let n = equity.len();
    let net: f64 = trades.iter().map(|t| t.pnl).sum();
    let fees: f64 = trades.iter().map(|t| t.fees).sum();
    let funding: f64 = trades.iter().map(|t| t.funding).sum();
    let wins: f64 = trades.iter().filter(|t| t.pnl > 0.0).map(|t| t.pnl).sum();
    let losses: f64 = trades.iter().filter(|t| t.pnl < 0.0).map(|t| -t.pnl).sum();
    let won = trades.iter().filter(|t| t.pnl > 0.0).count();

    let (mut peak, mut max_dd, mut max_dd_pct) = (f64::MIN, 0.0f64, 0.0f64);
    for &(_, e) in equity {
        peak = peak.max(e);
        let dd = peak - e;
        max_dd = max_dd.max(dd);
        if peak > 0.0 {
            max_dd_pct = max_dd_pct.max(100.0 * dd / peak);
        }
    }

    // per-bar returns of the equity, annualized by the bar length
    let returns: Vec<f64> = equity
        .windows(2)
        .filter(|w| w[0].1 > 0.0)
        .map(|w| w[1].1 / w[0].1 - 1.0)
        .collect();
    let mut steps: Vec<i64> = bars.time.windows(2).map(|w| w[1] - w[0]).collect();
    steps.sort_unstable();
    let step = steps
        .get(steps.len() / 2)
        .copied()
        .unwrap_or(time::HOUR_MS)
        .max(1);
    let per_year = (365.25 * time::DAY_MS as f64 / step as f64).sqrt();
    let (sharpe, sortino) = if returns.len() >= 2 {
        let m = returns.len() as f64;
        let mean = returns.iter().sum::<f64>() / m;
        let var = returns.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (m - 1.0);
        let down = (returns.iter().map(|r| r.min(0.0).powi(2)).sum::<f64>() / m).sqrt();
        let sd = var.sqrt();
        (
            if sd > 0.0 { mean / sd * per_year } else { 0.0 },
            if down > 0.0 {
                mean / down * per_year
            } else {
                0.0
            },
        )
    } else {
        (0.0, 0.0)
    };

    let count = trades.len();
    let avg = |f: &dyn Fn(&Trade) -> f64| {
        if count == 0 {
            0.0
        } else {
            trades.iter().map(f).sum::<f64>() / count as f64
        }
    };
    Metrics {
        net_pnl: net,
        gross_pnl: net + fees - funding,
        fees,
        funding,
        max_drawdown: max_dd,
        max_drawdown_pct: max_dd_pct,
        sharpe,
        sortino,
        profit_factor: (losses > 0.0).then(|| wins / losses),
        win_rate: if count == 0 {
            0.0
        } else {
            100.0 * won as f64 / count as f64
        },
        trades: count,
        avg_bars_held: avg(&|t| t.bars_held as f64),
        avg_hold_ms: avg(&|t| (t.exit_ms - t.entry_ms) as f64),
        exposure_pct: if n == 0 {
            0.0
        } else {
            100.0 * bars_in as f64 / n as f64
        },
        return_pct: if initial > 0.0 {
            100.0 * net / initial
        } else {
            0.0
        },
    }
}

/// The trades as CSV (times in UTC).
pub fn trades_csv(report: &Report) -> String {
    let mut out = String::from(
        "side,entry_time,entry_px,exit_time,exit_px,size,pnl,fees,funding,bars_held,reason\n",
    );
    for t in &report.trades {
        out.push_str(&format!(
            "{},{},{},{},{},{},{:.6},{:.6},{:.6},{},{}\n",
            t.side,
            time::iso(t.entry_ms),
            t.entry_px,
            time::iso(t.exit_ms),
            t.exit_px,
            t.size,
            t.pnl,
            t.fees,
            t.funding,
            t.bars_held,
            t.reason
        ));
    }
    out
}
