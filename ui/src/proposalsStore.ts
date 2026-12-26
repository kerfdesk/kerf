// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Agent proposals, the page's side that talks to the desk (v1.2.3): what the core last pushed of the queue, what the page remembers between two
// pushes (which cards have just left and why), the double confirm that is armed, a request that is out, and the four requests a person makes
// (confirm, reject, read the history, change a limit). The rules are in proposals.ts and are tested there; nothing in here rebuilds an order:
// a confirm sends the proposal's id (and `double`), the desk runs the order itself.

import { RepeatedPress } from "./errors";
import { useEffect, useState } from "react";
import { setupRequest } from "./deskActions";
import { openBottomTab, openMainTab } from "./openPanel";
import { createCell } from "./prefs";
import { openSetupOn, type SetupTab } from "./setupTab";
import { play } from "./sound";
import { get, getSnapshot, isViewOnly, post, subscribeStore, useStore } from "./store";
import { toast } from "./toast";
import {
  coreNow,
  emptyTrack,
  isArmed,
  JUST_CAME,
  justCame,
  liveLeaving,
  nextPending,
  pressConfirm,
  readFeed,
  refusalCode,
  refusalWords,
  placesNext,
  trackFeed,
  type Armed,
  type ConfirmContext,
  type Deck,
  type Places,
  deckOf,
  confirmBlock,
  type Tone,
  type Track,
} from "./proposals";
import type { Proposal, ProposalSettings, ProposalsFeed } from "./types";

// ---- the last push, with the time it arrived

interface Pushed {
  feed: ProposalsFeed | null;
  /** the core's clock at that push */
  now: number;
  /** the page's clock when it arrived */
  at: number;
}

const pushed = createCell<Pushed>({ feed: null, now: 0, at: 0 });
/** The answer of the last read of the route: the history, and the queue after a refusal (the push that follows says the same a moment later). */
const reread = createCell<ProposalsFeed | null>(null);

/** The last answer of the route the PROPOSALS tab reads (the history, up to 300 decided), and when it changes: share mode learns every agent name the tab can show from it. */
export const readHistoryFeed = (): ProposalsFeed | null => reread.get();
export const onHistoryFeed = (listener: () => void): (() => void) => reread.subscribe(listener);

let lastRaw: unknown = undefined;
let track: Track = emptyTrack();
const trackCell = createCell<Track>(track);

function onStore(): void {
  const state = getSnapshot().state;
  const raw = state?.proposals;
  if (raw === lastRaw) return;
  lastRaw = raw;
  const feed = readFeed(raw);
  const now = state?.now ?? Date.now();
  const before = track;
  pushed.set({ feed, now, at: performance.now() });
  track = trackFeed(track, feed, now);
  // a proposal the page had not seen waiting: one soft cue (the sound switch of Setup decides whether it is heard)
  if (feed && before.started && feed.pending.some((p) => !before.pending.has(p.id) && !before.known.has(p.id))) play("signal");
  if (track !== before) trackCell.set(track);
}

/** Where each waiting proposal stands on the page and since when, followed on every change of the queue. */
let places: Places = new Map();
function notePlaces(): void {
  places = placesNext(places, current().feed?.pending ?? [], performance.now());
}
pushed.subscribe(notePlaces);
reread.subscribe(notePlaces);

let watchers = 0;
let stopWatch: (() => void) | null = null;

/** The page starts to read the queue (the desk page's main window: a pop-out shows no proposals). Returns how to stop. */
export function startProposalWatch(): () => void {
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
    }
  };
}

// ---- what the person has done on this page: an armed double confirm, requests that are out, the words of a refusal

interface Ui {
  armed: Armed | null;
  busy: string[];
  /** a line on a card that the core has not answered yet (a refusal of the confirm) */
  notes: Record<string, { text: string; tone: Tone }>;
  /** the cards whose reason is open in full */
  open: string[];
}

const ui = createCell<Ui>({ armed: null, busy: [], notes: {}, open: [] });
const patch = (change: Partial<Ui>) => ui.set({ ...ui.get(), ...change });

let armTimer: ReturnType<typeof setTimeout> | null = null;

function arm(next: Armed | null): void {
  if (armTimer) clearTimeout(armTimer);
  armTimer = null;
  patch({ armed: next });
  if (next) {
    // the arming lapses by itself: the button says "Confirm" again
    armTimer = setTimeout(() => {
      if (ui.get().armed === next) patch({ armed: null });
    }, Math.max(0, next.until - Date.now()) + 20);
  }
}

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

