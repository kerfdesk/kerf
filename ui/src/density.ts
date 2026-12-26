// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's density: Comfortable (today's) or Compact. It is a `data-density` attribute on <html>; src/index.css turns it into
// the CSS variables that size the rows of the tables, the tape and the DOM ladder and the padding of the panel headers. What
// the page's own arithmetic needs of a row (how many fit, which one is under the pointer) is the same numbers here, and the
// test of this module reads index.css to see that the two agree. The choice is kept in the settings section `density` with its
// version, and applied to every window of the desk. No React component in here.

import { useSyncExternalStore } from "react";
import { prefsStore, type Section } from "./prefsStore.ts";

export type Density = "comfortable" | "compact" | "large";
export const DENSITIES: readonly Density[] = ["comfortable", "compact", "large"];
export const DENSITY_SECTION = "density";

/** The height of a row of the DOM ladder and of the tape, per density, in CSS px: the values of `--row-ladder` and `--row-tape` in index.css. */
export const ROW_PX: Record<Density, { ladder: number; tape: number }> = {
  comfortable: { ladder: 19, tape: 16 },
  compact: { ladder: 15, tape: 13 },
  large: { ladder: 23, tape: 19 },
};

/**
 * The height of a control, per density, in CSS px: the values of `--ctl-h`, `--ctl-h-sm` and `--ctl-h-row` in index.css (the control scale: `.btn`, `.field`, `.seg-group`, a Select and their
 * `-sm` and `-row` sizes). The small and the row control do not move with the density: below 24 px nothing is a click target. Nothing in the page's arithmetic needs them today; a
 * test (tests/v123-control-classes.test.mjs) holds them equal to the stylesheet so a figure that is ever drawn from them cannot drift.
 */
export const CONTROL_PX: Record<Density, { normal: number; small: number; row: number }> = {
  comfortable: { normal: 28, small: 24, row: 20 },
  compact: { normal: 26, small: 24, row: 20 },
  large: { normal: 32, small: 26, row: 22 },
};

export const isDensity = (value: unknown): value is Density => DENSITIES.includes(value as Density);

/** The section as it was saved, read leniently: a version this page does not know, or a value it cannot use, is Comfortable. */
export function parseDensity(section: unknown): Density {
  if (typeof section !== "object" || section === null || (section as Section).v !== 1) return "comfortable";
  const value = (section as Section).density;
  return isDensity(value) ? value : "comfortable";
}

export function currentDensity(): Density {
  return parseDensity(prefsStore.get(DENSITY_SECTION));
}

/** Keeps the choice (and every open window applies it). */
export function saveDensity(density: Density): void {
  prefsStore.save(DENSITY_SECTION, { v: 1, density });
}

export function useDensity(): Density {
  return useSyncExternalStore(prefsStore.subscribe, currentDensity);
}

export const ladderRowPx = (): number => ROW_PX[currentDensity()].ladder;
export const tapeRowPx = (): number => ROW_PX[currentDensity()].tape;

/** Sets the attribute on the root element. */
export function applyDensity(density: Density, root: Pick<HTMLElement, "setAttribute"> | null = typeof document === "undefined" ? null : document.documentElement): void {
  root?.setAttribute("data-density", density);
}

let started = false;

/** Applies the saved density now and whenever the settings change; once, from the page's first module that needs it. */
export function startDensity(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  applyDensity(currentDensity());
  prefsStore.subscribe(() => applyDensity(currentDensity()));
}
