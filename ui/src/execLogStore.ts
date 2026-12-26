// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The execution log as the page keeps it (v1.2.0): up to 1000 rows by their own number (`seq`), not just the 120 a state push carries.
//
//   - every `state.exec_log` push (the newest 120, newest first) is merged into a map by `seq`; a row that arrives again updates in
//     place (a fill's markouts come later), and keeps its identity when nothing about it changed, so a row on screen is not drawn again;
//   - `GET /api/exec-log?limit=1000` is read once when the tab is first shown, and again after the socket reconnects (a new core
//     session) or when a push shows rows were missed (a burst longer than one push holds);
//   - a core older than v1.2.0 sends no `seq`: the log is then just the rows of the last push, as it always was.
//
// The tab's counter is `state.exec_log_total` (the rows the core keeps), so it reads the real number before the tab is ever opened.

import { useSyncExternalStore } from "react";
import { get, getSnapshot, subscribeStore } from "./store";
import type { ExecLog, ExecLogAnswer } from "./types";

/** How many rows the page keeps: the core's own bound. */
export const EXEC_LOG_KEEP = 1000;

/** The fields a later copy of a row may lack and an earlier one has: a push taken before the markout ran must not erase it. */
const LATE_FIELDS = ["m5_bps", "m5_usd", "m30_bps", "m30_usd", "ack_ms"] as const;

/** Rows are the same if every field is: a row that did not change keeps its object, so a memoized line is not drawn again. */
function same(a: ExecLog, b: ExecLog): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if ((a as unknown as Record<string, unknown>)[key] !== (b as unknown as Record<string, unknown>)[key]) return false;
  return true;
}

/** `incoming` laid over `old`: the newer copy wins, except for the late fields it does not have yet. */
export function mergeRow(old: ExecLog | undefined, incoming: ExecLog): ExecLog {
  if (!old) return incoming;
  const next: ExecLog = { ...incoming };
  for (const key of LATE_FIELDS) if (next[key] == null && old[key] != null) (next as unknown as Record<string, unknown>)[key] = old[key];
  return same(old, next) ? old : next;
}

/**
 * The rows of a log with numbers, merged into `rows` (by `seq`, newest `keep` kept). Returns whether anything changed. Exported for the tests.
 */
export function mergeRows(rows: Map<number, ExecLog>, incoming: readonly ExecLog[], keep = EXEC_LOG_KEEP): boolean {
  let changed = false;
  for (const row of incoming) {
    if (typeof row.seq !== "number") continue;
    const old = rows.get(row.seq);
    const next = mergeRow(old, row);
    if (next !== old) {
      rows.set(row.seq, next);
      changed = true;
    }
  }
  if (rows.size > keep) {
    const oldest = [...rows.keys()].sort((a, b) => a - b).slice(0, rows.size - keep);
    for (const seq of oldest) rows.delete(seq);
    changed = true;
  }
  return changed;
}

const rows = new Map<number, ExecLog>();
const listeners = new Set<() => void>();
const EMPTY: ExecLog[] = [];
/** the rows, newest first: this identity changes only when a row does */
let current: ExecLog[] = EMPTY;
/** the core's own count of the rows it keeps (`state.exec_log_total`) */
let total: number | null = null;
/** a pushed log of a core that numbers nothing */
let legacy: ExecLog[] | null = null;
let lastPushed: ExecLog[] | undefined;
/** the core session the rows belong to (`hello.session`), and the page's own count of sessions it has seen (`sessionSeq`) */
let coreSession: number | null | undefined;
let seenSessions = -1;
/** the tab has been shown: the whole log is worth reading */
let wanted = false;
let loading = false;
let loadedFor = -1;
let lastLoadAt = 0;
let retry: ReturnType<typeof setTimeout> | null = null;
/** a push showed rows were missed while a read was already on its way: that read may not have them, so read once more when it is done */
let missedWhileLoading = false;
/** the least time between two reads of the whole log, ms */
const RELOAD_GAP_MS = 1500;
/** a core that has no `/api/exec-log` (or refused it): not asked again in this session */
let noRoute = false;

