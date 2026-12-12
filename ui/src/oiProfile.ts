// The open interest profile of the candle chart: where open interest was added or taken out, by price
// row and by what changed it (new longs, new shorts, longs closing, shorts closing), read from the
// desk's own recording (`GET /api/record/oi-profile`). This file chooses the rows, stacks the bars,
// says what the legend and the tooltips read and when the answer is read again. No DOM and no
// React in here, so it is tested on its own (tests/oi-profile.test.mjs).

import { chooseBucket, compactSize, mergeSpans } from "./flow.ts";
import { theme } from "./theme/theme.ts";
import type { OiLevel, RecordOiProfile } from "./types";

/** About this many rows over the visible prices, on the market's tick grid. */
export const OI_ROWS = 60;

export type OiKind = "new_longs" | "new_shorts" | "longs_closing" | "shorts_closing";

/** The four categories, in the order a bar stacks them from the chart's edge, with their colours and words. */
export const OI_KINDS: readonly { id: OiKind; label: string; color: string; title: string }[] = [
  { id: "new_longs", label: "new longs", get color() { return theme.color("oi-new-longs"); }, title: "open interest rose with more aggressive buying: longs opened" },
  { id: "new_shorts", label: "new shorts", get color() { return theme.color("oi-new-shorts"); }, title: "open interest rose with more aggressive selling: shorts opened" },
  { id: "longs_closing", label: "longs closing", get color() { return theme.color("oi-longs-closing"); }, title: "open interest fell with more aggressive selling: longs closed" },
  { id: "shorts_closing", label: "shorts closing", get color() { return theme.color("oi-shorts-closing"); }, title: "open interest fell with more aggressive buying: shorts closed" },
];

/** The price rows for the prices on show: a multiple of the tick (1, 2, 5, 10 ...) that gives about `OI_ROWS` rows. */
export function oiBucket(tick: number, lo: number, hi: number, rows = OI_ROWS): number {
  if (!(tick > 0) || !(hi > lo)) return tick > 0 ? tick : 0;
  return chooseBucket({ tick, lo, hi, heightPx: rows, minRowPx: 1 });
}

/** The request for the range: the recording's own row width is the bucket asked for. */
export function oiProfileUrl(coin: string, from: number, to: number, bucket: number): string {
  return `/api/record/oi-profile?coin=${encodeURIComponent(coin)}&from=${Math.round(from)}&to=${Math.round(to)}&bucket=${bucket}`;
}

/** One row of the drawing: its price edges and its four segments, stacked from the left edge. */
export interface OiRow {
  level: number;
  /** the row's whole amount, coins */
  total: number;
  segments: { kind: OiKind; from: number; width: number }[];
  source: OiLevel;
}

export interface OiBars {
  rows: OiRow[];
  /** the largest row, coins: it is `room` px wide */
  max: number;
  bucket: number;
}

const amount = (level: OiLevel, kind: OiKind) => {
  const value = level[kind];
  return Number.isFinite(value) && value > 0 ? value : 0;
};

/**
 * The bars of a profile: each row's four amounts side by side from the edge, the largest row as wide
 * as `room` px. Rows with nothing in them are left out; a segment is never drawn thinner than half a
 * pixel's worth (it stays in the row's total and in its tooltip).
 */
export function oiBars(profile: Pick<RecordOiProfile, "levels" | "bucket">, room: number): OiBars {
  const rows: OiRow[] = [];
  let max = 0;
  for (const level of profile.levels) {
    const total = OI_KINDS.reduce((sum, kind) => sum + amount(level, kind.id), 0);
    if (total > 0) {
      rows.push({ level: level.level, total, segments: [], source: level });
      max = Math.max(max, total);
    }
  }
  if (!(max > 0) || !(room > 0)) return { rows: [], max: 0, bucket: profile.bucket };
  for (const row of rows) {
    let at = 0;
    for (const kind of OI_KINDS) {
      const width = (amount(row.source, kind.id) / max) * room;
      if (width < 0.5) continue;
      row.segments.push({ kind: kind.id, from: at, width });
      at += width;
    }
  }
  return { rows, max, bucket: profile.bucket };
}

/** The row under a pointer at height `y` (the top edge of a row is at the higher price, so smaller y), or null. */
export function oiRowAt(rows: readonly OiRow[], bucket: number, yOf: (px: number) => number | null, y: number): OiRow | null {
  for (const row of rows) {
    const top = yOf(row.level + bucket);
    const bottom = yOf(row.level);
    if (top == null || bottom == null) continue;
    if (y >= Math.min(top, bottom) - 0.5 && y <= Math.max(top, bottom) + 0.5) return row;
  }
  return null;
}

