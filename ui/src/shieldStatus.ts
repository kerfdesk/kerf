// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Anti-Snipe Shield's status, as one honest word. The bare word "Shield" on the desk means this and nothing else: the rules of
// Setup, Risk & Execution, Anti-Snipe Shield, which need the read-only market feeds of Binance and Coinbase and, on a live desk, the
// switch "Armed for a live desk". (The per-order toggle that steps a resting order back from toxic flow is in the ticket's Advanced
// execution row; its readout says "Anti-Snipe on / off", and it works without any feed.)
//
// v1.2.0: ONE source of truth. The core judges the Shield (`state.shield`, the same object as `rules.shield`: its state, its chip
// words, its reason and the leader feeds the rules read) and this file only maps that object to a tone, a tooltip and a click. The
// v1.1.4 computation below (the feeds, the presets, "Armed for a live desk") is kept for one case only: a core older than v1.2.0 that
// sends no object. "Shield ON" is never printed except by the core's own `on`, or, on that older core, with a preset on, armed for
// live AND the feeds on. No DOM and no React in here, so it is tested on its own (tests/v120-shield.test.mjs, tests/v114-shield.test.mjs);
// the chip is components/ShieldChip.tsx.

import { SNIPE_PRESETS, findSnipeRule } from "./snipePresets.ts";
import type { RulesView, RuleView, ShieldCoreState, ShieldLeader, ShieldView } from "./types";

/** The six states of the core, in its order of precedence. */
export type ShieldState = ShieldCoreState;

/** The four states the page's own (v1.1.4) computation can tell: it knows nothing of a pause or of a feed that runs on a fallback. */
export type LegacyShieldState = "no_feeds" | "off" | "dry" | "on";

/** What a preset's rule says about itself; the book has none for a preset that was never switched on. */
export type ShieldRuleFlags = Pick<RuleView, "enabled" | "live"> | null | undefined;

export interface ShieldStatus {
  state: ShieldState;
  /** the words after "Shield" */
  word: string;
  /** the whole chip text: "Shield BOOK ONLY" (the core's own words when it sent them) */
  label: string;
  /** `paused`: amber with a red edge, so it never looks like `dry` */
  tone: "grey" | "amber" | "green" | "paused";
  /** the tooltip: what the state means, the leader feeds, and where the click goes */
  title: string;
  /** a click resumes the rules in one step (state paused): it does not open Setup */
  resume: boolean;
  /** what paused the rule book ("CANCEL ALL", "FLATTEN ALL", "the person"); null when it is not paused */
  pausedBy: string | null;
  /** where the status comes from: the core's object, or the page's own computation (a core older than v1.2.0) */
  source: "core" | "page";
}

/**
 * The state of the Shield, the page's own way (a core older than v1.2.0). `feedsOn`: the read-only reference feeds are on. `rules`: the rule
 * of each preset (undefined: never switched on). A preset counts when it is on; it is armed when it is on and has the LIVE switch of its rule on.
 */
export function shieldState(feedsOn: boolean, rules: readonly ShieldRuleFlags[]): LegacyShieldState {
  if (!feedsOn) return "no_feeds";
  const on = rules.filter((rule) => rule?.enabled);
  if (on.length === 0) return "off";
  return on.some((rule) => rule?.live) ? "on" : "dry";
}

/** The sentence of every tooltip that says where the click goes (a pop-out window swaps it for where to change it). */
export const SHIELD_CLICK_HINT = "Click to open Setup, Risk & Execution, Anti-Snipe Shield.";
/** The end of the tooltip of a paused Shield: the click resumes the rules. (A pop-out window swaps it for where to resume them.) */
export const SHIELD_RESUME_HINT = "Click to resume.";
const WHERE = SHIELD_CLICK_HINT;
const NOT_TOXIC = "(The per-order switch in Order's Advanced execution works without feeds.)";

const TEXT: Record<LegacyShieldState, { word: string; tone: ShieldStatus["tone"]; title: string }> = {
  no_feeds: {
    word: "BOOK ONLY",
    tone: "grey",
    title: `Anti-Snipe Shield: the book only. Its rules read the public quotes of Binance and Coinbase, and the read-only market feeds are off, so no preset can fire. ${WHERE} ${NOT_TOXIC}`,
  },
  off: {
    word: "OFF",
    tone: "grey",
    title: `Anti-Snipe Shield: the feeds are on, but no preset is switched on. ${WHERE} ${NOT_TOXIC}`,
  },
  dry: {
    word: "DRY (alerts only)",
    tone: "amber",
    title: `Anti-Snipe Shield: watching, but on a live desk the presets only alert what they would have done until "Armed for a live desk" is on. ${WHERE} ${NOT_TOXIC}`,
  },
  on: {
    word: "ON",
    tone: "green",
    title: `Anti-Snipe Shield: on and armed for live. When BTC or ETH moves fast on a leading venue, the desk cancels its resting makers and holds the Smart Maker for a few seconds; stops and positions are never touched. ${WHERE} ${NOT_TOXIC}`,
  },
};

