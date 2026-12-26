// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart draws from the desk's own recording: the cumulative delta (CVD), the footprint,
// the volume profile and the book heatmap. Every number comes from the recording's answers
// (`/api/record/flow`, `/api/record/books`) and from nothing else: never from candles. Where the
// recording does not cover a time there is nothing to draw, and the helpers here say where that is.
// No DOM and no React in here, so it is tested on its own (tests/flow.test.mjs).

import type { CandleInterval, FlowBar, FlowLevel, RecordCoverage, RecordedBook } from "./types";

/** A time span in ms, ends inclusive. */
export type Span = [number, number];

export const INTERVAL_MS: Record<CandleInterval, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

/** The most bars the recording answers with in one read. */
export const MAX_BARS = 5_000;

export type FlowViewId = "cvd" | "footprint" | "vpvr" | "heatmap";

/** Which order-flow views are switched on. */
export type FlowChoice = Record<FlowViewId, boolean>;

export const FLOW_VIEWS: readonly { id: FlowViewId; label: string; title: string }[] = [
  { id: "cvd", label: "CVD", title: "cumulative delta (aggressive buying minus selling) per candle, in a pane of its own: from the desk's recording only, nothing where it did not record" },
  { id: "footprint", label: "Footprint", title: "the aggressive buying and selling at every price of every candle (sell x buy), from the desk's recording only: drawn once the chart is zoomed in far enough" },
  { id: "vpvr", label: "VPVR", title: "volume profile of the visible range on the right: buy and sell volume by price, the point of control and the 70% value area, from the desk's recording only" },
  { id: "heatmap", label: "Heatmap", title: "resting liquidity of the order book behind the candles, from the books the desk recorded once a second: nothing where it did not record" },
];

export const NO_FLOW: FlowChoice = { cvd: false, footprint: false, vpvr: false, heatmap: false };

/** The choice as it is stored ("cvd,vpvr"); names it does not know are ignored. */
export function parseFlow(text: string | null | undefined): FlowChoice {
  const names = (text ?? "").split(",");
  return { cvd: names.includes("cvd"), footprint: names.includes("footprint"), vpvr: names.includes("vpvr"), heatmap: names.includes("heatmap") };
}

export function formatFlow(choice: FlowChoice): string {
  return FLOW_VIEWS.filter((view) => choice[view.id])
    .map((view) => view.id)
    .join(",");
}

/** Coverage intervals in time order with overlaps and touching ones merged; what is not a span is dropped. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans
    .filter((span) => Array.isArray(span) && Number.isFinite(span[0]) && Number.isFinite(span[1]) && span[1] >= span[0])
    .map((span): Span => [span[0], span[1]])
    .sort((a, b) => a[0] - b[0]);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  return merged;
}

/** Whether the recording covers any of [from, to]. */
export function covers(coverage: readonly Span[], from: number, to: number): boolean {
  return mergeSpans(coverage).some((span) => span[0] <= to && span[1] >= from);
}

/** The parts of [from, to] the recording does not cover, in time order. */
export function gapsIn(coverage: readonly Span[], from: number, to: number): Span[] {
  const gaps: Span[] = [];
  if (!(to > from)) return gaps;
  let at = from;
  for (const span of mergeSpans(coverage)) {
    if (span[1] < from) continue;
    if (span[0] > to) break;
    if (span[0] > at) gaps.push([at, span[0]]);
    at = Math.max(at, span[1]);
  }
  if (at < to) gaps.push([at, to]);
  return gaps;
}

/** The first time the recording covers, or null when it covered nothing. */
export function recordingStart(coverage: RecordCoverage | null | undefined): number | null {
  const first = mergeSpans(coverage?.intervals ?? [])[0];
  if (first) return first[0];
  return coverage?.first_ms ?? null;
}

/** One point of the cumulative delta: the running total after the candle that opened at `t`. */
export interface CvdPoint {
  t: number;
  value: number;
}

/**
 * The cumulative delta (aggressive buys minus sells, in coins) over the candles the recording
 * covers between `from` and `to`. A candle with no trade in covered time adds nothing (the total
 * stays). A candle counts when it opens before `to`. The total starts at zero at the beginning of the range and again after every hole of a
 * whole candle or more: the flow of an unrecorded stretch is unknown, never counted as zero.
 */
