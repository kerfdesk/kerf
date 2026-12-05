// The top bar's way of fitting. Since v1.2.1 the bar is three islands (the mode, the connection with the account and the position, the emergency
// buttons with the tools) and what it used to squeeze is in the Desk Health popover, so at 1280 px it fits with room to spare and the
// six levels of squeezing it needed are gone. What is left is small:
//   level 0: everything in full;
//   level 1: the chips that stand in the bar use their short words (`fit-long-1` / `fit-short-1`);
//   level 2: the account's address and the wordmark give way (`fit-gone-2`);
//   then the chips that still do not fit leave the bar, the last (quietest) first: they stay in Desk Health, and the count on its button
//   still has them (`data-chips-hidden` on the bar says how many left).
// CANCEL ALL, FLATTEN ALL and the mode switch never have a step-back class: the rest of the bar gives way before them. The measuring is done
// before the browser paints, so no frame shows an overflowing bar. The choice of a level is plain code, tested on its own
// (tests/header-fit.test.mjs); the measuring needs a layout engine and is checked in a browser (tests/v121-header.test.mjs).

import { useLayoutEffect, type RefObject } from "react";

/** The most compact level: short words in the chips, the address and the wordmark gone. */
export const FIT_MAX = 2;

/** The first level in 0..max at which `fits` says yes; `max` when none does. */
export function pickLevel(fits: (level: number) => boolean, max = FIT_MAX): number {
  for (let level = 0; level < max; level += 1) if (fits(level)) return level;
  return max;
}

/** The classes of a level: `fit-1` .. `fit-N`, so a rule for a level also holds at the ones above it. */
export function levelClasses(level: number): string[] {
  return Array.from({ length: Math.max(0, Math.min(FIT_MAX, Math.floor(level))) }, (_, i) => `fit-${i + 1}`);
}

function setLevel(bar: HTMLElement, level: number) {
  for (let n = 1; n <= FIT_MAX; n += 1) bar.classList.toggle(`fit-${n}`, n <= level);
  bar.dataset.fit = String(level);
}

/**
 * Whether a text that is cut with an ellipsis is cut for want of room. One that has a `max-width` is cut on
 * purpose when it is as wide as that allows (the account's name): below it, room is what it lacks.
 */
export function cutForWantOfRoom(text: HTMLElement): boolean {
  if (text.scrollWidth <= text.clientWidth + 1) return false;
  const cap = parseFloat(getComputedStyle(text).maxWidth);
  return !(cap > 0 && text.clientWidth >= cap - 1);
}

/** The bar is too full: something reaches past its right edge, or a readout is cut by an ellipsis for want of room. */
export function overflows(bar: HTMLElement): boolean {
  if (bar.scrollWidth > bar.clientWidth + 0.5) return true;
  // flex items that do not fit run into the bar's own padding before they make it scroll: the last of them must end inside the content box
  const last = bar.lastElementChild;
  if (last && last.getBoundingClientRect().right > bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight) + 0.5) return true;
  for (const text of bar.querySelectorAll<HTMLElement>(".truncate, [data-fit-text]")) {
    // a menu or a dialog that drops out of the bar is no part of what the bar has room for
    if (text.offsetParent === null || text.closest("[data-overlay], [role=dialog]")) continue;
    if (cutForWantOfRoom(text)) return true;
  }
  return false;
}

/**
 * How wide `spacer` (a flexible gap of the bar) would be with the bar at its most compact level: the room something that is out of the
 * bar now (the weekend countdown) has to come back to. Measured at the most compact level and put back as it was (a class change is no
 * mutation the bar's observers see, and nothing is painted in between).
 */
export function spareAtMostCompact(bar: HTMLElement, spacer: Element): number {
  const was = Number(bar.dataset.fit) || 0;
  setLevel(bar, FIT_MAX);
  const spare = spacer.getBoundingClientRect().width;
  setLevel(bar, was);
  return spare;
}

/** The chips of the bar in the order they were drawn: the loudest first, so the last are the first to give way. */
function chipsOf(bar: HTMLElement): HTMLElement[] {
  return Array.from(bar.querySelectorAll<HTMLElement>("[data-chip]"));
}

/** Keeps the header at the first level at which it fits, as its width and what it holds change. */
export function useHeaderFit(bar: RefObject<HTMLElement>): void {
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    let measuring = false;
    const fit = () => {
      if (measuring) return;
      measuring = true;
      try {
        const chips = chipsOf(element);
        // every chip is asked again: one that left for want of room may have room now
        for (const chip of chips) chip.style.display = "";
        const level = pickLevel((n) => {
          setLevel(element, n);
          return !overflows(element);
        });
        setLevel(element, level);
        let hidden = 0;
        if (overflows(element)) {
          for (let i = chips.length - 1; i >= 0 && overflows(element); i -= 1) {
            if (chips[i].getBoundingClientRect().width === 0) continue;
            chips[i].style.display = "none";
            hidden += 1;
          }
        }
        if (hidden > 0) element.dataset.chipsHidden = String(hidden);
        else delete element.dataset.chipsHidden;
      } finally {
        measuring = false;
      }
    };
    fit();
    // the window's width and the words in the bar (a chip comes, a number gets longer) both change what fits
    const resized = new ResizeObserver(fit);
    resized.observe(element);
    const changed = new MutationObserver(fit);
    changed.observe(element, { childList: true, subtree: true, characterData: true });
    return () => {
      resized.disconnect();
      changed.disconnect();
    };
  }, [bar]);
}
