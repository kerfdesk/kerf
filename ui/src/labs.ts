// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Experimental / Labs modules: one switch (Setup -> Workspace) that keeps four modules out of the desk until the user asks for them,
// so that a first start is one focused execution core and not six products. OFF by default for everyone.
//
//   behind the switch:  KERF Script (the SCRIPTS tab's editor, backtest and strategies, the script legends and commands),
//                       News-to-Trade (the News tab and the news trigger of a rule), Pairs / Spread with Spot-Perp Cash & Carry
//                       (the Pairs tab and panel, the spread chart), and HIP-3 Cross-Deployer Arb (the Edge Radar tab and panel).
//   always there:       the chart and order flow, the order book / DOM, Smart Maker / Ladder / TWAP / Iceberg / Breakout, Anti-Snipe,
//                       Crash Mode, Positions, TCA and Analytics, the Multi-Account Desk, HIP-3 Guard, X-Ray and the L2 Replay Lab
//                       (which lives in the SCRIPTS tab and, with the switch off, is that tab alone: "Replay Lab").
//
// The choice is the settings section `labs` ({"v": 1, "on": true}), kept like the other workspace choices (src/prefsStore.ts) and heard
// by every window of the desk at once: no restart. A saved layout never loses a Labs panel: it shows a placeholder while the switch is off
// and the panel itself the moment it is on. What is RUNNING in a hidden module is never hidden (`labsRunning`: the page says so and offers
// the one click). The rules are pure and tested on their own (tests/labs.test.mjs). No DOM in here; erasable TypeScript only.

import { useSyncExternalStore } from "react";
import type { MainTab } from "./layouts.ts";
import { prefsStore, type Section } from "./prefsStore.ts";

export const LABS_SECTION = "labs";
export const LABS_VERSION = 1;
export const LABS_NAME = "Experimental / Labs modules";

/** The four modules, as the page names them. */
export type LabsModule = "script" | "news" | "pairs" | "arb";

export const LABS_MODULES: readonly { id: LabsModule; name: string; what: string }[] = [
  { id: "script", name: "KERF Script", what: "the script editor, its backtest, strategies, and the scripts' legends on the chart" },
  { id: "news", name: "News-to-Trade", what: "the News tab and the news trigger of a rule" },
  { id: "pairs", name: "Pairs / Spread", what: "the Pairs tab and panel with Spot-Perp Cash & Carry, and the spread chart" },
  { id: "arb", name: "HIP-3 Cross-Deployer Arb", what: "the Edge Radar tab and panel with its arbitrage and carry rows" },
];

/** What the L2 Replay Lab is called while the rest of the SCRIPTS tab is out of sight. */
export const REPLAY_LAB_NAME = "Replay Lab";

/** The words of the placeholder a Labs panel shows while the switch is off. */
export const LABS_PLACEHOLDER = `This panel is a Labs module - enable ${LABS_NAME} in Setup -> Workspace`;

// the choice

/** The section as it was saved, read leniently: anything but a version 1 `on: true` is OFF. */
export function parseLabs(section: unknown): boolean {
  if (typeof section !== "object" || section === null) return false;
  const own = section as Section;
  return own.v === LABS_VERSION && own.on === true;
}

export const labsOn = (): boolean => parseLabs(prefsStore.get(LABS_SECTION));

/** Turns the modules on or off, for every window of the desk. */
export function setLabs(on: boolean): void {
  prefsStore.save(LABS_SECTION, { v: LABS_VERSION, on });
}

/** The switch, for a component: it renders again when the choice changes. */
export function useLabs(): boolean {
  return useSyncExternalStore(prefsStore.subscribe, labsOn);
}

// what the switch hides

/** The classic page's tabs that are Labs modules: the Edge Radar (arb) and Pairs / Spread. */
export const LABS_MAIN_TABS: readonly MainTab[] = ["radar", "pairs"];
export const isLabsMainTab = (tab: string): boolean => (LABS_MAIN_TABS as readonly string[]).includes(tab);

/** The main tab that shows: a hidden one is Smart Maker & Ladder, the first tab of a desk without Labs. */
export function effectiveMainTab(tab: MainTab, labs: boolean): MainTab {
  return labs || !isLabsMainTab(tab) ? tab : "smart";
}

/** The main tabs in their order. */
export function mainTabsFor(all: readonly MainTab[], labs: boolean): MainTab[] {
  return all.filter((tab) => labs || !isLabsMainTab(tab));
}

/**
 * Bottom panel tabs: News is a Labs tab, and so is the Stress test (a what-if tool, not the execution core: it moved behind the
 * switch in v1.1.3, so a clean desk has no debug tab); Scripts is the Replay Lab alone while the switch is off (see `scriptsTabLabel`).
 */
export const LABS_BOTTOM_TABS: readonly string[] = ["news", "stress"];
export const isLabsBottomTab = (tab: string): boolean => LABS_BOTTOM_TABS.includes(tab);

/** The bottom tab that shows: a hidden one is the execution log. */
export function effectiveBottomTab<T extends string>(tab: T, labs: boolean): T | "log" {
  return labs || !isLabsBottomTab(tab) ? tab : "log";
}