export function cvdPoints(bars: readonly FlowBar[], coverage: readonly Span[], interval: number, from: number, to: number): CvdPoint[] {
  const points: CvdPoint[] = [];
  if (!(interval > 0) || !(to >= from)) return points;
  const delta = new Map<number, number>();
  for (const bar of bars) delta.set(bar.t_ms, (delta.get(bar.t_ms) ?? 0) + bar.buy - bar.sell);
  let total = 0;
  let last = -Infinity;
  for (const span of mergeSpans(coverage)) {
    const start = Math.max(span[0], from);
    const end = Math.min(span[1], to);
    if (end < start) continue;
    for (let slot = Math.floor(start / interval) * interval; slot <= end && slot < to; slot += interval) {
      if (slot <= last) continue;
      if (slot > last + interval) total = 0;
      total += delta.get(slot) ?? 0;
      points.push({ t: slot, value: total });
      last = slot;
    }
  }
  return points;
}

/** One price row of a footprint candle. */
export interface FootCell {
  /** the lower edge of the price bucket */
  level: number;
  buy: number;
  sell: number;
  total: number;
  delta: number;
  /** the buying here is at least `ratio` times the selling one bucket lower (the diagonal) */
  buyImbalance: boolean;
  /** the selling here is at least `ratio` times the buying one bucket higher */
  sellImbalance: boolean;
  /** the row with the most volume of the candle */
  poc: boolean;
}

export interface FootBar {
  t: number;
  /** lowest price first */
  cells: FootCell[];
  buy: number;
  sell: number;
  delta: number;
  /** the largest `total` of the candle's cells, for the shading */
  maxTotal: number;
}

const IMBALANCE_FLOOR = 0.1;

/** A diagonal is an imbalance when one side is at least this many times the other: 300%. */
export const IMBALANCE_RATIO = 3;

/**
 * The footprint of one bar: its price rows with the diagonal imbalances (buying at a price against
 * the selling a bucket below it, selling against the buying a bucket above) and the point of
 * control. An imbalance counts only on a row with at least a tenth of the candle's largest row,
 * so a thin row is not marked for being unopposed.
 */
export function footprint(bar: FlowBar, bucket: number, ratio = IMBALANCE_RATIO): FootBar {
  const levels = [...bar.levels].sort((a, b) => a[0] - b[0]);
  const at = (level: number) => levels.find((row) => Math.abs(row[0] - level) <= bucket * 1e-6);
  let maxTotal = 0;
  for (const [, buy, sell] of levels) maxTotal = Math.max(maxTotal, buy + sell);
  let pocAt = -1;
  const cells = levels.map(([level, buy, sell], index): FootCell => {
    const below = bucket > 0 ? at(level - bucket) : undefined;
    const above = bucket > 0 ? at(level + bucket) : undefined;
    const total = buy + sell;
    if (total === maxTotal && pocAt < 0 && total > 0) pocAt = index;
    const gate = total >= maxTotal * IMBALANCE_FLOOR;
    return {
      level,
      buy,
      sell,
      total,
      delta: buy - sell,
      buyImbalance: gate && buy > 0 && buy >= ratio * (below?.[2] ?? 0),
      sellImbalance: gate && sell > 0 && sell >= ratio * (above?.[1] ?? 0),
      poc: false,
    };
  });
  if (pocAt >= 0) cells[pocAt].poc = true;
  return { t: bar.t_ms, cells, buy: bar.buy, sell: bar.sell, delta: bar.buy - bar.sell, maxTotal };
}

export interface ProfileRow {
  level: number;
  buy: number;
  sell: number;
  total: number;
}

/** The volume profile of a range of bars. */
export interface VolumeProfile {
  /** lowest price first, every bucket between the lowest and the highest traded one (empty ones too) */
  rows: ProfileRow[];
  bucket: number;
  total: number;
  maxTotal: number;
  /** the lower edge of the row with the most volume */
  poc: number | null;
  /** the lower edge of the lowest row of the value area, and the upper edge of its highest */
  valueLow: number | null;
  valueHigh: number | null;
}

