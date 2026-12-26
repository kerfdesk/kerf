// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The shared parts of the Night layout (owner 19.12), taken out of the Bots screen so every window is built of the same pieces: a section
// header, a metric tile, a card, a dense table, a status label and an empty state. They draw with the `.bv-*` classes of src/index.css, which
// take every colour from the theme's tokens (a change of theme repaints them); no part here has a colour of its own.
//
// Where they are used: Bots (the gateway tiles, the table, the card), Review, Automation, Setup, Desk Health, the Markets and X-Ray drawers,
// the dialogs; in Trading the header, the tabs and the bottom panel's tables only (the chart, the book, the DOM and the ticket keep their
// geometry).

import type { ReactNode } from "react";
import { cx } from "../format";

/** The ink of a figure or a label: the meaning of a colour, never the colour itself. */
export type Ink = "lime" | "sky" | "red" | "amber" | "dim" | "fg";

const INK: Record<Ink, string> = {
  lime: "bv-ink-lime",
  sky: "bv-ink-sky",
  red: "bv-ink-red",
  amber: "bv-ink-amber",
  dim: "bv-ink-dim",
  fg: "bv-ink-fg",
};

export const inkClass = (ink: Ink | undefined): string => (ink ? INK[ink] : "");

/** A section's header: its name in the small mono capitals, and what acts on the section on the right (a button, a switch, a count). */
export function SectionHeader(props: {
  children: ReactNode;
  right?: ReactNode;
  className?: string;
  data?: string;
}) {
  return (
    <div
      className={cx("flex min-w-0 items-center gap-3", props.className)}
      data-kit-section={props.data ?? ""}
    >
      <h3 className="bv-cap min-w-0 truncate font-normal">{props.children}</h3>
      {props.right && (
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {props.right}
        </span>
      )}
    </div>
  );
}

/**
 * A metric tile: a label, the figure, a bar under it (0 to 1, optional) and a note. The figure and the bar carry the ink of their meaning.
 * The label and the note are cut with a tooltip when the tile is narrow.
 */
export function MetricTile(props: {
  label: string;
  value: ReactNode;
  note?: string;
  ink?: Ink;
  bar?: number;
  title?: string;
  data?: string;
  className?: string;
}) {
  const text = typeof props.value === "string" ? props.value : undefined;
  return (
    <div
      className={cx("bv-tile", props.className)}
      data-kit-tile={props.data ?? ""}
      title={props.title}
    >
      <div className="bv-label truncate" title={props.label}>
        {props.label}
      </div>
      <div
        className={cx(
          "mono mt-1.5 truncate text-hero font-semibold",
          inkClass(props.ink),
        )}
        title={text}
      >
        {props.value}
      </div>
      {props.bar !== undefined && (
        <div className="mt-2 h-[3px] overflow-hidden rounded-[3px] bg-ink-750">
          <div
            className={cx(
              "h-[3px]",
              props.ink ? `bv-bg-${props.ink}` : "bv-bg-fg",
            )}
            style={{
              width: `${Math.round(Math.max(0, Math.min(1, props.bar)) * 100)}%`,
            }}
          />
        </div>
      )}
      {props.note && (
        <div
          className="mono mt-1.5 whitespace-pre-line text-read leading-snug text-fg-faint [overflow-wrap:anywhere]"
          title={props.note}
        >
          {props.note}
        </div>
      )}
    </div>
  );
}

/** A card: the panel surface with its border. `selected` is the card of the row chosen in a table (the lime edge and glow of the Bots card). */
export function Card(props: {
  children: ReactNode;
  title?: ReactNode;
  right?: ReactNode;
  selected?: boolean;
  className?: string;
  data?: string;
  as?: "section" | "aside" | "div";
}) {
  const Tag = props.as ?? "section";
  return (
    <Tag
      className={cx(
        props.selected
          ? "bv-card"
          : "bv-panel flex flex-col gap-3 px-[18px] py-4",
        props.className,
      )}
      data-kit-card={props.data ?? ""}
    >
      {(props.title || props.right) && (
        <SectionHeader right={props.right}>{props.title}</SectionHeader>
      )}
      {props.children}
    </Tag>
  );
}

/** One column of a dense table: its head, and whether it reads left (words) or right (figures, the default). */
export interface Column<Row> {
  key: string;
  head: string;
  left?: boolean;
  cell: (row: Row) => ReactNode;
  title?: (row: Row) => string | undefined;
}

/** The dense table of the layout: mono figures, small capital heads, a row that may be chosen. */
export function DataTable<Row>(props: {
  rows: readonly Row[];
  columns: readonly Column<Row>[];
  rowKey: (row: Row) => string;
  selected?: string | null;
  onSelect?: (row: Row) => void;
  empty?: ReactNode;
  label: string;
  minWidth?: number;
  data?: string;
}) {
  if (props.rows.length === 0 && props.empty) return <>{props.empty}</>;
  return (
    <div
      className="bv-scroll min-w-0 overflow-x-auto"
      data-kit-table={props.data ?? ""}
    >
      <table
        className="bv-table"
        aria-label={props.label}
        style={props.minWidth ? { minWidth: props.minWidth } : { minWidth: 0 }}
      >
        <thead>
          <tr>
            {props.columns.map((c) => (
              <th key={c.key} className={cx(c.left && "l")} scope="col">
                {c.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => {
            const key = props.rowKey(row);
            return (
              <tr
                key={key}
                className={cx(props.onSelect && "bv-row")}
                aria-selected={
                  props.onSelect ? props.selected === key : undefined
                }
                onClick={
                  props.onSelect ? () => props.onSelect!(row) : undefined
                }
              >
                {props.columns.map((c) => (
                  <td
                    key={c.key}
                    className={cx(c.left && "l")}
                    title={c.title?.(row)}
                  >
                    {c.cell(row)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The tone of a status label: the world of a bot or a desk, or how a thing stands. */
export type Tone =
  "live" | "paper" | "replay" | "ok" | "warn" | "bad" | "quiet";

const TONE: Record<Tone, string> = {
  live: "bv-world-live",
  paper: "bv-world-paper",
  replay: "bv-world-replay",
  ok: "bv-ink-lime",
  warn: "bv-ink-amber",
  bad: "bv-ink-red",
  quiet: "bv-ink-dim",
};

/** A status label: a short word in capitals in a thin frame of its own colour (LIVE, PAPER, ARMED, ON EXCHANGE, STALE). A warning carries a sign as well as its colour. */
export function StatusLabel(props: {
  tone: Tone;
  children: ReactNode;
  title?: string;
  data?: string;
}) {
  const sign = props.tone === "warn" ? "! " : props.tone === "bad" ? "✕ " : "";
  return (
    <span
      className={cx(
        "bv-world mono inline-flex items-center whitespace-nowrap",
        TONE[props.tone],
      )}
      title={props.title}
      data-kit-status={props.data ?? props.tone}
    >
      {sign}
      {props.children}
    </span>
  );
}

/** An empty state: what is not here in one line, why or what it would show, and the one next thing to do. */
export function EmptyState(props: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  data?: string;
}) {
  return (
    <div
      className="flex flex-col items-start gap-2 px-1 py-6"
      data-kit-empty={props.data ?? ""}
    >
      <div className="text-title font-semibold text-fg">{props.title}</div>
      {props.children && (
        <div className="max-w-[560px] whitespace-normal text-value text-fg-faint">
          {props.children}
        </div>
      )}
      {props.action && (
        <div className="mt-1 flex flex-wrap gap-2">{props.action}</div>
      )}
    </div>
  );
}