export const scriptsTabLabel = (labs: boolean): string => (labs ? "Scripts" : REPLAY_LAB_NAME);
export const scriptsTabHint = (labs: boolean): string =>
  labs ? "KERF Script: write, run and backtest a script, run it as a strategy" : "Replay: record the real order book and trades of a market, then replay your limit-order settings on that tape";

/** Workspace panels that are Labs modules and show a placeholder while the switch is off. `script` is not among them: it is the Replay Lab then. */
export const LABS_PANEL_KINDS: readonly string[] = ["radar", "pairs"];
export const isLabsPanelKind = (kind: string): boolean => LABS_PANEL_KINDS.includes(kind);

/** The kinds the Add Panel menu and the palette offer. */
export function panelKindsFor<T extends string>(kinds: readonly T[], labs: boolean): T[] {
  return kinds.filter((kind) => labs || !isLabsPanelKind(kind));
}

/** A panel kind's name and line while the switch is off: the script panel is the Replay Lab. */
export function panelTitleFor(kind: string, title: string, labs: boolean): string {
  return !labs && kind === "script" ? REPLAY_LAB_NAME : title;
}
export function panelHintFor(kind: string, hint: string, labs: boolean): string {
  if (labs || kind !== "script") return hint;
  // one name on every desk: Replay, as the page of Review (src/workspaceTree.ts, panelName)
  return "Replay: record the real book and trades of a market, replay your limit-order settings on them";
}

/** The views of the Pulse / News panel: News is a Labs view. */
export function pulseViewFor<T extends string>(view: T, labs: boolean): T | "pulse" {
  return !labs && view === "news" ? "pulse" : view;
}

/** The built-in layouts (src/layouts.ts `PRESETS`) that put a Labs page on screen: "Pairs" is the Pairs / Spread tab. */
export const LABS_PRESETS: readonly string[] = ["pairs"];
export const isLabsPreset = (id: string): boolean => LABS_PRESETS.includes(id);

/** The hotkey actions that lead to a Labs page. */
export const LABS_ACTIONS: readonly string[] = ["tab_radar", "tab_pairs"];
export const isLabsAction = (id: string): boolean => LABS_ACTIONS.includes(id);

/** What an action's row says it does: the first four workspace keys fall back to a classic page, and with the switch off the first two pages are Labs ones. */
export function actionWhat(action: { id: string; what: string }, labs: boolean): string {
  const number = /^workspace_([1-4])$/.exec(action.id);
  if (labs || !number) return action.what;
  return action.what.replace(/with none saved, the classic page \d/, `with none saved, ${workspacePageHint(Number(number[1]), false)}`);
}

/** What `workspace_N` does with none saved: the classic page of that number; with the switch off, the first two pages are Labs and do nothing. */
export function workspacePageHint(n: number, labs: boolean): string {
  if (n > 4) return "nothing";
  if (labs) return `the classic page ${n}`;
  return n === 3 ? "the Smart Maker & Ladder page" : n === 4 ? "the HIP-3 Guard page" : "nothing";
}

/** The trigger kinds of a rule's editor: the news trigger is a Labs one (a news trigger a rule already holds stays listed: see RuleEditor). */
export const isLabsTrigger = (kind: string): boolean => kind === "news";

// what is running in a hidden module

export interface LabsRunning {
  module: LabsModule;
  /** how many */
  count: number;
  /** "2 script strategies running" */
  text: string;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * What is running or held in a Labs module right now: an open pair or carry (opening, open or closing), a script strategy that
 * runs, a news rule that is on. Empty when nothing is: then the switch may stay off without a word.
 */
export function labsRunning(input: {
  pairs: readonly { state: string; config?: { kind?: string } }[] | undefined;
  strategies: readonly { status: string }[] | undefined;
  rules: readonly { enabled: boolean; triggers: readonly { kind: string }[] }[] | undefined;
}): LabsRunning[] {
  const out: LabsRunning[] = [];
  const live = (input.pairs ?? []).filter((pair) => pair.state === "opening" || pair.state === "open" || pair.state === "closing");
  if (live.length > 0) {
    const carries = live.filter((pair) => pair.config?.kind === "carry").length;
    const text = carries === live.length ? plural(carries, "Spot-Perp carry", "Spot-Perp carries") : carries === 0 ? plural(live.length, "open pair", "open pairs") : `${plural(live.length, "open pair", "open pairs")} (${carries} carry)`;
    out.push({ module: "pairs", count: live.length, text });
  }
  const running = (input.strategies ?? []).filter((strategy) => strategy.status === "running").length;
  if (running > 0) out.push({ module: "script", count: running, text: `${plural(running, "script strategy", "script strategies")} running` });
  const armed = (input.rules ?? []).filter((rule) => rule.enabled && rule.triggers.some((trigger) => trigger.kind === "news")).length;
  if (armed > 0) out.push({ module: "news", count: armed, text: `${plural(armed, "news rule", "news rules")} armed` });
  return out;
}

/** The sentence the page shows while Labs modules are hidden and something runs in them. */
export function labsRunningText(running: readonly LabsRunning[]): string {
  return `Labs modules are hidden, but ${running.map((item) => item.text).join(", ")}.`;
}
