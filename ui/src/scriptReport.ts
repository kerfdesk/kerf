// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A backtest on the page: the settings the user types and what the desk is asked, the numbers of
// the report as the grid shows them, the trades as a table of bounded length, and the points of the
// equity and drawdown curves. No DOM and no React in here, so it is tested on its own
// (tests/script-report.test.mjs).

import { fmtSpan } from "./format.ts";
import type { BacktestConfigIn, ScriptMetrics, ScriptReport, ScriptTrade } from "./scriptTypes.ts";

export const MIN_BARS = 50;
export const MAX_BARS = 5000;
export const DEFAULT_BARS = 500;
/** the rows of the trades table before "N more" */
export const TRADE_ROWS = 100;

/** What a backtest's rules are, for a tooltip. */
export const BACKTEST_RULES =
  "A signal on a bar's close is filled at the next bar's open. The taker fee (and a builder fee, when one is set: a taker order of a strategy carries none) and the slippage are paid on every fill. A stop or target is checked against each bar's high and low, the stop first when one bar reaches both. Funding is charged at every hour held (a long pays a positive rate). One position at a time: an opposite entry reverses it. Only closed bars are used.";

export interface BacktestForm {
  bars: string;
  /** empty: the script's own `order_usd` */
  orderUsd: string;
  equity: string;
  slippage: string;
  funding: boolean;
  fees: "account" | "custom";
  taker: string;
  builder: string;
  /** empty: the script's own stop and target */
  stop: string;
  target: string;
}

export const DEFAULT_BACKTEST_FORM: BacktestForm = { bars: String(DEFAULT_BARS), orderUsd: "", equity: "1000", slippage: "2", funding: true, fees: "account", taker: "4.5", builder: "0", stop: "", target: "" };

interface Limit {
  label: string;
  lo: number;
  hi: number;
}

/** The core's ranges (crates/kerf/src/api_script.rs `backtest_config`), the words of its refusals. */
const LIMITS = {
  orderUsd: { label: "the order size ($)", lo: 10, hi: 10_000_000 },
  equity: { label: "the starting equity ($)", lo: 10, hi: 1e9 },
  slippage: { label: "the slippage (bps)", lo: 0, hi: 500 },
  taker: { label: "the taker fee (bps)", lo: 0, hi: 100 },
  builder: { label: "the builder fee (bps)", lo: 0, hi: 100 },
  stop: { label: "the stop (%)", lo: 0.01, hi: 100 },
  target: { label: "the target (%)", lo: 0.01, hi: 1000 },
} satisfies Record<string, Limit>;

function number(text: string, limit: Limit): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: true, value: undefined };
  const value = Number(text);
  if (!Number.isFinite(value) || value < limit.lo || value > limit.hi) return { ok: false, error: `${limit.label} is ${limit.lo} to ${limit.hi}, not ${text.trim()}` };
  return { ok: true, value };
}

/** The bars and the settings a form asks for, or the first thing wrong with it (in the core's words). */
export function parseBacktestForm(form: BacktestForm): { ok: true; bars: number; config: BacktestConfigIn } | { ok: false; error: string } {
  const bars = Number(form.bars);
  if (!Number.isInteger(bars) || bars < MIN_BARS || bars > MAX_BARS) return { ok: false, error: `bars are ${MIN_BARS} to ${MAX_BARS}, not ${form.bars.trim() || "none"}` };
  const config: BacktestConfigIn = { use_funding: form.funding, fee_mode: form.fees };
  const fields: [keyof typeof LIMITS, string, keyof BacktestConfigIn][] = [
    ["orderUsd", form.orderUsd, "order_usd"],
    ["equity", form.equity, "initial_equity"],
    ["slippage", form.slippage, "slippage_bps"],
    ["stop", form.stop, "stop_loss_pct"],
    ["target", form.target, "take_profit_pct"],
  ];
  if (form.fees === "custom") {
    fields.push(["taker", form.taker, "taker_bps"], ["builder", form.builder, "builder_bps"]);
  }
  for (const [name, text, key] of fields) {
    const read = number(text, LIMITS[name]);
    if (!read.ok) return read;
    if (read.value !== undefined) (config as Record<string, unknown>)[key] = read.value;
  }
  return { ok: true, bars, config };
}

// ---- the numbers ----

export interface MetricCell {
  id: string;
  label: string;
  value: string;
  /** green or red only where the number is money or a direction */
  tone: "bid" | "ask" | null;
  title: string;
}

