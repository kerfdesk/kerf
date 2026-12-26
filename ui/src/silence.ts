// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A core that hangs (its process frozen, its socket still open) sends nothing and closes nothing: the page kept its last prices, book and P&L on
// screen as if they were live (the screen audit of 1.3.0, U-15). The core sends the desk's state several times a second, so a socket that is open and
// has said nothing for five seconds is a link that is lost: the page says so and takes no entry, as it does when the socket closes.

/** How long an open socket may say nothing. */
export const SILENT_MS = 5000;
/** How often it is looked at. */
export const LOOK_MS = 1000;

/**
 * Watches one connection. `look(now)` is true once, when it has been silent for too long. A look that comes late itself (the machine slept, the tab was
 * in the background, the page was busy) counts from there: what the core sent in the meantime is still on its way to the page.
 */
export function silenceWatch(start: number, silentMs = SILENT_MS, lookMs = LOOK_MS) {
  let heard = start;
  let looked = start;
  return {
    heard: (now: number) => {
      heard = now;
    },
    look: (now: number): boolean => {
      const late = now - looked > lookMs * 2.5;
      looked = now;
      if (late) heard = now;
      return now - heard > silentMs;
    },
  };
}

/** What a request that got no answer from a core that hangs says: an order in it may still go out. */
export const silentWords = (sends: boolean): string =>
  sends
    ? "The KERF engine has stopped answering. What you just sent may still go out when it is back: look at your orders and positions before you send it again."
    : "The KERF engine has stopped answering.";
