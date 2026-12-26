// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The price of a stop serves one entry (v1.3.1): once the order is sent, or its position closed, the ticket of the new desk goes back to a stop in
// percent. On the desk of 1.2.3 the prices stay as typed, as before.

import type { StopDraft } from "./components/stops";
import { currentDesk } from "./deskShell";
import { stopByDistance } from "./stopDraft";
import { stopPricesSpent } from "./store";

const lean = () => currentDesk().shell === "modes";

/** The ticket's own prices (`sent`: the form that has gone; without it, the position is closed). */
export function ticketStopServed(sent?: Parameters<typeof stopPricesSpent>[0]): void {
  if (lean()) stopPricesSpent(sent);
}

/** The draft of a form that keeps its own (TWAP, Ladder, Breakout), once its order has gone. */
export const draftServed = (draft: StopDraft): StopDraft => (lean() ? stopByDistance(draft) : draft);
