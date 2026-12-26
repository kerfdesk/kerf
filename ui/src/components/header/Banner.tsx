// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One visual language for everything that stands under the header (v1.2.1, DESIGN.md 5): a glyph, one sentence in sentence case and at most one
// button. Amber (`.banner-warn`) is a warning, the red one is danger or a lost link, the graphite one is a note that says how things are and is
// no problem (the window that holds the control, the PAPER strip). The frames are exported for the banners that lay their content out
// themselves (the residual position, the stuck exit).

import type { ReactNode } from "react";
import { cx } from "../../format";
import { EyeIcon, WarnIcon } from "./icons";

export type BannerTone = "warn" | "danger" | "note";

/** The frame of each tone. Danger is the red tint of the palette with level-1 text: the sentence is read, the glyph says what kind it is. */
export const BANNER_FRAME: Record<BannerTone, string> = {
  warn: "banner-warn",
  danger: "flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-ask/60 bg-ask/15 px-3 py-1 font-sans text-read font-medium text-fg",
  note: "flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 border-b border-line bg-bar px-3 py-1 font-sans text-read text-fg-dim",
};

/** The glyph's colour on each frame. */
export const BANNER_GLYPH: Record<BannerTone, string> = { warn: "text-amber", danger: "text-ask", note: "text-fg-dim" };

export function Banner(props: {
  tone: BannerTone;
  /** the glyph; a warning and a danger have one by default (the triangle), a note has the eye */
  icon?: ReactNode;
  children: ReactNode;
  /** at most one button */
  action?: ReactNode;
  role?: "alert" | "status";
  title?: string;
  className?: string;
  /** what the page's own selectors and the tests find it by */
  data?: Record<string, string | number | undefined>;
}) {
  const icon = props.icon ?? (props.tone === "note" ? <EyeIcon size={12} /> : <WarnIcon size={14} />);
  return (
    <div role={props.role} title={props.title} className={cx(BANNER_FRAME[props.tone], props.className)} {...props.data}>
      <span className={cx("inline-flex shrink-0 items-center", BANNER_GLYPH[props.tone])}>{icon}</span>
      <span className="min-w-0" data-banner-text>{props.children}</span>
      {props.action}
    </div>
  );
}
