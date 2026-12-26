// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A panel of the workspace in a window of its own, from the desk's side: the window is opened, the
// panel leaves its place to its neighbours (the classic workspace draws a placeholder there), and when
// the window is closed (or the panel is put back from the Panels menu) the panel is where it was. What decides that a window is gone is in
// popTrack.ts; this is the part that opens windows and hears the channel.

import { parseCells } from "../../chart";
import { openPopWindow } from "../../deskActions";
import { candleIntervalPref, chartCellsPref } from "../../deskPrefs";
import { modesShell } from "../../deskShell";
import { labsOn } from "../../labs";
import { OPEN_AT_START_KEY, OPEN_KEY, readOpen, startPlan, type PopRemembered } from "../../popMemory";
import { featuresFor } from "../../popPlaces";
import { createCell, createPref, getBottomTab, readPref, writePref } from "../../prefs";
import { panelRequest, popName, popUrl, popWindowName, SANDBOX_POP_TITLE, type PopRequest } from "../../popout";
import { ALIVE_EVERY_MS, channelName, createPopTracker, PING_ALL, readPopMessage } from "../../popTrack";
import { getSnapshot } from "../../store";
import { toast } from "../../toast";
import { leaveMaximise, poppedPanels, workspaceCell } from "../../workspace";
import { panelIds, panelName } from "../../workspaceTree";

const tracker = createPopTracker();
const handles = new Map<string, Window | null>();
/** what each panel that is in a window is remembered as: written to the browser, so that a start of the desk knows what was open */
const remembered = new Map<string, PopRemembered>();
/** the names of the windows that said they are there since the desk asked (a start, see `restoreWindows`) */
const heard = new Set<string>();
let channel: BroadcastChannel | null | undefined;
let timer: number | undefined;

/** "Open my windows at start" (the Panels menu): a start of the desk opens the windows that were open, where they stood. */
export const openAtStartPref = createPref<"on" | "off">(OPEN_AT_START_KEY, "on", (value): value is "on" | "off" => value === "on" || value === "off");

/**
 * The windows a start of the desk could not open itself: a browser opens no window without a press, so the desk says
 * "3 windows were open · Open" and waits for one (the note of WorkspaceView.tsx, a row of the Panels menu). Null: nothing to offer.
 */
export const windowsOffer = createCell<readonly PopRemembered[] | null>(null);

/** What is in a window now, and what is offered, written down for the next start. */
function keep() {
  const offered = windowsOffer.get() ?? [];
  const list = [...remembered.values(), ...offered.filter((entry) => !remembered.has(entry.id))];
  writePref(OPEN_KEY, JSON.stringify(list));
}

function sync() {
  const now = tracker.popped();
  for (const id of [...remembered.keys()]) if (!now.includes(id)) remembered.delete(id);
  poppedPanels.set(now);
  keep();
  if (now.length === 0 && timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

function watch() {
  if (timer === undefined) timer = window.setInterval(() => bringAll(tracker.tick(Date.now(), (id) => handles.get(id)?.closed ?? true)), Math.min(1_000, ALIVE_EVERY_MS));
}

function bringAll(ids: readonly string[]) {
  if (ids.length === 0) return;
  for (const id of ids) handles.delete(id);
  sync();
}

function listen(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(channelName(location.port));
  } catch {
    channel = null;
  }
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      const message = readPopMessage(event.data);
      if (!message || message.kind === "close" || message.kind === "ping") return;
      if (message.kind === "alive") heard.add(message.name);
      bringAll(tracker.hear(message, Date.now()));
    };
  }
  return channel;
}

/** The panel is open in a window of its own now. */
export const isPopped = (panelId: string): boolean => tracker.popped().includes(panelId);

/** What the panel `panelId` is in a window, as things stand now; a reason when it cannot be one. */
function requestOf(panelId: string): { request: PopRequest } | { why: string } | null {
  const { ws } = workspaceCell.get();
  const kind = ws.panels[panelId]?.kind;
  if (!kind) return null;
  const selected = getSnapshot().state?.selected.coin ?? "";
  const interval = candleIntervalPref.get();
  const number = /^chart-(\d+)$/.exec(panelId);
  const cell = number ? parseCells(chartCellsPref.get())[Number(number[1]) - 2] : undefined;
  const asked = panelRequest(kind, { coin: selected, interval, bottomTab: getBottomTab(), cell: cell ? { coin: cell.coin || selected, interval: cell.interval } : undefined });
  return "why" in asked ? { why: `${kind}: ${asked.why}` } : asked;
}