/** The chip for a state, from the page's own computation (a core older than v1.2.0). */
export function shieldStatusOf(state: LegacyShieldState): ShieldStatus {
  const text = TEXT[state];
  return { state, word: text.word, label: `Shield ${text.word}`, tone: text.tone, title: text.title, resume: false, pausedBy: null, source: "page" };
}

// ---- the core's object ----

const TONE: Record<ShieldCoreState, ShieldStatus["tone"]> = { no_feeds: "grey", off: "grey", paused: "paused", dry: "amber", degraded: "amber", on: "green" };

/** Whether a push carries a Shield the page can print: a known state and the chip's words. Anything else counts as "no object". */
export function isShieldView(value: unknown): value is ShieldView {
  const view = value as Partial<ShieldView> | null | undefined;
  return typeof view === "object" && view !== null && typeof view.state === "string" && Object.prototype.hasOwnProperty.call(TONE, view.state) && typeof view.label === "string" && view.label.trim() !== "";
}

/** The line of one leader feed, as the core wrote it; the old words (`venue coin · state`) for a core that sent none. */
export function leaderLine(feed: Pick<ShieldLeader, "venue" | "coin" | "state"> & { line?: string | null }): string {
  return typeof feed.line === "string" && feed.line.trim() !== "" ? feed.line : `${feed.venue} ${feed.coin} · ${feed.state}`;
}

/**
 * Whether a leader feed is worth an amber line: it runs on the fallback stream, or it is not live. A venue that sends no event time
 * (Coinbase: `time: "local"`) is its normal mode, not a degradation.
 */
export function leaderIsWeak(feed: { state: string; fallback?: boolean | null }): boolean {
  return feed.fallback === true || feed.state !== "live";
}

/** The chip for the core's object: its words verbatim, a tone, a tooltip (its reason, the leader lines, the click) and what the click does. */
export function shieldStatusFromCore(view: ShieldView): ShieldStatus {
  const state = view.state;
  const leaders = (Array.isArray(view.leaders) ? view.leaders : []).map(leaderLine);
  const paused = state === "paused";
  const pausedBy = paused ? (view.paused_by ?? null) : null;
  const head = paused ? `Anti-Snipe Shield: PAUSED${pausedBy ? ` by ${pausedBy}` : ""} - the rules do not fire. ${SHIELD_RESUME_HINT}` : view.reason?.trim() ? view.reason.trim() : `Anti-Snipe Shield: ${view.label}`;
  // a paused Shield's click resumes (that sentence ends its first line); every other state ends with where the click goes
  const title = paused ? [head, ...leaders].join("\n") : [head, ...leaders, `${WHERE} ${NOT_TOXIC}`].join("\n");
  return { state, word: view.label.replace(/^Shield\s+/i, ""), label: view.label, tone: TONE[state], title, resume: paused, pausedBy, source: "core" };
}

/** What the page knows of the Shield: the feeds, the rule of each preset, how many are on and whether the presets are armed for live. */
export interface AntiSnipeFacts {
  feedsOn: boolean;
  /** the rule of each preset in SNIPE_PRESETS order (undefined: never switched on) */
  found: (RuleView | undefined)[];
  /** how many presets are on */
  active: number;
  /** a preset's rule is armed for live (the block's "Armed for a live desk" switch reads this; an off rule counts, it is armed once it is on) */
  live: boolean;
}

/**
 * Reads the Anti-Snipe facts from the rules the core sent and the feeds' own answer (`feedsEnabled`: `GET /api/reference-feeds`;
 * null until it answers, then the rules' own copy of the switch is used). Used by the Setup block (its switches) and, on a core older than
 * v1.2.0, by the chip, so they agree.
 */
export function antiSnipeFacts(rules: Pick<RulesView, "rules" | "news_allowed" | "reference_allowed"> | null | undefined, feedsEnabled: boolean | null | undefined): AntiSnipeFacts {
  // a book that is missing, not loaded yet or malformed (no list of rules) has no preset on: this never throws
  const feedsOn = feedsEnabled ?? rules?.reference_allowed ?? rules?.news_allowed ?? false;
  const found = SNIPE_PRESETS.map((preset) => findSnipeRule(rules, preset));
  return { feedsOn: feedsOn === true, found, active: found.filter((rule) => rule?.enabled).length, live: found.some((rule) => rule?.live) };
}

/** The chip for these facts (the page's own computation: a core older than v1.2.0). */
export function shieldStatus(facts: Pick<AntiSnipeFacts, "feedsOn" | "found">): ShieldStatus {
  return shieldStatusOf(shieldState(facts.feedsOn, facts.found));
}

/**
 * The Shield the chip prints: the core's object (`state.shield`, else `rules.shield`); only when the core sent neither (an older core) the
 * page's own computation from the feeds and the presets.
 */
export function shieldStatusNow(shield: unknown, rulesShield: unknown, facts: Pick<AntiSnipeFacts, "feedsOn" | "found">): ShieldStatus {
  const view = isShieldView(shield) ? shield : isShieldView(rulesShield) ? rulesShield : null;
  return view ? shieldStatusFromCore(view) : shieldStatus(facts);
}
