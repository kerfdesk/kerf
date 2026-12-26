// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Reverse: the request, the rule for asking first, and what a finished reverse says. No DOM and no
// React in here, so it is tested on its own (tests/positions.test.mjs).

import { hideAmount } from "./shareMode.ts";
import type { ReverseSnapshot } from "./types";

/** What a reverse does, for the confirmation and the tooltips. */
export const REVERSE_NOTE =
  "A reduce-only IOC closes the position within 50 bps of the touch, then an IOC opens the other side for the size the close actually filled, read from its fills. Less than $10 is not reopened. CANCEL ALL and FLATTEN ALL stop a reverse that has not opened yet.";

export function reverseBody(coin: string, keepStop: boolean): { coin: string; keep_stop: boolean } {
  return { coin, keep_stop: keepStop };
}

/** A reverse asks first, unless 1-click trading is unlocked on the desk. */
export function reverseNeedsConfirm(oneClick: boolean): boolean {
  return !oneClick;
}

/** The reverse working on a market, if there is one. */
export function reverseWorking(reverses: readonly Pick<ReverseSnapshot, "coin" | "state">[] | undefined, coin: string): ReverseSnapshot | undefined {
  return (reverses ?? []).find((r) => r.coin === coin && (r.state === "closing" || r.state === "opening")) as ReverseSnapshot | undefined;
}

/** What the row says while a reverse works. */
export function reverseProgress(reverse: Pick<ReverseSnapshot, "state">): string {
  return reverse.state === "closing" ? "closing…" : "opening…";
}

const sizeText = (value: string) => (Number(value) > 0 ? hideAmount(value) : "0");

/** A finished reverse as a toast: its text and tone. */
export function reverseToast(reverse: ReverseSnapshot, name: string): { text: string; tone: "ok" | "warn" | "error" } {
  const from = reverse.was_long ? "long" : "short";
  const to = reverse.was_long ? "short" : "long";
  if (reverse.state === "failed") {
    const done = Number(reverse.closed_sz) > 0 ? ` (closed ${sizeText(reverse.closed_sz)}, opened ${sizeText(reverse.opened_sz)})` : "";
    return { text: `${name}: reverse of the ${from} failed${done}: ${reverse.reason || "no reason given"}`, tone: "error" };
  }
  if (!(Number(reverse.opened_sz) > 0)) {
    return { text: `${name}: closed ${sizeText(reverse.closed_sz)} of the ${from}, nothing reopened${reverse.reason ? `: ${reverse.reason}` : ""}`, tone: "warn" };
  }
  return { text: `${name}: reversed ${from} to ${to} · closed ${sizeText(reverse.closed_sz)}, opened ${sizeText(reverse.opened_sz)}${reverse.reason ? ` · ${reverse.reason}` : ""}`, tone: "ok" };
}

/**
 * The reverses that finished since the last look. `seen` holds the state of each reverse the page
 * has already heard of; the first look only records them, so the ones already finished when the
 * page opened are not announced. Returns the new `seen` and the newly finished ones, oldest first.
 */
export function newlyFinished(seen: ReadonlyMap<number, string> | null, reverses: readonly ReverseSnapshot[]): { seen: Map<number, string>; finished: ReverseSnapshot[] } {
  const next = new Map<number, string>(reverses.map((r) => [r.id, r.state]));
  if (seen === null) return { seen: next, finished: [] };
  // one that started and finished between two looks was never in `seen`: it counts as finished now
  const finished = reverses.filter((r) => (r.state === "done" || r.state === "failed") && seen.get(r.id) !== r.state).reverse();
  return { seen: next, finished };
}
