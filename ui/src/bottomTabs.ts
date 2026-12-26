// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The tab strip of the bottom panel: eleven tabs, each with a count that grows with the session, share a
// row with the Positions bulk buttons and the Taller button, and on a 1280 px window they do not all fit.
// A strip that scrolls sideways hides the last ones (Scripts, Rules, News) without saying so. So the
// strip keeps the tabs that fit, in their order, plus the one that is chosen, and a "More" menu lists the
// others with their counts. No DOM and no React in here (the measuring is in BottomPanel.tsx), so it is
// tested on its own (tests/bottom-tabs.test.mjs).

export interface TabSlot {
  id: string;
  /** the tab's width in px when it is shown */
  width: number;
}

/**
 * The ids of the tabs the strip shows, in order. All of them when they fit in `available` px; otherwise
 * the first ones that fit beside the More button (`moreWidth` px) and the chosen tab, which always stays
 * in view: a tab that is on screen is never found in a menu.
 */
export function fitTabs(slots: readonly TabSlot[], selected: string, available: number, moreWidth: number): string[] {
  const total = slots.reduce((sum, slot) => sum + slot.width, 0);
  if (total <= available) return slots.map((slot) => slot.id);
  const chosen = slots.find((slot) => slot.id === selected);
  let room = available - moreWidth - (chosen?.width ?? 0);
  const shown = new Set<string>();
  if (chosen) shown.add(chosen.id);
  for (const slot of slots) {
    if (slot.id === selected) continue;
    // the first tab that does not fit ends the row: what is hidden is the tail, never a tab in the middle
    if (slot.width > room) break;
    room -= slot.width;
    shown.add(slot.id);
  }
  return slots.filter((slot) => shown.has(slot.id)).map((slot) => slot.id);
}

/** What a tab is called in the menu and how many things it holds (null: it has no count). */
export interface MoreRow {
  id: string;
  label: string;
  count: number | null;
  /** what the tab holds, for its tooltip */
  hint: string;
}

/** "Rules 3", "Scripts": a menu row as it is read aloud and as its tooltip says it. */
export function moreRowText(row: MoreRow): string {
  return row.count === null ? row.label : `${row.label} ${row.count}`;
}

/** The More button's label: how many tabs are in the menu. */
export function moreLabel(hidden: readonly MoreRow[]): string {
  return hidden.length === 0 ? "More" : `More ${hidden.length}`;
}

/** The tooltip of the More button: what is in the menu, with the counts. */
export function moreTitle(hidden: readonly MoreRow[]): string {
  return hidden.length === 0 ? "More tabs" : `More tabs: ${hidden.map(moreRowText).join(", ")}`;
}

/**
 * The PROPOSALS tab (v1.2.3): the orders AI agents have proposed. Pending ones on top, then what became of the decided ones. Its count is how
 * many wait for a decision. It is offered while the desk sends `state.proposals` (a core before 1.2.3 has no such tab to show).
 */
export const PROPOSALS_TAB = {
  id: "proposals",
  label: "Proposals",
  hint: "Orders an AI agent proposed: confirm or reject them here, and see what became of the ones you decided.",
} as const;

/** Whether the strip offers the PROPOSALS tab: the core says it has a proposal queue (even an empty one). */
export function proposalsTabOffered(feed: unknown): boolean {
  return typeof feed === "object" && feed !== null;
}
