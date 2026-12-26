// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A strip of tabs that tightens itself, in any font, before it scrolls or drops a tab.
//
// The tab strips of the desk (the four main tabs, the bottom panel's tabs) were fitted to the widths of Segoe UI. Inter, which the desk names first, is
// wider, and a theme may choose a wider font still: the same words no longer fit, the strip scrolls sideways or a tab falls into a menu. A fixed
// width of window cannot say that (the same window holds the words of one font and not of another), so the strip measures itself: when its content is
// wider than its box it takes the next level of `data-tight` ("1", then "2", then "3": index.css says what each level takes, a little padding and a little
// letter spacing) until the content fits. A strip that fits is left as it is (no attribute), so with the fonts it was fitted to nothing changes.

import { useLayoutEffect, type RefObject } from "react";

/** The tightest level. */
export const TIGHT_MAX = 3;

/** Whether the strip's content is wider than its box. */
function cut(strip: HTMLElement): boolean {
  return strip.scrollWidth > strip.clientWidth + 0.5;
}

/** Puts the strip at the loosest level at which it is not cut (0 = no attribute); the tightest when none is enough. Returns the level. */
export function tightenStrip(strip: HTMLElement): number {
  strip.removeAttribute("data-tight");
  if (strip.clientWidth === 0) return 0;
  let level = 0;
  while (level < TIGHT_MAX && cut(strip)) {
    level += 1;
    strip.dataset.tight = String(level);
  }
  return level;
}

/**
 * Keeps `ref`'s strip from scrolling sideways: measured before the paint, again when the strip or one of its tabs changes size (a count that
 * grows, a window that is dragged) and when a font finishes loading.
 */
export function useTightStrip(ref: RefObject<HTMLElement>): void {
  useLayoutEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const fit = () => void tightenStrip(strip);
    fit();
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    resized?.observe(strip);
    for (const tab of Array.from(strip.children)) resized?.observe(tab);
    // a tab that comes (Labs turned on) or goes is a change of the content too
    const changed = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      fit();
      resized?.disconnect();
      resized?.observe(strip);
      for (const tab of Array.from(strip.children)) resized?.observe(tab);
    });
    changed?.observe(strip, { childList: true });
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", fit);
    // a theme that sets another font or size writes it on the page's root (src/theme/apply.ts): the words change width, the strip does not
    const themed = typeof MutationObserver === "undefined" || typeof document === "undefined" ? null : new MutationObserver(fit);
    themed?.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => {
      resized?.disconnect();
      changed?.disconnect();
      themed?.disconnect();
      fonts?.removeEventListener?.("loadingdone", fit);
    };
  }, [ref]);
}
