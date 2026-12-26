// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Whale prints: the tape's minimum-size filter and the chart's Whale VWAP, which are one setting (the
// size from which a print counts as a large one). The VWAP is the volume-weighted average price of
// the desk's recorded prints at or above that size, from the start of the UTC day or the first
// visible bar (whichever is later); it is drawn only where the recording holds those prints. No DOM
// and no React in here, so it is tested on its own (tests/whale.test.mjs).

import type { RecordTrades } from "./types";

/** The presets of the filter, USD. */
export const WHALE_PRESETS: readonly number[] = [10_000, 25_000, 100_000];

/** The size the Whale VWAP uses while none is set. */
export const WHALE_DEFAULT_USD = 25_000;

/** The one number of a field: dollars above zero, `null` for anything else. */
export function parseUsd(text: string | null | undefined): number | null {
  if (text == null || text.trim() === "") return null;
  const value = Number(text.replace(/[,_$ ]/g, ""));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** The tape's minimum: the value set, or 0 (every print) while none is. */
export function whaleFilterUsd(text: string | null | undefined): number {
  return parseUsd(text) ?? 0;
}

/** The size the chart's Whale VWAP counts from: the value set, or `WHALE_DEFAULT_USD`. */
export function whaleThreshold(text: string | null | undefined): number {
  return parseUsd(text) ?? WHALE_DEFAULT_USD;
}

/** "$25k", "$1.5M", "$2,500": a size as the legend writes it. */
export function usdShort(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${trim(usd / 1_000_000)}M`;
  if (usd >= 10_000) return `$${trim(usd / 1_000)}k`;
  if (usd >= 1_000) return `$${usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return `$${trim(usd)}`;
}

function trim(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** "10K", "25K", "100K": a preset on its button. */
export function presetLabel(usd: number): string {
  return usd >= 1_000_000 ? `${trim(usd / 1_000_000)}M` : `${trim(usd / 1_000)}K`;
}

/** The legend's words: what the line is, said so nobody takes it for exchange data. */
export function whaleLegend(threshold: number): string {
  return `VWAP of prints >= ${usdShort(threshold)}, recorded`;
}

const DAY_MS = 86_400_000;

/** The start of the UTC day that holds `t`. */
export function utcDayStart(t: number): number {
  return Math.floor(t / DAY_MS) * DAY_MS;
}

/** Where the line starts: the start of the UTC day of the last visible bar, or the first visible bar when that is later. */
export function whaleAnchor(firstVisible: number, lastVisible: number): number {
  return Math.max(utcDayStart(lastVisible), firstVisible);
}

/** One recorded print: `[t_ms, price, size, aggressor]`. */
export type Print = RecordTrades["trades"][number];

/** The line: the average after each print that counts, and what it stands on. */
export interface WhaleVwap {
  threshold: number;
  anchor: number;
  /** the average of the prints so far, at the time of each print that counts */
  points: { t: number; vwap: number }[];
  /** `gaps[i]` is true when the recording stopped between `points[i]` and `points[i + 1]`: no line is drawn across */
  gaps: boolean[];
  /** the prints that count, their size (coins) and their notional (USD) */
  prints: number;
  volume: number;
  notional: number;
  /** the average of all of them; null when none */
  vwap: number | null;
  /** where the recording that holds the last print ends (the line goes no further); null with no print, or without coverage given */
  reach: number | null;
}

/**
 * The Whale VWAP of recorded prints: those from `anchor` on whose notional (price x size) is at
 * least `threshold`. `coverage` is where the recording held data: a print outside it is not counted
 * and the line is broken wherever the recording stopped between two prints. Without coverage
 * (null) every print given counts. The prints come oldest first, as the recording gives them.
 */
export function whaleVwap(trades: readonly Print[], threshold: number, anchor: number, coverage: readonly (readonly [number, number])[] | null): WhaleVwap {
  const out: WhaleVwap = { threshold, anchor, points: [], gaps: [], prints: 0, volume: 0, notional: 0, vwap: null, reach: null };
  if (!(threshold > 0)) return out;
  const inside = (t: number) => coverage === null || coverage.some(([from, to]) => t >= from && t <= to);
  const together = (a: number, b: number) => coverage === null || coverage.some(([from, to]) => a >= from && b <= to);
  for (const [t, px, sz] of trades) {
    if (!(t >= anchor) || !(px > 0) || !(sz > 0) || !inside(t)) continue;
    const usd = px * sz;
    if (!(usd >= threshold)) continue;
    out.prints += 1;
    out.volume += sz;
    out.notional += usd;
    const previous = out.points[out.points.length - 1];
    if (previous) out.gaps.push(!together(previous.t, t));
    out.points.push({ t, vwap: out.notional / out.volume });
  }
  out.vwap = out.volume > 0 ? out.notional / out.volume : null;
  const lastPoint = out.points[out.points.length - 1];
  if (lastPoint && coverage !== null) out.reach = coverage.find(([from, to]) => lastPoint.t >= from && lastPoint.t <= to)?.[1] ?? lastPoint.t;
  return out;
}

/** The line of the legend after the words: "64.12 · 38 prints"; what the recording gave when it gave nothing. */
export function whaleValueText(vwap: WhaleVwap | null, pxText: (px: number) => string): string {
  if (!vwap) return "reading the recording…";
  if (vwap.prints === 0) return "none recorded in this range";
  return `${pxText(vwap.vwap as number)} · ${vwap.prints} print${vwap.prints === 1 ? "" : "s"}`;
}

/** What one read of the trades is for, to tell whether the next one is needed. */
export interface WhaleLoaded {
  coin: string;
  anchor: number;
  to: number;
  at: number;
}

/** The most prints one read asks for (the recording keeps the newest of them when there are more). */
export const WHALE_READ_LIMIT = 150_000;

/** A live range is read again after this long, ms. */
export const WHALE_REFRESH_MS = 10_000;

/** Whether the trades must be read again: another market or anchor, or (a range that ends near now) a read older than the refresh. */
export function whaleNeedsRead(loaded: WhaleLoaded | null, want: { coin: string; anchor: number; to: number }, now: number, spanMs: number): boolean {
  if (!loaded) return true;
  if (loaded.coin !== want.coin || loaded.anchor !== want.anchor) return true;
  if (want.to > loaded.to + spanMs && want.to < now - spanMs) return true;
  return want.to >= now - spanMs && now - loaded.at >= WHALE_REFRESH_MS;
}
