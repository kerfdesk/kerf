// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Small settings kept in this browser (best effort: storage may be unavailable or full), and the
// bottom panel's selected tab, which the command palette and the hotkeys switch from outside.

import { useSyncExternalStore } from "react";

export function readPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // kept for this page only
  }
}

/** A setting that several parts of the page read and change: they hear each other at once. */
export function createPref<T extends string>(key: string, fallback: T, accept: (value: string) => value is T) {
  let current: T = (() => {
    const stored = readPref(key, fallback);
    return accept(stored) ? stored : fallback;
  })();
  const listeners = new Set<() => void>();
  return {
    get: (): T => current,
    set(value: T) {
      current = value;
      writePref(key, value);
      listeners.forEach((listener) => listener());
    },
    /** Shows `value` without keeping it: a first look the page worked out itself, not a choice of the user (a stored choice is still read at the next start). */
    soft(value: T) {
      current = value;
      listeners.forEach((listener) => listener());
    },
    /** `listener` is called after each change; returns the way to stop */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    use(): T {
      return useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => current,
      );
    },
  };
}

export type BottomTab = "log" | "orders" | "positions" | "basket" | "stress" | "analytics" | "alerts" | "desks" | "scripts" | "rules" | "news" | "proposals";

let bottomTab: BottomTab = "log";
const bottomListeners = new Set<() => void>();

export function setBottomTab(tab: BottomTab) {
  if (tab === bottomTab) return;
  bottomTab = tab;
  bottomListeners.forEach((listener) => listener());
}

export function getBottomTab(): BottomTab {
  return bottomTab;
}

/** `listener` is called after the bottom panel's tab changes; returns the way to stop. */
export function subscribeBottomTab(listener: () => void): () => void {
  bottomListeners.add(listener);
  return () => bottomListeners.delete(listener);
}

export function useBottomTab(): BottomTab {
  return useSyncExternalStore(
    (listener) => {
      bottomListeners.add(listener);
      return () => bottomListeners.delete(listener);
    },
    () => bottomTab,
  );
}

/** A value that several parts of the page read and change: they hear each other at once. */
export function createCell<T>(initial: T) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: (): T => current,
    set(value: T) {
      current = value;
      listeners.forEach((listener) => listener());
    },
    /** `listener` is called after each change; returns the way to stop */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    use(): T {
      return useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => current,
      );
    },
  };
}
