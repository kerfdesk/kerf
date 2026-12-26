// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Walls of the live order book: which resting levels are large enough to draw as heat on the chart, and the history a
// chart builds while it is open. A wall is a level whose dollar size reaches the threshold (a dollar figure, or a multiple
// of the median level of the book, which scales by itself from a thin market to a deep one). A wall that stays is a run
// from the time it was first seen to the time it was last seen; a run that has gone is kept for a while, so the band it
// made stays behind the candles. No DOM and no React in here, so it is tested on its own (tests/liquidity.test.mjs).

import type { Book, BookLevel } from "./types";
import type { OverlaySettings } from "./chartOverlays.ts";

export type WallSide = "bid" | "ask";

export interface BookRow {
  px: number;
  /** resting size in coins */
  sz: number;
  /** resting size in dollars */
  usd: number;
  orders: number;
}

export interface Wall extends BookRow {
  side: WallSide;
}

const finite = (value: number) => Number.isFinite(value);

/** The levels of one side as numbers, nearest first as the book gives them; a level that is not a positive price and size is dropped. */
export function rowsOf(levels: readonly BookLevel[] | undefined): BookRow[] {
  const rows: BookRow[] = [];
  for (const level of levels ?? []) {
    const px = Number(level[0]);
    const sz = Number(level[1]);
    if (!finite(px) || !finite(sz) || !(px > 0) || !(sz > 0)) continue;
    rows.push({ px, sz, usd: px * sz, orders: Number.isFinite(level[2]) ? level[2] : 1 });
  }
  return rows;
}

/** The median dollar size of the levels (both sides together); 0 for an empty book. */
export function medianUsd(rows: readonly { usd: number }[]): number {
  if (rows.length === 0) return 0;
  const sorted = rows.map((row) => row.usd).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The dollar size from which a level is a wall, under these settings and for this book. */
export function wallThreshold(settings: OverlaySettings["walls"], rows: readonly { usd: number }[]): number {
  if (settings.mode === "usd") return settings.usd;
  return medianUsd(rows) * settings.median;
}

/** The walls of a book, nearest to the touch first on each side (bids, then asks). Nothing for a book of another market. */
export function findWalls(book: Pick<Book, "bids" | "asks"> | null | undefined, settings: OverlaySettings["walls"]): { walls: Wall[]; threshold: number; median: number } {
  const bids = rowsOf(book?.bids);
  const asks = rowsOf(book?.asks);
  const all = [...bids, ...asks];
  const threshold = wallThreshold(settings, all);
  const median = medianUsd(all);
  if (!(threshold > 0)) return { walls: [], threshold, median };
  const walls: Wall[] = [];
  for (const row of bids) if (row.usd >= threshold) walls.push({ ...row, side: "bid" });
  for (const row of asks) if (row.usd >= threshold) walls.push({ ...row, side: "ask" });
  return { walls, threshold, median };
}

/** A wall that stood for a while: the first and last time it was seen, the largest and the latest size. */
export interface WallRun {
  key: string;
  side: WallSide;
  px: number;
  from: number;
  to: number;
  peakUsd: number;
  lastUsd: number;
  /** seen in the latest reading */
  live: boolean;
}

/** How long a wall may be missing from the book and still be the same wall (a replaced order, a book frame that skipped it). */
export const WALL_GRACE_MS = 2_500;
/** How long the history is kept, and how many runs of it. */
export const WALL_KEEP_MS = 20 * 60_000;
export const WALL_KEEP_RUNS = 400;
/** A run that is gone is drawn only if it stood at least this long: a flash is not a wall. */
export const WALL_MIN_LIFE_MS = 4_000;

/**
 * The walls of a chart, kept while it is open. `feed` takes each reading of the book (the walls found in it, the
 * time); `runs` is what to draw. A reading is thinned to one in `GAP_MS`, so a 25 Hz book costs one pass a second.
 */
export class WallTracker {
  private open = new Map<string, WallRun>();
  private done: WallRun[] = [];
  private lastAt = -Infinity;
  /** the market the runs are of: a run of another market is of no use */
  coin = "";

  static readonly GAP_MS = 500;

  clear() {
    this.open.clear();
    this.done = [];
    this.lastAt = -Infinity;
  }

  /** Whether a reading at `now` would be taken (the thinning). */
  due(now: number): boolean {
    return now - this.lastAt >= WallTracker.GAP_MS;
  }

  feed(now: number, walls: readonly Wall[], tick: number): void {
    if (!this.due(now)) return;
    this.lastAt = now;
    const seen = new Set<string>();
    for (const wall of walls) {
      const key = `${wall.side}:${tick > 0 ? Math.round(wall.px / tick) : wall.px}`;
      seen.add(key);
      const run = this.open.get(key);
      if (run) {
        run.to = now;
        run.lastUsd = wall.usd;
        run.peakUsd = Math.max(run.peakUsd, wall.usd);
        run.live = true;
      } else {
        this.open.set(key, { key, side: wall.side, px: wall.px, from: now, to: now, peakUsd: wall.usd, lastUsd: wall.usd, live: true });
      }
    }
    for (const [key, run] of this.open) {
      if (seen.has(key)) continue;
      run.live = false;
      if (now - run.to > WALL_GRACE_MS) {
        this.open.delete(key);
        this.done.push(run);
      }
    }
    const horizon = now - WALL_KEEP_MS;
    this.done = this.done.filter((run) => run.to >= horizon);
    if (this.done.length > WALL_KEEP_RUNS) this.done.splice(0, this.done.length - WALL_KEEP_RUNS);
  }

  /** The runs to draw: those standing now, and those that have gone after standing at least `minLife`; oldest first. */
  runs(minLife = WALL_MIN_LIFE_MS): WallRun[] {
    const out: WallRun[] = [];
    for (const run of this.done) if (run.to - run.from >= minLife) out.push(run);
    for (const run of this.open.values()) out.push(run);
    return out.sort((a, b) => a.from - b.from);
  }

  count(): number {
    return this.open.size + this.done.length;
  }
}

/** How strong a band is drawn: from a faint one at the threshold to a solid one at sixteen times it. */
export function wallAlpha(usd: number, threshold: number): number {
  if (!(threshold > 0) || !(usd > 0)) return 0.1;
  const steps = Math.log2(Math.max(1, usd / threshold)) / 4;
  return Number((0.14 + 0.5 * Math.min(1, steps)).toFixed(3));
}

/** The words of a wall's tag: "$1.2M" and, for a wall that stood a while, how long. */
export function wallText(run: Pick<WallRun, "peakUsd" | "lastUsd" | "from" | "to">, compact: (usd: number) => string): string {
  const age = run.to - run.from;
  const stood = age >= 60_000 ? ` · ${Math.round(age / 60_000)}m` : age >= 10_000 ? ` · ${Math.round(age / 1000)}s` : "";
  return `${compact(run.lastUsd)}${stood}`;
}

/** Why the overlay has nothing to draw, in one line; null when it has something or nothing needs saying. */
export function wallsReason(input: { bookCoin: string | null; coin: string; levels: number; threshold: number; found: number; settings: OverlaySettings["walls"] }): string | null {
  if (input.bookCoin !== input.coin) return `walls: the desk reads the order book of the selected market only (${input.bookCoin ?? "none yet"})`;
  if (input.levels === 0) return "walls: waiting for the order book";
  if (input.found === 0) return input.settings.mode === "usd" ? "walls: no level reaches the dollar threshold now" : "walls: no level is that many times the median level now";
  return null;
}
