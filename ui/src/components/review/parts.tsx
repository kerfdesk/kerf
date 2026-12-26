// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The shared pieces of the four REVIEW pages (Cost, Journal, Analytics, Replay Lab), on the owner's approved Night layouts
// (v130/design/review-*): the bar of the pages with a slot at its right for what acts on the page (the range, the file buttons), a
// segmented control, a card's head and the page's frame. Everything draws with kit.tsx and the `.bv-*` classes: no colour of its own.

import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import "../page/page.css";

/** The element at the right of the bar of pages: what a page puts there with `ReviewControls` is drawn in the bar, not in the page. */
const SlotContext = createContext<HTMLElement | null>(null);
export const ReviewSlot = SlotContext.Provider;

export function ReviewControls(props: { children: ReactNode }) {
  const slot = useContext(SlotContext);
  return slot ? createPortal(props.children, slot) : null;
}

/** One page of the mode: the panels on the canvas, 6 px around and between them, as wide as the window; it scrolls when they do not fit. */
export function ReviewFrame(props: {
  children: ReactNode;
  className?: string;
  data?: string;
}) {
  return (
    <div
      className="bv bv-scroll min-h-0 flex-1 overflow-auto"
      data-desk-page-body
    >
      <div
        className={cx("pg", props.className)}
        data-review-page={props.data ?? ""}
      >
        {props.children}
      </div>
    </div>
  );
}

/** A segmented control: one choice of a few, the chosen one lifted. */
export function Seg<T extends string>(props: {
  value: T;
  options: readonly { value: T; label: string; title?: string }[];
  onChange: (value: T) => void;
  label: string;
  data?: string;
  className?: string;
  /** the name of a data attribute each button carries with its value (`data-<item>="7d"`) */ item?: string;
}) {
  return (
    <span
      role="group"
      aria-label={props.label}
      className={cx(
        "seg-group shrink-0 grid-flow-col",
        props.className,
      )}
      data-review-seg={props.data ?? ""}
    >
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={props.value === option.value}
          title={option.title}
          data-seg-value={option.value}
          {...(props.item ? { [`data-${props.item}`]: option.value } : {})}
          className={cx("seg", props.value === option.value && "seg-on")}
          onClick={() => props.onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </span>
  );
}

/** A card's head: its name, what it counts in mono beside it, and what acts on it at the right. */
export function CardHead(props: {
  title: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="shrink-0 text-hero-sm font-semibold text-fg">
        {props.title}
      </h3>
      {props.sub && (
        <span className="mono min-w-0 text-read text-fg-faint">
          {props.sub}
        </span>
      )}
      {props.right && (
        <span className="ml-auto flex shrink-0 items-baseline gap-2">
          {props.right}
        </span>
      )}
    </div>
  );
}

/** The small caps over a block inside a card. */
export function Cap(props: { children: ReactNode; className?: string }) {
  return <div className={cx("bv-cap", props.className)}>{props.children}</div>;
}
