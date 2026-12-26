// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The controls of one position's row in the Positions tab (v1.2.3). The row used to carry 25 buttons, all 16 px high, in five lines. It now carries the
// actions a trader reaches for, each 24 px high, and one "More" popover for the rest; the close of the position (100 %) is always on the row, never in
// the popover. Where each of the old row's actions went is in the CHANGELOG and in docs/ (the positions table).
//
// Two layouts were drawn and measured before this one was chosen (the one-line row against a two-line row with the shares as one group): the one-line row
// has fewer buttons and, where the table fits, little more than half the height of the other.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../format";
import type { Position } from "../types";
import { useOpenFocus } from "./popFocus";
import { ChaseExitButton, ChaseFallback, KeepStopToggle, QuickWaySwitch, ReverseCell, ReverseStatus, ShareButton, useCloseControls, type CloseControls } from "./PositionActions";

/** The stop's controls, built by the table (they know the stop and the protector of the row); the bar places them. */
export interface BarStops {
  moveSl: ReactNode;
  be: ReactNode;
  protect: ReactNode;
}

/** The settings a click on leaves the popover open: the +IOC switch and its field, Keep stop, the way of the chart's quick closes. */
const STAYS = "[data-chase-fallback], [data-quick-way], [role='switch'], input";

const DOTS = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <circle cx="3" cy="8" r="1.6" />
    <circle cx="8" cy="8" r="1.6" />
    <circle cx="13" cy="8" r="1.6" />
  </svg>
);

/** One line of the popover: its caption and the controls it holds. */
function Section(props: { name: string; title: string; children: ReactNode }) {
  return (
    <div className="grid gap-1" data-more-section={props.name}>
      <div className="label">{props.title}</div>
      <div className="flex flex-wrap items-center gap-1">{props.children}</div>
    </div>
  );
}

/** What the popover holds: the actions the bar does not show. */
function MoreContent(props: {
  controls: CloseControls;
  position: Position;
  /** the Night row carries Close, the stop and Protect alone: the 50% close and Breakeven are in here */ lean?: ReactNode;
}) {
  const { controls: c } = props;
  return (
    <div className="grid gap-2.5">
      <Section name="shares" title="Close a share at market">
        <ShareButton controls={c} fraction={0.25} />
        {props.lean !== undefined && (
          <ShareButton controls={c} fraction={0.5} />
        )}
        <ShareButton controls={c} fraction={0.75} />
      </Section>
      {props.lean !== undefined && (
        <Section name="breakeven" title="Move the stop to breakeven">
          {props.lean}
        </Section>
      )}
      <Section name="exit" title="Close without crossing the spread">
        <ChaseExitButton controls={c} />
        <ChaseFallback controls={c} />
        {!c.working && c.chaseReason && (
          <span data-chase-reason className="w-full whitespace-normal text-read leading-tight text-amber">
            {c.fallback ? "Chase + IOC" : "Chase Exit"} is off: {c.chaseReason}
          </span>
        )}
      </Section>
      <Section name="turn" title="Turn the position">
        <ReverseCell position={props.position} />
        <KeepStopToggle />
      </Section>
      <Section name="quick" title="Chart's 25% / 50% buttons">
        <QuickWaySwitch />
      </Section>
    </div>
  );
}

/**
 * The "More" button of a row and its popover. The popover is fixed to the window (the table's scroll box would clip it), opens below the button or,
 * where there is no room, above it, takes the keyboard when it opens and gives it back to the button when it closes (src/components/popFocus.ts). A click on
 * an action closes it (the action's own confirmation then belongs to the row, not to the popover); the settings in it (+IOC, Keep stop, the way of the quick
 * closes) leave it open.
 */
