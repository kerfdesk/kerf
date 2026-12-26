// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Themes and layouts an agent proposes (v1.2.3), the page's side that talks to the desk: what the core last pushed of them, what the page remembers between two
// pushes (which cards have just left and why), the preview of a theme, a request that is out, and the requests a person makes (read it, apply it, reject it, take
// it back). The rules and the words are lookProposals.ts and are tested there. Nothing here applies anything by itself: every route that applies is a click,
// and a preview changes this page and writes nothing.

import { useEffect, useState } from "react";
import { applyNamed, loadLayouts } from "./layoutStore";
import { emptyTrack, kindName, liveLeaving, previewEnd, previewTheme, readLooks, refusalCode, refusalWords, reviewLayout, savedName, sourceOf, takenIn, trackLooks, type Leaving, type PreviewState, type Tone, type Track } from "./lookProposals";
import { createCell } from "./prefs";
import { coreNow, justCame, placesNext, type Places } from "./proposals";
import { refreshFeed, useProposals } from "./proposalsStore";
import { get, getSnapshot, isViewOnly, post, subscribeStore } from "./store";
import { applyPlan, planTheme } from "./theme/apply";
import { themeState } from "./theme/themeStore";
import { toast } from "./toast";
import type { LookProposal, LooksFeed, SavedLayout } from "./types";
import { savedLayouts } from "./workspace";

// ---- the last push, with the time it arrived

interface Pushed {
  feed: LooksFeed | null;
  /** the core's clock at that push */
  now: number;
  /** the page's clock when it arrived */
  at: number;
}

const pushed = createCell<Pushed>({ feed: null, now: 0, at: 0 });
let lastRaw: unknown = undefined;
let track: Track = emptyTrack();
const trackCell = createCell<Track>(track);

/**
 * Where each look stands in the stack and since when, as for the trade proposals (src/proposals.ts): the looks stand under the trade proposal's card, so a
 * look moves up as that one leaves too, and its Apply may be where another button was a moment ago.
 */
let places: Places = new Map();
let under = false;
function notePlaces(): void {
  const trade = (getSnapshot().state?.proposals?.pending?.length ?? 0) > 0;
  places = placesNext(trade === under ? places : new Map(), pushed.get().feed?.pending ?? [], performance.now());
  under = trade;
}
const fresh = (id: string) => justCame(places, id, performance.now());

function onStore(): void {
  const state = getSnapshot().state;
  if ((state?.proposals?.pending?.length ?? 0) > 0 !== under) notePlaces();
  const raw = state?.proposals?.looks;
  if (raw === lastRaw) return;
  lastRaw = raw;
  const feed = readLooks(raw);
  const now = state?.now ?? Date.now();
  pushed.set({ feed, now, at: performance.now() });
  notePlaces();
  const next = trackLooks(track, feed, now);
  if (next !== track) {
    track = next;
    trackCell.set(track);
  }
}

let watchers = 0;
let stopWatch: (() => void) | null = null;

/** The page starts to read the looks (the desk page's main window: a pop-out shows none). Returns how to stop. */
export function startLookWatch(): () => void {
  watchers += 1;
  if (watchers === 1) {
    onStore();
    stopWatch = subscribeStore(onStore);
  }
  return () => {
    watchers -= 1;
    if (watchers === 0) {
      stopWatch?.();
      stopWatch = null;
      lastRaw = undefined;
      track = emptyTrack();
      trackCell.set(track);
      // a preview does not outlive the window that shows it
      endPreview(true);
    }
  };
}

// ---- what the person has done on this page

interface Ui {
  busy: string[];
  /** a line on a card that the desk has not answered yet (a refusal) */
  notes: Record<string, { text: string; tone: Tone }>;
}

const ui = createCell<Ui>({ busy: [], notes: {} });
const patch = (change: Partial<Ui>) => ui.set({ ...ui.get(), ...change });

const setNote = (id: string, note: { text: string; tone: Tone } | null) => {
  const notes = { ...ui.get().notes };
  if (note) notes[id] = note;
  else delete notes[id];
  patch({ notes });
};

