// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The execution log's view: which of its lines show. A fresh folder opens the log on ORDERS AND FILLS: what was sent to the exchange, what became of it and what
// went wrong, which is what a person looks the log up for. Engine chatter (market list reads, the dead-man's switch, funding payments), the guards' notes, the
// automation API's housekeeping and the proposals' waiting lines are in the log all the same, one choice away: "Everything", and the log says how many lines
// the view leaves out ("12 more lines hidden - show all"), so a quiet log is never taken for a silent desk.
//
//   shown in ORDERS AND FILLS: a line of an order's life (place, modify, cancel, close, move, stop, protect, trigger, batch, ladder, entry, ioc, reverse, bulk, basket,
//   flatten, pair, copy), a fill, and every line that failed or was refused (`ok` false: a refusal of an order is part of the orders, and an error of any engine is
//   never filtered out); a line of the emergency kinds (kill, panic, emergency, escalate, exit, flatten) is CRITICAL and shows whatever the choice is.
//
// The log has no level of its own (a line is ok or it is not): "critical" here means the lines above, and the Alerts tab and the toasts, where the desk's
// CRITICAL alerts are, are not touched by this at all. The choice is the settings section `logview` ({"v": 1, "view": "orders" | "all"}), heard by every window of
// the desk. A fresh folder starts on "orders", and so does the demo page; a folder that was used before starts on "all", what its person has always seen,
// until they choose (src/freshFolder.ts). Pure rules, tested on their own (tests/v123-log-view.test.mjs). Erasable TypeScript only.

import { useSyncExternalStore } from "react";
import { folderWasUsed, isDemoPage, writeDefaultOnce, type FirstRead } from "./freshFolder.ts";
import { prefsStore, type PrefsStore, type Section } from "./prefsStore.ts";
import type { ExecLog } from "./types";

export type LogView = "orders" | "all";
export const LOG_VIEWS: readonly LogView[] = ["orders", "all"];
export const LOG_VIEW_SECTION = "logview";
export const LOG_VIEW_VERSION = 1;

/** The kinds of line that are an order's life or a fill. */
export const ORDER_KINDS: ReadonlySet<string> = new Set([
  "place",
  "modify",
  "cancel",
  "cancels",
  "fill",
  "close",
  "move",
  "stop",
  "protect",
  "trigger",
  "batch",
  "ladder",
  "entry",
  "ioc",
  "reverse",
  "bulk",
  "basket",
  "flatten",
  "pair",
  "copy",
  // the emergency kinds, below
  "kill",
  "panic",
  "emergency",
  "escalate",
  "exit",
]);

/** The emergency kinds: a line of one is critical, it shows whatever the view is. */
export const CRITICAL_KINDS: ReadonlySet<string> = new Set(["kill", "panic", "emergency", "escalate", "exit", "flatten"]);

/** A line that failed or was refused, or one of the emergency kinds: never filtered out. */
export const isCriticalRow = (row: Pick<ExecLog, "kind" | "ok">): boolean => !row.ok || CRITICAL_KINDS.has(row.kind);

/** A line of ORDERS AND FILLS: an order's life, a fill, a refusal, an error. */
export const isOrderRow = (row: Pick<ExecLog, "kind" | "ok">): boolean => isCriticalRow(row) || ORDER_KINDS.has(row.kind);

/** The lines the view shows (the same list, as it was, for "all"), and how many it leaves out. */
export function splitLog<T extends Pick<ExecLog, "kind" | "ok">>(rows: T[], view: LogView): { shown: T[]; hidden: number } {
  if (view === "all") return { shown: rows, hidden: 0 };
  const shown = rows.filter(isOrderRow);
  return { shown, hidden: rows.length - shown.length };
}

/** What the log says of the lines the view leaves out: "12 more lines hidden - show all". */
export const hiddenNote = (hidden: number): string => `${hidden} more line${hidden === 1 ? "" : "s"} hidden - show all`;

/** The section as it was saved, read leniently: a version 1 section with a known view is a choice, anything else is none. */
export function parseLogView(section: unknown): LogView | null {
  if (typeof section !== "object" || section === null) return null;
  const own = section as Section;
  return own.v === LOG_VIEW_VERSION && (own.view === "orders" || own.view === "all") ? own.view : null;
}

/**
 * What the view is for a folder that has made no choice: ORDERS in a fresh one, ALL in one that was used before. The demo page opens on ORDERS too
 * (v1.3.1): its market pays funding every minute, and in ten minutes the fills of a newcomer were pushed out of sight by lines of "funding −$0.0002".
 */
export const defaultLogView = (first: FirstRead, demo: boolean = isDemoPage()): LogView => (demo ? "orders" : folderWasUsed(first, false) ? "all" : "orders");

/** The view as it is now. ORDERS until the settings have been read (a chosen value, or the default of that first read, is what counts after). */
export function logViewNow(store: PrefsStore = prefsStore): LogView {
  const first = store.firstRead();
  if (!first) return "orders";
  return parseLogView(store.get(LOG_VIEW_SECTION)) ?? defaultLogView(first);
}

/** Chooses the view, for every window of the desk. */
export function setLogView(view: LogView): void {
  prefsStore.save(LOG_VIEW_SECTION, { v: LOG_VIEW_VERSION, view });
}

/** The view, for a component: it renders again when the choice changes. */
export function useLogView(): LogView {
  return useSyncExternalStore(prefsStore.subscribe, logViewNow);
}

const started = new WeakSet<PrefsStore>();

/** Writes the quiet default of a fresh folder down once the settings have been read (a used folder's is not written). Called from the page's start, like `startPro`. */
export function startLogView(store: PrefsStore = prefsStore): void {
  if (started.has(store)) return;
  started.add(store);
  writeDefaultOnce(store, LOG_VIEW_SECTION, (saved) => parseLogView(saved) !== null, (first) => (defaultLogView(first) === "all" ? null : { v: LOG_VIEW_VERSION, view: "orders" }));
}