function MoreMenu(props: {
  controls: CloseControls;
  position: Position;
  /** the Night row: the breakeven button, which the popover holds beside the 50% close */ lean?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const id = useId();
  useOpenFocus(open, popover, button);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!popover.current?.contains(target) && !button.current?.contains(target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    // a scroll of the table (not of the popover itself) leaves the button behind it
    const scrolled = (event: Event) => {
      if (!popover.current?.contains(event.target as Node)) close();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) {
      setAt(null);
      return;
    }
    const pop = popover.current;
    if (!pop) return;
    const place = () => {
      const box = button.current?.getBoundingClientRect();
      if (!box) return;
      const width = pop.offsetWidth;
      const height = pop.offsetHeight;
      const left = Math.max(6, Math.min(window.innerWidth - width - 6, box.right - width));
      const below = box.bottom + 4;
      const top = below + height <= window.innerHeight - 6 ? below : Math.max(6, box.top - 4 - height);
      setAt((before) => (before && before.left === left && before.top === top ? before : { left, top }));
    };
    place();
    // +IOC adds a field and a reason adds a line: the popover is placed again
    const sizes = new ResizeObserver(place);
    sizes.observe(pop);
    return () => sizes.disconnect();
  }, [open]);
  const name = props.controls.name;
  return (
    <>
      <button
        ref={button}
        type="button"
        data-more={props.controls.coin}
        data-act="more"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`More actions for ${name}`}
        title={`More for ${name}: the 25% and 75% closes, Chase Exit and its +IOC fallback, Reverse`}
        className={cx("btn btn-sm px-2 text-read", open && "btn-strong")}
        onClick={() => setOpen(!open)}
      >
        {DOTS}
      </button>
      {/* over the whole desk and not inside its panel: the divider between two panels lies over what a panel draws, and it took the press of a button under it */}
      {open && createPortal(
        <div
          ref={popover}
          id={id}
          data-overlay
          data-more-menu={props.controls.coin}
          role="group"
          aria-label={`More actions for ${name}`}
          data-pos-controls
          className="pop-in fixed z-50 w-[272px] whitespace-normal text-read rounded-card border border-line-strong bg-elevated p-3 text-left font-sans shadow-[0_16px_40px_rgba(var(--k-shadow),0.6)]"
          style={at ?? { left: 0, top: 0, visibility: "hidden" }}
          onClick={(event) => {
            const target = (event.target as HTMLElement).closest("button");
            if (!target || target.matches(STAYS) || target.disabled) return;
            // the action has been sent or has asked: the keyboard goes back to the row, where its confirmation will find it
            setOpen(false);
            button.current?.focus({ preventScroll: true });
          }}
        >
          <MoreContent
            controls={props.controls}
            position={props.position}
            lean={props.lean}
          />
        </div>,
        document.body,
      )}
    </>
  );
}

/**
 * The bar of a position's row: Close (100 %), 50 %, Move SL, BE, Protect and More. A Chase Exit that works and a reverse that is under way are said on the bar
 * itself, with the button that cancels the chase: a passive close is never out of sight. The row owns the confirmation of a close (`controls.dialog`): it stays
 * when the popover closes.
 */
export function PositionBar(props: {
  position: Position;
  stops: BarStops;
  /** one line whatever the room (the table's column of actions: a table that has not the room becomes cards) */ nowrap?: boolean;
  /** the Night row: Close, the stop, Protect and More; the 50% close and Breakeven are in More */ lean?: boolean;
}) {
  const c = useCloseControls(props.position);
  return (
    <div className={cx("flex items-center gap-1", props.nowrap ? "w-max flex-nowrap" : "flex-wrap")} data-pos-controls data-pos-bar data-close-cell={c.coin}>
      <span className="inline-flex items-center gap-1" data-close-shares={c.coin}>
        <ShareButton controls={c} fraction={1} label="Close" className={props.lean ? "!border-transparent !text-fg" : undefined} />
        {!props.lean && <ShareButton controls={c} fraction={0.5} />}
      </span>
      {props.stops.moveSl}
      {!props.lean && props.stops.be}
      {props.stops.protect}
      {c.working && <ChaseExitButton controls={c} short />}
      <ReverseStatus coin={c.coin} />
      <MoreMenu
        controls={c}
        position={props.position}
        lean={props.lean ? props.stops.be : undefined}
      />
      {c.dialog}
    </div>
  );
}