const MAX_PROFILE_ROWS = 20_000;

/**
 * The point of control of a list of row totals: the row with the most volume, of equal rows the one
 * nearest the middle of the list. -1 for an empty list.
 */
export function pocIndex(totals: readonly number[]): number {
  if (totals.length === 0) return -1;
  const middle = (totals.length - 1) / 2;
  let poc = 0;
  for (let i = 1; i < totals.length; i++) {
    if (totals[i] > totals[poc] || (totals[i] === totals[poc] && Math.abs(i - middle) < Math.abs(poc - middle))) poc = i;
  }
  return poc;
}

/**
 * The value area of row totals around the row `poc`: the standard expansion. The two rows above and
 * the two rows below the area are compared and the dearer pair is added (a side with one row left
 * adds that one, a side with none loses), until `area` (70%) of the total is inside. Returns the
 * indices of the lowest and the highest row of the area.
 */
export function valueArea(totals: readonly number[], poc: number, area = 0.7): { low: number; high: number } {
  let low = poc;
  let high = poc;
  let inside = totals[poc] ?? 0;
  let total = 0;
  for (const value of totals) total += value;
  const target = total * area;
  while (inside < target - 1e-12 * total && (low > 0 || high < totals.length - 1)) {
    const up = high + 1 < totals.length ? totals[high + 1] + (high + 2 < totals.length ? totals[high + 2] : 0) : -1;
    const down = low > 0 ? totals[low - 1] + (low > 1 ? totals[low - 2] : 0) : -1;
    if (up >= down) {
      for (let n = 0; n < 2 && high + 1 < totals.length; n++) inside += totals[++high];
    } else {
      for (let n = 0; n < 2 && low > 0; n++) inside += totals[--low];
    }
  }
  return { low, high };
}

/**
 * The volume profile of price levels (`[level, buy, sell]`, the recording's own rows, any order, a
 * level more than once is summed): volume by price bucket with the buy and sell split, every bucket
 * between the lowest and the highest traded one (empty ones too), the point of control and the
 * value area (`valueArea`).
 */
export function profileFromLevels(levels: Iterable<FlowLevel>, bucket: number, area = 0.7): VolumeProfile {
  const empty: VolumeProfile = { rows: [], bucket, total: 0, maxTotal: 0, poc: null, valueLow: null, valueHigh: null };
  if (!(bucket > 0)) return empty;
  const sums = new Map<number, { buy: number; sell: number }>();
  let lowest = Infinity;
  let highest = -Infinity;
  for (const [level, buy, sell] of levels) {
    const key = Math.round(level / bucket);
    const row = sums.get(key) ?? { buy: 0, sell: 0 };
    row.buy += buy;
    row.sell += sell;
    sums.set(key, row);
    lowest = Math.min(lowest, key);
    highest = Math.max(highest, key);
  }
  if (sums.size === 0 || highest - lowest + 1 > MAX_PROFILE_ROWS) return empty;
  const rows: ProfileRow[] = [];
  let total = 0;
  let maxTotal = 0;
  for (let key = lowest; key <= highest; key++) {
    const sum = sums.get(key) ?? { buy: 0, sell: 0 };
    const row = { level: Math.round(key * bucket * 1e9) / 1e9, buy: sum.buy, sell: sum.sell, total: sum.buy + sum.sell };
    rows.push(row);
    total += row.total;
    maxTotal = Math.max(maxTotal, row.total);
  }
  const poc = pocIndex(rows.map((row) => row.total));
  const { low, high } = valueArea(
    rows.map((row) => row.total),
    poc,
    area,
  );
  return { rows, bucket, total, maxTotal, poc: rows[poc].level, valueLow: rows[low].level, valueHigh: Math.round((rows[high].level + bucket) * 1e9) / 1e9 };
}

/**
 * The volume profile of the bars that overlap [from, to]: volume by price bucket with the buy and
 * sell split, the point of control (the row with the most volume; of equal rows the one nearest
 * the middle of the range) and the value area: from the point of control, the dearer pair of rows
 * either side is added until `area` (70%) of the volume is inside.
 */