const setBusy = (id: string, on: boolean) => {
  const busy = ui.get().busy.filter((other) => other !== id);
  patch({ busy: on ? [...busy, id] : busy });
};

// ---- reading it

/** The core's clock now, as far as the page knows it. */
function nowOnCore(): number {
  const p = pushed.get();
  return coreNow(p.now, performance.now() - p.at);
}

function current(): LooksFeed | null {
  return pushed.get().feed;
}

export interface LookView {
  /** the waiting ones, oldest first, and the decided ones, newest first (the route's longer list once it has been read) */
  feed: LooksFeed;
  now: number;
  busy: string[];
  notes: Ui["notes"];
  viewOnly: boolean;
  /** those that have just come to their place on the page: Apply and Reject take no press yet */
  fresh: string[];
}

/**
 * The looks for a component, with the countdown's clock. The pending and decided lists come from the queue's own view (`useProposals`, which holds the
 * push or the longer answer of the route, whichever is newer), read here by the page's own reader: the page trusts nothing of the wire.
 */
export function useLooks(every = 250): LookView {
  const view = useProposals(every);
  const u = ui.use();
  const feed = readLooks(view.feed?.looks) ?? { pending: [], finished: [], finished_total: 0 };
  return { feed, now: view.now, busy: u.busy, notes: u.notes, viewOnly: isViewOnly(), fresh: feed.pending.filter((p) => fresh(p.id)).map((p) => p.id) };
}

/** What waits, for the tab's badge and the stack. */
export function useLookCount(): number {
  return pushed.use().feed?.pending.length ?? 0;
}

