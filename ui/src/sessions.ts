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
export const TAKING_CONTROL = "Taking control...";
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
 * - `alone`: one window (or an older core that says nothing, or a pop-out window, which is a part of the desk page): nothing to say
 * - `controller`: more than one window, and this one may trade
 * - `view-only`: more than one window, and another one holds the control
 * A page that does not know its own number yet is never view-only: nothing is blocked on a guess.
 */
export type SessionRole = "alone" | "controller" | "view-only";

export function sessionRole(sessions: UiSessions | null, connection: number | null, popout = false): SessionRole {
  if (popout || sessions === null || sessions.count <= 1 || connection === null) return "alone";
  return sessions.controller === connection ? "controller" : "view-only";
}

/** Whether `init` is a request that changes something: every method but GET and HEAD. */
function writes(init: { method?: string } | undefined): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return method !== "GET" && method !== "HEAD";
}

/**
 * The init of a request with the connection header on it when it should have one: a non-GET request to one of the desk's own
 * routes (`/api/...`), from a page that knows its number and is not a pop-out window. Anything else is returned as it is.
 */
export function withConnection<I extends { method?: string; headers?: HeadersInit }>(path: string, init: I | undefined, connection: number | null, popout = false): I | undefined {
  if (connection === null || popout || !path.startsWith("/api/") || !writes(init)) return init;
  const headers: Record<string, string> = {};
  const held = init?.headers;
  if (held instanceof Headers) held.forEach((value, key) => (headers[key] = value));
  else if (Array.isArray(held)) for (const [key, value] of held) headers[key] = value;
  else if (held) Object.assign(headers, held);
  headers[CONNECTION_HEADER] = String(connection);
  return { ...init, headers } as I;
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