export function volumeProfile(bars: readonly FlowBar[], bucket: number, from: number, to: number, interval: number, area = 0.7): VolumeProfile {
  const levels: FlowLevel[] = [];
  for (const bar of bars) {
    if (bar.t_ms + interval <= from || bar.t_ms > to) continue;
    for (const level of bar.levels) levels.push(level);
  }
  return profileFromLevels(levels, bucket, area);
}

const NICE = [1, 2, 5];

/**
 * The price bucket for a view: a whole multiple of the market's tick (1, 2, 5, 10, 20, 50 ... ticks)
 * that gives rows at least `minRowPx` tall over the visible price range `lo` to `hi` on a pane
 * `heightPx` tall. A zoomed-in chart gets the tick itself, a zoomed-out one a coarser bucket.
 */
export function chooseBucket(input: { tick: number; lo: number; hi: number; heightPx: number; minRowPx: number }): number {
  const { tick, lo, hi, heightPx, minRowPx } = input;
  if (!(tick > 0)) return 0;
  if (!(hi > lo) || !(heightPx > 0) || !(minRowPx > 0)) return tick;
  const ticks = Math.max(1, Math.ceil(((hi - lo) * minRowPx) / heightPx / tick - 1e-9));
  const power = 10 ** Math.floor(Math.log10(ticks));
  const unit = NICE.find((step) => step * power >= ticks - 1e-9) ?? 10;
  return Math.round(unit * power * tick * 1e9) / 1e9;
}

/** The spacing of the recorded books for a heatmap: at least `minColPx` per column, at least a second, at most `maxColumns` over the range. */
export function chooseStep(rangeMs: number, widthPx: number, minColPx = 4, maxColumns = 1_500): number {
  if (!(rangeMs > 0) || !(widthPx > 0)) return 1_000;
  const byWidth = (rangeMs / widthPx) * minColPx;
  const byCount = rangeMs / maxColumns;
  return Math.max(1_000, Math.ceil(Math.max(byWidth, byCount) / 1_000) * 1_000);
}

/** One shaded rectangle of the heatmap: a column of time and a price bucket with the dollars resting in it. */
export interface HeatCell {
  /** start of the column, ms */
  t: number;
  /** the lower edge of the price bucket */
  level: number;
  usd: number;
  /** resting on the bid side of the book */
  bid: boolean;
}

export interface Heatmap {
  step: number;
  bucket: number;
  cells: HeatCell[];
  /** the dollars at full shade: the 95th percentile of the cells, so one huge wall does not wash the rest out */
  scale: number;
}

/**
 * The book heatmap of recorded books: the dollars resting at each price bucket, by column of
 * `step` ms. A column is the average of the books recorded in it, a price a book did not list
 * counts as zero there. A column with no recorded book has no cell: nothing is drawn where the
 * desk did not record.
 */
export function heatmap(books: readonly RecordedBook[], from: number, step: number, bucket: number): Heatmap {
  const out: Heatmap = { step, bucket, cells: [], scale: 0 };
  if (!(step > 0) || !(bucket > 0)) return out;
  const columns = new Map<number, { books: number; sums: Map<number, number> }>();
  for (const book of books) {
    if (book.t_ms < from) continue;
    const index = Math.floor((book.t_ms - from) / step);
    const column = columns.get(index) ?? { books: 0, sums: new Map<number, number>() };
    column.books += 1;
    for (const [side, bid] of [[book.bids, true], [book.asks, false]] as const) {
      for (const [px, sz] of side) {
        if (!(px > 0) || !(sz > 0)) continue;
        const key = Math.floor(px / bucket + 1e-9) * 2 + (bid ? 1 : 0);
        column.sums.set(key, (column.sums.get(key) ?? 0) + px * sz);
      }
    }
    columns.set(index, column);
  }
  for (const [index, column] of columns) {
    for (const [key, usd] of column.sums) {
      const level = Math.round(Math.floor(key / 2) * bucket * 1e9) / 1e9;
      out.cells.push({ t: from + index * step, level, usd: usd / column.books, bid: key % 2 === 1 });
    }
  }
  const sorted = out.cells.map((cell) => cell.usd).sort((a, b) => a - b);
  out.scale = sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return out;
}

