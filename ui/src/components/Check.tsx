// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one tick-box of the desk (v1.2.3): the box, its words and the whole row are one click target, 24 px high at the least (the small control of the scale,
// --ctl-h-sm: the least a click may land on, WCAG 2.2 target size). The browser's own checkbox stays inside it, so the keyboard, the state and the name a reader
// hears are the browser's, and the desk's one focus ring (src/index.css) is drawn on it. A test (tests/v123-no-raw-checkbox.test.mjs) fails on a raw
// `type="checkbox"` anywhere else, and tests/v123-control-scale.test.mjs measures the rows on the page.
//
// `size="row"` is the 20 px row of a named dense table (--ctl-h-row), for a tick-box that stands inside a table row and nowhere else.
// A switch (`role="switch"`, src/components/ui.tsx `Toggle`) is another control: it says "on" and "off" and acts at once; a tick-box is a choice that waits for a button.

import type { ReactNode } from "react";
import { cx } from "../format";

/** The colour of the tick: neutral for a choice, accent for the desk's own colour, warn for a risk the person takes on by ticking it. */
const TONE = { neutral: "accent-ink-300", accent: "accent-accent", warn: "accent-amber" } as const;

export interface CheckProps {
  checked: boolean;
  /** called with the new state when the box or its row is clicked, or Space is pressed on the box */
  onChange: (checked: boolean) => void;
  /** the words beside the box: they are part of the click target and the box's name */
  children?: ReactNode;
  /** the box's name, only where the words are not it (a row whose words hold a field of its own) */
  label?: string;
  /** `md`: 24 px (--ctl-h-sm), the default; `row`: 20 px (--ctl-h-row), inside a row of a dense table only */
  size?: "md" | "row";
  tone?: keyof typeof TONE;
  /** the words run to more than one line (a hint under them): the box stands level with the first line instead of in the middle */
  top?: boolean;
  disabled?: boolean;
  title?: string;
  /** layout of the row, as classes: its gap, its frame, its colour of text. Never a height or a vertical padding that would shrink the target */
  className?: string;
  /** classes of the words' box (a `truncate`, a flex of two spans) */
  textClass?: string;
  /** more data-* attributes of the box (the input), by the part after "data-": a `true` is a bare attribute */
  data?: Record<string, string | number | true>;
  /** more data-* attributes of the row (the label) */
  rowData?: Record<string, string | number | true>;
}

const attributes = (data?: Record<string, string | number | true>): Record<string, string> => Object.fromEntries(Object.entries(data ?? {}).map(([name, value]) => [`data-${name}`, value === true ? "" : String(value)]));

export function Check(props: CheckProps) {
  const { checked, onChange, children, label, size = "md", tone = "neutral", top = false, disabled = false, title, className, textClass, data, rowData } = props;
  return (
    <label className={cx("check", size === "row" && "check-row", top && "check-top", disabled && "check-off", className)} title={title} {...attributes(rowData)}>
      <input type="checkbox" className={cx("check-box", TONE[tone])} checked={checked} disabled={disabled} aria-label={label} onChange={(event) => onChange(event.target.checked)} {...attributes(data)} />
      <span className={cx("check-text", textClass)}>{children}</span>
    </label>
  );
}
