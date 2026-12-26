// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Bulk actions on the positions table: which positions a click would touch, worked out from what
// the table shows, and what the core answered. No DOM and no React in here, so it is tested on
// its own (tests/positions.test.mjs).

// with its extension, so node --test loads these modules as they are
import { fmtUsd } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import type { BulkAction, BulkAnswer, Pair, Position, ReverseSnapshot } from "./types";

export interface BulkChoice {
  action: BulkAction;
  /** trim only: the share of every position to close, between 0 and 1 */
  fraction?: number;
}

export const BULK_CHOICES: { choice: BulkChoice; label: string }[] = [
  { choice: { action: "close_losers" }, label: "Close losers" },
  { choice: { action: "close_winners" }, label: "Close winners" },
  // v1.3.1: "Trim 50%" did not say that it closes, nor that it closes a share of EVERY position (a newcomer took it for this market's)
  { choice: { action: "trim", fraction: 0.25 }, label: "Close 25% of all" },
  { choice: { action: "trim", fraction: 0.5 }, label: "Close 50% of all" },
];

export function bulkLabel(choice: BulkChoice): string {
  const known = BULK_CHOICES.find((item) => item.choice.action === choice.action && item.choice.fraction === choice.fraction);
  return known ? known.label : `Close ${Math.round((choice.fraction ?? 0) * 100)}% of all`;
}

/** What the action does, in a sentence, for the top of the confirmation. */
export function bulkSentence(choice: BulkChoice, maker: boolean): string {
  const how = maker ? "with reduce-only Smart Makers (post-only, they may not fill at once)" : "at market with reduce-only IOC orders";
  switch (choice.action) {
    case "close_losers":
      return `Closes every perp position whose unrealized P&L is below zero, ${how}.`;
    case "close_winners":
      return `Closes every perp position whose unrealized P&L is above zero, ${how}.`;
    default:
      return `Closes ${Math.round((choice.fraction ?? 0) * 100)}% of every perp position, ${how}.`;
  }
}

export interface BulkRow {
  coin: string;
  name: string;
  long: boolean;
  size: string;
  upnl: number | null;
  /** USD the close takes off the position */
  closeUsd: number | null;
  /** why the core leaves it alone, when that can be told from the page */
  leftAlone: string | null;
}

export interface BulkPreview {
  rows: BulkRow[];
  /** rows that will be closed */
  affected: number;
  leftAlone: number;
  /** unrealized P&L of the rows that will be closed */
  upnl: number;
}

/** What the core leaves alone that the page can tell: a leg of a running pair, a market with a reverse working. */
export interface BulkContext {
  name: (coin: string) => string;
  pairs?: readonly Pick<Pair, "state" | "config">[];
  reverses?: readonly Pick<ReverseSnapshot, "coin" | "state">[];
}

/** The positions a click picks, by the core's own rule: P&L below zero, above zero, or every one. A position with no mark is picked by none of the first two. */
export function bulkPicks(choice: BulkChoice, positions: readonly Position[]): Position[] {
  return positions.filter((position) => {
    if (!(Number(position.szi) !== 0)) return false;
    if (choice.action === "trim") return true;
    if (position.upnl == null) return false;
    return choice.action === "close_losers" ? position.upnl < 0 : position.upnl > 0;
  });
}

/**
 * The confirmation's list: each position the action would touch, and the ones the core leaves
 * alone with the reason (the page knows pairs and reverses; a market with a passive close working
 * is only known to the core).
 */
export function bulkPreview(choice: BulkChoice, positions: readonly Position[], context: BulkContext): BulkPreview {
  const legs = new Set<string>();
  for (const pair of context.pairs ?? []) {
    if (pair.state === "opening" || pair.state === "open" || pair.state === "closing") {
      legs.add(pair.config.leg_a);
      legs.add(pair.config.leg_b);
    }
  }
  const reversing = new Set((context.reverses ?? []).filter((r) => r.state === "closing" || r.state === "opening").map((r) => r.coin));
  const fraction = choice.action === "trim" ? (choice.fraction ?? 0) : 1;
  const rows = bulkPicks(choice, positions).map((position): BulkRow => {
    const size = Number(position.szi);
    const closeUsd = position.notional == null ? null : position.notional * fraction;
    let leftAlone: string | null = null;
    if (legs.has(position.coin)) leftAlone = "a leg of a running pair: close the pair from its card";
    else if (reversing.has(position.coin)) leftAlone = "a reverse is working on it";
    else if (fraction < 1 && closeUsd != null && closeUsd < MIN_ORDER_USD) leftAlone = `${fmtUsd(closeUsd)} is under the $${MIN_ORDER_USD} minimum order`;
    return { coin: position.coin, name: context.name(position.coin), long: size > 0, size: position.szi.replace("-", ""), upnl: position.upnl, closeUsd, leftAlone };
  });
  const closing = rows.filter((row) => row.leftAlone === null);
  return { rows, affected: closing.length, leftAlone: rows.length - closing.length, upnl: closing.reduce((sum, row) => sum + (row.upnl ?? 0), 0) };
}

export function bulkBody(choice: BulkChoice, maker: boolean): { action: BulkAction; fraction?: number; maker: boolean } {
  return choice.action === "trim" ? { action: choice.action, fraction: choice.fraction, maker } : { action: choice.action, maker };
}

/** The answer in one line, for the toast and the head of the result. */
/** `name`: the words of the button that was pressed; without it, the core's own name of the action ("trim 25%"). */
export function bulkSummary(answer: BulkAnswer, name: string = answer.action): string {
  const closed = answer.closed.length;
  const left = answer.skipped.length;
  return `${name}: ${closed} position${closed === 1 ? "" : "s"} closing, ${left} left alone`;
}

/** The toast when a bulk action has nothing to act on. */
export function bulkNothing(choice: BulkChoice): string {
  const what = choice.action === "close_losers" ? "no position is in loss" : choice.action === "close_winners" ? "no position is in profit" : "no open position";
  return `${bulkLabel(choice)}: ${what}`;
}