/** The shade of a heatmap cell, 0 to 1. */
export function heatShade(usd: number, scale: number): number {
  return scale > 0 ? Math.min(1, Math.sqrt(usd / scale)) : 0;
}

/** What the chart asks the recording for: the time range, padded and kept to what one read can hold. */
export interface FlowWindow {
  from: number;
  to: number;
}

/**
 * The range to read for a chart showing [from, to]: half a screen more either side (a small pan
 * does not need another read), on the bars' grid, never more than `MAX_BARS` bars (the read keeps
 * the oldest bars and drops the newest ones, so the range is cut at the old end).
 */
export function flowWindow(from: number, to: number, interval: number): FlowWindow {
  const pad = Math.max(interval * 8, (to - from) / 2);
  let start = Math.floor((from - pad) / interval) * interval;
  const end = Math.ceil((to + pad) / interval) * interval;
  if ((end - start) / interval >= MAX_BARS) start = end - (MAX_BARS - 1) * interval;
  return { from: start, to: end };
}

/** What a read was for, kept to tell whether the next one is needed. */
export interface FlowLoaded {
  coin: string;
  interval: number;
  bucket: number;
  from: number;
  to: number;
  /** when the answer came, ms */
  at: number;
}

export const LIVE_REFRESH_MS = 10_000;

/**
 * Whether the chart must read the recording again: another market, bar width or price bucket, a
 * visible range the last read does not hold, or (its end near now) the live edge that has grown
 * since.
 */
export function needsRead(loaded: FlowLoaded | null, want: { coin: string; interval: number; bucket: number; from: number; to: number }, now: number): boolean {
  if (!loaded) return true;
  if (loaded.coin !== want.coin || loaded.interval !== want.interval || loaded.bucket !== want.bucket) return true;
  if (want.from < loaded.from || want.to > loaded.to) return true;
  return loaded.to >= now - want.interval && now - loaded.at >= LIVE_REFRESH_MS;
}

export function flowUrl(coin: string, from: number, to: number, interval: number, bucket: number): string {
  return `/api/record/flow?coin=${encodeURIComponent(coin)}&from=${Math.round(from)}&to=${Math.round(to)}&interval=${Math.round(interval)}&bucket=${bucket}`;
}

/** The recorded trades of a market between two times (the newest `limit` of them, oldest first). */
export function tradesUrl(coin: string, from: number, to: number, limit: number): string {
  return `/api/record/trades?coin=${encodeURIComponent(coin)}&from=${Math.round(from)}&to=${Math.round(to)}&limit=${Math.round(limit)}`;
}

export function booksUrl(coin: string, from: number, to: number, step: number, limit: number): string {
  return `/api/record/books?coin=${encodeURIComponent(coin)}&from=${Math.round(from)}&to=${Math.round(to)}&step=${Math.round(step)}&limit=${Math.round(limit)}`;
}

/** What the chart says when the recording has dropped records in the range, or null. */
export function droppedNote(dropped: number): string | null {
  if (!(dropped > 0)) return null;
  return `${dropped} ${dropped === 1 ? "record" : "records"} dropped: holes in the flow`;
}

/** A size in coins for a footprint cell: three or four characters, whatever the market. */
export function sizeText(value: number): string {
  const abs = Math.abs(value);
  if (!(abs > 0)) return "0";
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(abs / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}K`;
  if (abs >= 100) return abs.toFixed(0);
  if (abs >= 10) return abs.toFixed(1);
  if (abs >= 0.1) return abs.toFixed(2);
  if (abs >= 0.01) return abs.toFixed(3);
  return abs.toPrecision(2);
}

/** A size in coins as short as `sizeText` but without the zeros after the point: "6", "9.4", "12K", "1.3K". */
export function compactSize(value: number): string {
  return sizeText(value).replace(/(\.\d*?)0+(?=[KM]?$)/, "$1").replace(/\.(?=[KM]?$)/, "");
}

/** The width of a candle's slot on the chart, in px, from which a footprint is drawn. */
export const FOOTPRINT_SLOT_PX = 52;

/** The height of a price row, in px, from which a footprint writes its numbers. */
export const FOOTPRINT_ROW_PX = 9;
