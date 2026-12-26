// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the desk's script routes answer (crates/kerf/src/api_script.rs) and the sandbox answers in
// the same shapes. Types only: nothing here runs.

import type { CandleInterval, Dataset } from "./types";

export interface ScriptError {
  message: string;
  line: number;
  col: number;
}

export interface ScriptInputValue {
  name: string;
  default: number;
  value: number;
}

export type PlotKind = "line" | "histogram" | "band" | "marker";

export interface ScriptPlot {
  name: string;
  kind: PlotKind;
  color: string;
  /** one value per bar, `null` = nothing drawn; empty for a marker */
  values: (number | null)[];
  /** a band's lower edge */
  lower?: (number | null)[];
  /** a marker's direction: up is drawn below the bar, down above it */
  marker?: "up" | "down";
  /** the bars (indexes into `time`) a marker is drawn on */
  bars?: number[];
}

export interface ScriptAlert {
  name: string;
  bars: number[];
}

export interface ScriptSignals {
  enter_long: number[];
  exit_long: number[];
  enter_short: number[];
  exit_short: number[];
}

export interface ScriptSettings {
  stop_loss_pct?: number;
  take_profit_pct?: number;
  order_usd?: number;
}

/** What the desk's own recording covers of the bars a script ran over. */
export interface ScriptRecorded {
  intervals: [number, number][];
  flow_bars: number;
  context_bars: number;
  dropped: number;
}

export interface ScriptMarket {
  coin: string;
  name: string;
  /** null for an imported file: its bars have the gap `interval_ms` */
  interval: CandleInterval | null;
  /** an imported file: the gap between its bars */
  interval_ms?: number;
  spot: boolean;
  complete: boolean;
  taker_bps: number;
  maker_bps: number;
  builder_bps: number;
  fees_source: "account" | "base";
  recorded: ScriptRecorded | null;
  funding_rows: number;
  /** an imported file stands in for the market: the dataset it is */
  imported?: Dataset;
  /** a synthetic market of two: what it is made of (the fees above are of both legs) */
  spread?: { leg_a: string; leg_b: string; mode: "ratio" | "diff" | "basis_bps"; beta: number; legs: ScriptMarket[] };
}

export interface ScriptOutput {
  ok: boolean;
  error?: ScriptError;
  inputs: ScriptInputValue[];
  plots: ScriptPlot[];
  alerts: ScriptAlert[];
  signals: ScriptSignals;
  settings: ScriptSettings;
  pane: "price" | "below";
  ops: number;
  ops_limit: number;
  bars: number;
  /** the open time of each bar, ms */
  time: number[];
  /** bars whose interval has ended; the last one may still be forming */
  closed: number;
  market: ScriptMarket;
}

export interface ScriptTrade {
  side: "long" | "short";
  entry_ms: number;
  entry_px: number;
  exit_ms: number;
  exit_px: number;
  size: number;
  pnl: number;
  fees: number;
  funding: number;
  bars_held: number;
  entry_bar: number;
  exit_bar: number;
  reason: "signal" | "reverse" | "stop" | "take_profit" | "end";
}

export interface ScriptMetrics {
  net_pnl: number;
  gross_pnl: number;
  fees: number;
  funding: number;
  max_drawdown: number;
  max_drawdown_pct: number;
  sharpe: number;
  sortino: number;
  profit_factor: number | null;
  win_rate: number;
  trades: number;
  avg_bars_held: number;
  avg_hold_ms: number;
  exposure_pct: number;
  return_pct: number;
}

export interface BacktestConfigOut {
  order_usd: number | null;
  initial_equity: number;
  taker_bps: number;
  builder_bps: number;
  slippage_bps: number;
  use_funding: boolean;
  stop_loss_pct: number | null;
  take_profit_pct: number | null;
}

export interface ScriptReport {
  trades: ScriptTrade[];
  equity: [number, number][];
  drawdown: [number, number][];
  metrics: ScriptMetrics;
  config: BacktestConfigOut;
  order_usd: number;
  stop_loss_pct: number | null;
  take_profit_pct: number | null;
}

export interface BacktestAnswer {
  output: ScriptOutput;
  report: ScriptReport | null;
  csv?: string;
}

export interface BacktestConfigIn {
  order_usd?: number;
  initial_equity?: number;
  slippage_bps?: number;
  use_funding?: boolean;
  fee_mode?: "account" | "custom";
  taker_bps?: number;
  builder_bps?: number;
  stop_loss_pct?: number;
  take_profit_pct?: number;
}

export interface BuiltinScript {
  id: string;
  name: string;
  kind: "indicator" | "strategy";
  about: string;
  source: string;
}

export interface ScriptLibrary {
  library: BuiltinScript[];
  functions: string[];
  series: string[];
  statements: string[];
  schema_version: number;
  limits?: { source_bytes: number; statements: number; ops_per_bar: number; ops_fixed: number; plots: number; bars: number };
}

export interface SavedScript {
  name: string;
  source: string;
  saved_ms: number;
  problem?: string;
}

export type StrategyEntry = "smart_maker" | "scaled" | "ioc";
export type StrategyExit = "chase_close" | "flatten";
export type StrategyStatus = "running" | "stopped" | "killed" | "failed";
/** How a strategy acts on its signals: it places its orders itself, or it proposes them for a person to confirm. */
export type StrategyMode = "trade" | "propose";

export interface StrategyLimits {
  max_notional_usd: number;
  max_trades_per_hour: number;
  kill_on_drawdown_usd: number;
}

export interface StrategyAction {
  t_ms: number;
  bar_ms: number;
  action: string;
  detail: string;
  ok: boolean;
}

export interface StrategyView {
  id: number;
  name: string;
  coin: string;
  interval: CandleInterval;
  entry: StrategyEntry;
  exit: StrategyExit;
  limits: StrategyLimits;
  order_usd: number | null;
  /** optional on the wire: a core of 1.2.2 sends none, and its strategies all trade */
  mode?: StrategyMode;
  status: StrategyStatus;
  reason: string | null;
  started_ms: number;
  last_bar_ms: number;
  evaluations: number;
  pnl: number;
  peak_pnl: number;
  position: number;
  actions: StrategyAction[];
  /** it is ending and its closing order is still being tried (Stop & flatten, the loss limit); absent otherwise */
  closing?: boolean;
}

export interface StrategyStartBody {
  name: string;
  source: string;
  coin: string;
  interval: CandleInterval;
  inputs?: Record<string, number>;
  limits: StrategyLimits;
  entry: StrategyEntry;
  exit: StrategyExit;
  order_usd?: number;
  /** left out: trade (what a core of 1.2.2 does, and what a body without it has always meant) */
  mode?: StrategyMode;
}
