// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Which panels of the workspace are in a window of their own, and when a window is gone. A panel
// that is popped out leaves a placeholder where it was; closing its window brings it back. The window
// of a browser can be asked (`closed`); the desk's own native window gives nothing back, so a pop-out
// says it is there every two seconds and says it is leaving when its page unloads, on a channel of the
// desk's port. A window that has said nothing for a while and cannot be asked is taken as gone. No DOM
// and no React in here, so it is tested on its own (tests/pop-track.test.mjs). Erasable TypeScript only.

/** How often a pop-out window says it is there, and how long a window that cannot be asked may be silent. */
export const ALIVE_EVERY_MS = 2_000;
export const GONE_AFTER_MS = 7_000;

/** What the windows say to the desk on the channel (alive, closed), and the desk to the windows (close, ping). */
export type PopMessage = { kind: "alive"; name: string } | { kind: "closed"; name: string } | { kind: "close"; name: string } | { kind: "ping"; name: string };

/** The name a ping is sent under: it is for every window (v1.3.1: a desk that has just started asks which windows are still there). */
export const PING_ALL = "*";

export function readPopMessage(raw: unknown): PopMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const message = raw as { kind?: unknown; name?: unknown };
  if ((message.kind !== "alive" && message.kind !== "closed" && message.kind !== "close" && message.kind !== "ping") || typeof message.name !== "string" || message.name.length === 0 || message.name.length > 120) return null;
  return { kind: message.kind, name: message.name };
}

export function channelName(port: string): string {
  return `kerf-pop-${port.replace(/[^0-9]/g, "") || "0"}`;
}

interface Entry {
  id: string;
  name: string;
  /** the window can be asked whether it is closed */
  askable: boolean;
  opened: number;
  heard: number;
}

export interface PopTracker {
  /** a panel was popped out into the window `name` */
  open(id: string, name: string, askable: boolean, now: number): void;
  /** a window said it is there, or that it is leaving: what that brings back, if anything */
  hear(message: PopMessage, now: number): string[];
  /** time passes: the panels whose window is gone (`closed(id)` asks the windows that can be asked) */
  tick(now: number, closed: (id: string) => boolean): string[];
  /** the panel is back (or closed) and not watched any more */
  release(id: string): void;
  popped(): string[];
  nameOf(id: string): string | null;
}

export function createPopTracker(): PopTracker {
  const entries = new Map<string, Entry>();
  return {
    open(id, name, askable, now) {
      entries.set(id, { id, name, askable, opened: now, heard: now });
    },
    hear(message, now) {
      const back: string[] = [];
      for (const entry of entries.values()) {
        if (entry.name !== message.name) continue;
        if (message.kind === "alive") entry.heard = now;
        else if (message.kind === "closed") back.push(entry.id);
      }
      for (const id of back) entries.delete(id);
      return back;
    },
    tick(now, closed) {
      const back: string[] = [];
      for (const entry of entries.values()) {
        const gone = entry.askable ? closed(entry.id) : now - entry.heard > GONE_AFTER_MS;
        if (gone) back.push(entry.id);
      }
      for (const id of back) entries.delete(id);
      return back;
    },
    release(id) {
      entries.delete(id);
    },
    popped: () => [...entries.keys()],
    nameOf: (id) => entries.get(id)?.name ?? null,
  };
}
