// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Whether an ORDER ENTRY ticket is on screen. The ticket holds the one leverage control of the desk; a panel that also shows the
// market's leverage (the order book's head) prints it as plain text while a ticket is on screen and keeps its own control only where
// there is none (a workspace without ORDER ENTRY, a main tab other than the ticket's), so that the page never shows two.
import { useEffect } from "react";
import { createCell } from "./prefs";

const tickets = createCell<number>(0);

/** The ticket says it is on screen for as long as it is mounted. */
export function useAnnounceTicket(): void {
  useEffect(() => {
    tickets.set(tickets.get() + 1);
    return () => tickets.set(Math.max(0, tickets.get() - 1));
  }, []);
}

/** True while at least one ticket is on screen. */
export function useTicketOnScreen(): boolean {
  return tickets.use() > 0;
}
