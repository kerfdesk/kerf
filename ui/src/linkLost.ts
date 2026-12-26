// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the desk says when it has no prices or no link (v1.3.1): the reasons, the gravest first, each with how long it has lasted and what KERF does about
// it. One strip under the header shows the first one and how many more there are (components/desk/LinkStrip.tsx). Numbers alone, no React: tests/v131-link-strip.

import type { State } from "./types";

/** How long without a message of the feed before the prices on the desk are called old. */
export const OLD_PRICES_MS = 5_000;
/** A silence longer than this is no silence: the feed has said nothing since the engine started. */
const NEVER_MS = 24 * 3600 * 1000;

export interface LostReason {
  id: "link" | "feed" | "silent" | "held";
  /** what happened, with no full stop */
  what: string;
  /** what KERF does about it */
  doing: string;
  /** how long, ms; null: the desk was not there when it began */
  ms: number | null;
}

type Feed = Pick<State["feed"], "connected" | "silent_ms">;

export interface LostInput {
  link: "connecting" | "open" | "closed";
  /** ms since this page lost the engine */
  linkMs: number | null;
  feed: Feed | null | undefined;
  /** ms since this page first read `feed.connected: false` */
  feedMs: number | null;
  watchdog: State["feed_watchdog"] | null;
}

/** The feed is silent long enough for its prices to be old. */
export const feedIsOld = (feed: Feed | null | undefined): boolean => (feed?.silent_ms ?? 0) > OLD_PRICES_MS && !(feed?.connected === false && (feed?.silent_ms ?? 0) > NEVER_MS);

export function lostReasons(input: LostInput): LostReason[] {
  // with the engine gone its last word on the feed is old too: one reason, the true one
  if (input.link === "closed") {
    return [{ id: "link", what: "No link to the KERF engine", doing: "The numbers are frozen. KERF tries again every second; if it was closed, start it again.", ms: input.linkMs }];
  }
  const out: LostReason[] = [];
  const feed = input.feed;
  if (feed) {
    const never = feed.silent_ms > NEVER_MS;
    const ms = never ? input.feedMs : feed.silent_ms;
    if (!feed.connected && ms !== null && ms > OLD_PRICES_MS) {
      out.push({ id: "feed", what: "No link to Hyperliquid", doing: "KERF is connecting again by itself.", ms });
    } else if (feed.connected && !never && ms !== null && ms > OLD_PRICES_MS) {
      out.push({ id: "silent", what: "No prices from Hyperliquid", doing: "KERF opens the connection again if the silence lasts.", ms });
    }
  }
  if (input.watchdog?.state === "STALE_FEED") {
    const waiting = input.watchdog.waiting_for ?? [];
    out.push({
      id: "held",
      what: "Prices paused, your bots and tools wait",
      doing: `They go on once ${waiting.length > 0 ? waiting.join(" and ") : "the account"} ${waiting.length > 1 ? "have" : "has"} been read again.`,
      ms: input.watchdog.held_ms,
    });
  }
  return out;
}

/** "8 s", "1 min 04 s": the seconds count, a digit more never moves the sentence much. */
export function lostFor(ms: number | null): string {
  if (ms === null) return "";
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}
