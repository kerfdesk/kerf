// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The words a panel of TRADING has in its head (v1.3.1): a view, a timeframe, a layer, an action. No frame of their own: the one that is on has a
// ground, the others are words. One height and one look in the head of the chart, of the book and of the positions.

import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "../../format";

export const headButton = (on: boolean, className?: string): string =>
  cx(
    "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-1 whitespace-nowrap rounded-ctl px-2 text-read font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
    on ? "bg-seg-on text-fg-strong" : "text-fg-dim hover:bg-ink-700 hover:text-fg",
    className,
  );

export function HeadButton({ on, className, children, buttonRef, ...rest }: { on?: boolean; children: ReactNode; buttonRef?: Ref<HTMLButtonElement> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" ref={buttonRef} aria-pressed={on} className={headButton(on === true, className)} {...rest}>
      {children}
    </button>
  );
}

/**
 * A button of the head that does something (a menu, a layer, an action), unlike a view or a timeframe, which are tabs: a surface with a frame, so that it is
 * seen to be a button; `lit`: what it holds is on, and its frame is green.
 */
export const headTool = (pressed: boolean, lit: boolean, className?: string): string =>
  cx(
    "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-1 whitespace-nowrap rounded-ctl border px-1.5 text-read font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
    pressed ? "border-transparent bg-seg-on text-fg-strong" : lit ? "border-bid/70 bg-bid/[0.12] text-fg-strong hover:bg-bid/20" : "border-ink-600 bg-ctl text-fg hover:bg-ink-650",
    className,
  );

/** A switch of the head: on, its frame and its ground are green; off, a plain button. */
export function HeadTool({ on, className, children, ...rest }: { on: boolean; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-pressed={on} className={headTool(false, on, className)} {...rest}>
      {children}
    </button>
  );
}

/** A thin line between two groups of the head. */
export const HeadGap = (props: { className?: string }) => <span className={cx("mx-1 h-4 w-px shrink-0 bg-line", props.className)} aria-hidden="true" />;
