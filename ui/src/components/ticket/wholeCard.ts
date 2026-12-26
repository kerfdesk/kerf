// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The position card of the ticket is shown whole or not at all (L-17). It stands under the working and finished tasks, in the room the
// form and the Account lines leave: on a 900 px window that room is one card high, and with a line of finished tasks above it the card's
// second line ("no stop") was cut in half by the Account line, with nothing to say that the box scrolls. The position is in Positions
// all the same; half a card says nothing a person can trust.
//
// The rule, by measurement and for any window and text size: the card is drawn when everything above it and the card itself fit in the box
// as it stands unscrolled. A card taller than the box may ever ask for (a market with a long list of resting orders) is a list: it is
// drawn and the box scrolls, as before. The tasks take their room from the form; the card takes only what the form leaves.

import { useLayoutEffect, useState, type RefObject } from "react";

/** The card among the children of the box. */
export const WHOLE_CARD = ":scope > [data-market-card]";

/** The gap the box keeps between its children (`space-y-2`), for a card that is not drawn and so has no margin to read. */
const GAP_PX = 8;

/** The box keeps up to this much for what works on the ticket. */
const BOX_LEAST_PX = 72;

/** The air of the region above and under the box. */
const REGION_AIR_PX = 6;

/**
 * Whether the card fits: `above` is where the last thing drawn above it ends (0: nothing is), `card` its height, `room` the height of the
 * box. Half a pixel of slack: heights are fractions at a zoom that is not 100 %.
 */
export function wholeCardFits(above: number, card: number, room: number, gap = GAP_PX): boolean {
  if (card <= 0 || room <= 0) return true;
  // the box is as low as what it shows, so a list is told by the most the box may ask for: a card of 58 px in a box of 55 was taken for a list and drawn cut
  if (card > Math.max(room, BOX_LEAST_PX) + 0.5) return true;
  return (above > 0 ? above + gap : 0) + card <= room + 0.5;
}

/**
 * The least height of the box: what it has to show, up to `BOX_LEAST_PX`. A line of finished tasks is 30 px high, and the box kept 72 under a form whose last
 * row (Passive / Normal / Urgent) was cut for them at 1280x720.
 */
export function boxLeast(above: number, card: number, gap = GAP_PX): number {
  const whole = wholeCardFits(above, card, BOX_LEAST_PX, gap) && card > 0 ? (above > 0 ? above + gap : 0) + card : above;
  return Math.min(BOX_LEAST_PX, Math.ceil(whole));
}

/**
 * The least height of the region around the box, which it takes from the form: the tasks, up to `BOX_LEAST_PX`, and nothing for the card. A position with no
 * task held 84 px, and at 1280x720 the row of Passive / Normal / Urgent was out of the form for as long as the position was open.
 */
export function regionLeast(above: number): number {
  return above > 0 ? Math.min(BOX_LEAST_PX, Math.ceil(above)) + REGION_AIR_PX : 0;
}

/**
 * Says whether the card of `box` (its child `[data-market-card]`) is to be drawn; the card takes the answer as its `hidden`. Measured after
 * every commit and whenever the box or one of its children changes its size; a card that is not drawn is measured by the height it had.
 */
export function useWholeCard(box: RefObject<HTMLElement | null>): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = 0;
    const measure = () => {
      const card = el.querySelector<HTMLElement>(WHOLE_CARD);
      if (card && !card.hidden) height = card.getBoundingClientRect().height;
      const top = el.getBoundingClientRect().top - el.scrollTop;
      let above = 0;
      for (const child of Array.from(el.children)) {
        if (child === card) continue;
        const rect = child.getBoundingClientRect();
        if (rect.height > 0) above = Math.max(above, rect.bottom - top);
      }
      const least = `${boxLeast(above, card ? height : 0)}px`;
      if (el.style.minHeight !== least) el.style.minHeight = least;
      const region = el.parentElement;
      let room = el.clientHeight;
      if (region) {
        const keep = `${regionLeast(above)}px`;
        if (region.style.minHeight !== keep) region.style.minHeight = keep;
        // the region scrolls for the account's lines: what of the box is seen ends where the region does
        room = Math.min(room, region.getBoundingClientRect().bottom - el.getBoundingClientRect().top - region.scrollTop);
      }
      setFits(!card || wholeCardFits(above, height, room));
    };
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(el);
      if (el.parentElement) sizes.observe(el.parentElement);
      for (const child of Array.from(el.children)) sizes.observe(child);
      measure();
    };
    // a task that comes or goes, the card that appears with the first fill
    const children = new MutationObserver(watch);
    children.observe(el, { childList: true });
    watch();
    return () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, [box]);
  return fits;
}
