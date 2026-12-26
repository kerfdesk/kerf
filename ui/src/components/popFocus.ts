// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What every dialog, popover and menu of the desk owes the keyboard, in one place: the focus moves into it when it opens, and goes back to
// the control that opened it when it closes (Esc, a pick, a press outside that landed on nothing). Before this file each popover had its own
// copy of half of it, and Desk Health, the Execution scorecard, the leverage and market popovers, the chart's Tools and Setup left the
// focus on the page behind them (the v1.2.3 UI audit, rows 1 and 7).

import { useEffect, useRef, type RefObject } from "react";

/** What can take the focus inside a dialog or a popover. */
export const FOCUSABLE = 'button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** Whether an element is drawn and may take the focus now (not display none, not visibility hidden, not inert). */
export function drawn(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return false;
  if (el.closest("[inert], [hidden]")) return false;
  return getComputedStyle(el).visibility !== "hidden";
}

/** The controls of `root` that Tab reaches now, in the page's order (a row that is only for the arrow keys, tabindex -1, is not a stop). */
export function tabStops(root: ParentNode | null): HTMLElement[] {
  return root ? Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && drawn(el)) : [];
}

/** Puts the focus on `target` without moving the page. */
const focusQuietly = (target: HTMLElement | null | undefined) => target?.focus({ preventScroll: true });

/**
 * Where the focus goes back to when a dialog closes: the element that had it when the dialog opened, or, when that is gone (a palette that
 * closed first, a menu that was unmounted) or was nowhere (the page body), `fallback` (the SETUP button for Setup).
 */
export function restoreFocus(before: Element | null, fallback?: () => HTMLElement | null): void {
  const was = before instanceof HTMLElement && before.isConnected && before !== document.body ? before : null;
  focusQuietly(was ?? fallback?.());
}

/** An element, a ref to one, or a function that finds it when it is needed (a button that is found by its attribute, not held by a ref). */
export type Place = HTMLElement | RefObject<HTMLElement | null> | (() => HTMLElement | null) | null;
const placeOf = (place: Place): HTMLElement | null => (place instanceof HTMLElement ? place : typeof place === "function" ? place() : (place?.current ?? null));

/** An Esc this long ago or less is what closed the popover that is closing now. */
const ESC_WINDOW_MS = 400;
// The time of the last Esc, taken by a listener that is there before any popover's own (the module is loaded with the page): a popover that Esc closes
// is already unmounted, and its cleanup has run, before a listener of its own would see the key.
let lastEscapeAt = -Infinity;
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") lastEscapeAt = performance.now();
    },
    true,
  );
}

/**
 * A popover or a menu: when `open` turns true the focus moves into it, when it turns false (or the popover goes away) the focus goes back to
 * `anchor`: when the popover had it (it is gone, so the page's body has it now), when it was nowhere, and when Esc closed the popover from a control
 * the person had Tabbed to (an open menu is not a trap: Tab walks out of it, and Esc still means "back to where I was"). A press on another
 * control (the focus is on it, no Esc) keeps what the person chose. The target on opening is, in this order: `first` (a selector inside the
 * popover, or a function that finds the row: the search field of a market list, the first row of a menu), the popover itself (it is made
 * focusable and has no ring, so the first Tab lands on its first control and a key such as a switch's Space cannot be pressed by mistake), nothing.
 *
 * The move waits one frame: a popover that is placed against its button in a layout effect is hidden until then, and a hidden element
 * takes no focus.
 */
export function useOpenFocus(open: boolean, popover: Place, anchor: Place, options: { first?: string | ((root: HTMLElement) => HTMLElement | null | undefined) } = {}): void {
  const latest = useRef({ popover, anchor, first: options.first });
  latest.current = { popover, anchor, first: options.first };
  useEffect(() => {
    if (!open) return;
    const rootOf = () => placeOf(latest.current.popover);
    const anchorOf = () => placeOf(latest.current.anchor);
    const frame = requestAnimationFrame(() => {
      const root = rootOf();
      if (!root) return;
      // the person (or a test) may have put the focus inside already: leave it
      if (root.contains(document.activeElement) && document.activeElement !== root) return;
      const first = latest.current.first;
      const wanted = typeof first === "function" ? first(root) : first ? root.querySelector<HTMLElement>(first) : null;
      if (wanted && drawn(wanted)) focusQuietly(wanted);
      else {
        if (!root.hasAttribute("tabindex")) root.tabIndex = -1;
        root.style.outline = "none";
        focusQuietly(root);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      const active = document.activeElement;
      const root = rootOf();
      const orphaned = !(active instanceof HTMLElement) || active === document.body || (root !== null && root.contains(active));
      const button = anchorOf();
      if ((orphaned || performance.now() - lastEscapeAt < ESC_WINDOW_MS) && button?.isConnected) focusQuietly(button);
    };
  }, [open]);
}
