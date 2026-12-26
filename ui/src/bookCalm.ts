// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order book as the BOOK card and the DOM ladder draw it (owner 21.12, film v4: the book changed visibly about twelve times a second, its
// rows slid a tick and its sizes and bars blinked). Calm, the default, draws at most four frames a second: the books in between are kept and
// the last one is drawn 250 ms after the frame before. Live draws every book the page gets, as the desk always did. It is the drawing alone:
// the ticket's prices, Smart Maker and every order read the live book of the store (src/store.ts). Setup → Workspace → Book refresh.
// In Calm the rows also move gently: a touch that moved one to three ticks slides the rows into place in 120 ms (on Classic; the new desk shows whole rows only), the depth bars change their
// width in 120 ms, and a row pulses at most once in 500 ms. Reduce motion keeps the four frames a second and drops the slide and the easing.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { prefsStore } from "./prefsStore.ts";
import { getSnapshot, subscribeStore } from "./store";
import type { Book } from "./types";
import { useReduceMotion } from "./workspacePrefs";
import { CALM_BOOK_MS, createPacer, currentBookRefresh, useBookRefresh } from "./bookPace.ts";

export * from "./bookPace.ts";

// The one drawn book of the page: the BOOK card, its spread line and the DOM ladder draw the same frame.
let shown: Book | null = getSnapshot().book;
let seen: Book | null = shown;
const listeners = new Set<() => void>();
const pacer = createPacer<Book | null>(
  {
    now: () => performance.now(),
    later: (fn, ms) => setTimeout(fn, ms),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  () => (currentBookRefresh() === "calm" ? CALM_BOOK_MS : 0),
  (book) => {
    shown = book;
    listeners.forEach((listener) => listener());
  },
);
let wired = false;
const wire = () => {
  if (wired) return;
  wired = true;
  subscribeStore(() => {
    const book = getSnapshot().book;
    if (book === seen) return;
    seen = book;
    pacer.push(book);
  });
  // Calm turned to Live: a kept book is drawn now
  prefsStore.subscribe(() => {
    if (currentBookRefresh() === "live") pacer.flush();
  });
  const book = getSnapshot().book;
  if (book !== seen) {
    seen = book;
    pacer.push(book);
  }
};

const subscribe = (listener: () => void) => {
  wire();
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The book to draw: the store's own in Live, at most four frames a second in Calm (see the top of this file). */
export function useShownBook(): Book | null {
  return useSyncExternalStore(subscribe, () => shown);
}

/** The drawn book of one market, or null. */
export function useShownBookOf(coin: string): Book | null {
  const book = useShownBook();
  return book && book.coin === coin ? book : null;
}

/**
 * What the book draws beside its levels (your orders and their tags, a Smart Maker's order as it is re-quoted, the position's lines) keeps the
 * book's beat in Calm: a new value is taken with the next drawn frame of the book (`beat`), or 500 ms after it came if no frame comes (a book
 * that stands still; the frames of a moving one come 250 ms apart or a little more, and the new value waits for one), so the book is drawn at
 * most four times a second in all. Live (`calm` false): at once.
 */
export function useOnBeat<T>(value: T, beat: unknown, calm: boolean): T {
  const latest = useRef(value);
  latest.current = value;
  const held = useRef({ value, beat });
  const [, wake] = useState(0);
  if (!calm || held.current.beat !== beat) held.current = { value, beat };
  const stale = !Object.is(held.current.value, value);
  useEffect(() => {
    if (!stale) return;
    const timer = setTimeout(() => {
      held.current = { value: latest.current, beat: held.current.beat };
      wake((n) => n + 1);
    }, 2 * CALM_BOOK_MS);
    return () => clearTimeout(timer);
  }, [stale]);
  return held.current.value;
}

/** Whether the rows move gently now: Calm, and motion not reduced. */
export function useCalmMotion(): boolean {
  const mode = useBookRefresh();
  const reduce = useReduceMotion();
  return mode === "calm" && !reduce;
}
