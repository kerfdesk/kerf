// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A request to show a trader of Top traders: an alert or a line of the log that starts with `#3` is about the third trader of the ranking, and its link opens the
// TOP view of X-Ray with that trader's row open. The request is kept until the view has traders to show it on (it may have to be opened, and to read its first
// ranking, first) and is taken once. No DOM and no React but the hook.

import { createCell } from "./prefs";
import { xrayViewPref, domViewPref } from "./deskPrefs";

const cell = createCell<{ rank: number | null; seq: number }>({ rank: null, seq: 0 });

/** Asks for the trader of `rank` (or none: just the view) to be shown: the X-Ray card goes to its TOP view. */
export function openTopTraders(rank: number | null = null): void {
  xrayViewPref.set("top");
  domViewPref.set("xray");
  const now = cell.get();
  cell.set({ rank, seq: now.seq + 1 });
}

/** The rank asked for, once (null when there is none or it was taken). */
export function takeTopFocus(): number | null {
  const now = cell.get();
  if (now.rank === null) return null;
  cell.set({ rank: null, seq: now.seq });
  return now.rank;
}

/** Changes whenever a trader is asked for: the view looks again. */
export function useTopFocus(): number {
  return cell.use().seq;
}