export function toggleReason(id: string): void {
  const open = ui.get().open;
  patch({ open: open.includes(id) ? open.filter((other) => other !== id) : [...open, id].slice(-6) });
}

// ---- reading it

/** The queue now: the newer of the push and the last read of the route (the push wins a tie). */
function current(): { feed: ProposalsFeed | null; now: number } {
  const p = pushed.get();
  const r = reread.get();
  const feed = r && p.feed && (r.seq ?? 0) > (p.feed.seq ?? 0) ? r : p.feed;
  return { feed, now: coreNow(p.now, performance.now() - p.at) };
}

/** What Confirm needs to know of the desk for one proposal, read now. */
export function contextFor(p: Pick<Proposal, "id" | "coin">): ConfirmContext {
  const s = getSnapshot();
  const { feed, now } = current();
  return {
    now,
    botsPaused: feed?.bots_paused === true,
    viewOnly: isViewOnly(),
    stale: s.link !== "open" || s.state?.feed?.connected === false || p.coin in (s.state?.stale ?? {}),
    oneClick: s.state?.one_click,
    busy: ui.get().busy.includes(p.id),
    fresh: justCame(places, p.id, performance.now()),
  };
}

/** How many proposals wait, read now (the hotkey rules and the tab's badge ask). */
export function pendingNow(): number {
  return getSnapshot().state?.proposals?.pending?.length ?? 0;
}

export interface ProposalView {
  feed: ProposalsFeed | null;
  /** the core's clock, as far as the page knows it */
  now: number;
  armed: Armed | null;
  busy: string[];
  notes: Ui["notes"];
  open: string[];
}

/** The queue for a component. `every` ms the clock is read again (the countdown); 0: only when something changes. */
export function useProposals(every = 250): ProposalView {
  const p = pushed.use();
  const r = reread.use();
  const u = ui.use();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!every) return;
    const timer = setInterval(() => tick((n) => n + 1), every);
    return () => clearInterval(timer);
  }, [every]);
  const feed = r && p.feed && (r.seq ?? 0) > (p.feed.seq ?? 0) ? r : p.feed;
  return { feed, now: coreNow(p.now, performance.now() - p.at), armed: u.armed, busy: u.busy, notes: u.notes, open: u.open };
}

/** The cards of the toast stack: the waiting ones, and the outcomes that have just left. */
export function useProposalDeck(): ProposalView & { deck: Deck; confirmReady: (p: Proposal) => string | null } {
  const view = useProposals();
  const t = trackCell.use();
  // how long an outcome stays is counted on the core's clock, like the countdown
  const leaving = liveLeaving(t, view.now);
  const deck = deckOf(view.feed?.pending ?? [], leaving);
  return { ...view, deck, confirmReady: (p) => confirmBlock(p, contextFor(p)) };
}

/** The count of what waits, for the tab's badge. */
export function usePendingCount(): number {
  // the themes and layouts that wait are waiting for you too (not for the keys: `pendingNow` counts orders only)
  const orders = useStore((s) => s.state?.proposals?.pending?.length) ?? 0;
  const looks = useStore((s) => (s.state?.proposals?.looks as { pending?: unknown[] } | undefined)?.pending?.length) ?? 0;
  return orders + looks;
}

// ---- what a person does

function after(id: string, error: unknown): void {
  if (error instanceof RepeatedPress) return;
  const code = refusalCode(error);
  // the core's own words (the page's hint for a known refusal is in front of the message, not in these)
  const raw = (error as { raw?: unknown } | null)?.raw;
  const message = typeof raw === "string" && raw ? raw : error instanceof Error ? error.message : String(error);
  setNote(id, refusalWords(code, message));
  // the proposal may be failed, expired or cancelled now: read the queue instead of waiting for the next push
  void refreshFeed();
}