/** The totals of the whole range and what they make of the book: coins long and short added, net of what closed. */
export interface OiTotals {
  newLongs: number;
  newShorts: number;
  longsClosing: number;
  shortsClosing: number;
  /** longs opened less longs closed */
  netLongs: number;
  /** shorts opened less shorts closed */
  netShorts: number;
}

export function oiTotals(totals: OiLevel): OiTotals {
  const n = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);
  const newLongs = n(totals.new_longs);
  const newShorts = n(totals.new_shorts);
  const longsClosing = n(totals.longs_closing);
  const shortsClosing = n(totals.shorts_closing);
  return { newLongs, newShorts, longsClosing, shortsClosing, netLongs: newLongs - longsClosing, netShorts: newShorts - shortsClosing };
}

const signed = (value: number) => (Math.abs(value) > 0 ? `${value < 0 ? "-" : "+"}${compactSize(value)}` : "0");

/** The legend: a name, the four categories with their totals (coins), the net long and short, and the net in the short form a chip carries. */
export function oiLegend(totals: OiLevel): { kinds: { id: OiKind; label: string; color: string; text: string }[]; net: string; short: string } {
  const t = oiTotals(totals);
  const by: Record<OiKind, number> = { new_longs: t.newLongs, new_shorts: t.newShorts, longs_closing: t.longsClosing, shorts_closing: t.shortsClosing };
  return {
    kinds: OI_KINDS.map((kind) => ({ id: kind.id, label: kind.label, color: kind.color, text: `${kind.label} ${compactSize(by[kind.id])}` })),
    net: `net longs ${signed(t.netLongs)} · net shorts ${signed(t.netShorts)}`,
    short: `OI L ${signed(t.netLongs)} S ${signed(t.netShorts)}`,
  };
}

/** The lines of a row's tooltip: its prices, the four amounts and what was traded there (coins). */
export function oiRowLines(row: OiRow, bucket: number, pxText: (px: number) => string): string[] {
  return [
    `${pxText(row.level)} - ${pxText(row.level + bucket)}`,
    ...OI_KINDS.map((kind) => `${kind.label} ${compactSize(amount(row.source, kind.id))}`),
    `traded here ${compactSize(row.source.volume)} (coins)`,
  ];
}

const clock = (t: number) => {
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * What the recording says about its own reach: where it begins in the range, how many stretches it
 * stopped in, and how much open interest moved without a trade to place it. Honest, so nobody
 * reads a profile of a part of the range as the whole of it.
 */
export function oiCoverageNote(profile: RecordOiProfile, from: number, to: number): string {
  const spans = mergeSpans(profile.coverage?.intervals ?? []).filter(([a, b]) => b >= from && a <= to);
  if (spans.length === 0 || profile.intervals === 0) return "OI profile: the desk recorded no open interest in this range";
  const first = Math.max(spans[0][0], from);
  const parts = [first > from + 60_000 ? `recorded from ${clock(first)}` : "recorded for the whole range"];
  if (profile.skipped > 0) parts.push(`${profile.skipped} gap${profile.skipped === 1 ? "" : "s"} in the recording not read`);
  if (profile.unplaced_oi > 0) parts.push(`${compactSize(profile.unplaced_oi)} of open interest moved with no trade to place it`);
  if (profile.truncated) parts.push("only the first rows were read: zoom in");
  return `OI profile: ${parts.join(" · ")}`;
}

/** What an OI read was for, to tell whether the next one is needed. */
export interface OiLoaded {
  coin: string;
  bucket: number;
  from: number;
  to: number;
  /** when the answer came, ms */
  at: number;
}

/** A live range is read again after this long, ms (the recording grows every 5 s). */
export const OI_REFRESH_MS = 10_000;

/**
 * Whether the profile must be read again: another market, a bucket outside the reach of the one
 * read (half to four times), another range, or, for a range that ends near now, a read older than
 * `OI_REFRESH_MS`.
 */
export function oiNeedsRead(loaded: OiLoaded | null, want: { coin: string; bucket: number; from: number; to: number }, now: number, spanMs: number): boolean {
  if (!loaded) return true;
  if (loaded.coin !== want.coin) return true;
  if (!(loaded.bucket >= want.bucket / 2 && loaded.bucket <= want.bucket * 4)) return true;
  // a nudge of the chart is not another range: a candle's width either side
  if (Math.abs(loaded.from - want.from) > spanMs || (want.to < now - spanMs && Math.abs(loaded.to - want.to) > spanMs)) return true;
  return want.to >= now - spanMs && now - loaded.at >= OI_REFRESH_MS;
}
