// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Click-to-fill: a price picked in the book or on a chart goes to the price field that waits for one, and only to a field of the same
// market (v1.3.1). A price without its market used to be taken by any field: "Buy limit at $60,136" on a BTC chart became the
// stop-loss of a HYPE short, and the order went out with it. So the market is a part of the type on both sides: a field says whose price it
// waits for, a source says whose price it has.

export interface PriceTarget {
  id: string;
  /** the market the field's price is of; "" while it has none: such a field takes nothing */
  coin: string;
  label: string;
  set: (px: string) => void;
  element?: HTMLElement | null;
}

let waiting: PriceTarget | null = null;
const listeners = new Set<() => void>();
const told = () => listeners.forEach((listener) => listener());

export function setPriceTarget(target: PriceTarget): void {
  waiting = target;
  told();
}

/** The field has moved to another market (or another label) and still waits: it waits for that market's price from now on. */
export function retargetPrice(id: string, coin: string, label: string): void {
  if (waiting?.id !== id || (waiting.coin === coin && waiting.label === label)) return;
  waiting = { ...waiting, coin, label };
  told();
}

export function clearPriceTarget(id: string): void {
  if (waiting?.id !== id) return;
  waiting = null;
  told();
}

export function subscribePriceTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The field a price of `coin` would go to now, or null. */
export function priceTargetFor(coin: string): PriceTarget | null {
  return waiting !== null && coin !== "" && waiting.coin === coin ? waiting : null;
}
