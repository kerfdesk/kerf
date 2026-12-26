// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Take-profit ladder: the rows of the form (a distance from the entry and a share of the position
// per rung), the rungs it sends, the sizes the core will cut them to on the lot grid, and the
// compact text the stop badges and the positions table show. No DOM and no React in here, so it
// is tested on its own (tests/tp-ladder.test.mjs).

import { stopWord } from "./stopWord.ts";
import { fmtUsd, pxText, rounded } from "./format.ts";
import type { OrderRung, RungView, TpRung } from "./types";

/** Rungs per position, at most (the core's limit). */
export const MAX_RUNGS = 4;

/** The exchange's minimum order value: a rung below it cannot rest unless it closes the whole position. */
export const MIN_ORDER_USD = 10;

/** The bound of the market order a long's take-profit sends when it fires: the core's 10 %. */
const MARKET_SLIPPAGE = 0.1;

/** One row of the form, as typed. */
export interface RungDraft {
  /** distance from the average entry, % */
  distance: string;
  /** share of the position this rung closes, % */
  share: string;
}

export const DEFAULT_LADDER: readonly RungDraft[] = [
  { distance: "1", share: "30" },
  { distance: "2", share: "30" },
  { distance: "3", share: "40" },
];

/**
 * A row added after the last one: one step further out, with what the other rows leave of the
 * position. With nothing left its share is empty, for the user to take from the others.
 */
export function nextRow(rows: readonly RungDraft[]): RungDraft {
  const last = rows[rows.length - 1];
  const far = last && Number(last.distance) > 0 ? Number(last.distance) : 0;
  const used = rows.reduce((sum, row) => sum + (Number(row.share) > 0 ? Number(row.share) : 0), 0);
  const left = rounded(100 - used, 2);
  return { distance: String(rounded(far + 1, 4)), share: left > 0 ? String(Math.min(100, left)) : "" };
}

const blank = (row: RungDraft) => row.distance.trim() === "" && row.share.trim() === "";

/**
 * The rungs to send for the rows (rows left blank are skipped: none at all is no take-profit), or
 * the reason they cannot be sent. The checks and texts are the core's.
 */
export function ladderRungs(rows: readonly RungDraft[], isLong: boolean): TpRung[] | string {
  const filled = rows.filter((row) => !blank(row));
  if (filled.length > MAX_RUNGS) return `a take-profit ladder has at most ${MAX_RUNGS} rungs (${filled.length} given)`;
  const rungs: TpRung[] = [];
  let total = 0;
  for (const [i, row] of filled.entries()) {
    const n = i + 1;
    const share = Number(row.share);
    if (row.share.trim() === "" || !(share > 0 && share <= 100)) return `rung ${n}: the share must be above 0 and at most 100% of the position`;
    const pct = Number(row.distance);
    if (row.distance.trim() === "" || !(pct > 0 && pct < 500)) return `rung ${n}: the take-profit distance must be between 0 and 500%`;
    if (!isLong && pct >= 100) return `rung ${n}: a short's take-profit distance must be below 100%`;
    total += share;
    rungs.push({ pct, share_pct: share });
  }
  if (total > 100 + 1e-6) return `the rungs' shares add up to ${rounded(total, 4)}%: at most 100% of the position can be closed`;
  return rungs;
}

/** Where a rung triggers, before the tick grid: its own price, or the entry moved toward profit. */
export function rungLevel(rung: TpRung, isLong: boolean, entry: number): number | null {
  if (rung.px != null && rung.px > 0) return rung.px;
  if (rung.pct == null || !(rung.pct > 0) || !(entry > 0)) return null;
  return entry * (isLong ? 1 + rung.pct / 100 : 1 - rung.pct / 100);
}

/**
 * The size of every rung for a position of `position`, on the lot grid, as the core cuts them:
 * the first k rungs together get their summed share rounded down to the lot, a rung is the
 * difference of two such cuts. So the rungs never add up to more than the position and a ladder
 * of 100 % closes it to the last lot. A rung that fired gets nothing; the others split what is left.
 */
export function ladderSizes(rungs: readonly TpRung[], position: number, szDecimals: number): number[] {
  const scale = 10 ** szDecimals;
  const lots = Math.floor(Math.abs(position) * scale + 1e-6);
  const spent = rungs.filter((r) => r.done).reduce((sum, r) => sum + r.share_pct, 0);
  const left = 100 - spent;
  if (!(lots > 0) || !(left > 0)) return rungs.map(() => 0);
  const slack = Math.max(lots * 1e-9, 1e-6);
  let cumShare = 0;
  let cut = 0;
  return rungs.map((rung) => {
    if (rung.done || !(rung.share_pct > 0)) return 0;
    cumShare = Math.min(cumShare + rung.share_pct, left);
    const upto = Math.min(Math.floor((lots * cumShare) / left + slack), lots);
    const size = Math.max(0, upto - cut);
    cut = Math.max(cut, upto);
    return rounded(size / scale, szDecimals);
  });
}

