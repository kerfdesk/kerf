// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A menu of the ticket laid over the page (v1.3.1): the form scrolls inside itself, so a menu that hangs in it is cut by the edge of the form (a
// newcomer saw three lines of More out of six). This one stands beside its button in the page itself, whole, wherever the form is scrolled to.

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useMenuPlace } from "../../placeMenu.ts";

export interface FloatMenu {
  open: boolean;
  setOpen: (open: boolean) => void;
  trigger: RefObject<HTMLButtonElement>;
  menu: RefObject<HTMLDivElement>;
  /** goes on the menu, which has `position: fixed` */
  style: CSSProperties;
}

/** Closed by a press outside it and by Esc (the focus goes back to its button), as every menu; its right edge is the button's. */
export function useFloatMenu(width: number): FloatMenu {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const at = useMenuPlace(open, trigger, menu, { align: "right" });
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    // a dialog that opened over it took the keyboard: the menu does not stay on top of its shade
    const away = (event: FocusEvent) => {
      const over = event.target instanceof Element ? event.target.closest("[data-overlay], [role=dialog]") : null;
      if (over && over !== menu.current && !over.contains(trigger.current)) setOpen(false);
    };
    window.addEventListener("mousedown", outside);
    window.addEventListener("keydown", escape);
    window.addEventListener("focusin", away);
    return () => {
      window.removeEventListener("focusin", away);
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  return {
    open,
    setOpen,
    trigger,
    menu,
    style: { ...at, width, maxWidth: "calc(100vw - 12px)" },
  };
}
