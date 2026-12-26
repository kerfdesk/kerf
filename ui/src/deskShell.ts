// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk of v1.3: three modes under one top bar. TRADING is the chart, the book, the ticket and the strip of positions, orders and
// executions; REVIEW is what the trading cost and how it went; AUTOMATION is what trades without a hand on it. The desk of v1.2.3 (its
// header, its main tabs, its bar of layouts) is kept whole as the CLASSIC desk: one choice away, and every key works the same in both.
//
// What is kept is the settings section `desk`: which desk, which mode, the page of each of the two reading modes, whether the book's
// signals show, and the three answers of the first start. What is not kept (the focus mode, the panel that slid over the grid)
// is a cell: it ends with the page.

import { tellStopWords } from "./stopWord.ts";
import { useSyncExternalStore } from "react";
import { createCell } from "./prefs.ts";
import { prefsStore, type Section } from "./prefsStore.ts";

export const DESK_SECTION = "desk";
export const DESK_VERSION = 1;

export type DeskShell = "modes" | "classic";
export type DeskMode = "trading" | "review" | "automation" | "bots";
export type ReviewPage = "cost" | "journal" | "analytics" | "replay";
export type AutomationPage = "rules" | "script" | "agent" | "basket";
export type MarketsAnswer = "perps" | "hip3" | "both";
export type StyleAnswer = "scalp" | "intraday" | "swing";
/** How hard a Smart Maker presses for its fill (the engine's part of it is v1.3's queue model). */
export type Urgency = "passive" | "normal" | "urgent" | "now";
/** A layout of TRADING that comes with the desk. */
export type DeskLayout = "standard" | "clean" | "scalper" | "orderflow";

export const DESK_MODES: readonly { id: DeskMode; label: string; action: string; what: string }[] = [
  { id: "trading", label: "Trading", action: "mode_trading", what: "The chart, the book, the order, and the strip of positions, orders and executions" },
  { id: "review", label: "Review", action: "mode_review", what: "How it went: Results, Costs, Journal, Replay" },
  { id: "automation", label: "Automation", action: "mode_automation", what: "What trades without a hand on it: Rules, Strategies, AI assistant, Basket" },
  { id: "bots", label: "Bots", action: "mode_bots", what: "The bots connected to the desk: their worlds, limits, checklist to LIVE, costs and journal; Connect a bot" },
];

export const REVIEW_PAGES: readonly { id: ReviewPage; label: string; what: string }[] = [
  { id: "analytics", label: "Results", what: "What you made: the running total, the calendar, and which tool made money" },
  { id: "cost", label: "Costs", what: "What trading cost you and where it went: fees, spread, slippage, funding" },
  { id: "journal", label: "Journal", what: "Every order and fill, and what became of it" },
  { id: "replay", label: "Replay", what: "Play a recorded market again and see how your order would have filled" },
];

export const AUTOMATION_PAGES: readonly { id: AutomationPage; label: string; what: string; labs?: boolean }[] = [
  { id: "rules", label: "Rules", what: "When this happens, do that: no code" },
  { id: "script", label: "Strategies", what: "Write a strategy, test it on history, run it (KERF Script)", labs: true },
  { id: "agent", label: "AI assistant", what: "An AI assistant proposes orders, you confirm each one" },
  { id: "basket", label: "Basket", what: "Buy and sell several markets in one order" },
];

/** The pages of v1.3.0's betas that now stand inside another one: a saved page and an old name still lead somewhere. */
const OLD_AUTOMATION: Readonly<Record<string, AutomationPage>> = { backtest: "script", mcp: "agent" };
export const automationPageOf = (id: unknown): AutomationPage => AUTOMATION_PAGES.find((page) => page.id === id)?.id ?? OLD_AUTOMATION[String(id)] ?? "rules";

export interface DeskPrefs {
  shell: DeskShell;
  mode: DeskMode;
  review: ReviewPage;
  automation: AutomationPage;
  /** the book shows OBI, VPIN and the reference quotes */
  signals: boolean;
  /** the three questions of the first start were answered or skipped */
  asked: boolean;
  markets: MarketsAnswer | null;
  style: StyleAnswer | null;
  bots: boolean | null;
  urgency: Urgency;
  /** the three quick sizes of the ticket, in dollars (a right click on one keeps the size typed) */
  sizes: readonly number[];
  /** the ticket's estimate is open: the three ways of sending the order, side by side */
  ways: boolean;
  /** the hour of the UTC day at which the header's Today begins (0: 00:00 UTC) */
  dayStartH: number;
}

