// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The cell that holds the last view of Top traders the desk pushed or answered (src/topTraders.ts is its shape). It imports nothing of the page's store, so
// the store can hand a push to it without a cycle; the requests and the switch are src/topTradersStore.ts.

import { createCell } from "./prefs";
import { isTopView, mergeTopTraders, type TopTradersView } from "./topTraders";

const viewCell = createCell<TopTradersView | null>(null);

/** A push of the desk or an answer of the route: kept when it has the shape of a view, with every part that did not change as it was. */
export function receiveTopTraders(raw: unknown): boolean {
  if (!isTopView(raw)) return false;
  const next = mergeTopTraders(viewCell.get(), raw);
  if (next !== viewCell.get()) viewCell.set(next);
  return true;
}

/** The view now (null before the first one). */
export const topTradersNow = (): TopTradersView | null => viewCell.get();

export function useTopTradersView(): TopTradersView | null {
  return viewCell.use();
}

/** Forgets the view (the desk was switched to another network or restarted: its first message is a new one). */
export function forgetTopTraders(): void {
  viewCell.set(null);
}

/** `listener` is called after each change of the view; returns the way to stop (the chart's overlay reads the view outside React). */
export const subscribeTopTraders = (listener: () => void): (() => void) => viewCell.subscribe(listener);
