// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket's own controls. A capsule is ONE segmented control of equal segments (the order type, the side, the way the size is given):
// the columns are equal whatever the words in them, so no segment is wider than its neighbour and none changes width when the choice
// does. The side wears the solid colour of the side; every other capsule marks its choice with the accent. The Advanced execution row is
// the one fold of the form: one line, with what is set in it.

import { Fragment, useRef, useState, type ReactNode } from "react";
import { useDesk } from "../../deskShell";
import { cx } from "../../format";
import { useFitSegments } from "../../fitSegments";

export interface CapsuleOption<T> {
  value: T;
  /** what the segment shows (it may be a short form) */
  label: ReactNode;
  /** the whole name, for a screen reader (the segment shows a shorter one) */
  name?: string;
  title?: string;
  /** off but in place: the capsule never changes width */
  disabled?: boolean;
  /** the colour of a side of the market when the segment is the choice */
  side?: "buy" | "sell";
}

/** One capsule of equal segments. `extra` puts its own data attributes on the group. */
export function Capsule<T extends string | number>(props: {
  value: T;
  options: CapsuleOption<T>[];
  onChange: (value: T) => void;
  /** names the group for a screen reader */
  label: string;
  /** the choice wears the accent (the order type and the size mode) */
  accent?: boolean;
  className?: string;
  extra?: Record<string, string | undefined>;
}) {
  // a label that is wider than its segment (a wide font, a theme's font) steps the whole row's text down until it is whole
  const row = useRef<HTMLDivElement>(null);
  useFitSegments(row, props.options.map((option) => option.name ?? String(option.value)).join("|"));
  return (
    <div ref={row} className={cx("seg-group seg-even seg-fit w-full gap-0", props.className)} role="group" aria-label={props.label} {...props.extra}>
      {props.options.map((option) => {
        const on = option.value === props.value;
        return (
          <button
            key={String(option.value)}
            type="button"
            title={option.title}
            aria-label={option.name}
            aria-pressed={on}
            aria-disabled={option.disabled || undefined}
            onClick={() => !option.disabled && props.onChange(option.value)}
            className={cx(
              "seg min-w-0 overflow-hidden px-0 text-center tracking-[0.01em]",
              on && !option.side && (props.accent ? "seg-on seg-accent" : "seg-on"),
              on && option.side === "buy" && "border-buy bg-buy text-buy-ink hover:text-buy-ink",
              on && option.side === "sell" && "border-sell bg-sell text-sell-ink hover:text-sell-ink",
              option.disabled && "cursor-not-allowed opacity-40 hover:text-fg-dim",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** BUY / LONG | SELL / SHORT: one capsule, the chosen side in its own solid colour. */
export function SideSwitch(props: { isBuy: boolean; onChange: (isBuy: boolean) => void; buy?: { label: string; title?: string }; sell?: { label: string; title?: string }; label?: string }) {
  const buy = props.buy ?? { label: "Buy / Long" };
  const sell = props.sell ?? { label: "Sell / Short" };
  return (
    <Capsule
      value={props.isBuy ? "buy" : "sell"}
      onChange={(value) => props.onChange(value === "buy")}
      label={props.label ?? "Side"}
      extra={{ "data-ticket-side": "" }}
      options={[
        { value: "buy", label: buy.label, name: buy.label, title: buy.title, side: "buy" },
        { value: "sell", label: sell.label, name: sell.label, title: sell.title, side: "sell" },
      ]}
    />
  );
}

const OPEN_PREFIX = "kerf.open.";

/**
 * "Advanced execution": ONE row, folded by default, that says in a line what is set inside it. The open state is remembered in this browser
 * (best effort: the storage may be unavailable).
 */
export function AdvancedRow(props: { id: string; title?: string; summary: ReactNode; children: ReactNode }) {
  const key = `${OPEN_PREFIX}${props.id}`;
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(key, next ? "1" : "0");
    } catch {
      // the fold still works for this page
    }
  };
  const title = props.title ?? "Advanced execution";
  // what is pressed is seen: on the new desk the row itself is a button with its surface, and what it opens stands under it
  const lean = useDesk().shell === "modes";
  return (
    <div className={lean ? undefined : "rounded-ctl border border-line bg-ink-900/70"} data-advanced={open ? "open" : "folded"}>
      <button type="button" onClick={toggle} className={cx("target-md flex w-full items-center gap-2 rounded-ctl px-2 py-1 text-left", lean ? "border border-ink-600 bg-ctl hover:bg-ink-650" : "hover:bg-ink-800")} aria-expanded={open} title={`${open ? "Fold" : "Unfold"}: ${title}`}>
        <span className={cx("inline-block w-2 shrink-0 text-read text-fg-dim transition-transform", open && "rotate-90")}>▸</span>
        <span className="label shrink-0 whitespace-nowrap text-fg">{title}</span>
        {/* the line of what is set wraps onto a second line when the column is narrow: every value in it is read, none is cut by an ellipsis,
            and a line breaks only between its parts ("Anti-Snipe off" stays whole) */}
        {!open && (
          <span className="num min-w-0 flex-1 break-words text-right text-read text-fg-faint" data-advanced-summary>
            {typeof props.summary === "string"
              ? props.summary.split(" · ").map((part, i) => (
                  <Fragment key={i}>
                    {i > 0 && " · "}
                    <span className="whitespace-nowrap">{part}</span>
                  </Fragment>
                ))
              : props.summary}
          </span>
        )}
      </button>
      {open && <div className={lean ? "space-y-2 pt-2" : "space-y-2 border-t border-line p-2"}>{props.children}</div>}
    </div>
  );
}
