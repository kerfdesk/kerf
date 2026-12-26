// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The requests of Top traders: the view (`GET /api/top-traders`, kept in src/topTradersCell.ts with the pushes), the switch (`/api/top-traders/switch`)
// and the settings (`POST /api/top-traders/config`). The view has a cell of its own, not a field of the page's store, so the order book card that does not show
// Top traders never redraws for it. Nothing here asks the desk for the view until a place that shows it is on screen (`useTopTraders`), and nothing at all is
// requested from the host: the desk reads the leaderboard only when the switch is on, and the switch is turned on only through `setTopSwitch(true, true)`, which
// the consent dialog calls (src/components/setup/TopTradersConsent.tsx).

import { useEffect, useState } from "react";
import { get, post } from "./store";
import type { TopSettings, TopSwitchView, TopTradersView } from "./topTraders";
import { receiveTopTraders, topTradersNow } from "./topTradersCell";

let asked = false;

/** The desk was switched to another network or restarted: the next place that shows the view asks again. */
export function forgetAsked(): void {
  asked = false;
}

/** Reads the view once if the desk has not pushed it yet, so the panel that opens right after the page loads does not wait for the next push. */
export function ensureTopTraders(): void {
  if (topTradersNow() || asked) return;
  asked = true;
  get<TopTradersView>("/api/top-traders")
    .then((view) => {
      if (!topTradersNow()) receiveTopTraders(view);
    })
    .catch(() => {
      // an older desk has no such route, or the engine is not up yet: the next push fills it in, and the next place that needs it asks again
      asked = false;
    });
}

/** Asks for the view now (after a change of the switch or of the settings: the push follows, but not at once). */
export function refreshTopTraders(): Promise<TopTradersView | null> {
  return get<TopTradersView>("/api/top-traders").then(
    (view) => {
      receiveTopTraders(view);
      return topTradersNow();
    },
    () => null,
  );
}

// ---- the settings

export interface TopConfigChange {
  count?: number;
  window?: TopSettings["window"];
  alerts?: boolean;
  /** follow a few of the traders over the exchange's `userFills` stream */
  live_fills?: boolean;
  /** how many at most, a whole number from 0 to 8: the desk refuses anything else with HTTP 400 */
  live_max?: number;
  /** check the leaderboard now (the desk allows it once in five minutes) */
  refresh?: boolean;
}

/** `POST /api/top-traders/config`. The desk's answer is the settings; the view follows by push, and is asked for here so the panel does not wait for it. */
export async function configureTopTraders(change: TopConfigChange): Promise<void> {
  await post<{ settings: TopSettings }>("/api/top-traders/config", change);
  await refreshTopTraders();
}

// ---- the switch

let lastSwitch: TopSwitchView | null = null;
/** the desk answered "no such route" (an older desk): there is no switch in it */
let missing = false;
const listeners = new Set<() => void>();

const announce = () => {
  for (const listener of [...listeners]) listener();
};

export function fetchTopSwitch(): Promise<TopSwitchView> {
  return get<TopSwitchView>("/api/top-traders/switch");
}

/** Reads the switch again now (a desk of another window may have changed it); resolves with it, or null when the desk has no such route. */
export function refreshTopSwitch(): Promise<TopSwitchView | null> {
  return fetchTopSwitch().then(
    (next) => {
      lastSwitch = next;
      missing = false;
      announce();
      return next;
    },
    () => {
      missing = lastSwitch === null;
      announce();
      return null;
    },
  );
}

/**
 * Turns Top traders on or off. Turning it on needs `consent: true`: the page asked, with the dialog that names the host, and the person agreed. Turning it
 * off needs nothing. The desk saves the choice, applies it at once and answers with the switch; the view is read again so the panel follows.
 */
export async function setTopSwitch(enabled: boolean, consent = false): Promise<TopSwitchView> {
  const answer = await post<TopSwitchView>("/api/top-traders/switch", { enabled, consent });
  lastSwitch = answer;
  missing = false;
  announce();
  await refreshTopTraders();
  return answer;
}

export const topSwitchNow = (): TopSwitchView | null => lastSwitch;

/** The switch and whether the desk has no such route: read when a place that shows it opens, and again whenever this page changes it. */
export function useTopSwitch(): { view: TopSwitchView | null; missing: boolean } {
  const [, redraw] = useState(0);
  useEffect(() => {
    let alive = true;
    const sync = () => alive && redraw((n) => n + 1);
    listeners.add(sync);
    void refreshTopSwitch();
    return () => {
      alive = false;
      listeners.delete(sync);
    };
  }, []);
  return { view: lastSwitch, missing };
}
