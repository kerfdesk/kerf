// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A row of equal segments keeps every label whole, in any font.
//
// The ticket's capsules (order type, side, size mode) give each segment the same width, so a label has the room of one fifth of a 290 px form
// and nothing more. The desk names Inter and JetBrains Mono first; they are wider than the Segoe UI everything was first fitted to, and
// "Breakout" no longer fits its segment (56 px of text in 54). A theme may choose any other font. So the row measures itself: when a label is
// wider than its segment the text of the whole row steps down, 2 % at a time, until every label is whole, and a row that fits is not touched
// (the size in CSS stays the one it is). The widths do not change, so the segments stay equal.
//
// A row of segments of their own width (not equal ones) fits by the box that holds it instead: pass `host`, and the row steps down until the host does not
// scroll sideways (the X-Ray's filters, where a wrapping line cannot hold a group wider than itself).
//
// The step is the custom property `--seg-fit` on the row (a multiplier, 1 = as styled); index.css reads it for `.seg-fit .seg`.

import { useLayoutEffect, type RefObject } from "react";

/** The smallest the text of a row goes: past this a label is cut by its segment rather than made unreadable. */
export const SEG_FIT_MIN = 0.8;
/** One step of the shrinking. */
export const SEG_FIT_STEP = 0.02;

/** Whether a label of the row is wider than its segment. */
function cut(row: HTMLElement): boolean {
  for (const segment of Array.from(row.children) as HTMLElement[]) if (segment.scrollWidth > segment.clientWidth + 0.5) return true;
  return false;
}

/** Sets the row's text multiplier: the largest (down to `SEG_FIT_MIN`) at which no label is cut (or, with a `host`, the host does not scroll sideways). Returns it. */
export function fitSegments(row: HTMLElement, host?: HTMLElement): number {
  row.style.removeProperty("--seg-fit");
  // a row that is not on screen has no widths to measure
  if (row.clientWidth === 0) return 1;
  const tooWide = () => (host ? host.scrollWidth > host.clientWidth + 0.5 : cut(row));
  let scale = 1;
  while (scale > SEG_FIT_MIN && tooWide()) {
    scale = Math.round((scale - SEG_FIT_STEP) * 100) / 100;
    row.style.setProperty("--seg-fit", String(scale));
  }
  return scale;
}

/**
 * Keeps `ref`'s segments whole: before the paint that shows the row, when the row's width changes, when the words change (`key`) and when a font
 * finishes loading (the widths of the words change with it).
 */
export function useFitSegments(ref: RefObject<HTMLElement>, key: string, hostRef?: RefObject<HTMLElement>): void {
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    const host = hostRef?.current ?? undefined;
    const fit = () => void fitSegments(row, host);
    fit();
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    resized?.observe(host ?? row);
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", fit);
    // a theme that sets another font or size writes it on the page's root (src/theme/apply.ts): the words change width, the row does not
    const themed = typeof MutationObserver === "undefined" || typeof document === "undefined" ? null : new MutationObserver(fit);
    themed?.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => {
      resized?.disconnect();
      themed?.disconnect();
      fonts?.removeEventListener?.("loadingdone", fit);
    };
  }, [ref, hostRef, key]);
}
