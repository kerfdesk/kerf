// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "Pro" switch: one choice (Setup -> Workspace, or the command palette's "Toggle Pro metrics") that keeps the advanced microstructure
// readouts off the screen until the person asks for them, so that a first start shows a market, a chart and a ticket and not a wall of
// terms. It decides only what is DRAWN. What the engines compute and what the guards, the rules and the alerts say in words (a refusal that
// cites VPIN, the Toxicity Guard's thresholds, a rule's "OBI above") never depends on it.
//
//   behind the switch:  the order book imbalance strip (OBI, with VPIN and the absorption badge) under the order book card's title,
//                       the OBI and VPIN readout in the chart's legend, and the reference quotes ("Reference", "HL vs Ref") under the title
//   not behind it:      the REF PRICES badge of the top bar and the Reference feeds row of Desk Health (they say that the desk reads other
//                       venues: a statement about the network, not a metric), the reference tags on the chart (what the feeds Setup asked
//                       for), the guards' own words
//
// The choice is the settings section `pro` ({"v": 1, "on": true}), kept like the other workspace choices (src/prefsStore.ts) and heard by every
// window of the desk at once: no reload.
//
// Fresh or existing (src/freshFolder.ts): a settings file in which nothing was ever written is a fresh folder, and a fresh folder starts OFF; a file that holds any
// section belongs to a desk that was used before, and such a desk starts ON: an upgrade never takes a trader's numbers away. The quiet default of a fresh folder is written down at the first read (a used folder's is not).
// The website's demo (the browser sandbox) has no folder to be fresh and shows the whole product: it starts ON.
// Until the settings are read the switch reads OFF. The rules are pure and tested on their own (tests/v123-pro.test.mjs). Erasable TypeScript only.

import { useSyncExternalStore } from "react";
import { folderWasUsed, writeDefaultOnce, type FirstRead } from "./freshFolder.ts";
import { prefsStore, type PrefsStore, type Section } from "./prefsStore.ts";

export const PRO_SECTION = "pro";
export const PRO_VERSION = 1;
export const PRO_NAME = "Pro metrics";

/** What the switch shows, in the words of Setup and of the palette's hint. */
export const PRO_WHAT = "the order book imbalance (OBI) and VPIN strip, the OBI and VPIN readout in the chart's legend and the reference quotes";

/** The section as it was saved, read leniently: true or false for a version 1 section that says so, null for anything else (nothing chosen yet). */
export function parsePro(section: unknown): boolean | null {
  if (typeof section !== "object" || section === null) return null;
  const own = section as Section;
  return own.v === PRO_VERSION && typeof own.on === "boolean" ? own.on : null;
}

/** What the switch is for a desk that has made no choice, from what the very first read of the settings found: ON when the desk was used before, OFF in a fresh folder. */
export const defaultPro = (first: FirstRead): boolean => folderWasUsed(first);

/** The switch as it is now. OFF until the settings have been read (a chosen value, or the default of that first read, is what counts after). */
export function proOn(store: PrefsStore = prefsStore): boolean {
  const first = store.firstRead();
  if (!first) return false;
  return parsePro(store.get(PRO_SECTION)) ?? defaultPro(first);
}

/** Turns the metrics on or off, for every window of the desk. */
export function setPro(on: boolean): void {
  prefsStore.save(PRO_SECTION, { v: PRO_VERSION, on });
}

/** The switch, for a component: it renders again when the choice changes. */
export function useProMetrics(): boolean {
  return useSyncExternalStore(prefsStore.subscribe, proOn);
}

const started = new WeakSet<PrefsStore>();

/**
 * Writes the default down once the settings have been read. Called from the page's start, like `startDensity`; `store` is the page's own, a test passes its own.
 */
export function startPro(store: PrefsStore = prefsStore): void {
  if (started.has(store)) return;
  started.add(store);
  writeDefaultOnce(store, PRO_SECTION, (saved) => parsePro(saved) !== null, (first) => (defaultPro(first) ? null : { v: PRO_VERSION, on: false }));
}
