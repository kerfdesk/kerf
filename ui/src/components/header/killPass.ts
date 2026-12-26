// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// CANCEL ALL and FLATTEN ALL stay usable while a modal dialog is open (v1.2.3, UI audit row 4). Their veil used to lie over the two buttons:
// dimmed, visible and dead. A person in a dialog who sees the market run has to be able to cancel without closing the dialog first, so:
//   - the veil of the dialog is cut open over the two buttons (a `clip-path` with a hole: the buttons are then the real ones, undimmed,
//     and a click reaches them, with their own two-step confirm of FLATTEN ALL and their busy state);
//   - the dialog's focus trap has two more stops, the two buttons, right after the dialog's own controls (`trapTab`).
// Two dialogs do not get it: the FLATTEN ALL dialog itself (it is the question the second button asks) and Quit (the desk is leaving).
// A page without the pair (a pop-out that has no trading panel) has nothing to open and nothing to add.

import { useLayoutEffect, type RefObject } from "react";
import { drawn, tabStops } from "../popFocus";

/** The box of the two buttons: the header's, or the pair in the header of a pop-out where orders are sent. */
const BOX = "[data-kill-switches]";
/**
 * The hole is each button's own box and no more: a hole round the pair (and between the two) showed the header's undimmed colour as a flat slab of its
 * own over the dimmed bar. The ring of the one with the keyboard is drawn inside the button there (index.css, `[data-kill-switches]`).
 */
const MARGIN = 0;

/** The two buttons as they can take the focus now (a button that is busy is disabled and is not a stop). */
export function killStops(): HTMLElement[] {
  const box = document.querySelector<HTMLElement>(BOX);
  return box ? tabStops(box) : [];
}

/** Whether `el` is one of the two buttons. */
export const isKillSwitch = (el: Element | null): boolean => el !== null && el.closest(BOX) !== null;

/**
 * Tab inside a modal dialog: the dialog's own controls in the page's order, then the two kill switches, round and round. Returns true when it
 * took the key (the caller has no more to do). `kill: false` for the dialogs that do not carry the two stops.
 */
export function trapTab(event: KeyboardEvent, panel: HTMLElement | null, kill: boolean): boolean {
  if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return false;
  event.preventDefault();
  const items = [...tabStops(panel), ...(kill ? killStops() : [])];
  if (items.length === 0) return true;
  const at = items.indexOf(document.activeElement as HTMLElement);
  items[at < 0 ? (event.shiftKey ? items.length - 1 : 0) : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
  return true;
}

const holeOf = (veil: HTMLElement): string | null => {
  const box = document.querySelector<HTMLElement>(BOX);
  if (!box || veil.contains(box)) return null;
  const at = box.getBoundingClientRect();
  if (at.width < 1 || at.height < 1 || !drawn(box)) return null;
  const v = veil.getBoundingClientRect();
  const buttons = [...box.querySelectorAll<HTMLElement>("button")].filter((button) => drawn(button));
  if (buttons.length === 0) return null;
  const cards = Array.from(veil.children).map((child) => child.getBoundingClientRect());
  const holes: string[] = [];
  for (const button of buttons) {
    const b = button.getBoundingClientRect();
    const x1 = Math.round(b.left - v.left) - MARGIN;
    const y1 = Math.round(b.top - v.top) - MARGIN;
    const x2 = Math.round(b.right - v.left) + MARGIN;
    let y2 = Math.round(b.bottom - v.top) + MARGIN;
    for (const c of cards) {
      if (!(c.width > 0 && c.height > 0 && c.left < b.right + MARGIN && c.right > b.left - MARGIN && c.top < b.bottom + MARGIN && c.bottom > b.top - MARGIN)) continue;
      // a card that starts at or under the buttons' lower edge (the wizard in a 720 px window stands 40 px down) only takes what is below them: the hole ends where the card begins
      if (c.top >= b.bottom - 1) y2 = Math.min(y2, Math.round(c.top - v.top));
      // a card that lies over the buttons themselves would be cut by the hole: the veil stays whole
      else return null;
    }
    // each ring goes back to the corner of the window before the next one starts: the way there and back is one line, so no triangle between the holes is filled
    holes.push(`${x1}px ${y1}px, ${x2}px ${y1}px, ${x2}px ${y2}px, ${x1}px ${y2}px, ${x1}px ${y1}px, 0px 0px`);
  }
  const w = Math.round(v.width);
  const h = Math.round(v.height);
  // the window and one rectangle per button, filled where an odd number of them is
  return `polygon(evenodd, 0px 0px, ${w}px 0px, ${w}px ${h}px, 0px ${h}px, 0px 0px, ${holes.join(", ")})`;
};

/**
 * Cuts the hole for the two buttons in the veil of a modal dialog while it is open (`on` false: none). Measured when the dialog opens, when the
 * window or the header changes size and every 400 ms (a chip that comes into the bar moves the buttons without resizing anything this can observe).
 */
export function useKillPass(veil: RefObject<HTMLElement | null>, on = true): void {
  useLayoutEffect(() => {
    const el = veil.current;
    if (!el || !on) return;
    let last = "";
    const measure = () => {
      const next = holeOf(el) ?? "";
      if (next === last) return;
      last = next;
      if (next) el.style.clipPath = next;
      else el.style.removeProperty("clip-path");
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(document.body);
    const box = document.querySelector(BOX);
    if (box) observer?.observe(box);
    const timer = window.setInterval(measure, 400);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
      window.clearInterval(timer);
      el.style.removeProperty("clip-path");
    };
  }, [veil, on]);
}