export const DEFAULT_DESK: DeskPrefs = Object.freeze({ shell: "modes", mode: "trading", review: "analytics", automation: "rules", signals: false, asked: false, markets: null, style: null, bots: null, urgency: "normal", sizes: Object.freeze([100, 500, 1000]), ways: false, dayStartH: 0 });

/** A quick size is $10 (the exchange's minimum order) to $10M. */
export const QUICK_SIZE_MIN = 10;
export const QUICK_SIZE_MAX = 10_000_000;

function quickSizes(value: unknown): readonly number[] {
  const ok = Array.isArray(value) && value.length === DEFAULT_DESK.sizes.length && value.every((usd) => typeof usd === "number" && Number.isFinite(usd) && usd >= QUICK_SIZE_MIN && usd <= QUICK_SIZE_MAX);
  return ok ? (value as number[]).map((usd) => Math.round(usd * 100) / 100) : DEFAULT_DESK.sizes;
}

const one = <T extends string>(value: unknown, of: readonly T[], otherwise: T): T => (typeof value === "string" && (of as readonly string[]).includes(value) ? (value as T) : otherwise);
const oneOrNull = <T extends string>(value: unknown, of: readonly T[]): T | null => (typeof value === "string" && (of as readonly string[]).includes(value) ? (value as T) : null);

export const URGENCIES: readonly Urgency[] = ["passive", "normal", "urgent", "now"];

/** The section as it was saved, read leniently: a version this page does not know, or a value it cannot use, is the default (`fallback`). */
export function parseDesk(section: unknown, fallback: DeskPrefs = DEFAULT_DESK): DeskPrefs {
  if (typeof section !== "object" || section === null || (section as Section).v !== DESK_VERSION) return fallback;
  const s = section as Section;
  return {
    shell: one(s.shell, ["modes", "classic"] as const, fallback.shell),
    mode: one(s.mode, ["trading", "review", "automation", "bots"] as const, DEFAULT_DESK.mode),
    // the Leak Audit and the Execution Scorecard of the first 1.3 candidates are one page now: Cost
    review: one(s.review === "leaks" || s.review === "scorecard" ? "cost" : s.review, REVIEW_PAGES.map((p) => p.id), DEFAULT_DESK.review),
    automation: automationPageOf(s.automation),
    signals: s.signals === true,
    asked: s.asked === true,
    markets: oneOrNull(s.markets, ["perps", "hip3", "both"] as const),
    style: oneOrNull(s.style, ["scalp", "intraday", "swing"] as const),
    bots: typeof s.bots === "boolean" ? s.bots : null,
    urgency: one(s.urgency, URGENCIES, DEFAULT_DESK.urgency),
    sizes: quickSizes(s.sizes),
    ways: s.ways === true,
    dayStartH: typeof s.dayStartH === "number" && Number.isInteger(s.dayStartH) && s.dayStartH >= 0 && s.dayStartH <= 23 ? s.dayStartH : 0,
  };
}

// one parsed value per stored section: a hook must be handed the same object until the section changes
let seen: Section | undefined;
/** what a desk with nothing saved is: the new desk, unless the page's address named the other one (`setDefaultShell`) */
let unsaved: DeskPrefs = DEFAULT_DESK;
let parsed: DeskPrefs = unsaved;

export function currentDesk(): DeskPrefs {
  const section = prefsStore.get(DESK_SECTION);
  if (section !== seen) {
    seen = section;
    parsed = parseDesk(section, unsaved);
    tellStopWords(parsed.shell === "modes");
  }
  return parsed;
}

/**
 * The desk a page with nothing saved opens on. It is a default and is written nowhere: a settings file stays as empty as it was (so a first
 * start stays a first start), and a choice the person makes on the page is saved and wins from then on.
 */
