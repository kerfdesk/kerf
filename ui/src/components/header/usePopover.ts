// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What every menu and popover of the top bar does the same way: it is closed by a press outside it and by Esc (the focus goes back to
// the button that opened it), and one open at a time is the user's doing, not a rule: each one keeps its own state.

import { useEffect, useRef, useState, type RefObject } from "react";

export interface Popover {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** the wrapper that holds the button and what it opens: a press inside it is not "outside" */
  root: RefObject<HTMLDivElement>;
  /** the button that opens it */
  trigger: RefObject<HTMLButtonElement>;
}

export function usePopover(): Popover {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    window.addEventListener("mousedown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  return { open, setOpen, toggle: () => setOpen(!open), root, trigger };
}

/** The items of a menu, in the page's order. */
export function menuItems(menu: HTMLElement | null): HTMLElement[] {
  return menu ? Array.from(menu.querySelectorAll<HTMLElement>("[data-menu-item]")) : [];
}

/** The arrow keys, Home and End walk the items of a menu. */
export function walkMenu(event: { key: string; preventDefault: () => void }, menu: HTMLElement | null): void {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step === 0 && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const items = menuItems(menu);
  if (items.length === 0) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
  items[next].focus();
}
