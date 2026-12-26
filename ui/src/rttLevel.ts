// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How the link to the exchange is worded and coloured: neutral below 600 ms, "High RTT" (amber) from 600 ms, "Slow" (amber) from 1000 ms.
// 250-400 ms to Hyperliquid is a normal link for a desk outside Asia; the badges used to turn amber at about 300 ms, and every screenshot
// a user posted made the desk look slow. This is display only: it blocks nothing. What guards trading (the stale-data guard, the feed
// watchdog and STALE_FEED, Anti-Snipe's feed age, the hotkey locks) has thresholds of its own, in the core, and none of them is here.
// The core says `rtt.high` by the same two figures (crates/kerf/src/core_v120.rs); the sandbox's link mirrors it (src/demo/link.ts).
// No DOM, erasable TypeScript only.

import type { RttView } from "./types";

/** From this many ms the link is "High RTT". */
export const RTT_HIGH_MS = 600;
/** From this many ms it is "Slow". */
export const RTT_SLOW_MS = 1000;

export type RttLevel = "ok" | "high" | "slow";

/** The level of a round trip of `ms`: 599 is neutral, 600 is high, 999 is high, 1000 is slow. */
export function rttLevelOfMs(ms: number | null | undefined): RttLevel {
  if (ms == null || !Number.isFinite(ms)) return "ok";
  return ms >= RTT_SLOW_MS ? "slow" : ms >= RTT_HIGH_MS ? "high" : "ok";
}

/**
 * The level of the link as the core's `state.rtt` says it. The core's own `high` gates it (a link it does not call high is neutral); the
 * figure it shows decides between "High RTT" and "Slow", and a figure below 600 ms is neutral whatever the flag says (an older core
 * flagged 300 ms). `high` with no figure is "High RTT": the core said so, and has nothing to count.
 */
export function rttLevel(rtt: RttView | null | undefined): RttLevel {
  if (!rtt?.high) return "ok";
  return rtt.shown_ms == null ? "high" : rttLevelOfMs(rtt.shown_ms);
}

/** The word of a level in the badges: "High RTT", "Slow", or "" while the link is neutral. */
export function rttWord(level: RttLevel): string {
  return level === "slow" ? "Slow" : level === "high" ? "High RTT" : "";
}
