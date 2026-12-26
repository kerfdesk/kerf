// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What makes the desk's functions findable (owner 21.12, v130/design/live-*.png): the gallery of panels, the "?" cards, the one-minute tour
// and the offer of it on the first start. The state lives with the page; nothing here is stored (the offer follows the first start's
// questions, which are asked once). Erasable TypeScript only.

import { createCell } from "./prefs.ts";

/** The gallery Add a panel is open; `near` is the panel of the group it was opened from (a new panel goes next to it). */
export const galleryCell = createCell<{ near: string | null } | null>(null);

export function openGallery(near: string | null = null): void {
  galleryCell.set({ near });
}

/** The "?" card open now: the key of its button (one card at a time). */
export const helpOpenCell = createCell<string | null>(null);

/** The step of the tour on screen (0 to 5), or null. */
export const tourCell = createCell<number | null>(null);

/** The offer "New to KERF?" is on screen: it follows the first start's questions, once. */
export const newToKerfCell = createCell<boolean>(false);

/** This page has decided whether it is a first start (src/components/setup/firstRun.ts). Until then no card of a first start comes up. */
export const firstRunDecidedCell = createCell<boolean>(false);

export interface TourStep {
  /** where the step points: the first element of the selector that is on screen */
  target: string;
  title: string;
  text: string;
}

/** The six steps (owner 23.12): first what a person came for, to buy, to put a stop, to close; then where the rest of the desk is. */
export const TOUR_STEPS: readonly TourStep[] = [
  { target: '[data-panel-kind="order"]', title: "Buy or sell", text: "Type a size, then press Buy or Sell. Smart Maker waits for a better price, a market order fills right now. What each costs is shown before you press." },
  { target: '[data-panel-kind="positions"]', title: "Set a stop", text: "Your position gets a row here. Set stop in that row closes it by itself if the price goes against you." },
  { target: "[data-kill-switches]", title: "Close everything", text: "Close in the row ends one position. Flatten all cancels the resting orders and closes every perp position: hold it for half a second." },
  { target: "[data-desk-modes]", title: "Four screens", text: "Trading is this one. Review says what you made and what it cost, Automation runs rules and strategies, Bots connects a program that trades by itself." },
  { target: "[data-desk-layout-menu]", title: "Your own screen", text: "Layout switches the whole screen in one press. Panels adds or hides a panel, and ? on a panel says how to read it." },
  { target: "[data-desk-more]", title: "Anything else", text: "Ctrl K finds any market, setting or command. The menu ⋯ holds this tour, the docs and the hotkeys." },
];

export function startTour(): void {
  newToKerfCell.set(false);
  helpOpenCell.set(null);
  galleryCell.set(null);
  tourCell.set(0);
}

/** The next step, or the end of the tour after the last one. */
export function nextTourStep(): void {
  const at = tourCell.get();
  tourCell.set(at === null || at + 1 >= TOUR_STEPS.length ? null : at + 1);
}

export function endTour(): void {
  tourCell.set(null);
}
