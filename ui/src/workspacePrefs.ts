// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Two choices of the Workspace block of Setup, kept like the density (src/density.ts) in the settings file and applied to every window:
// the text size (the size of a value, 12 to 15 px: --k-fs-step on <html>, which src/index.css adds to every role of the type scale but the
// caption) and Reduce motion (`data-reduce-motion="on"` on <html>, apart from the theme's `data-motion`: nothing flows and nothing pulses). Reduce motion starts as the system
// says (prefers-reduced-motion) until the person switches it. No React component in here.

import { useSyncExternalStore } from "react";
import { prefsStore, type Section } from "./prefsStore.ts";

export const TEXT_SIZES = [12, 13, 14, 15] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const TEXT_SECTION = "text_size";
export const MOTION_SECTION = "motion";

/** The saved size, read leniently: anything else is 12 (the desk's own). */
export function parseTextSize(section: unknown): TextSize {
  const size = typeof section === "object" && section !== null && (section as Section).v === 1 ? (section as Section).size : null;
  return (TEXT_SIZES as readonly unknown[]).includes(size) ? (size as TextSize) : 12;
}

/** The step the type scale is moved by: 12 px is the desk's own size, so 0 px. */
export const stepOf = (size: TextSize): string => `${size - 12}px`;

export const currentTextSize = (): TextSize => parseTextSize(prefsStore.get(TEXT_SECTION));
export const saveTextSize = (size: TextSize): void => {
  prefsStore.save(TEXT_SECTION, { v: 1, size });
};
export const useTextSize = (): TextSize => useSyncExternalStore(prefsStore.subscribe, currentTextSize);

const systemReduces = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether motion is reduced: the person's switch, or the system's setting while the switch was never touched. */
export function parseMotion(section: unknown, system: boolean): boolean {
  if (typeof section === "object" && section !== null && (section as Section).v === 1 && typeof (section as Section).reduce === "boolean")
    return (section as Section).reduce as boolean;
  return system;
}

export const currentReduceMotion = (): boolean => parseMotion(prefsStore.get(MOTION_SECTION), systemReduces());
export const saveReduceMotion = (reduce: boolean): void => {
  prefsStore.save(MOTION_SECTION, { v: 1, reduce });
};
export const useReduceMotion = (): boolean => useSyncExternalStore(prefsStore.subscribe, currentReduceMotion);

let started = false;

/** Applies both now and whenever the settings change; once, from the page's first module that needs them. */
export function startWorkspacePrefs(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  const apply = () => {
    const root = document.documentElement;
    const size = currentTextSize();
    if (size === 12) root.style.removeProperty("--k-fs-step");
    else root.style.setProperty("--k-fs-step", stepOf(size));
    // text 14 and up: the one-line summaries that end in an ellipsis at the base size wrap instead (the Smart Maker's CHASING line, the
    // ticket's READY line), so nothing of them is cut (owner 21.12)
    if (size >= 14) root.setAttribute("data-text-wrap", "on");
    else root.removeAttribute("data-text-wrap");
    if (currentReduceMotion()) root.setAttribute("data-reduce-motion", "on");
    else root.removeAttribute("data-reduce-motion");
  };
  apply();
  prefsStore.subscribe(apply);
}
