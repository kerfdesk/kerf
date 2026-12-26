// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A tab that outlived its KERF. Every start of KERF makes a new sign-in, so a tab left open from the one before is not signed in to the next: its
// socket is refused, and so is every request. Without a look of its own the page cannot tell that from "nothing runs here": it said "KERF stopped"
// and its Reconnect did nothing, while KERF was running again (the live walk of 1.3.0, L-14). The look is two requests: the one route that needs no
// sign-in says a KERF answers on this address; a route of the desk then says whether this tab is let in.

/** What a request comes back with: the part of the transport's answer this look reads. */
export interface LookAnswer {
  status: number;
  json(): Promise<unknown>;
}

/**
 * What answers on the desk's address when the page's socket did not open: "none" (nothing, or something that is not KERF), "stopping" (a KERF
 * that is on its way out), "signin" (a KERF runs and refuses this tab: it has a new sign-in), "up" (a KERF runs and lets this tab in: the next
 * try of the socket opens).
 */
export type EngineLook = "none" | "stopping" | "signin" | "up";

/** The route that answers without a sign-in, and a light one of the desk that does not. */
export const HEALTH_ROUTE = "/api/health";
export const SIGNED_ROUTE = "/api/layouts";

export async function lookForEngine(ask: (path: string) => Promise<LookAnswer>): Promise<EngineLook> {
  let health: { app?: unknown; stopping?: unknown } | null = null;
  try {
    const answer = await ask(HEALTH_ROUTE);
    if (answer.status !== 200) return "none";
    health = (await answer.json()) as { app?: unknown; stopping?: unknown } | null;
  } catch {
    return "none";
  }
  if (!health || health.app !== "kerf") return "none";
  if (health.stopping === true) return "stopping";
  try {
    const answer = await ask(SIGNED_ROUTE);
    return answer.status === 401 ? "signin" : "up";
  } catch {
    // it answered a moment ago and does not now: it went away between the two requests
    return "none";
  }
}

/** The words of the screen and of a request that is not sent while the tab is signed out. */
export const NEW_SIGN_IN = "KERF is running again with a new sign-in: open it from the app or run kerf attach";

/**
 * How often a page whose connection broke without a quit asks: its socket retries once a second, and a browser logs every request to a closed
 * port, so the look goes with the first failed try and then with every fifth. A page that waits after a quit looks with each try: those are a
 * person's (the tab comes into view, Reconnect).
 */
export const looksOnTry = (failed: number, waiting: boolean): boolean => waiting || failed % 5 === 1;