const sign = (value: number) => (value > 0 ? "+" : value < 0 ? "-" : "");
const money = (value: number) => `${sign(value)}$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const percent = (value: number, digits = 2) => `${sign(value)}${Math.abs(value).toFixed(digits)}%`;
const tone = (value: number): "bid" | "ask" | null => (value > 0 ? "bid" : value < 0 ? "ask" : null);

/** The grid of numbers of a report. A profit factor of a run without a losing trade is a dash. */
export function metricCells(metrics: ScriptMetrics): MetricCell[] {
  const cell = (id: string, label: string, value: string, signed: number | null, title: string): MetricCell => ({ id, label, value, tone: signed === null ? null : tone(signed), title });
  return [
    cell("net", "Net PnL", money(metrics.net_pnl), metrics.net_pnl, "profit after fees and funding"),
    cell("return", "Return", percent(metrics.return_pct), metrics.return_pct, "net PnL of the starting equity"),
    cell("dd", "Max DD $", `$${metrics.max_drawdown.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, null, "the deepest fall of the equity from its peak"),
    cell("ddpct", "Max DD %", `${metrics.max_drawdown_pct.toFixed(2)}%`, null, "the same fall, in % of the peak"),
    cell("sharpe", "Sharpe", metrics.sharpe.toFixed(2), null, "mean over deviation of the equity's returns, per bar, scaled to a year"),
    cell("sortino", "Sortino", metrics.sortino.toFixed(2), null, "like Sharpe, with only the falls counted as risk"),
    cell("pf", "Profit factor", metrics.profit_factor === null ? "—" : metrics.profit_factor.toFixed(2), null, "gross wins over gross losses; a dash while no trade lost"),
    cell("win", "Win rate", `${metrics.win_rate.toFixed(1)}%`, null, "trades that made money"),
    cell("trades", "Trades", String(metrics.trades), null, "closed trades"),
    cell("hold", "Avg time in trade", metrics.trades === 0 ? "—" : fmtSpan(metrics.avg_hold_ms), null, "mean time from entry to exit"),
    cell("exposure", "Exposure", `${metrics.exposure_pct.toFixed(1)}%`, null, "bars with a position open"),
    cell("fees", "Fees", `$${metrics.fees.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, null, "taker and builder fees of every fill"),
    cell("funding", "Funding", money(metrics.funding), metrics.funding, "funding received (negative: paid)"),
  ];
}

// ---- the trades ----

export interface TradeRow {
  side: "long" | "short";
  entry: number;
  exit: number;
  entryPx: number;
  exitPx: number;
  pnl: number;
  bars: number;
  reason: string;
}

const REASON: Record<ScriptTrade["reason"], string> = { signal: "signal", reverse: "reverse", stop: "stop", take_profit: "target", end: "end" };

/** The rows a table shows (the newest first, at most `cap`) and how many more there are. */
export function tradeRows(trades: readonly ScriptTrade[], cap = TRADE_ROWS): { rows: TradeRow[]; more: number } {
  const shown = trades.slice(-cap).reverse();
  return {
    rows: shown.map((t) => ({ side: t.side, entry: t.entry_ms, exit: t.exit_ms, entryPx: t.entry_px, exitPx: t.exit_px, pnl: t.pnl, bars: t.bars_held, reason: REASON[t.reason] ?? t.reason })),
    more: Math.max(0, trades.length - shown.length),
  };
}

export function fmtPnl(value: number): string {
  return money(value);
}

// ---- the curves ----

export interface CurvePoint {
  time: number;
  value: number;
}

/** A curve of `[ms, value]` as the chart takes it: seconds, increasing, one point to a time. */
export function curvePoints(points: readonly (readonly [number, number])[]): CurvePoint[] {
  const out: CurvePoint[] = [];
  for (const [ms, value] of points) {
    const time = Math.floor(ms / 1000);
    if (!Number.isFinite(value)) continue;
    if (out.length > 0 && out[out.length - 1].time >= time) continue;
    out.push({ time, value });
  }
  return out;
}

/** The report's drawdown as the chart shows it: the curve under zero. */
export function reportCurves(report: Pick<ScriptReport, "equity" | "drawdown">): { equity: CurvePoint[]; drawdown: CurvePoint[] } {
  return { equity: curvePoints(report.equity), drawdown: curvePoints(report.drawdown) };
}

/** The file name of the trades' CSV: the script, the market and the interval. */
export function csvName(script: string, coin: string, interval: string): string {
  const safe = (text: string) => text.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "script";
  return `${safe(script)}-${safe(coin)}-${safe(interval)}-trades.csv`;
}

/** Whether a script asks for any entry or exit: only such a script can be backtested or run as a strategy. */
export function hasSignalCalls(source: string): boolean {
  const code = source.replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/\/\/[^\n]*/g, "");
  return /(^|[^A-Za-z0-9_])(enter_long|enter_short|exit_long|exit_short)\s*\(/.test(code);
}
