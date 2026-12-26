// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one way a 1-click order leaves the page: a click in the order book, Join Best Bid and Ask, a click on the chart and its menu. They follow the
// order entry alike (the screen audit of 1.3.0, U-21): with Reduce only on there, the order is reduce-only; the form's exchange stop does not go with
// an order that rests, and the words of the order say so.

import { isSpot } from "./carry";
import { RepeatedPress, errorText } from "./errors";
import type { Press } from "./pressGuard";
import { getSnapshot, post } from "./store";

/** Whether the order entry only reduces, for an order on `coin`: a spot order never is reduce-only. */
export function onlyReduces(coin: string): boolean {
  const s = getSnapshot();
  return s.makerForm.reduceOnly && !isSpot(s.marketByCoin.get(coin));
}

/** Sends a post-only order at `px`; resolves with what its notice adds: "", " · reduce-only" or " · no stop attached". */
export async function sendOneClick(coin: string, isBuy: boolean, px: number, usd: number, by?: Press): Promise<string> {
  const s = getSnapshot();
  const reduces = onlyReduces(coin);
  const stop = !reduces && s.makerForm.stopDraft.on && !isSpot(s.marketByCoin.get(coin));
  try {
    await post("/api/oneclick/order", { coin, is_buy: isBuy, px, usd, ...(reduces ? { reduce_only: true } : {}) }, undefined, by);
  } catch (error) {
    if (!reduces || error instanceof RepeatedPress) throw error;
    // a click that only reduces is the order entry's doing: a refusal names it
    throw new Error(`Reduce only is on in the order entry: ${errorText(error)}`);
  }
  return reduces ? " \u00b7 reduce-only" : stop ? " \u00b7 no stop attached" : "";
}
