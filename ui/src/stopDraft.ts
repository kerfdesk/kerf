// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fields of an exchange stop as typed (`StopDraft`), where no DOM and no React is needed: what becomes of a typed price when the form goes to
// another market, and what the form still misses. Tested on its own (tests/stop-draft.test.mjs).

import type { StopDraft } from "./components/stops";
import { DEFAULT_LADDER, ladderRungs } from "./tpLadder.ts";

/** The draft for another market: a stop typed as a price was that market's, so its field is empty and its switch stays on; a distance in percent holds. */
export function withoutStopPrice(draft: StopDraft): StopDraft {
  return draft.mode === "px" && draft.stop !== "" ? { ...draft, stop: "" } : draft;
}

/** The draft once its prices have served (the order has gone, or the position it guarded is closed): a stop in percent, as a new form has it. Its switch stays. */
export function stopByDistance(draft: StopDraft): StopDraft {
  return draft.mode === "px" ? { ...draft, mode: "pct", stop: "2", tp: "" } : draft;
}

/** What a stop that is on has no value for, or null. */
export function stopMissing(draft: StopDraft): "distance" | "price" | null {
  if (!draft.on || Number(draft.stop) > 0) return null;
  return draft.mode === "px" ? "price" : "distance";
}

/** A stop this far away or further is refused by the core, % (`BracketConfig::validate`, crates/hl-engines/src/bracket.rs). */
export const STOP_PCT_BELOW = 50;
/** A take-profit this far away or further is refused too, %; a short's from 100 %, which would be a price of zero. */
export const TP_PCT_BELOW = 500;

/** Why a take-profit in percent cannot be sent, in the core's words, or null (an empty field and a zero are no take-profit). */
export function tpProblem(tp: string, isLong: boolean): string | null {
  if (tp.trim() === "" || Number(tp) === 0) return null;
  if (!(Number(tp) > 0 && Number(tp) < TP_PCT_BELOW)) return `The take-profit distance must be between 0 and ${TP_PCT_BELOW}%.`;
  return !isLong && Number(tp) >= 100 ? "A short's take-profit distance must be below 100%." : null;
}

/**
 * Why the stop of a form cannot go as it is typed, in the words the core refuses it with, or null: the button says it before the press. `isLong`: the side
 * of the position; `price`: what the stop is measured from (the market's price, an entry's level), when it is known.
 */
export function stopProblem(draft: StopDraft, isLong: boolean, price?: number | null): string | null {
  if (!draft.on) return null;
  const missing = stopMissing(draft);
  if (missing) return `Enter the stop's ${missing}, or switch the stop off.`;
  const stop = Number(draft.stop);
  if (draft.mode === "pct" && stop >= STOP_PCT_BELOW) return `The stop distance must be below ${STOP_PCT_BELOW}%.`;
  if (draft.mode === "px" && price != null && price > 0 && (isLong ? stop >= price : stop <= price)) return `A ${isLong ? "long's stop must be below" : "short's stop must be above"} the price.`;
  if (draft.tpMode !== "ladder") return tpProblem(draft.tp, isLong);
  const rungs = ladderRungs(draft.ladder ?? [...DEFAULT_LADDER], isLong);
  return typeof rungs === "string" ? `${rungs.charAt(0).toUpperCase()}${rungs.slice(1)}.` : null;
}
