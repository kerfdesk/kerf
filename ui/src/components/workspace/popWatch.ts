// A panel of the workspace in a window of its own, from the desk's side: the window is opened, the
// panel leaves a placeholder where it was, and when the window is closed (or the panel is brought back
// from the placeholder) the panel is there again. What decides that a window is gone is in
// popTrack.ts; this is the part that opens windows and hears the channel.

import { parseCells } from "../../chart";
import { openPopWindow } from "../../deskActions";
import { candleIntervalPref, chartCellsPref } from "../../deskPrefs";
import { getBottomTab } from "../../prefs";
import { panelRequest, popFeatures, popName, popUrl, popWindowName, SANDBOX_POP_TITLE } from "../../popout";
import { ALIVE_EVERY_MS, channelName, createPopTracker, readPopMessage } from "../../popTrack";
import { getSnapshot } from "../../store";
import { toast } from "../../toast";
import { poppedPanels, workspaceCell } from "../../workspace";

const tracker = createPopTracker();
const handles = new Map<string, Window | null>();
let channel: BroadcastChannel | null | undefined;
let timer: number | undefined;

function sync() {
  const now = tracker.popped();
  poppedPanels.set(now);
  if (now.length === 0 && timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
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
      if (message && message.kind !== "close") bringAll(tracker.hear(message, Date.now()));
    };
  }
  return channel;
}

/** The panel is open in a window of its own now. */
export const isPopped = (panelId: string): boolean => tracker.popped().includes(panelId);

/** Opens the panel in a window of its own. A toast says why not (the sandbox has none, the browser blocked it, a chart has no market). */
export function popOutPanel(panelId: string): boolean {
  const { ws } = workspaceCell.get();
  const kind = ws.panels[panelId]?.kind;
  if (!kind) return false;
  const snapshot = getSnapshot();
  if (snapshot.hello?.sandbox) {
    toast(SANDBOX_POP_TITLE, "warn");
    return false;
  }
  const selected = snapshot.state?.selected.coin ?? "";
  const interval = candleIntervalPref.get();
  const number = /^chart-(\d+)$/.exec(panelId);
  const cell = number ? parseCells(chartCellsPref.get())[Number(number[1]) - 2] : undefined;
  const asked = panelRequest(kind, { coin: selected, interval, bottomTab: getBottomTab(), cell: cell ? { coin: cell.coin || selected, interval: cell.interval } : undefined });
  if ("why" in asked) {
    toast(`${kind}: ${asked.why}`, "warn");
    return false;
  }
  const { request } = asked;
  const name = popWindowName(request);
  const native = snapshot.hello?.window?.shown === "native";
  const handle = openPopWindow(popUrl(request, location.pathname), name, popFeatures(request));
  // the desk's own window opens it and gives the page nothing back; a browser that gives nothing has blocked it
  if (!handle && !native) {
    toast(`The browser blocked the ${popName(request).toLowerCase()} window. Allow pop-ups for this address and try again.`, "warn");
    return false;
  }
  handles.set(panelId, handle ?? null);
  tracker.open(panelId, name, handle !== null && handle !== undefined, Date.now());
  listen();
  if (timer === undefined) timer = window.setInterval(() => bringAll(tracker.tick(Date.now(), (id) => handles.get(id)?.closed ?? true)), Math.min(1_000, ALIVE_EVERY_MS));
  sync();
  return true;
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

/** The panels that are no more in the workspace (closed, or another workspace applied) have no window to wait for. */
export function releaseMissing(open: readonly string[]): void {
  for (const id of tracker.popped()) if (!open.includes(id)) bringBack(id);
}