/** Opens the window of `request` for the panel and watches it. False: the browser gave no window (it blocked it). */
function openFor(panelId: string, request: PopRequest): boolean {
  const { ws } = workspaceCell.get();
  const kind = ws.panels[panelId]?.kind;
  if (!kind) return false;
  const name = popWindowName(request);
  const native = getSnapshot().hello?.window?.shown === "native";
  // where it stood when it was last moved (a browser; the desk's own window places it itself)
  const open = tracker.popped().flatMap((id) => tracker.nameOf(id) ?? []);
  const handle = openPopWindow(popUrl(request, location.pathname), name, featuresFor(request, open));
  // the desk's own window opens it and gives the page nothing back; a browser that gives nothing has blocked it
  if (!handle && !native) return false;
  // a panel that filled the screen goes to its window from its place: the desk shows the others, and it comes back to its place, not over them
  if (ws.maximised === panelId) leaveMaximise();
  handles.set(panelId, handle ?? null);
  tracker.open(panelId, name, handle !== null && handle !== undefined, Date.now());
  remembered.set(panelId, { id: panelId, name, title: panelName(kind, labsOn(), modesShell()), request });
  listen();
  watch();
  sync();
  return true;
}

/** Opens the panel in a window of its own. A toast says why not (the sandbox has none, the browser blocked it, a chart has no market). */
export function popOutPanel(panelId: string): boolean {
  if (getSnapshot().hello?.sandbox) {
    toast(SANDBOX_POP_TITLE, "warn");
    return false;
  }
  const asked = requestOf(panelId);
  if (!asked) return false;
  if ("why" in asked) {
    toast(asked.why, "warn");
    return false;
  }
  if (!openFor(panelId, asked.request)) {
    toast(`The browser blocked the ${popName(asked.request, { labs: labsOn(), modes: modesShell() }).toLowerCase()} window. Allow pop-ups for this address and try again.`, "warn");
    return false;
  }
  return true;
}

// a start of the desk

let restored = false;

/**
 * A start of the desk's page: the panels that were in windows when it was last seen. The windows that are still there (the page was
 * reloaded, they were not) answer a ping and have their panels again; the rest are opened by the desk's own window, where they stood,
 * or offered in a browser ("3 windows were open · Open"), which opens no window without a press. Once per page; nothing in the demo.
 */
export function restoreWindows(): void {
  // the demo of the website has no second window: nothing is read there (and nothing is spent: a desk that turns out to be a real one is restored then)
  const sandbox = getSnapshot().hello?.sandbox === true;
  if (restored || sandbox) return;
  restored = true;
  const was = readOpen(readPref(OPEN_KEY, ""));
  if (was.length === 0) return;
  heard.clear();
  try {
    listen()?.postMessage({ kind: "ping", name: PING_ALL });
  } catch {
    // no channel: no window answers, and they are opened or offered
  }
  window.setTimeout(() => {
    const plan = startPlan({
      remembered: was.filter((entry) => !tracker.popped().includes(entry.id)),
      onDesk: panelIds(workspaceCell.get().ws),
      alive: [...heard],
      native: getSnapshot().hello?.window?.shown === "native",
      atStart: openAtStartPref.get() === "on",
      sandbox,
    });
    for (const entry of plan.adopt) {
      // the window is there and cannot be asked from here: it is watched by what it says
      handles.set(entry.id, null);
      tracker.open(entry.id, entry.name, false, Date.now());
      remembered.set(entry.id, entry);
    }
    if (plan.adopt.length > 0) {
      watch();
      sync();
    }
    for (const entry of plan.open) openFor(entry.id, entry.request);
    windowsOffer.set(plan.offer.length > 0 ? plan.offer : null);
    keep();
  }, PING_WAIT_MS);
}

/** How long a start waits for the windows that are still there to say so. */
export const PING_WAIT_MS = 700;

/** "Open": the windows that were open are opened again, each where it stood. The ones the browser blocks stay offered. */
export function openOffered(): void {
  const offer = windowsOffer.get();
  if (!offer) return;
  const left = offer.filter((entry) => workspaceCell.get().ws.panels[entry.id] !== undefined && !openFor(entry.id, entry.request));
  windowsOffer.set(left.length > 0 ? left : null);
  keep();
  if (left.length > 0) toast(`The browser blocked ${left.length === 1 ? "a window" : `${left.length} windows`}. Allow pop-ups for this address and press Open again.`, "warn");
}

/** The offer is put away: the panels stay on the desk. */
export function dismissOffer(): void {
  windowsOffer.set(null);
  keep();
}

/** Brings the panel back from its window: the window is closed and the panel is where it was. */
export function bringBack(panelId: string): void {
  const name = tracker.nameOf(panelId);
  const handle = handles.get(panelId);
  try {
    if (handle && !handle.closed) handle.close();
    else if (name) listen()?.postMessage({ kind: "close", name });
  } catch {
    // a window that cannot be closed from here closes with its own page
  }
  tracker.release(panelId);
  handles.delete(panelId);
  sync();
}

/** Closes every window a panel was opened in: each panel is in its place on the desk again. */
export function putEveryWindowBack(): void {
  for (const id of tracker.popped()) bringBack(id);
}

/** The panels that are no more in the workspace (closed, or another workspace applied) have no window to wait for. */
export function releaseMissing(open: readonly string[]): void {
  for (const id of tracker.popped()) if (!open.includes(id)) bringBack(id);
}
