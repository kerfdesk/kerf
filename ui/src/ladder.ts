// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Scaled Ladder: the choices of its form and the lines it draws on the candle chart: one for every level
// still on the book, the two ends of them carrying a grip. Dragging an end re-grids the unfilled levels;
// dragging any level between them shifts the whole grid in parallel. A move gives the grid a new id: the
// rows of the chain are one task, and every control acts on the grid that is current. No DOM and no React
// in here, so it is tested on its own (tests/ladder.test.mjs).

import type { ChartLevel, GridInfo, LevelMove } from "./chart";
import { ladderShiftBody } from "./chartTrade.ts";
import { fmtCompact } from "./format.ts";
import { ownLabel } from "./shareMode.ts";
import type { Ladder, Profile } from "./types";

/** The core's limits on the number of orders of one grid. */
export const MIN_ORDERS = 2;
export const MAX_ORDERS = 20;

/** The order counts the form offers. */
export const ORDER_CHOICES = [2, 3, 4, 6, 8, 10, 12, 16, 20];

export const PROFILES: { value: Profile; label: string; hint: string }[] = [
  { value: "flat", label: "Flat", hint: "equal size on every level" },
  { value: "linear", label: "Linear", hint: "size grows in equal steps from the nearest level to the deepest" },
  { value: "exponential", label: "Wick hunter", hint: "deeper level, larger order - for spikes and squeezes" },
  { value: "front_loaded", label: "Front-loaded", hint: "most size near the touch" },
];

/** The weight of each level, nearest to the market first, as the core sizes them (not normalized). */
export function levelWeights(profile: Profile, orders: number, skew: number): number[] {
  const s = Number.isFinite(skew) ? Math.min(20, Math.max(1, skew)) : 3;
  return Array.from({ length: orders }, (_, i) => {
    const t = orders > 1 ? i / (orders - 1) : 0;
    if (profile === "linear") return 1 + (s - 1) * t;
    if (profile === "exponential") return s ** t;
    if (profile === "front_loaded") return s ** (1 - t);
    return 1;
  });
}

/** The levels of a ladder that are on the book or on their way there. */
function unfilled(ladder: Pick<Ladder, "levels">) {
  return ladder.levels.filter((level) => level.state === "resting" || level.state === "pending");
}

/**
 * The nearest and the deepest level still on the book, which the two chart lines stand on. `null`
 * when fewer than two levels are left: the core cannot lay a grid of one order.
 */
export function ladderBounds(ladder: Pick<Ladder, "levels" | "finished_ms">): { start: number; end: number; open: number } | null {
  if (ladder.finished_ms) return null;
  const open = unfilled(ladder);
  if (open.length < MIN_ORDERS) return null;
  const start = Number(open[0].px);
  const end = Number(open[open.length - 1].px);
  if (!(start > 0) || !(end > 0) || start === end) return null;
  return { start, end, open: open.length };
}

/**
 * The lines of every ladder working on `coin`: one for each level still resting. The first and the last are
 * the grid's ends (`LADDER #7 START` and `END`, with their grips); the ones between are thin lines with their
 * size, which shift the whole grid when they are dragged.
 */
export function ladderLevels(coin: string, ladders: readonly Ladder[] | undefined): ChartLevel[] {
  const levels: ChartLevel[] = [];
  for (const ladder of ladders ?? []) {
    if (ladder.coin !== coin) continue;
    const bounds = ladderBounds(ladder);
    if (!bounds) continue;
    const open = unfilled(ladder);
    const grid: GridInfo = { id: ladder.id, start: bounds.start, end: bounds.end, levels: open.map((level) => ({ px: Number(level.px), sz: Number(level.sz) })) };
    const last = open.length - 1;
    open.forEach((level, i) => {
      const px = Number(level.px);
      const size = Number(level.sz);
      if (i === 0) levels.push({ px, label: `LADDER #${ladder.id} START`, tone: "ladder", move: { kind: "ladder_start", oid: ladder.id, long: ladder.is_buy, other: bounds.end, grid, size }, placement: "exchange" });
      else if (i === last) levels.push({ px, label: `LADDER #${ladder.id} END`, tone: "ladder", move: { kind: "ladder_end", oid: ladder.id, long: ladder.is_buy, other: bounds.start, grid, size }, placement: "exchange" });
      // the order's own id names the line (a level not on the book yet has none: the grid's id and its place)
      else levels.push({ px, label: ownLabel(`LADDER #${ladder.id}`, `$${fmtCompact(level.usd)}`, true), tone: "ladder", thin: true, move: { kind: "ladder_level", oid: level.oid ?? -(ladder.id * 100 + i), long: ladder.is_buy, grid, size }, placement: "exchange" });
    });
  }
  return levels;
}

