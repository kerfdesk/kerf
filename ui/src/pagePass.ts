// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A pop-out window and the desk page it was opened from (v1.3.1, look-131 O.2).
//
// The core counts the desk pages connected to it and lets one of them trade; the others are view-only (src/sessions.ts). A pop-out window is a
// part of a page and carries no number of its own, so until v1.3.1 the core never refused it: an order panel opened from a view-only page sent
// its order. Now a window carries the number of ITS page, and the core answers it as it answers the page.
//
// How a window finds its page, with no word from the core:
// - every desk page has a name of its own, a short random token. It is kept for the tab (sessionStorage), so a reload keeps it;
// - a window is opened with the token in its address (`&from=<token>`);
// - the pages of one browser say their token, their connection number and whether they are view-only on a BroadcastChannel: when either
//   changes, and when a window asks ("who");
// - the window takes the word of the page with its token, and its requests carry that page's number.
// A window whose page is not found (closed, another browser, an address with no token) carries nothing, as before: nothing is blocked on a guess.
// A page that is on its way says so: it tells its windows "no connection" when its socket drops and when the tab unloads, and a window whose
// page said that, or has not answered the first question yet, holds what starts trading until the page names its number (`pageAwaited`;
// at most PAGE_BACK_MS, after which the page counts as not found).
//
// A duplicated tab starts with a copy of the token. A page that starts with a kept token asks first ("claim"); a page that already lives under
// it answers ("taken"), and the newcomer takes a new one. Until that is settled (CLAIM_MS) the newcomer says nothing of itself.
//
// No DOM and no React here: tested with plain Node (tests/v131-popout-view-only.test.mjs). The page's side is wired in src/store.ts.

/** The parameter of a pop-out's address that names the desk page it was opened from. */
export const PAGE_PARAM = "from";
/** Where a desk page keeps its token for a reload of its tab. */
export const PAGE_TOKEN_KEY = "kerf.deskPage";
/** How long a page that starts with a kept token waits for another page to say the token is taken. */
export const CLAIM_MS = 300;

/** How long a window waits for the first answer of the page it names. A page that still claims its token answers after CLAIM_MS. */
export const WHO_MS = 500;
/** How long a window waits for a page that said it has no connection (a reload, a socket on its way back) before the page counts as gone. */
export const PAGE_BACK_MS = 5000;

export const pageChannelName = (port: string): string => `kerf-desk-page-${port || "default"}`;

export type PageMessage =
  | { t: "page"; page: string; connection: number | null; viewOnly: boolean }
  | { t: "who" }
  | { t: "claim"; page: string }
  | { t: "taken"; page: string };

const TOKEN = /^[a-z0-9]{8,32}$/;

export function newPageToken(random: () => number = Math.random): string {
  let token = "";
  for (let i = 0; i < 12; i++) token += Math.floor(random() * 36).toString(36);
  return token;
}

/** A pop-out's address with the token of the page that opens it. An address that names a page already is left alone. */
export function withPageParam(url: string, token: string | null): string {
  if (!token || !TOKEN.test(token)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  if (new RegExp(`[?&]${PAGE_PARAM}=`).test(base)) return url;
  return `${base}${base.includes("?") ? "&" : "?"}${PAGE_PARAM}=${token}${hash}`;
}

/** The token of the page a pop-out was opened from, out of its own address; null when it names none. */
export function pageOf(search: string): string | null {
  const value = new URLSearchParams(search).get(PAGE_PARAM);
  return value !== null && TOKEN.test(value) ? value : null;
}

/** What a pop-out window knows of its page. */
export interface PagePass {
  /** the page's connection number, which the window's requests carry (null: the page has no connection now) */
  connection: number | null;
  /** the page may not trade: another window of the desk holds the control */
  viewOnly: boolean;
}

/**
 * Whether a window still waits for its page's number: it asked and the page has not answered yet (`askedAt`, for WHO_MS), or the page last
 * said it has no connection (`heardAt`, for PAGE_BACK_MS). While it waits, the window sends nothing that starts trading (src/sessions.ts,
 * `numberOwed`): the page may be one that only watches.
 */
export function pageAwaited(pass: PagePass | null, askedAt: number | null, heardAt: number | null, now: number): boolean {
  if (pass === null) return askedAt !== null && now - askedAt < WHO_MS;
  return pass.connection === null && heardAt !== null && now - heardAt < PAGE_BACK_MS;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The window's side: what a message on the channel says of ITS page. Null: the message is another page's, or not a page's word. */
export function passHeard(mine: string | null, message: unknown): PagePass | null {
  if (!mine || !isRecord(message) || message.t !== "page" || message.page !== mine) return null;
  const connection = typeof message.connection === "number" && Number.isFinite(message.connection) ? message.connection : null;
  return { connection, viewOnly: connection !== null && message.viewOnly === true };
}

/** What the page's side needs from the page. */
export interface PageDesk {
  post(message: PageMessage): void;
  /** this page's connection number and whether it is view-only, now */
  now(): PagePass;
  /** keeps the token for a reload of this tab */
  save(token: string): void;
  later(run: () => void, ms: number): void;
  random?: () => number;
}

/**
 * The page's side. `kept` is the token the tab had before this load (null: a new tab). `say()` is called whenever the page's connection or
 * its role changes; `heard()` with every message of the channel.
 */
export function pageSide(kept: string | null, desk: PageDesk): { token(): string; say(): void; leave(): void; heard(message: unknown): void } {
  const had = kept !== null && TOKEN.test(kept);
  let token = had ? (kept as string) : newPageToken(desk.random);
  // a new token is nobody else's; a kept one may be a duplicated tab's copy
  let settled = !had;
  const say = () => {
    if (settled) desk.post({ t: "page", page: token, ...desk.now() });
  };
  if (settled) {
    desk.save(token);
  } else {
    desk.post({ t: "claim", page: token });
    desk.later(() => {
      if (settled) return;
      settled = true;
      say();
    }, CLAIM_MS);
  }
  return {
    token: () => token,
    say,
    // the tab unloads (a reload, a close): its windows hear that the page has no connection now, whatever number it had
    leave() {
      if (settled) desk.post({ t: "page", page: token, connection: null, viewOnly: false });
    },
    heard(message) {
      if (!isRecord(message)) return;
      if (message.t === "who") say();
      else if (message.t === "claim" && message.page === token && settled) desk.post({ t: "taken", page: token });
      else if (message.t === "taken" && message.page === token && !settled) {
        token = newPageToken(desk.random);
        desk.save(token);
        settled = true;
        say();
      }
    },
  };
}
