// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one place where a menu learns where to stand (v1.3.1). Every menu, popover and list of the desk stands under its button, or over it when there is
// room only there, and always inside the window; one that is taller than the window scrolls inside itself. Before, each did its own sum, and three of
// them were wrong: a rectangle taken while the menu is still opening is 2 % short (the .pop-in scale), so a tall menu ended below the screen, and a menu
// that hangs in its button's own box ran out of the window at the left on a narrow one.

import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

/** The least room between a menu and the edge of the window, px. */
export const MENU_EDGE = 6;

export interface Span {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
export interface MenuSpot {
  left: number;
  top: number;
  maxHeight: number;
}

/** Where something of `size` that would start at `at` starts, to stay inside a window of `room`. */
export function startInside(at: number, size: number, room: number, edge = MENU_EDGE): number {
  return Math.max(edge, Math.min(at, room - edge - size));
}

/** The corner of a menu of this size for its button, and how tall it may be. `align`: which edges of the two meet. */
export function placeMenu(button: Span, size: { width: number; height: number }, view: { width: number; height: number }, options: { align?: "left" | "right"; gap?: number } = {}): MenuSpot {
  const gap = options.gap ?? 4;
  const room = view.height - 2 * MENU_EDGE;
  const height = Math.min(size.height, room);
  const under = button.bottom + gap;
  const over = button.top - gap - height;
  const top = under + height <= view.height - MENU_EDGE ? under : over >= MENU_EDGE ? over : startInside(under, height, view.height);
  const left = startInside(options.align === "right" ? button.right - size.width : button.left, size.width, view.width);
  return { left: Math.round(left), top: Math.round(top), maxHeight: room };
}

/** The size the menu wants: its whole content, whatever its scroll cuts now, and without the scale of its opening. */
function wanted(menu: HTMLElement): { width: number; height: number } {
  return { width: menu.offsetWidth, height: menu.offsetHeight - menu.clientHeight + menu.scrollHeight };
}
const view = () => ({ width: window.innerWidth, height: window.innerHeight });

/** The style of a `position: fixed` menu that is drawn over the page. `button`: what it opens from, or the point of the click. */
export function useMenuPlace(open: boolean, button: HTMLElement | RefObject<HTMLElement> | { x: number; y: number } | null, menu: HTMLElement | RefObject<HTMLElement> | null, options: { align?: "left" | "right"; gap?: number } = {}): CSSProperties {
  const [at, setAt] = useState<MenuSpot | null>(null);
  const { align, gap } = options;
  useLayoutEffect(() => {
    const el = menu instanceof HTMLElement ? menu : (menu?.current ?? null);
    const from = button && "current" in button ? button.current : button;
    if (!open || !el || !from) {
      setAt(null);
      return;
    }
    const place = () => {
      const box = from instanceof HTMLElement ? from.getBoundingClientRect() : { left: from.x, right: from.x, top: from.y, bottom: from.y };
      const next = placeMenu(box, wanted(el), view(), { align, gap });
      setAt((was) => (was && was.left === next.left && was.top === next.top && was.maxHeight === next.maxHeight ? was : next));
    };
    place();
    // a row more, a larger text: the menu is placed again
    const sizes = new ResizeObserver(place);
    sizes.observe(el);
    for (const part of el.children) sizes.observe(part);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      sizes.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, button, menu, align, gap]);
  return at ? { left: at.left, top: at.top, maxHeight: at.maxHeight, overflowY: "auto" } : { left: -9999, top: 0 }; // out of sight for the one draw in which it is measured, and not `hidden`: the keyboard goes into it at once
}

/**
 * Calls `moved` when `el` stands elsewhere though nothing of it changed its size: a word that came up in the bar pushed it aside. The browser watches
 * the frame `el` fills now; as soon as less of it is inside, it has moved, and the frame is taken again. Nothing runs while it stands still.
 */
function whenMoved(el: HTMLElement, moved: () => void): () => void {
  let watcher: IntersectionObserver | null = null;
  const watch = (threshold: number) => {
    watcher?.disconnect();
    const box = el.getBoundingClientRect();
    const frame = [box.top, window.innerWidth - box.right, window.innerHeight - box.bottom, box.left].map((side) => `${-Math.floor(side)}px`).join(" ");
    let first = true;
    watcher = new IntersectionObserver(
      (seen) => {
        const inside = seen[seen.length - 1]?.intersectionRatio ?? 0;
        const still = first && (inside === threshold || inside === 0);
        const next = first ? inside : 1;
        first = false;
        if (still) return;
        moved();
        watch(next);
      },
      { root: document, rootMargin: frame, threshold },
    );
    watcher.observe(el);
  };
  watch(1);
  return () => watcher?.disconnect();
}

/**
 * A menu that hangs in the box of its button (`position: absolute` under a button of the bar): it is moved sideways by what it lacks and made no taller
 * than what is left under its top. The move is `translate`, which the animation of its opening does not touch.
 */
export function useInsideWindow(open: boolean, menu: { readonly current: HTMLElement | null }): void {
  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    if (getComputedStyle(el).overflowY === "visible") el.style.overflowY = "auto";
    const place = () => {
      const box = el.offsetParent?.getBoundingClientRect();
      const left = (box?.left ?? 0) + (el.offsetParent?.clientLeft ?? 0) + el.offsetLeft;
      const top = (box?.top ?? 0) + (el.offsetParent?.clientTop ?? 0) + el.offsetTop;
      const by = Math.round(startInside(left, el.offsetWidth, window.innerWidth) - left);
      el.style.translate = by === 0 ? "" : `${by}px 0`;
      el.style.maxHeight = `${Math.max(120, Math.floor(window.innerHeight - MENU_EDGE - top))}px`;
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(el);
    const holder = el.offsetParent;
    if (holder) sizes.observe(holder);
    const still = holder instanceof HTMLElement ? whenMoved(holder, place) : null;
    window.addEventListener("resize", place);
    return () => {
      still?.();
      sizes.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, menu]);
}
