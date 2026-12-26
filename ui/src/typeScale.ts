// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The type scale as numbers, for the code that draws text itself. The DOM takes its sizes from classes (`text-caption` ... `text-hero`, tailwind.config.js) whose
// pixels are in src/index.css (--k-t-*, --k-fs-step); a canvas, an SVG label or an image drawn in code has no class, so the same numbers are said here once and
// tests/v123-type-roles.test.mjs holds the two equal. This is also the only module of src/ that may write a font size in pixels (the same test says so).

/** The roles, in pixels at the base of 12 (--k-fs-step 0px); every role moves with the step. */
export const TYPE_PX = { caption: 12, read: 12, value: 13, title: 14, heroSm: 16, hero: 20 } as const;
export type TypeRole = keyof typeof TYPE_PX;

/** The step of the page's base size now (0 = 12 px, 3 = 15 px): --k-fs-step on the root, as a number of pixels. */
export function typeStep(): number {
  if (typeof document === "undefined") return 0;
  const step = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--k-fs-step"));
  return Number.isFinite(step) ? step : 0;
}

/** The size of a role now, in pixels: what `text-<role>` is on the page (without a theme's --k-fs). */
export function typePx(role: TypeRole): number {
  return TYPE_PX[role] + typeStep();
}

/**
 * What the charts draw on their canvases and in their SVG labels: the price scale and the time axis, the legends, the tags of a line, the markouts of a fill.
 * They are laid out in the pixels of the canvas (the price gutter, the margins, the boxes of the labels are measured at these sizes), so they are fixed and do not follow the step: a chart reads at the density of a chart, whatever the base of the page's text is.
 */
export const CHART_PX = { label: 10, tag: 9, place: 8.5 } as const;

/** The family of the charts' canvases and SVG labels (the stack of `font-mono` without a theme's choice). */
export const CHART_FAMILY = 'Inter, "Segoe UI", system-ui, sans-serif';

/** A canvas font: `chartFont(CHART_PX.label)`. */
export function chartFont(px: number, family: string = CHART_FAMILY): string {
  return `${px}px ${family}`;
}
