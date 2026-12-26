// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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

/**
 * A task's phase in a person's words (L-19). KERF names the phase by what its engine does ("retreat", "requoting", "settling", "parked"):
 * a card that said "retreat at 1,494.9" told a person nothing. `word` goes before the price on the card ("waiting at 1,494.9"); `what`
 * is the tooltip: why it is so and what comes next. A name this list does not know is shown as it came.
 */
export function chasePhaseWords(phase: string): { word: string; what: string } {
  switch (phase) {
    case "resting":
      return { word: "resting", what: "The order rests at the best price and moves with it." };
    case "retreat":
      return { word: "waiting", what: "The order stepped back from the best price: the flow turned against this side of the book (Anti-Snipe Shield). It moves up again when the flow calms." };
    case "parked":
      return { word: "waiting", what: "The price ran further than this task may follow it: the order waits at its limit for the price to come back." };
    case "placing":
      return { word: "placing", what: "The order is on its way to the exchange." };
    case "requoting":
      return { word: "moving", what: "The order is being moved to the new best price." };
    case "canceling":
      return { word: "canceling", what: "The resting order is being canceled." };
    case "checking":
      return { word: "checking", what: "An answer of the exchange did not come: KERF asks it what became of the order before it sends another." };
    case "taking":
      return { word: "taking", what: "What is left is being taken at market." };
    case "settling":
      return { word: "finishing", what: "Nothing more is sent: the task waits for the exchange to confirm its last fills." };
    case "paused":
      return { word: "paused", what: "The task is paused: nothing rests on the book until it goes on." };
    case "waiting":
      return { word: "waiting", what: "Nothing rests on the book right now: the task waits to place its next order." };
    case "done":
      return { word: "done", what: "All of it is filled." };
    case "canceled":
      return { word: "canceled", what: "The task was stopped before all of it filled." };
    case "failed":
      return { word: "failed", what: "The task stopped on an error: the reason is on its card." };
    default:
      return { word: phase, what: "" };
  }
}

/**
 * What a task is called where the person reads it. A market order with the form's stop is worked by the same engine, urgency Now, so that its stop is
 * placed for what it fills: the person pressed Market and paid the market's fee, and the card said "Smart Maker, buy ... saved $0.00 vs market".
 */
export const chaseName = (chase: Pick<Chase, "urgency">): "Market" | "Smart Maker" => (chase.urgency === "now" ? "Market" : "Smart Maker");

/**
 * What a finished task's fills cost against a market order of the same size, in words (L-19: the card said "against a taker +$0.22").
 * "saved $0.22 against a market order", in a narrow card "saved $0.22 vs market"; when it came out dearer, "cost $0.05 more than a market
 * order" ("cost $0.05 vs market"). `money` is the amount without its sign, as the card writes money.
 */
export function savedWords(usd: number, money: string): { lead: string; money: string; long: string; short: string; worse: boolean } {
  const worse = usd < 0;
  return worse ? { lead: "cost", money, long: "more than a market order", short: "vs market", worse } : { lead: "saved", money, long: "against a market order", short: "vs market", worse };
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
