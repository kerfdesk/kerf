// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The strip under the new desk's chart (positions, orders, executions, and the tiles of the account) is open from the first frame, at its
// height in the layout, with its empty states ("No open positions"). Nothing on the desk opens or folds it, only the person (owner 21.12,
// film v4: the strip opened by itself as an order went out, and the chart and the book above it shrank, the book's middle jumping 133 px).
// Folded, it is its row of tabs: a click on a tab or on its fold button opens it again. The choice is kept in the settings file; a new folder
// and a desk from before 1.3.0 start with the strip open. It folds only where that leaves the order ticket as it is (the layout says:
// src/workspaceLayout.ts `foldable`): a ticket whose height followed the strip would move its button.

import { useSyncExternalStore } from "react";
import { createCell } from "./prefs.ts";
import { prefsStore, type Section } from "./prefsStore.ts";
import { useDesk } from "./deskShell.ts";

/** The height of the folded strip: its row of tabs. */
const STRIP_FOLDED_PX = 31;

/** On the new desk its head (36 px) and the edge of its frame, 3 px on each side. */
const STRIP_FOLDED_LEAN_PX = 42;

export const stripFoldedPx = (lean: boolean): number => (lean ? STRIP_FOLDED_LEAN_PX : STRIP_FOLDED_PX);

export const STRIP_SECTION = "strip";

/** The layout on screen lets the strip fold (set by the workspace view). */
export const stripCanFold = createCell<boolean>(true);

/** The saved choice, read leniently: only a strip the person folded is folded. */
export function parseStripFolded(section: unknown): boolean {
  return typeof section === "object" && section !== null && (section as Section).v === 1 && (section as Section).folded === true;
}

const currentFolded = (): boolean => parseStripFolded(prefsStore.get(STRIP_SECTION));

/** The person folds or opens the strip (a click on its fold button or on a tab of the folded strip). */
export function setStripFolded(folded: boolean): void {
  if (folded === currentFolded()) return;
  prefsStore.save(STRIP_SECTION, { v: 1, folded });
}

/** The person's choice, whatever the layout. */
export function useStripFoldChoice(): boolean {
  return useSyncExternalStore(prefsStore.subscribe, currentFolded);
}

/** The strip is its row of tabs now (the new desk only, where the layout lets it fold). */
export function useStripFolded(): boolean {
  const lean = useDesk().shell === "modes";
  const folded = useStripFoldChoice();
  const can = stripCanFold.use();
  return lean && folded && can;
}