/** Confirm one waiting proposal. A size above the double-confirm limit is armed by the first press and sent by the second. */
export function confirmProposal(id: string, via: "key" | "mouse" = "mouse"): void {
  const { feed } = current();
  const p = feed?.pending.find((candidate) => candidate.id === id);
  if (!p) return;
  const block = confirmBlock(p, contextFor(p));
  if (block) {
    setNote(id, { text: block, tone: "warn" });
    if (via === "key") toast(`Proposal not confirmed: ${block}`, "warn");
    return;
  }
  const step = pressConfirm(ui.get().armed, p, Date.now());
  // the second click of a double is not the second decision
  if (step.act === "wait") return;
  if (step.act === "arm") {
    setNote(id, null);
    arm(step.armed);
    return;
  }
  arm(null);
  setNote(id, null);
  setBusy(id, true);
  // only the id and the second press: the desk builds the order itself, from what the agent proposed
  post(`/api/proposals/${encodeURIComponent(id)}/confirm`, step.double ? { double: true } : {})
    .then(() => void refreshFeed())
    .catch((error) => after(id, error))
    .finally(() => setBusy(id, false));
}

export function rejectProposal(id: string): void {
  const { feed } = current();
  if (!feed?.pending.some((p) => p.id === id) || justCame(places, id, performance.now())) return;
  if (isArmed(ui.get().armed, id, Date.now())) arm(null);
  setNote(id, null);
  setBusy(id, true);
  post(`/api/proposals/${encodeURIComponent(id)}/reject`, {})
    .then(() => void refreshFeed())
    .catch((error) => after(id, error))
    .finally(() => setBusy(id, false));
}

/** The two keys: they act on the oldest proposal that waits, once it has been on the screen long enough to be read. */
export function runProposalKey(kind: "confirm" | "reject"): void {
  const p = nextPending(current().feed);
  if (!p) {
    toast("No agent proposal is waiting", "info");
    return;
  }
  if (justCame(places, p.id, performance.now())) {
    toast(JUST_CAME, "warn");
    return;
  }
  if (kind === "confirm") confirmProposal(p.id, "key");
  else rejectProposal(p.id);
}

/** Reads the queue and the history from the route (the last 300 decided). The answer is kept until the next push says the same or more. */
export function refreshFeed(): Promise<void> {
  return get<unknown>("/api/proposals?finished=300")
    .then((answer) => {
      const feed = readFeed(answer);
      if (feed) reread.set(feed);
    })
    .catch(() => {
      // an older core has no such route: the push is all there is
    });
}

/** The history the tab shows: the route's (up to 300) once it has been read, else the push's last 20. */
export function useHistory(): { rows: Proposal[]; total: number } {
  const p = pushed.use();
  const r = reread.use();
  const seq = p.feed?.seq ?? 0;
  // a decision changes `seq`: the longer list is read again
  useEffect(() => {
    void refreshFeed();
  }, [seq]);
  const rows = r && r.finished.length >= (p.feed?.finished.length ?? 0) ? r.finished : (p.feed?.finished ?? []);
  return { rows, total: Math.max(rows.length, p.feed?.finished_total ?? 0) };
}

/** Opens Setup on a tab, scrolled to a control (the desk page's App opens the dialog when it hears the request). */
export function openSetupAt(tab: SetupTab, control?: string): void {
  openSetupOn(tab, control);
  setupRequest.set(setupRequest.get() + 1);
}

/** Changes one or more limits. Rejects with the core's words (it names the key that is wrong); nothing changes then. */
export function saveProposalSettings(change: Partial<Omit<ProposalSettings, "double_confirm_usd" | "agent_bot">> & { double_confirm_usd?: number | null; agent_bot?: number | null }): Promise<ProposalSettings> {
  return post<ProposalSettings>("/api/proposals/settings", change);
}

// ---- where a confirmed order is

/**
 * The row of what a confirmed proposal became: the task's card on the Smart Maker page, or the open orders (a 1-click limit has no task). The
 * page is brought to it and the row is outlined for a moment.
 */
export function showWhatItBecame(p: Pick<Proposal, "execution" | "method">): void {
  const task = p.execution?.task_id;
  if (task == null) {
    openBottomTab("orders");
    return;
  }
  openMainTab("smart");
  let tries = 0;
  const look = () => {
    const card = document.querySelector<HTMLElement>(`[data-chase-card="${task}"]`);
    if (card) {
      card.scrollIntoView({ block: "nearest" });
      card.setAttribute("data-proposal-target", "1");
      setTimeout(() => card.removeAttribute("data-proposal-target"), 2500);
    } else if (tries < 20) {
      tries += 1;
      setTimeout(look, 100);
    }
  };
  look();
}
