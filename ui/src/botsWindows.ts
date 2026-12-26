// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS panels in windows of their own (v1.3.1). A window of the desk is opened by the windows part (src/popout.ts, deskActions.popOut):
// a panel can go to its own window once that part knows its kind. Until then the button of the panel's head is pale and says why. Nothing
// here opens a window by itself: the request is the windows part's, so its rules (one window a panel, the desk's guard, a window that
// shows another market sends no entry) hold for these panels as for every other.

import { BOTS_PANELS, PANEL_NAME, type BotsPanel } from "./botsPanels.ts";
import { POP_KINDS, popWindowName, type PopRequest } from "./popout.ts";
import type { PopMessage } from "./popTrack.ts";

/** The kind of each panel as the windows part is asked to know it. */
export const BOTS_POP_KIND: Record<BotsPanel, string> = { list: "bots-list", card: "bots-card", log: "bots-log" };

/** The request that opens a panel in its own window; null while the windows part does not know the panel. */
export function botsPopRequest(panel: BotsPanel): PopRequest | null {
  const kind = BOTS_POP_KIND[panel];
  return (POP_KINDS as readonly string[]).includes(kind) ? ({ panel: "panel", kind } as PopRequest) : null;
}

/** Why the button is pale while there is no such request. */
export const BOTS_POP_WAIT = "Own window: this panel cannot go to a window in this build yet";

// ---------------------------------------------------------------- which panels are in a window now

/** The panel a window of this name shows; null for a window that is not a panel of BOTS. */
export function panelOfWindow(name: string): BotsPanel | null {
  for (const panel of BOTS_PANELS) {
    const request = botsPopRequest(panel);
    if (request && popWindowName(request) === name) return panel;
  }
  return null;
}

/** The name of a panel's window, as it says it on the desk's channel; null while the windows part does not know the panel. */
export function windowOfPanel(panel: BotsPanel): string | null {
  const request = botsPopRequest(panel);
  return request ? popWindowName(request) : null;
}

export interface BotsWindows {
  /** a window spoke on the channel. True: what is in a window changed */
  hear(message: PopMessage, now: number): boolean;
  /** time passes: a window silent for too long is gone. True: what is in a window changed */
  tick(now: number): boolean;
  /** the panel is put back by hand */
  release(panel: BotsPanel): void;
  /** the panels in a window of their own, in the order of the screen */
  popped(): BotsPanel[];
}

/** A window that left without a word (its process was ended) is taken as gone after this long. A hidden window's clock is slowed by the browser to one tick a minute, so this is longer than that. */
export const WINDOW_GONE_AFTER_MS = 90_000;

/**
 * The page learns of a window from the window itself: it says "alive" when it opens and every 2 s, "closed" when its page leaves
 * (src/popTrack.ts). So a window the browser blocked takes no panel off the page, and a page that is loaded again finds the windows
 * that are still open by asking once.
 */
export function createBotsWindows(): BotsWindows {
  const heard = new Map<BotsPanel, number>();
  return {
    hear(message, now) {
      const panel = panelOfWindow(message.name);
      if (!panel) return false;
      if (message.kind === "alive") {
        const fresh = !heard.has(panel);
        heard.set(panel, now);
        return fresh;
      }
      return message.kind === "closed" ? heard.delete(panel) : false;
    },
    tick(now) {
      let changed = false;
      for (const [panel, at] of [...heard]) {
        if (now - at <= WINDOW_GONE_AFTER_MS) continue;
        heard.delete(panel);
        changed = true;
      }
      return changed;
    },
    release: (panel) => void heard.delete(panel),
    popped: () => BOTS_PANELS.filter((panel) => heard.has(panel)),
  };
}

/** "Bot card is in its own window", "Bots and Activity are in their own windows": the line of the page's foot. Empty: none is. */
export function windowsNote(popped: readonly BotsPanel[]): string {
  const names = popped.map((panel) => PANEL_NAME[panel]);
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is in its own window`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are in their own windows`;
}

// ---------------------------------------------------------------- the chosen bot, the same in every window

/** The bot chosen on the Bots page and in its windows: one key of the browser, heard by every window of the desk. */
export const CHOSEN_KEY = "kerf.bots.chosen";

/** The id kept under the key; null for nothing, or for what is not an id. */
export function readChosen(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  return Number(raw);
}
