// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one-line note in the blank half of an order book or a DOM ladder whose market has no bids, no asks or no book at all. Without it the
// missing half is just empty and the spread reads "-": nothing says whether the page is waiting or the market has no one on that side.

import { bookGap } from "../book";
import { cx } from "../format";

/**
 * Laid over the half of its parent (a `relative` box) that has no levels: the upper half for no asks (and for no book at all), the lower half for no
 * bids. It takes no clicks. `height` is the blank half in px (the book card's rows). `inline`: a word in a line of its own instead (the DOM ladder's
 * rows carry a price in every row, even where no one quotes: nothing can be laid over them without running over a price).
 */
export function BookGapNote(props: { bids: number; asks: number; height?: number; inline?: boolean }) {
  const gap = bookGap(props.bids, props.asks);
  if (!gap) return null;
  if (props.inline) {
    return (
      <span data-book-note={gap.kind} role="status" className="shrink-0 whitespace-nowrap text-read font-medium text-amber">
        {gap.text}
      </span>
    );
  }
  return (
    <div
      data-book-note={gap.kind}
      role="status"
      className={cx("pointer-events-none absolute inset-x-0 z-10 flex items-center justify-center px-2 text-center text-read font-medium text-amber", gap.kind === "bids" ? "bottom-0" : "top-0", props.height === undefined && "h-1/2")}
      style={props.height === undefined ? undefined : { height: props.height }}
    >
      {gap.text}
    </div>
  );
}