/** The body of `/api/ladder/move` for a line dragged from `levelPx` to `px`: an end re-ranges the grid (the other end stays), any other level shifts both ends by the same delta. */
export function ladderMoveBody(move: Pick<LevelMove, "kind" | "oid" | "other" | "grid">, px: number, levelPx = px): { id: number; start_px: number; end_px: number } {
  return ladderShiftBody(move, levelPx, px);
}

/** One row of the task list: the grid that is current, and the ids of the chain a move made of it. */
export interface LadderRow {
  ladder: Ladder;
  /** the ids of the chain, the first grid first; the last is the current one */
  chain: number[];
  /** a move is on its way: the old entries are off the book and the new grid is not up yet */
  pending: boolean;
}

/**
 * The grids as the task list shows them: a move makes a new grid with a new id, and the old one is the same
 * task, so each chain is one row, the current grid's. The row keeps the place the chain had in the list.
 * An older core says nothing of chains: every grid is a chain of one.
 */
export function ladderRows(ladders: readonly Ladder[]): LadderRow[] {
  const byId = new Map(ladders.map((ladder) => [ladder.id, ladder]));
  const origin = (ladder: Ladder) => ladder.origin ?? ladder.id;
  const groups = new Map<number, Ladder[]>();
  for (const ladder of ladders) groups.set(origin(ladder), [...(groups.get(origin(ladder)) ?? []), ladder]);
  const rows: LadderRow[] = [];
  const done = new Set<number>();
  for (const ladder of ladders) {
    const key = origin(ladder);
    if (done.has(key)) continue;
    done.add(key);
    const group = groups.get(key) ?? [ladder];
    // the current grid: the one no later grid follows (or whose follower is gone from the list)
    const heads = group.filter((item) => item.moved_to == null || !byId.has(item.moved_to));
    const head = heads.reduce((best, item) => (item.id > best.id ? item : best), heads[0] ?? group[group.length - 1]);
    rows.push({ ladder: head, chain: group.map((item) => item.id).sort((a, b) => a - b), pending: group.some((item) => item.move_pending === true) });
  }
  return rows;
}

/** The id of the grid that is current for any id of its chain (`moved_to` followed to its end). */
export function currentLadderId(ladders: readonly Ladder[], id: number): number {
  const byId = new Map(ladders.map((ladder) => [ladder.id, ladder]));
  let current = id;
  for (let hops = 0; hops < 64; hops += 1) {
    const next = byId.get(current)?.moved_to;
    if (next == null || !byId.has(next)) break;
    current = next;
  }
  return current;
}

/** What a task row says of its chain: "ladder#7 -> #9, moved", or "ladder#7, moving" while the new grid is not up. */
export function chainText(row: Pick<LadderRow, "chain" | "pending">): string | null {
  if (row.chain.length < 2 && !row.pending) return null;
  const path = row.chain.map((id, i) => (i === 0 ? `ladder#${id}` : `#${id}`)).join(" -> ");
  return `${path}, ${row.pending ? "moving" : "moved"}`;
}

/** What the page says when `cancel` or `pull` answered: a move that was still on its way went with it. */
export function endNote(answer: { id: number; asked?: number; move_dropped?: boolean } | null | undefined, what: "pulled" | "canceled"): string {
  const id = answer?.id ?? 0;
  const moved = answer?.asked != null && answer.asked !== id ? ` (asked as #${answer.asked}: the grid had moved on)` : "";
  const dropped = answer?.move_dropped ? " The move that was on its way was cancelled with it: no new grid will start." : "";
  return `Ladder #${id} ${what}${moved}.${dropped}`;
}
