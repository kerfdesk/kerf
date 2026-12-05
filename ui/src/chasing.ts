// The order a Smart Maker or a Chase Exit is moving, as the book, the DOM ladder, the chart and the
// task card name it: `CHASING BID` for a buy that follows the best bid, `CHASING ASK` for a sell that
// follows the best ask. One source for all of them, read from the tasks of the core's state: the
// mark sits at the task's resting price, so it follows every re-quote. And the live strip of a
// working task: what it has saved against a taker so far, and what it saves if the rest fills.
// No DOM and no React in here, so it is tested on its own (tests/chasing.test.mjs).

import type { Chase, State } from "./types";

export type ChasingLabel = "CHASING BID" | "CHASING ASK";

/** The words on the tag: the side of the book the order rests on. */
export function chasingLabel(isBuy: boolean): ChasingLabel {
  return isBuy ? "CHASING BID" : "CHASING ASK";
}

/** One order a task is moving right now. */
export interface ChasingMark {
  /** the task's id (`#3` on its card) */
  id: number;
  coin: string;
  /** the side of the book it rests on: a buy rests on the bid */
  side: "bid" | "ask";
  /** where it rests now, and how much of it */
  px: number;
  sz: number;
  label: ChasingLabel;
  /** the task is a CHASE EXIT: a reduce-only close of a position */
  exit: boolean;
  /** how many times the task has moved its order so far */
  requotes: number;
}

type ChaseOrder = Pick<Chase, "id" | "coin" | "is_buy" | "outcome" | "resting_px" | "resting_sz"> & { stats?: Pick<Chase["stats"], "requotes"> };

/**
 * The orders the working Smart Makers and Chase Exits have on the book, in the order of the state.
 * A task that finished, or one with nothing resting at the moment (between two orders, stepped off
 * the book), has no mark.
 */
export function chasingMarks(state: { chases?: readonly ChaseOrder[] | null; chase_exits?: readonly number[] | null } | Pick<State, "chases" | "chase_exits"> | null | undefined): ChasingMark[] {
  const exits = new Set(state?.chase_exits ?? []);
  const marks: ChasingMark[] = [];
  for (const chase of state?.chases ?? []) {
    if (chase.outcome) continue;
    const px = Number(chase.resting_px);
    const sz = Number(chase.resting_sz);
    if (chase.resting_px == null || !(px > 0) || !(sz > 0)) continue;
    marks.push({ id: chase.id, coin: chase.coin, side: chase.is_buy ? "bid" : "ask", px, sz, label: chasingLabel(chase.is_buy), exit: exits.has(chase.id), requotes: chase.stats?.requotes ?? 0 });
  }
  return marks;
}

/** The marks of one market by price (two tasks at one price: the first of the state wins the tag). */
export function chasingByPrice(marks: readonly ChasingMark[], coin: string): Map<number, ChasingMark> {
  const at = new Map<number, ChasingMark>();
  for (const mark of marks) {
    if (mark.coin === coin && !at.has(mark.px)) at.set(mark.px, mark);
  }
  return at;
}

/** The live strip of a working task: every number is the task's own, or counted from the task's own. */
export interface ChaseStrip {
  label: ChasingLabel;
  /** the resting price as the core wrote it; null while nothing rests */
  px: string | null;
  requotes: number;
  /** filled / total, 0 to 100, whole percent */
  filledPct: number;
  /** the core's saving against a market taker on what has filled (price and fees); null before the first fill */
  savedUsd: number | null;
  /**
   * The saving if the rest fills too: what is saved so far plus the fee edge (taker minus maker and
   * builder, the task's own rates) on the size still to fill at the resting price. Null while there
   * is no price to count the rest at, or nothing is left.
   */
  fullUsd: number | null;
  /** the fee edge the rest is counted with, bps: negative when a maker fill costs more than a taker one */
  edgeBps: number;
}

export function chaseStrip(chase: Pick<Chase, "is_buy" | "total_sz" | "filled_sz" | "resting_px" | "stats" | "savings">): ChaseStrip {
  const total = Number(chase.total_sz);
  const filled = Number(chase.filled_sz);
  const s = chase.savings;
  const edgeBps = s.taker_fee_bps - s.maker_fee_bps - s.builder_fee_bps;
  const left = total > 0 && filled >= 0 ? Math.max(0, total - filled) : 0;
  const px = Number(chase.resting_px);
  const savedUsd = s.filled_sz > 0 ? s.saved_usd : null;
  const fullUsd = chase.resting_px != null && px > 0 && left > 0 && Number.isFinite(edgeBps) ? (savedUsd ?? 0) + (edgeBps / 10_000) * left * px : null;
  return {
    label: chasingLabel(chase.is_buy),
    px: chase.resting_px,
    requotes: chase.stats.requotes,
    filledPct: total > 0 ? Math.max(0, Math.min(100, Math.round((filled / total) * 100))) : 0,
    savedUsd,
    fullUsd,
    edgeBps,
  };
}
