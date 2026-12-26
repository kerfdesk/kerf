// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The opt-in read-only market feeds of other venues (Binance, Coinbase, Bybit, OKX): whether they are on, and the
// switch that turns them on from the page after the user's consent. Keys and orders never go there: the feeds are
// public quotes only, and the two-host lock on Hyperliquid stays in force for everything else. The words are in
// ./referenceFeedsText.ts (pure, tested on its own).
//
// `GET /api/reference-feeds` answers a ReferenceFeedsView; `POST /api/reference-feeds { enabled, consent }` saves the
// choice to kerf.toml and applies it in the running core.
//
// Stage A contract: the exported signatures below are fixed; more may be added.

import { useEffect, useState } from "react";
import { get, post } from "./store";

export interface ReferenceFeedsView {
  enabled: boolean;
  /** where the current value comes from: the command line flag, kerf.toml, or neither (off) */
  source: "cli" | "config" | "off";
  /** the hosts the feeds may contact when on */
  hosts: string[];
  /** false: the core applied the change in place; true: it takes effect at the next start */
  restart_required: boolean;
}

export function fetchReferenceFeeds(): Promise<ReferenceFeedsView> {
  return get<ReferenceFeedsView>("/api/reference-feeds");
}

/** Turns the feeds on or off. Turning them on needs `consent: true`: the page asked and the user agreed. */
export function setReferenceFeeds(enabled: boolean, consent = false): Promise<ReferenceFeedsView> {
  return post<ReferenceFeedsView>("/api/reference-feeds", { enabled, consent }).then((view) => {
    last = view;
    for (const listener of [...listeners]) listener();
    return view;
  });
}

let last: ReferenceFeedsView | null = null;
/** the core answered "no such route" (an older desk): the switch is not in it */
let missing = false;
const listeners = new Set<() => void>();

/** Reads the state again now (a desk of another window may have changed it); resolves with it, or null when the core has no such route. */
export function refreshReferenceFeeds(): Promise<ReferenceFeedsView | null> {
  return fetchReferenceFeeds().then(
    (next) => {
      last = next;
      missing = false;
      for (const listener of [...listeners]) listener();
      return next;
    },
    () => {
      missing = last === null;
      for (const listener of [...listeners]) listener();
      return null;
    },
  );
}

/** The last state the page read (null before the first answer). */
export function referenceFeedsNow(): ReferenceFeedsView | null {
  return last;
}

/** The feeds' state and whether the desk has no such route: read at mount, and again whenever this page changes it. */
export function useReferenceFeedsRead(): { view: ReferenceFeedsView | null; missing: boolean } {
  const [, redraw] = useState(0);
  useEffect(() => {
    let alive = true;
    const sync = () => alive && redraw((n) => n + 1);
    listeners.add(sync);
    void refreshReferenceFeeds();
    return () => {
      alive = false;
      listeners.delete(sync);
    };
  }, []);
  return { view: last, missing };
}

/** The feeds' state: read at mount, and again whenever this page changes it. Null before the first answer. */
export function useReferenceFeeds(): ReferenceFeedsView | null {
  return useReferenceFeedsRead().view;
}
