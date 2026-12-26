// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the page knows of the Tilt Guard between two pushes of the state: its view, the core's clock ticking every second
// (the countdown of a lock moves from `until_ms` without waiting for a push, and is never negative), and the lock an
// order button obeys. The rules and the words are in tilt.ts.

import { useEffect, useState } from "react";
import { LINK_LOCK, clockSkew, entryLock, flattenLock, reducesPosition, type EntryLock } from "./tilt.ts";
import { getSnapshot, subscribeStore, useStore } from "./store";
import type { TiltView } from "./types";

// The difference between the core's clock and this page's, taken when a push brings a new `now`: the page's own clock plus
// this difference is the core's clock between two pushes.
let skew = 0;
let lastCore = 0;

function sync() {
  const core = getSnapshot().state?.now;
  if (typeof core === "number" && core !== lastCore) {
    lastCore = core;
    skew = clockSkew(core, Date.now());
  }
}

subscribeStore(sync);
sync();

/** The core's clock now, as this page reckons it. */
export function tiltNow(): number {
  return Date.now() + skew;
}

/** The Tilt Guard's view of the last state push; null before the first, and from an older core. */
export function useTilt(): TiltView | null {
  return useStore((s) => s.state?.tilt ?? null);
}

/** The core's clock, read again every second. */
export function useTiltNow(): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return tiltNow();
}

/** What holds new entries now, a FLATTEN ALL that still sweeps or a hard lock: what a submit button says and why it is off. Null while entries are open. */
export function useEntryLock(): EntryLock | null {
  const tilt = useTilt();
  const lost = useStore((s) => s.link === "closed");
  const flatten = useStore((s) => s.state?.flatten?.running ?? null);
  const now = useTiltNow();
  return (lost ? LINK_LOCK : null) ?? flattenLock(flatten, now) ?? entryLock(tilt, now);
}

/** The order a button would send, for the lock to leave alone what only takes exposure off. */
export interface SubmitOrder {
  coin: string;
  isBuy: boolean;
  reduceOnly?: boolean;
  spot?: boolean;
  /** the size in coins when the form knows it */
  size?: number | null;
}

/** The signed position on a market, now. */
export function positionNow(coin: string): number {
  return Number(getSnapshot().state?.positions.find((p) => p.coin === coin)?.szi ?? 0);
}

/** The lock a submit button of an order form obeys: none for an order that only reduces (reduce-only, a spot sell, one against the position within its size). */
export function useSubmitLock(order: SubmitOrder): EntryLock | null {
  const lock = useEntryLock();
  const position = useStore((s) => Number(s.state?.positions.find((p) => p.coin === order.coin)?.szi ?? 0));
  return lock && !reducesPosition({ ...order, position }) ? lock : null;
}

/** The same, read now (for a click that is no button of a form: the DOM's 1-click, Shift+Click on the chart). */
export function lockNow(order: SubmitOrder): EntryLock | null {
  const state = getSnapshot().state;
  const lock = (getSnapshot().link === "closed" ? LINK_LOCK : null) ?? flattenLock(state?.flatten?.running, tiltNow()) ?? entryLock(state?.tilt, tiltNow());
  return lock && !reducesPosition({ ...order, position: positionNow(order.coin) }) ? lock : null;
}
