// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Leverage is a setting of one market, set where the market is traded (owner 20.12): the last check before LIVE and Setup do not carry a
// control of their own; their link asks for the control on Trading (the ticket's Margin line, or the order book's header where there is no ticket), and the dialog they are in closes first.
import { createCell } from "./prefs";
import { currentDesk, enterDeskMode } from "./deskShell";
import { toast } from "./toast";

/** The market whose leverage control should open, with a count so that the same market asked twice opens twice. */
export const leverageRequest = createCell<{ coin: string; n: number } | null>(null);

/** Asks Setup to close (the page listens: App.tsx). */
export const setupCloseRequest = createCell(0);

/** Opens the leverage control of `coin` on Trading (the modes desk goes to Trading first). */
export function openLeverageOn(coin: string): void {
  if (currentDesk().shell === "modes") enterDeskMode("trading");
  const n = (leverageRequest.get()?.n ?? 0) + 1;
  // after the dialog closed and Trading drew its book
  window.setTimeout(() => {
    leverageRequest.set({ coin, n });
    // the control that opens takes the request: nobody has one on screen (Reduce only hides it, or the panels are closed)
    if (leverageRequest.get() === null) return;
    leverageRequest.set(null);
    toast("Leverage is on the Margin line of the Order panel. Open the panel and turn Reduce only off to see it.", "info");
  }, 120);
}
