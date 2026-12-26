// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Crosshair Sync: with more than one chart on screen (the 2- and 4-chart layouts, or several chart panels of a workspace),
// the vertical time line of the crosshair follows the pointer on the other charts too, so a candle of one market can be read
// against the same moment on the others; the price line stays on the chart under the pointer. The charts meet here: each
// registers its view, the one under the pointer publishes the time it points at, and the others are told to draw it. With one
// chart there is nobody to tell: nothing is computed. The switch is the toolbar's `Sync` button (and its hotkey and palette
// row); it is on by default and only matters while more than one chart is shown. No DOM and no React in here but the hook, so
// the rules are tested on their own (tests/chart-sync.test.mjs).

import { useSyncExternalStore } from "react";
import { createPref } from "./prefs.ts";

export type SyncChoice = "on" | "off";

export const isSyncChoice = (value: string): value is SyncChoice => value === "on" || value === "off";

/** The switch, kept in this browser like the chart's other choices. On by default: it does nothing until a second chart is shown. */
export const chartSyncPref = createPref<SyncChoice>("kerf.chart.sync", "on", isSyncChoice);

/** What a chart gives the registry: a way to be told the time the pointer is at on another chart (null: the pointer left). */
export interface SyncView {
  setSyncTime(time: number | null): void;
}

/** Whether the time line is shared now: the switch is on and there is another chart to share it with. */
export function syncActive(choice: SyncChoice, charts: number): boolean {
  return choice === "on" && charts > 1;
}

/** The choice after a click on the toolbar button (or the hotkey): it turns over what is in force. */
export function toggledChoice(choice: SyncChoice): SyncChoice {
  return choice === "on" ? "off" : "on";
}

/** The button's tooltip. */
export function syncTitle(choice: SyncChoice, charts: number): string {
  if (charts < 2) return "Crosshair Sync needs two charts or more";
  return choice === "on"
    ? `Crosshair Sync is on: the time line of the crosshair follows the pointer on the other ${charts - 1} chart${charts === 2 ? "" : "s"}. Click to turn it off.`
    : "Crosshair Sync is off: each chart has its own crosshair. Click to turn it on.";
}

/** The time (ms) a pointer at `logical` of a chart's index axis stands on, or null where the chart has no candles. */
export function syncTimeOf(candles: readonly { t: number }[], interval: number, logical: number | null): number | null {
  const n = candles.length;
  if (logical === null || n === 0 || !Number.isFinite(logical) || !(interval > 0)) return null;
  if (logical >= n - 1) return candles[n - 1].t + (logical - (n - 1)) * interval;
  if (logical <= 0) return candles[0].t + logical * interval;
  const i = Math.floor(logical);
  return candles[i].t + (logical - i) * (candles[i + 1].t - candles[i].t);
}

/** Whether a new time is worth telling the others: it moved by at least a pixel's share of a candle. */
export function syncMoved(before: number | null, next: number | null, interval: number, perPx: number): boolean {
  if (before === null || next === null) return before !== next;
  return Math.abs(next - before) >= interval * Math.max(perPx, 1e-6);
}

// ---- the charts that are on screen ----

const views = new Set<SyncView>();
const listeners = new Set<() => void>();
let count = 0;

const notify = () => listeners.forEach((listener) => listener());

/** A chart puts itself in the registry; the returned function takes it out. */
export function registerSync(view: SyncView): () => void {
  views.add(view);
  count = views.size;
  notify();
  return () => {
    views.delete(view);
    count = views.size;
    notify();
  };
}

/** How many charts are on screen now. */
export function chartsOnScreen(): number {
  return count;
}

/** Whether the pointer of a chart should be told to the others at all: nothing is done with one chart, or with the switch off. */
export function syncWanted(): boolean {
  return syncActive(chartSyncPref.get(), count);
}

/** The chart `from` has the pointer at `time` (null: the pointer left it): every other chart is told. */
export function publishSync(from: SyncView, time: number | null): void {
  if (count < 2) return;
  for (const view of views) if (view !== from) view.setSyncTime(time);
}

/** Takes the shared line off every chart (the switch was turned off). */
export function clearSync(): void {
  for (const view of views) view.setSyncTime(null);
}

/** How many charts are on screen, for a button that has no use with one. */
export function useChartsOnScreen(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => count,
  );
}

/** Turns Crosshair Sync over: on to off clears the lines the other charts hold. */
export function toggleSync(): SyncChoice {
  const next = toggledChoice(chartSyncPref.get());
  chartSyncPref.set(next);
  if (next === "off") clearSync();
  return next;
}