/** The lines of what has just left the queue. */
export function useLookLeaving(): Leaving[] {
  const t = trackCell.use();
  const p = pushed.use();
  const [, tick] = useState(0);
  // the clock only runs while a line is on screen: it takes the line away when its time is up
  const lines = t.leaving.length > 0;
  useEffect(() => {
    if (!lines) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [lines]);
  return liveLeaving(t, p.feed, coreNow(p.now, performance.now() - p.at));
}

// ---- the preview of a theme: this page only

const previewCell = createCell<PreviewState | null>(null);
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let stopTheme: (() => void) | null = null;

export const usePreview = (): PreviewState | null => previewCell.use();

/** Back to the theme the desk has (the core's last message), or to the default look when it has none. */
function showDesksTheme(): void {
  const data = themeState.get().data;
  applyPlan(planTheme(data?.theme ?? {}, data?.rev ?? 0));
}

/** Ends the preview. `restore`: the page goes back to the theme the desk has; not when the desk's theme is what is shown next anyway (an apply). */
export function endPreview(restore: boolean): void {
  const was = previewCell.get();
  if (!was) return;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = null;
  stopTheme?.();
  stopTheme = null;
  previewCell.set(null);
  if (restore) showDesksTheme();
}

/**
 * Puts a proposed theme on this page and on this page alone: the desk is asked for the proposal's payload (a read), the page reads it as it reads a
 * theme file (`previewTheme`) and applies the plan; nothing is written, and the desk's own theme is unchanged. It ends by itself after a minute or when the
 * proposal does, when the person discards it, or when the desk pushes a theme of its own.
 */
export async function previewLook(id: string): Promise<void> {
  const p = current()?.pending.find((look) => look.id === id && look.kind === "theme");
  if (!p) return;
  endPreview(true);
  setNote(id, null);
  setBusy(id, true);
  try {
    const read = await get<{ payload: unknown }>(`/api/look-proposals/${encodeURIComponent(id)}`);
    // the proposal may have left while the page waited
    if (!current()?.pending.some((look) => look.id === id)) return;
    const rev = themeState.get().data?.rev ?? 0;
    applyPlan(planTheme(previewTheme(read.payload), rev));
    // a minute, and never past the proposal's own time
    const wait = previewEnd(0, Math.max(0, p.expires_ms - nowOnCore()));
    previewCell.set({ id, agent: sourceOf(p), title: p.title, rev, until: Date.now() + wait });
    previewTimer = setTimeout(() => endPreview(true), wait);
    stopTheme = themeState.subscribe(() => {
      if ((themeState.get().data?.rev ?? 0) !== rev) endPreview(false);
    });
  } catch (error) {
    after(id, error);
  } finally {
    setBusy(id, false);
  }
}

// ---- what a person does

function after(id: string, error: unknown): void {
  const raw = (error as { raw?: unknown } | null)?.raw;
  const message = typeof raw === "string" && raw ? raw : error instanceof Error ? error.message : String(error);
  setNote(id, refusalWords(refusalCode(error), message));
  // the proposal may be decided, expired or cancelled now: read the queue instead of waiting for the next push
  void refreshFeed();
}

/** Applies a proposal. A theme is written by the desk (the save Setup uses); a layout is read by the page's own import first and saved as a new one. */
export async function applyLook(id: string): Promise<void> {
  const p = current()?.pending.find((look) => look.id === id);
  if (!p || fresh(id)) return;
  setNote(id, null);
  setBusy(id, true);
  try {
    if (p.kind === "theme") {
      await post(`/api/look-proposals/${encodeURIComponent(id)}/apply`, {});
      // the desk pushes the theme to every window: what the preview showed is what is applied now
      endPreview(false);
    } else {
      await applyLayout(p);
    }
    void refreshFeed();
  } catch (error) {
    // an apply that did not happen leaves the page as the desk has it
    endPreview(true);
    after(id, error);
  } finally {
    setBusy(id, false);
  }
}

async function applyLayout(p: LookProposal): Promise<void> {
  const read = await get<{ payload: unknown }>(`/api/look-proposals/${encodeURIComponent(p.id)}`);
  const review = reviewLayout(read.payload, p.title);
  if (!review.ok) {
    setNote(p.id, { text: `This KERF's import refuses it: ${review.error}. Reject it.`, tone: "error" });
    return;
  }
  if (!savedLayouts.get().loaded) await loadLayouts();
  const send = (name: string) => post<{ saved_as: string; layouts: SavedLayout[] }>(`/api/look-proposals/${encodeURIComponent(p.id)}/apply`, { name, layout: review.layout });
  let done;
  try {
    done = await send(savedName(sourceOf(p), p.title, takenIn(savedLayouts.get().items)));
  } catch (error) {
    // the name was taken since the page last read the layouts: read them again, choose once more
    if (refusalCode(error) !== "name_taken") throw error;
    await loadLayouts();
    done = await send(savedName(sourceOf(p), p.title, takenIn(savedLayouts.get().items)));
  }
  savedLayouts.set({ loaded: true, items: done.layouts });
  toast(`Layout "${done.saved_as}" saved. Switch to it from the Layouts menu, or press Switch to it.`, "ok", "Layout proposal");
}

/** Rejects a proposal that waits: nothing is changed. */
export async function rejectLook(id: string): Promise<void> {
  if (!current()?.pending.some((look) => look.id === id) || fresh(id)) return;
  if (previewCell.get()?.id === id) endPreview(true);
  setNote(id, null);
  setBusy(id, true);
  try {
    await post(`/api/proposals/${encodeURIComponent(id)}/reject`, {});
    void refreshFeed();
  } catch (error) {
    after(id, error);
  } finally {
    setBusy(id, false);
  }
}

/** One click back to the theme that was there before an applied proposal (the desk puts kerf-theme.toml.bak back). */
export async function undoLook(id: string): Promise<void> {
  setNote(id, null);
  setBusy(id, true);
  try {
    await post(`/api/look-proposals/${encodeURIComponent(id)}/undo`, {});
    toast("The earlier theme is back", "ok", "Theme proposal");
    void refreshFeed();
  } catch (error) {
    after(id, error);
  } finally {
    setBusy(id, false);
  }
}

/** Switches this page to the layout a proposal was saved as. */
export function switchToLayout(look: Pick<LookProposal, "applied" | "title">): void {
  const name = look.applied?.saved_as;
  if (name) void applyNamed(name);
}

/** The words of a card's heading: "Theme from mcp:night-desk". */
export const headingOf = (p: LookProposal): string => `${kindName(p)} from ${sourceOf(p)}`;

