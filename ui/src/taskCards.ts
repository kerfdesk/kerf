// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How a task's card stands beside the chart: compact (its header and one line of what it does or what it did) or whole (its figures
// and its order feed). Both a working task and a finished one start compact since v1.2.0: a whole card is some 300 px, and with one
// task working the candles were left 30 % of a 1920x1080 window (23 % at 1440x900, where the card did not even fit its box). The
// header's + opens the cards, − folds them; the choice is remembered, one for working tasks and one for finished ones.
import { createPref } from "./prefs";

export type CardChoice = "compact" | "open";
const isChoice = (value: string): value is CardChoice => value === "compact" || value === "open";

/** A finished task's card. */
export const afterOrderPref = createPref<CardChoice>("kerf.afterOrder", "compact", isChoice);
/** A working task's card. */
export const liveOrderPref = createPref<CardChoice>("kerf.liveOrder", "compact", isChoice);
/**
 * READY TO EXECUTE, the summary of an order of the other types (a ladder, a TWAP, a breakout entry, an iceberg) while nothing works: one line under
 * the task cards, or the whole card with its three rows. The card is 116 px: with it the candles had 44.6 % of a 1920x1080 window, and 39 % beside
 * two finished tasks.
 */
export const readyCardPref = createPref<CardChoice>("kerf.readyCard", "compact", isChoice);

/** Whether the card of a task is whole, and the click that changes it (the header's + and −, the folded line's Details). */
export function useCardOpen(active: boolean): [open: boolean, toggle: () => void] {
  const live = liveOrderPref.use();
  const after = afterOrderPref.use();
  const open = (active ? live : after) === "open";
  return [open, () => (active ? liveOrderPref : afterOrderPref).set(open ? "compact" : "open")];
}

export { foldedNotes, type FoldedNote } from "./taskFold";
