// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a footprint adds to its price rows: the stacked imbalances (three or more rows in a row
// whose diagonal imbalance points the same way), the swing of the delta inside a candle (the running
// total of the candle's trades, its highest and lowest point) and the footprint as a table (the
// candles as columns, the prices as rows, the totals at the bottom). The numbers come from the
// desk's own recording (`/api/record/flow` for the rows, `/api/record/trades` for the swing). No DOM
// and no React in here, so it is tested on its own (tests/footprint-stats.test.mjs).

import type { FootBar, FootCell } from "./flow.ts";

/** Imbalanced rows in a row that make a stack. */
export const STACK_MIN = 3;

/** A stack of imbalanced rows. */
export interface StackRun {
  side: "buy" | "sell";
  /** the lower edge of its lowest row and the upper edge of its highest */
  low: number;
  high: number;
  rows: number;
}

/**
 * The stacked imbalances of a candle's rows (lowest price first): runs of `min` or more rows next
 * to each other (no row between them missing) that all have a buy imbalance, or all a sell one. A
 * buy stack and a sell stack may overlap: they are told apart.
 */
export function stackedRuns(cells: readonly FootCell[], bucket: number, min = STACK_MIN): StackRun[] {
  const runs: StackRun[] = [];
  if (!(bucket > 0)) return runs;
  for (const side of ["buy", "sell"] as const) {
    let from = -1;
    const close = (end: number) => {
      if (from >= 0 && end - from + 1 >= min) runs.push({ side, low: cells[from].level, high: Math.round((cells[end].level + bucket) * 1e9) / 1e9, rows: end - from + 1 });
      from = -1;
    };
    for (let i = 0; i < cells.length; i++) {
      const on = side === "buy" ? cells[i].buyImbalance : cells[i].sellImbalance;
      const next = i > 0 && Math.abs(cells[i].level - cells[i - 1].level - bucket) <= bucket * 1e-6;
      if (!on) {
        close(i - 1);
        continue;
      }
      if (from >= 0 && !next) close(i - 1);
      if (from < 0) from = i;
    }
    close(cells.length - 1);
  }
  return runs.sort((a, b) => a.low - b.low || (a.side === b.side ? 0 : a.side === "buy" ? -1 : 1));
}

/** One recorded trade: `[t_ms, price, size, "B" | "A"]` (the buyer or the seller was the aggressor). */
export type TradeRow = readonly [number, number, number, "B" | "A"];

/** The running delta of a candle: its highest and lowest point and where it ended (the candle's delta). */
export interface DeltaSwing {
  /** the highest and the lowest the running total reached, the start (zero) counted */
  max: number;
  min: number;
  end: number;
}

/**
 * The swing of the delta in each candle of `interval` ms: the trades of the candle in time order, a
 * buy adding its size and a sell taking it away, from zero at the candle's open. The candle's delta
 * is where it ends. With `truncated` (the read gave the newest trades only) the candle holding the
 * oldest trade given and every older one are left out: their first trades are missing.
 */
export function deltaSwings(trades: readonly TradeRow[], interval: number, truncated = false): Map<number, DeltaSwing> {
  const out = new Map<number, DeltaSwing>();
  if (!(interval > 0) || trades.length === 0) return out;
  let ordered = trades;
  for (let i = 1; i < trades.length; i++) {
    if (trades[i][0] < trades[i - 1][0]) {
      ordered = [...trades].sort((a, b) => a[0] - b[0]);
      break;
    }
  }
  const state = new Map<number, { total: number; max: number; min: number }>();
  for (const [t, , size, side] of ordered) {
    if (!(size > 0) || !Number.isFinite(t)) continue;
    const bar = Math.floor(t / interval) * interval;
    const held = state.get(bar) ?? { total: 0, max: 0, min: 0 };
    held.total += side === "B" ? size : -size;
    held.max = Math.max(held.max, held.total);
    held.min = Math.min(held.min, held.total);
    state.set(bar, held);
  }
  const oldest = truncated ? Math.floor(ordered[0][0] / interval) * interval : -Infinity;
  for (const [bar, held] of state) if (bar > oldest) out.set(bar, { max: held.max, min: held.min, end: held.total });
  return out;
}

