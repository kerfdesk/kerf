// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// State of a panel that outlives the panel. A panel is taken off the page whenever its place is drawn anew (another layout, a visit to Review, a wider
// column), and what a person had chosen in it must be there when it comes back: a ticket that returns to Buy, or to another kind of order, changes the
// next order without a word. Kept in this window until it is reloaded; a window of its own starts anew. What is given a check (`valid`) is kept through a
// reload of the tab as well, as its size is (src/formKept.ts): Market and $100 were the Smart Maker and $100 after F5.
import { useEffect, useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react";
import { pageReloaded, tabStorage } from "./formKept.ts";

const kept = new Map<string, unknown>();
const drawn = new Set<{ key: string; again: () => void }>();

const TAB_KEY = "kerf.kept.";
/** the desk was another one when the page came back: nothing a reload had kept is this desk's */
let forgotten = false;
function fromTab<T>(key: string, valid: (value: unknown) => value is T): T | undefined {
  if (forgotten || !pageReloaded()) return undefined;
  try {
    const value: unknown = JSON.parse(tabStorage()?.getItem(TAB_KEY + key) ?? "null");
    return valid(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
function toTab(key: string, value: unknown) {
  try {
    tabStorage()?.setItem(TAB_KEY + key, JSON.stringify(value));
  } catch {
    // a browser that keeps nothing: the next reload starts anew, as before
  }
}

function dropFromTab(key: string) {
  try {
    tabStorage()?.removeItem(TAB_KEY + key);
  } catch {
    // nothing was kept
  }
}

function emptyTab() {
  const tab = tabStorage();
  for (const key of tab ? Object.keys(tab) : []) if (key.startsWith(TAB_KEY)) dropFromTab(key.slice(TAB_KEY.length));
}
// a page opened any other way starts anew: what an older page of this tab had left is not there for the next reload either
if (!pageReloaded()) emptyTab();

/** A form that lives beside its panel, in a store or a module. */
export interface KeptForm<T extends object> {
  get(): T;
  put(form: Partial<T>): void;
  subscribe(listener: () => void): unknown;
  valid: (value: unknown) => value is T;
  /** the form a new page has; not given: who holds the form starts it anew */
  first?: () => T;
  /** the market the form is on, "" until the core has said it; not given: the form says itself which market its prices are of */
  market?(): string;
  /** what of the form holds on any market: the rest comes back once the market is known to be the same */
  elsewhere?(form: T): T;
  /** what a new page starts with has arrived: until then a form nobody kept is not kept either */
  settled?(): boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isKeptOf =
  <T>(valid: (value: unknown) => value is T) =>
  (value: unknown): value is { form: T; market: string } => {
    const one = value as { form?: unknown; market?: unknown } | null;
    return typeof one === "object" && one !== null && typeof one.market === "string" && valid(one.form);
  };

const forms = new Set<() => void>();
/**
 * Keeps a form through a reload of its tab, whole: with one switch of it lost, the button under the pointer was another order after F5 (a reduce-only
 * one could open a position, one with a stop went without). Answers whether the tab had kept one.
 */
export function keepForm<T extends object>(key: string, form: KeptForm<T>): boolean {
  const back = fromTab(key, isKeptOf(form.valid));
  const bare = (whole: T) => (form.elsewhere ? form.elsewhere(whole) : whole);
  let waiting = form.market ? back : undefined;
  if (back) form.put(form.market ? bare(back.form) : back.form);
  if (form.first) forms.add(() => form.put(form.first!()));
  let last: T | undefined;
  let lastMarket = "";
  form.subscribe(() => {
    const market = form.market?.() ?? "";
    if (form.market && market === "") return;
    if (waiting) {
      const { form: whole, market: was } = waiting;
      waiting = undefined;
      if (was === market && !forgotten) {
        // only what nobody has changed since the page came back
        const [now, without] = [form.get(), bare(whole)];
        const patch: Partial<T> = {};
        for (const field of Object.keys(whole) as (keyof T)[]) if (!same(whole[field], without[field]) && same(now[field], without[field])) patch[field] = whole[field];
        form.put(patch);
      }
    }
    if (!back && form.settled && !form.settled()) return;
    const now = form.get();
    if (now === last && market === lastMarket) return;
    [last, lastMarket] = [now, market];
    toTab(key, { form: now, market });
  });
  return back !== undefined;
}

/** The page has come back on another desk (its mode, network or account): every form starts as on a new page. */
export function allAnew(): void {
  forgotten = true;
  emptyTab();
  kept.clear();
  for (const one of drawn) one.again();
  for (const anew of forms) anew();
}

/** `useState` that finds what the last panel with this key left. Two panels with one key at a time each keep their own; the last one changed is left. `valid`: kept through a reload too. */
export function useKept<T>(key: string, initial: T, valid?: (value: unknown) => value is T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    if (kept.has(key)) return kept.get(key) as T;
    const back = valid && fromTab(key, valid);
    // there for who asks what was left (`keptValue`) before this panel is on the page
    if (back !== undefined) kept.set(key, back);
    return back ?? initial;
  });
  const outlives = valid !== undefined;
  useLayoutEffect(() => {
    kept.set(key, value);
    if (outlives) toTab(key, value);
  }, [key, value, outlives]);
  useEffect(() => {
    const one = { key, again: () => setValue(initial) };
    drawn.add(one);
    return () => void drawn.delete(one);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [value, setValue];
}

/** These start as they did at first, in the panels on the page and in those that come back. */
export function startAnew(...keys: string[]): void {
  for (const key of keys) {
    kept.delete(key);
    dropFromTab(key);
  }
  for (const one of drawn) if (keys.includes(one.key)) one.again();
}

/** What was left under a key, for a panel that has to know whether it still applies. */
export const keptValue = <T>(key: string): T | undefined => kept.get(key) as T | undefined;