export function setDefaultShell(shell: DeskShell): void {
  unsaved = shell === DEFAULT_DESK.shell ? DEFAULT_DESK : Object.freeze({ ...DEFAULT_DESK, shell });
  parsed = parseDesk(seen, unsaved);
  tellStopWords(parsed.shell === "modes");
}

/** Keeps a change of the section (and every open window applies it). */
export function saveDesk(patch: Partial<DeskPrefs>): void {
  prefsStore.save(DESK_SECTION, { v: DESK_VERSION, ...currentDesk(), ...patch });
}

export function useDesk(): DeskPrefs {
  return useSyncExternalStore(prefsStore.subscribe, currentDesk);
}

/** The new desk is on screen (not the desk of v1.2.3). */
export const modesShell = (): boolean => currentDesk().shell === "modes";

// ---- what ends with the page ----

/** FOCUS: the chart, the book and the ticket take the whole window; the bar and the strip are away until it is left. */
export const deskFocus = createCell<boolean>(false);

/** The three questions of the first start are on screen (src/components/desk/FirstQuestions.tsx). */
export const firstQuestions = createCell<boolean>(false);

/** The panel that slides over the grid from the right, one at a time. */
export type DrawerId = "markets" | "xray" | "dossier" | "top" | "pulse" | "news";
export const DRAWERS: readonly { id: DrawerId; label: string; action: string; what: string; labs?: boolean }[] = [
  { id: "markets", label: "Markets", action: "drawer_markets", what: "Every market with its price and its change over 24 h, your favourites under the star" },
  { id: "xray", label: "X-Ray", action: "drawer_xray", what: "The large taker orders with the account behind each" },
  { id: "dossier", label: "Whale Dossier", action: "drawer_dossier", what: "The watched wallets: every position, the liquidation price and its distance" },
  { id: "top", label: "Top traders", action: "drawer_top", what: "The largest positions on this market" },
  { id: "pulse", label: "Perp Pulse", action: "drawer_pulse", what: "The same perp on the other venues: price, basis, funding, open interest" },
  { id: "news", label: "News", action: "drawer_news", what: "Headlines your own feed sends to the desk", labs: true },
];
export const deskDrawer = createCell<DrawerId | null>(null);

export function toggleDrawer(id: DrawerId): void {
  deskDrawer.set(deskDrawer.get() === id ? null : id);
}

/** Goes to a mode of the new desk (from the classic desk too: the key brings the new desk back). */
export function enterDeskMode(mode: DeskMode): void {
  deskFocus.set(false);
  deskDrawer.set(null);
  const now = currentDesk();
  if (now.shell !== "modes" || now.mode !== mode) saveDesk({ shell: "modes", mode });
}

/** The id of a mode or drawer action of the hotkey catalogue, as what it opens (null: not one of them). */
export function deskActionOf(id: string): { mode: DeskMode } | { drawer: DrawerId } | { focus: true } | null {
  const mode = DESK_MODES.find((m) => m.action === id);
  if (mode) return { mode: mode.id };
  const drawer = DRAWERS.find((d) => d.action === id);
  if (drawer) return { drawer: drawer.id };
  return id === "focus_mode" ? { focus: true } : null;
}

// ---- the first start ----

export interface FirstAnswers {
  markets: MarketsAnswer;
  style: StyleAnswer;
  bots: boolean;
}

/** What the three answers set: the layout of TRADING and how hard a Smart Maker presses by default. Skipped: the plain desk, Normal. */
export function firstPlan(answers: FirstAnswers | null): { layout: DeskLayout; urgency: Urgency } {
  if (!answers) return { layout: "standard", urgency: "normal" };
  if (answers.style === "scalp") return { layout: "scalper", urgency: "urgent" };
  if (answers.style === "swing") return { layout: "clean", urgency: "passive" };
  return { layout: "standard", urgency: "normal" };
}

/**
 * The address of the sandbox's page can name the desk a browser with no choice of its own opens on (`?desk=classic`, `?desk=modes`): the tests of
 * v1.2.3's screens open the classic one this way (see `setDefaultShell`).
 */
export function shellSeed(search: string): DeskShell | null {
  const asked = new URLSearchParams(search).get("desk");
  return asked === "classic" || asked === "modes" ? asked : null;
}