/**
 * What the core would refuse about the rungs on a position of `position` from `entry`: a rung
 * that comes out under one lot, or worth less than $10 at the limit of its market order (unless
 * it closes the whole position). `null` when every rung can rest.
 */
export function ladderProblem(rungs: readonly TpRung[], isLong: boolean, entry: number, position: number, szDecimals: number): string | null {
  const sizes = ladderSizes(rungs, position, szDecimals);
  const held = Math.abs(position);
  for (const [i, rung] of rungs.entries()) {
    if (rung.done) continue;
    const n = i + 1;
    const sz = sizes[i];
    if (!(sz > 0)) return `rung ${n}: ${rung.share_pct}% of ${held} is less than one lot (${10 ** -szDecimals}) on this market - raise its share or drop the rung`;
    const level = rungLevel(rung, isLong, entry);
    if (level == null) continue;
    // the exchange values the order at the worse of the trigger and its market order's limit
    const value = (isLong ? level * (1 - MARKET_SLIPPAGE) : level) * sz;
    if (sz < held && value < MIN_ORDER_USD) return `rung ${n}: ${rung.share_pct}% is ${sz}, worth ${fmtUsd(value)} at the limit of its market order - Hyperliquid refuses orders under $${MIN_ORDER_USD}. Raise its share or use fewer rungs`;
  }
  return null;
}

const share = (pct: number) => `${rounded(pct, 2)}`;

/** The rungs as one short line: "TP 1% 30 · 2% 30 · 3% 40" (distance and share), "@105 30" for a price. */
export function ladderSummary(rungs: readonly TpRung[]): string {
  if (rungs.length === 0) return "";
  const parts = rungs.map((rung) => `${rung.px != null && rung.px > 0 ? `@${pxText(rung.px)}` : `${rounded(rung.pct ?? 0, 4)}%`} ${share(rung.share_pct)}`);
  return `${stopWord().tp} ${parts.join(" · ")}`;
}

/** The rows that make up a ladder, for editing it (a rung at a fixed price has no distance: it is left out). */
export function ladderRows(rungs: readonly TpRung[]): RungDraft[] {
  return rungs.filter((rung) => !rung.done && rung.pct != null && rung.pct > 0).map((rung) => ({ distance: String(rung.pct), share: String(rung.share_pct) }));
}

/**
 * The rungs still open of a ladder the core shows, as rows of the form for the position as it is
 * now: a rung dragged to a price becomes its distance from `entry`, and the shares are of what the
 * fired rungs left (rounded for the eye: the ladder itself goes back with `restingLadder`).
 */
export function openRows(views: readonly RungView[] | undefined, entry: number, isLong: boolean): RungDraft[] {
  const ladder = views ?? [];
  const left = 100 - ladder.filter((view) => view.state === "done").reduce((sum, view) => sum + view.share_pct, 0);
  if (!(left > 0)) return [];
  const distance = (view: RungView): number | null => {
    if (view.pct != null) return view.pct;
    const px = Number(view.trigger_px);
    if (!(entry > 0 && px > 0)) return null;
    return (isLong ? px / entry - 1 : 1 - px / entry) * 100;
  };
  return ladder.flatMap((view) => {
    const far = view.state === "done" ? null : distance(view);
    return far == null ? [] : [{ distance: String(rounded(far, 4)), share: String(rounded((view.share_pct * 100) / left, 2)) }];
  });
}

/**
 * The ladder the core shows, as it was set: fired rungs stay `done` and every share is of the
 * position the ladder was set on, so sending it with a moved stop changes no rung.
 */
export function restingLadder(views: readonly RungView[] | undefined): TpRung[] {
  return (views ?? []).map((view) => {
    const level = view.pct != null ? { pct: view.pct } : { px: Number(view.trigger_px) };
    return view.state === "done" ? { ...level, share_pct: view.share_pct, done: true } : { ...level, share_pct: view.share_pct };
  });
}

/** A ladder as the core shows it, in a few characters: "TP x3", or "TP 1/3 done" once rungs fired. */
export function ladderState(views: readonly RungView[] | undefined): string {
  if (!views || views.length === 0) return "";
  const done = views.filter((view) => view.state === "done").length;
  return done > 0 ? `${stopWord().tp} ${done}/${views.length} done` : `${stopWord().tp} x${views.length}`;
}

/** One line per rung, for a title: "1: 105.00 · 30% · 0.3 · armed". */
export function ladderDetail(views: readonly RungView[] | undefined): string {
  return (views ?? [])
    .map((view, i) => `${i + 1}: ${view.trigger_px || `+${rounded(view.pct ?? 0, 4)}% from the entry`} · ${share(view.share_pct)}% · ${view.sz} · ${view.state}${view.message ? ` - ${view.message}` : ""}`)
    .join("\n");
}

/** The label of a rung's line on the chart: "TP 2/3 30%". */
export function rungLabel(rung: OrderRung): string {
  return `${stopWord().tp} ${rung.index + 1}/${rung.of} ${share(rung.share_pct)}%`;
}