/** One column of the footprint table: a candle and its totals. */
export interface TableColumn {
  t: number;
  buy: number;
  sell: number;
  /** buy + sell, coins */
  volume: number;
  delta: number;
  /** the swing of the delta; null when the trades were not read for this candle */
  maxDelta: number | null;
  minDelta: number | null;
  /** the stacks of this candle, for the marks */
  stacks: StackRun[];
}

export interface TableCell {
  buy: number;
  sell: number;
  buyImbalance: boolean;
  sellImbalance: boolean;
  poc: boolean;
  /** the row is inside a stack of its side */
  stackBuy: boolean;
  stackSell: boolean;
}

/** The footprint as a table: `cells[row][column]`, rows from the highest price down, null where the candle did not trade there. */
export interface FootTable {
  bucket: number;
  /** the lower edge of each row, highest first */
  levels: number[];
  columns: TableColumn[];
  cells: (TableCell | null)[][];
  /** the rows left out for being more than the table holds */
  cut: boolean;
}

export const TABLE_MAX_ROWS = 400;

/**
 * The table of the footprint candles. The rows are every price bucket from the highest traded to
 * the lowest (those no candle traded in too); more than `maxRows` of them are cut to the ones
 * nearest the point of control of the newest candle. Null where there is no row to show: no candle, or candles the recording has empty (v1.3.1: the page
 * drew the first column of a table that had none, and its panel stopped).
 */
export function footprintTable(bars: readonly FootBar[], swings: ReadonlyMap<number, DeltaSwing>, bucket: number, maxRows = TABLE_MAX_ROWS): FootTable | null {
  const table: FootTable = { bucket, levels: [], columns: [], cells: [], cut: false };
  if (!(bucket > 0) || bars.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const bar of bars) {
    for (const cell of bar.cells) {
      lo = Math.min(lo, Math.round(cell.level / bucket));
      hi = Math.max(hi, Math.round(cell.level / bucket));
    }
  }
  if (!Number.isFinite(lo)) return null;
  if (hi - lo + 1 > maxRows) {
    const newest = bars[bars.length - 1];
    const poc = newest.cells.find((cell) => cell.poc) ?? newest.cells[Math.floor(newest.cells.length / 2)];
    const centre = poc ? Math.round(poc.level / bucket) : Math.round((lo + hi) / 2);
    const from = Math.max(lo, Math.min(hi - maxRows + 1, centre - Math.floor(maxRows / 2)));
    lo = from;
    hi = from + maxRows - 1;
    table.cut = true;
  }
  for (let key = hi; key >= lo; key--) table.levels.push(Math.round(key * bucket * 1e9) / 1e9);
  const rows = hi - lo + 1;
  table.cells = Array.from({ length: rows }, () => new Array<TableCell | null>(bars.length).fill(null));
  bars.forEach((bar, column) => {
    const stacks = stackedRuns(bar.cells, bucket);
    const swing = swings.get(bar.t);
    table.columns.push({ t: bar.t, buy: bar.buy, sell: bar.sell, volume: bar.buy + bar.sell, delta: bar.delta, maxDelta: swing ? swing.max : null, minDelta: swing ? swing.min : null, stacks });
    for (const cell of bar.cells) {
      const row = hi - Math.round(cell.level / bucket);
      if (row < 0 || row >= rows) continue;
      const inside = (side: "buy" | "sell") => stacks.some((run) => run.side === side && cell.level >= run.low - bucket * 1e-6 && cell.level + bucket <= run.high + bucket * 1e-6);
      table.cells[row][column] = { buy: cell.buy, sell: cell.sell, buyImbalance: cell.buyImbalance, sellImbalance: cell.sellImbalance, poc: cell.poc, stackBuy: inside("buy"), stackSell: inside("sell") };
    }
  });
  return table;
}

/** The volume and the delta of all the candles of the table together. */
export function tableTotals(columns: readonly TableColumn[]): { volume: number; delta: number } {
  let volume = 0;
  let delta = 0;
  for (const column of columns) {
    volume += column.volume;
    delta += column.delta;
  }
  return { volume, delta };
}