const tell = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function rebuild(): void {
  current = rows.size === 0 ? EMPTY : [...rows.values()].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
}

async function load(): Promise<void> {
  if (loading || noRoute) return;
  loading = true;
  lastLoadAt = Date.now();
  const session = seenSessions;
  try {
    const answer = await get<ExecLogAnswer>(`/api/exec-log?limit=${EXEC_LOG_KEEP}`);
    // a reconnect while it was on its way: its rows are another core's
    if (session !== seenSessions || !answer || !Array.isArray(answer.rows)) return;
    loadedFor = session;
    if (typeof answer.total === "number" && total === null) total = answer.total;
    if (mergeRows(rows, answer.rows)) rebuild();
    tell();
  } catch {
    // an older core has no such route: the pushed rows are the log
    noRoute = true;
  } finally {
    loading = false;
    if (missedWhileLoading) {
      missedWhileLoading = false;
      loadSoon();
    }
  }
}

/** Rows were missed between two pushes (more came in than one push holds): read the log again, not more than every 1.5 s. */
function loadSoon(): void {
  if (loading || retry !== null || noRoute) return;
  retry = setTimeout(
    () => {
      retry = null;
      void load();
    },
    Math.max(0, RELOAD_GAP_MS - (Date.now() - lastLoadAt)),
  );
}

/** The tab is on screen: read the whole log once for this core session. */
export function wantExecLog(): void {
  wanted = true;
  if (loadedFor !== seenSessions && !loading && !noRoute && getSnapshot().state) void load();
}

function onStore(): void {
  const snap = getSnapshot();
  if (snap.sessionSeq !== seenSessions) {
    seenSessions = snap.sessionSeq;
    noRoute = false;
    const id = snap.hello?.session ?? null;
    // another core (a restart): its numbers start over, so none of the old rows belong to it
    if (coreSession !== undefined && id !== coreSession) {
      rows.clear();
      total = null;
      current = EMPTY;
      legacy = null;
      tell();
    }
    coreSession = id;
  }
  // the whole log is read once per core session, once the tab has asked for it and the core has spoken
  if (wanted && loadedFor !== seenSessions && !loading && !noRoute && snap.state) void load();
  const pushed = snap.state?.exec_log;
  if (pushed === lastPushed) return;
  lastPushed = pushed;
  const totalNow = snap.state?.exec_log_total;
  // a core that counts its rows says so with every push; one that does not (older than v1.2.0) leaves the count to the rows the page has
  const totalChanged = (totalNow ?? null) !== total;
  total = totalNow ?? null;
  if (!pushed) {
    if (totalChanged) tell();
    return;
  }
  if (pushed.length > 0 && pushed.some((row) => typeof row.seq !== "number")) {
    // an older core: the log is what it last sent
    legacy = pushed;
    rows.clear();
    current = EMPTY;
    tell();
    return;
  }
  legacy = null;
  // the numbers run 1, 2, 3 ...: a push that starts above the newest row the page has (or above 1, with none) skipped some
  const newest = current[0]?.seq ?? 0;
  const oldestPushed = pushed.reduce((least, row) => Math.min(least, row.seq as number), Infinity);
  const changed = mergeRows(rows, pushed);
  if (changed) rebuild();
  if (wanted && pushed.length > 0 && oldestPushed > newest + 1) {
    if (loading) missedWhileLoading = true;
    else loadSoon();
  }
  if (changed || totalChanged) tell();
}

subscribeStore(onStore);
// the store may already hold a state when this module is first loaded
onStore();

/** The rows of the log, newest first: up to 1000 by their numbers, or the last push of a core that numbers none. */
export function useExecLog(): ExecLog[] {
  return useSyncExternalStore(subscribe, () => (current !== EMPTY ? current : (legacy ?? EMPTY)));
}

/** The number the tab carries: the rows the core keeps, else the rows the page has. */
export function useExecLogCount(): number {
  return useSyncExternalStore(subscribe, () => total ?? (current !== EMPTY ? current.length : (legacy?.length ?? 0)));
}
