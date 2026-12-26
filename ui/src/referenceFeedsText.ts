// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the page says about the read-only market feeds of other venues (Binance, Coinbase, Bybit, OKX): the name of the
// switch in Setup, the pointer other screens give to it, the points of the consent dialog and the words of each state of
// the switch. No DOM, no React and no requests in here, so it is tested on its own (tests/reference-feeds.test.mjs).
// The view and the requests are in ./referenceFeeds.ts.

/** The switch in Setup, Feeds & MCP. */
export const FEEDS_SWITCH_NAME = "Enable Read-Only Market Feeds";

/** What a screen says in place of "start KERF with --allow-reference-feeds": the switch is on the page. */
export const FEEDS_POINTER = `Turn on ${FEEDS_SWITCH_NAME} in Setup, Feeds & MCP`;

/** The venues, as one phrase. */
export const FEEDS_VENUES = "Binance, Coinbase, Bybit and OKX";

/** The command that starts the desk with the feeds on, the pro way: the flag wins over the switch. */
export const FEEDS_COMMAND = "kerf run --allow-reference-feeds";

/** The consent dialog: three short honest points. */
export const CONSENT_TITLE = FEEDS_SWITCH_NAME;
export const CONSENT_POINTS: readonly string[] = [
  `KERF reads public price quotes from ${FEEDS_VENUES}. They feed the ghost lines of the chart, the Aggregated Perp Pulse and News-to-Trade.`,
  "Public data only: no key, no account, no order ever goes to those venues. Your keys and every order still go strictly to Hyperliquid.",
  "Until you agree, KERF talks to Hyperliquid and nothing else. You can turn this off again here at any time.",
];
export const CONSENT_ENABLE = "Enable Read-Only Feeds";

/** The hosts the feeds may contact, for the line under the switch when the core has not listed them. */
export const DEFAULT_FEED_HOSTS: readonly string[] = ["stream.binance.com", "data-stream.binance.vision", "fstream.binance.com", "ws-feed.exchange.coinbase.com", "stream.bybit.com", "ws.okx.com"];

/** The part of a view the words need (the whole view is in ./referenceFeeds.ts). */
export interface FeedsFacts {
  enabled: boolean;
  source: "cli" | "config" | "off";
  restart_required: boolean;
}

export interface SwitchWords {
  /** the switch is shown on */
  on: boolean;
  /** the switch cannot be changed from the page, and why */
  locked: boolean;
  /** the word on the right: "On · read-only", "Off", "On at the next start" */
  state: string;
  /** one line under the name */
  hint: string;
  /** why the switch is locked; null when it is not */
  lock: string | null;
}

export const LOCKED_BY_FLAG = `The desk was started with --allow-reference-feeds, and the command line wins. To turn the feeds off here, quit and start KERF without the flag.`;

/** The words of the switch for the state the core reports (null: the core has no such route, an older desk). */
export function switchWords(facts: FeedsFacts | null): SwitchWords {
  if (!facts) return { on: false, locked: true, state: "Not in this desk", hint: `This desk is older than the switch. Start it with ${FEEDS_COMMAND} to read the quotes of other venues.`, lock: "This desk has no switch for the read-only feeds: it was built before they could be turned on from the page." };
  if (facts.source === "cli") return { on: true, locked: true, state: "On · read-only", hint: `Public quotes from ${FEEDS_VENUES} feed the chart's ghost lines, the Perp Pulse and News-to-Trade. Started with the command line flag.`, lock: LOCKED_BY_FLAG };
  if (facts.enabled && facts.restart_required) return { on: true, locked: false, state: "On at the next start", hint: "Saved. The feeds start the next time KERF starts: nothing is read from other venues until then.", lock: null };
  if (!facts.enabled && facts.restart_required) return { on: false, locked: false, state: "Off at the next start", hint: "Saved. The feeds stop the next time KERF starts.", lock: null };
  if (facts.enabled) return { on: true, locked: false, state: "On · read-only", hint: `Public quotes from ${FEEDS_VENUES} feed the chart's ghost lines, the Perp Pulse and News-to-Trade. Keys and orders still go only to Hyperliquid.`, lock: null };
  return { on: false, locked: false, state: "Off", hint: `Public quotes from ${FEEDS_VENUES} for the chart, the Perp Pulse and News-to-Trade. Off: KERF talks to Hyperliquid only.`, lock: null };
}

/** The toast after a change: applied in place, or saved for the next start. */
export function changeToast(facts: FeedsFacts, wanted: boolean): string {
  if (facts.restart_required) return wanted ? "Saved: the read-only feeds start at the next start of KERF" : "Saved: the read-only feeds stop at the next start of KERF";
  return wanted ? "Read-only market feeds are on" : "Read-only market feeds are off: KERF talks to Hyperliquid only";
}
