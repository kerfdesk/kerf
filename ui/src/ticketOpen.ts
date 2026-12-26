// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket of a market was touched: the core is told once, and keeps the mid of that moment for the order the ticket
// sends (crates/kerf/src/core_decision.rs). The Execution Journal then shows how far the market moved between opening the
// ticket and sending - the cost of the delay, apart from the slippage of the fill itself.
//
// The core keeps the first word until an order takes it, so a second word changes nothing: the gap below only keeps a
// person's every click from being a request.

/** A market is told again no sooner than this: after an order the next touch starts the next ticket. */
export const TICKET_OPEN_GAP_MS = 5_000;

const told = new Map<string, number>();

/** Whether the touch of `coin` at `now` is one to tell the core of; remembers it when it is. */
export function ticketTouch(coin: string, now: number, seen: Map<string, number> = told): boolean {
  if (!coin) return false;
  const last = seen.get(coin);
  if (last !== undefined && now - last < TICKET_OPEN_GAP_MS && now >= last) return false;
  seen.set(coin, now);
  return true;
}

/** Tell the core the ticket of `coin` was touched. Nothing waits for the answer, and a failure is not the person's to read. */
export function ticketTouched(coin: string, send: (path: string, body: unknown) => Promise<unknown>, now: number = Date.now()): void {
  if (!ticketTouch(coin, now)) return;
  void send("/api/ticket/open", { coin }).catch(() => {});
}
