// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Bots page and the windows of its panels (v1.3.1): which panels are in a window of their own now, and the bot that is chosen, the
// same in every window. The rules are in src/botsWindows.ts; here is what hears the desk's channel and the browser's storage.

import { useCallback, useEffect, useRef, useState } from "react";
import type { BotsPanel } from "../../botsPanels";
import { CHOSEN_KEY, createBotsWindows, readChosen, windowOfPanel, type BotsWindows } from "../../botsWindows";
import { PING_ALL, channelName, readPopMessage } from "../../popTrack";

const same = (a: readonly BotsPanel[], b: readonly BotsPanel[]): boolean => a.length === b.length && a.every((p, i) => p === b[i]);

/** The panels that are in a window of their own, and the way to put one back: its window is asked to close. */
export function useBotsWindows(): { popped: readonly BotsPanel[]; putBack: (panel: BotsPanel) => void } {
  const [popped, setPopped] = useState<readonly BotsPanel[]>([]);
  const link = useRef<{ windows: BotsWindows; channel: BroadcastChannel | null } | null>(null);
  useEffect(() => {
    const windows = createBotsWindows();
    let channel: BroadcastChannel | null = null;
    try {
      channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(channelName(location.port));
    } catch {
      channel = null;
    }
    link.current = { windows, channel };
    if (!channel) return;
    const sync = () => setPopped((old) => (same(old, windows.popped()) ? old : windows.popped()));
    channel.onmessage = (event: MessageEvent) => {
      const message = readPopMessage(event.data);
      if (message && windows.hear(message, Date.now())) sync();
    };
    const timer = window.setInterval(() => windows.tick(Date.now()) && sync(), 1_000);
    // a page that has just loaded asks which windows are still there
    try {
      channel.postMessage({ kind: "ping", name: PING_ALL });
    } catch {
      // the windows say they are there within 2 s anyway
    }
    return () => {
      window.clearInterval(timer);
      channel?.close();
      link.current = null;
    };
  }, []);
  const putBack = useCallback((panel: BotsPanel) => {
    const name = windowOfPanel(panel);
    const at = link.current;
    if (!at) return;
    try {
      if (name) at.channel?.postMessage({ kind: "close", name });
    } catch {
      // a window that cannot be told closes with its own button; it says so, and the panel is back then
    }
    at.windows.release(panel);
    setPopped(at.windows.popped());
  }, []);
  return { popped, putBack };
}

const kept = (): string | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(CHOSEN_KEY);
  } catch {
    return null;
  }
};

/** The chosen bot: a press in the list of the page chooses it in the window of the card, and a press in a window chooses it on the page. */
export function useChosenBot(): [number | null, (id: number | null) => void] {
  const [chosen, setChosen] = useState<number | null>(() => readChosen(kept()));
  useEffect(() => {
    const heard = (event: StorageEvent) => {
      if (event.key === CHOSEN_KEY) setChosen(readChosen(event.newValue));
    };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  }, []);
  const choose = useCallback((id: number | null) => {
    setChosen(id);
    try {
      if (id === null) localStorage.removeItem(CHOSEN_KEY);
      else localStorage.setItem(CHOSEN_KEY, String(id));
    } catch {
      // a private window keeps nothing: the choice stays in this window
    }
  }, []);
  return [chosen, choose];
}
