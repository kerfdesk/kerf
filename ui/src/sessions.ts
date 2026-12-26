// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Several windows of the desk at once. The core counts the pages connected to it and names the one that may trade (the
// controller); the others are view-only until the user takes control from them. What the page needs to know is here, with
// no DOM and no React, so it is tested on its own (tests/sessions.test.mjs):
//
//   {"t": "ui_sessions", "count": <open UI connections>, "controller": <connection id>}   pushed on every connect, disconnect and takeover
//   {"t": "connection", "id": <n>}                                                          this page's own id, the first message on its socket
//   POST /api/ui/takeover {"connection": <my id>}                                           makes this page the controller
//   every non-GET /api/* request carries `X-Kerf-Connection: <my id>`; a page that is not the controller is answered HTTP 409
//   {"ok": false, "error": "view_only: ..."} to a request that starts or changes trading (cancels and flatten always pass)
//
// An older core sends none of it: `null` sessions, and the page behaves as it always did.

/** What the core last said of the pages connected to it. */
export interface UiSessions {
  count: number;
  /** the connection id of the page that may trade (null: the core did not name one) */
  controller: number | null;
}

/** The header every non-GET `/api/*` request carries. */
export const CONNECTION_HEADER = "X-Kerf-Connection";

/** What the view-only window says: a plain sentence, with the button that makes it the one that trades. */
export const VIEW_ONLY_BANNER = "View-only: another KERF window has control. You can watch, cancel and close here; new orders are blocked.";
export const TAKE_CONTROL = "Take Control Here";
/** The button while the takeover is on its way. */
export const TAKING_CONTROL = "Taking control…";
export const TAKEOVER_ROUTE = "/api/ui/takeover";

/**
 * What the window that holds the control says, quietly (it is a note, not a warning: nothing is wrong with this window):
 * "This window has control · 1 other KERF window is open in view-only mode." `count` is the number of windows the core counts, this one included.
 */
export function controllerNote(count: number): string {
  const others = Math.max(1, Math.floor(count) - 1);
  return `This window has control · ${others} other KERF ${others === 1 ? "window is" : "windows are"} open in view-only mode.`;
}

/** `{"t": "ui_sessions"}` as the page keeps it; null for a message that does not say a count (nothing is shown for it). */
export function parseUiSessions(message: Record<string, unknown>): UiSessions | null {
  const count = message.count;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  const controller = typeof message.controller === "number" && Number.isFinite(message.controller) ? message.controller : null;
  return { count: Math.floor(count), controller };
}

/**
 * What this page is among the windows of the desk.
 * - `alone`: one window (or an older core that says nothing, or a pop-out window of a page that may trade or that was not found): nothing to say
 * - `controller`: more than one window, and this one may trade
 * - `view-only`: more than one window, and another one holds the control; a pop-out window opened from such a page (v1.3.1)
 * A page that does not know its own number yet is never view-only: nothing is blocked on a guess.
 */
export type SessionRole = "alone" | "controller" | "view-only";

export function sessionRole(sessions: UiSessions | null, connection: number | null, popout = false, page: { viewOnly: boolean } | null = null): SessionRole {
  // a pop-out window is a part of its page (src/pagePass.ts): view-only when its page said it is, and nothing to say otherwise
  if (popout) return page?.viewOnly ? "view-only" : "alone";
  if (sessions === null || sessions.count <= 1 || connection === null) return "alone";
  return sessions.controller === connection ? "controller" : "view-only";
}

/** Whether `init` is a request that changes something: every method but GET and HEAD. */
function writes(init: { method?: string } | undefined): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return method !== "GET" && method !== "HEAD";
}

/**
 * The init of a request with the connection header on it when it should have one: a non-GET request to one of the desk's own
 * routes (`/api/...`), from a page that knows its number. A pop-out window carries the number of the desk page it was opened from
 * (`page`, src/pagePass.ts), so the core answers it as it answers that page; a window whose page is not known carries nothing, as
 * before v1.3.1. Anything else is returned as it is.
 */
export function withConnection<I extends { method?: string; headers?: HeadersInit }>(path: string, init: I | undefined, connection: number | null, popout = false, page: number | null = null): I | undefined {
  const carried = popout ? page : connection;
  if (carried === null || !path.startsWith("/api/") || !writes(init)) return init;
  const headers: Record<string, string> = {};
  const held = init?.headers;
  if (held instanceof Headers) held.forEach((value, key) => (headers[key] = value));
  else if (Array.isArray(held)) for (const [key, value] of held) headers[key] = value;
  else if (held) Object.assign(headers, held);
  headers[CONNECTION_HEADER] = String(carried);
  return { ...init, headers } as I;
}

/**
 * The routes that start or change trading: the core's own list (`CONTROLLER_ONLY`, crates/kerf/src/api.rs), which it refuses to a page that
 * is view-only. tests/sessions.test.mjs reads the core's list and compares the two.
 */
export const STARTS_TRADING: ReadonlySet<string> = new Set([
  "/api/oneclick/arm",
  "/api/oneclick/order",
  "/api/order/market",
  "/api/order/limit",
  "/api/chase/start",
  "/api/chase/take",
  "/api/ladder/start",
  "/api/ladder/move",
  "/api/iceberg/start",
  "/api/twap/start",
  "/api/entry/start",
  "/api/entry/move",
  "/api/pairs/start",
  "/api/basket",
  "/api/positions/reverse",
  "/api/positions/stop",
  "/api/positions/protect",
  "/api/orders/move",
  "/api/copy/start",
  "/api/copy/config",
  "/api/script/run",
  "/api/script/strategy/start",
  "/api/rules/save",
  "/api/rules/enable",
  "/api/alerts",
  "/api/leverage",
  "/api/dms",
  "/api/session",
  "/api/live/unlock",
  "/api/accounts/select",
]);

/** What a window says of a request it did not send because it does not know its number on the desk yet. */
export const NUMBER_OWED = "Not sent: this window is not connected to KERF yet. Try again in a moment.";

/**
 * Whether a request is held back until the window knows the number it carries. The core refuses a view-only page by the number on its
 * request, and a request with no number is refused to nobody: so a page that only watches could trade in the moment it did not know its
 * number, while it loads again and while its socket comes back (LEDGER 142). In that moment what starts trading is not sent; cancels,
 * closes and everything that only reads go as always. A pop-out window is held while the page it was opened from is awaited
 * (`pageAwaited`, src/pagePass.ts).
 */
export function numberOwed(path: string, init: { method?: string } | undefined, connection: number | null, popout = false, pageAwaited = false): boolean {
  if (!writes(init) || !STARTS_TRADING.has(path.split("?")[0])) return false;
  return popout ? pageAwaited : connection === null;
}

/** An answer that says this window is view-only: HTTP 409 and an error that starts `view_only`. */
export function isViewOnlyAnswer(status: number, error: string): boolean {
  return status === 409 && /^view_only\b/i.test(error.trim());
}

/** The reason of such an answer for a toast: the core's words without the machine prefix ("view_only: ..." becomes "..."). */
export function viewOnlyText(error: string): string {
  const rest = error.trim().replace(/^view_only\b[:\s-]*/i, "").trim();
  return rest === "" ? "this window is view-only: another KERF window holds the control" : rest;
}
