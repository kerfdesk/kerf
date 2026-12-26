// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The shapes of the chart tools that are more than a line between two points: the levels of a Fibonacci
// retracement and extension, and the two lines of a parallel channel. All of it is times and prices
// (never pixels), so the chart draws it wherever it is zoomed and an alert can be set on it. No DOM
// and no React in here, so it is tested on its own (tests/drawing-geometry.test.mjs).

import type { DrawPoint } from "./drawings.ts";

// ---- Fibonacci ----

export const FIB_LEVELS: readonly number[] = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
/** The two levels past the move that a retracement can add. */
export const FIB_EXTRA: readonly number[] = [1.272, 1.618];
/** The levels of an extension: the move from A to B laid again from C, to these multiples. */
export const FIB_EXT_LEVELS: readonly number[] = [0, 0.618, 1, 1.272, 1.618, 2, 2.618];

export interface FibLine {
  ratio: number;
  px: number;
}

/** The ratios a retracement draws. */
export function fibRatios(extra: boolean): number[] {
  return extra ? [...FIB_LEVELS, ...FIB_EXTRA] : [...FIB_LEVELS];
}

/**
 * The levels of a retracement of the move from `a` to `b`: 0 is where the move ended (`b`), 1 is
 * where it began (`a`), and 0.618 is the price a pullback of 61.8 % of the move reaches. Ratios
 * past 1 lie beyond the start.
 */
export function fibLevels(a: DrawPoint, b: DrawPoint, extra: boolean): FibLine[] {
  return fibRatios(extra)
    .map((ratio) => ({ ratio, px: b.px + (a.px - b.px) * ratio }))
    .filter((line) => line.px > 0 && Number.isFinite(line.px));
}

/** The levels of an extension: the move `a` to `b` laid again from `c`, to each multiple. */
export function fibExtLevels(a: DrawPoint, b: DrawPoint, c: DrawPoint): FibLine[] {
  return FIB_EXT_LEVELS.map((ratio) => ({ ratio, px: c.px + (b.px - a.px) * ratio })).filter((line) => line.px > 0 && Number.isFinite(line.px));
}

/** A ratio as the chart writes it: "0", "0.382", "1.618". */
export function ratioText(ratio: number): string {
  return String(Number(ratio.toFixed(3)));
}

// ---- parallel channel ----

/** A straight piece between two points of the chart. */
export interface Seg {
  t1: number;
  p1: number;
  t2: number;
  p2: number;
}

export interface Channel {
  /** the line through the first two points */
  base: Seg;
  /** its parallel through the third */
  parallel: Seg;
  /** halfway between the two */
  middle: Seg;
  /** the higher and the lower of the two lines */
  upper: Seg;
  lower: Seg;
  /** how far the parallel is from the base, in price (negative: below it) */
  offset: number;
}

/** A segment's price at a time (the line goes on past its ends). */
export function segPxAt(seg: Seg, t: number): number {
  return seg.p1 + ((seg.p2 - seg.p1) * (t - seg.t1)) / (seg.t2 - seg.t1);
}

const shifted = (seg: Seg, by: number): Seg => ({ t1: seg.t1, p1: seg.p1 + by, t2: seg.t2, p2: seg.p2 + by });

/** The channel of three points: a line through `a` and `b` and its parallel through `c`. Null when `a` and `b` are at one time. */
export function channelOf(a: DrawPoint, b: DrawPoint, c: DrawPoint): Channel | null {
  if (a.t === b.t) return null;
  const base: Seg = { t1: a.t, p1: a.px, t2: b.t, p2: b.px };
  const offset = c.px - segPxAt(base, c.t);
  const parallel = shifted(base, offset);
  const middle = shifted(base, offset / 2);
  return offset >= 0 ? { base, parallel, middle, upper: parallel, lower: base, offset } : { base, parallel, middle, upper: base, lower: parallel, offset };
}

/** Whether every end of a segment is a price above zero. */
export function segPositive(seg: Seg): boolean {
  return seg.p1 > 0 && seg.p2 > 0 && Number.isFinite(seg.p1) && Number.isFinite(seg.p2);
}

/** How far a drawn line goes beyond its two points. */
export type Reach = "none" | "right" | "both";

/**
 * Where a line through `from` and `to` is drawn between: the points themselves, or on past them by
 * `far` times their distance to the right (and the left). The chart clips what leaves its pane.
 */
export function reachEnds<T extends { x: number; y: number }>(from: T, to: T, reach: Reach, far = 400): [{ x: number; y: number }, { x: number; y: number }] {
  const left = from.x <= to.x ? from : to;
  const right = from.x <= to.x ? to : from;
  const dx = right.x - left.x;
  const dy = right.y - left.y;
  if (reach === "none" || dx === 0) return [left, right];
  const stretch = (k: number) => ({ x: left.x + dx * k, y: left.y + dy * k });
  return [reach === "both" ? stretch(-far) : left, stretch(1 + far)];
}
