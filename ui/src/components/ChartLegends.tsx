// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The legends of a candle chart as one row of chips over its bottom left corner: a chip for each order
// flow layer that is on (absorption, the open interest profile, the Whale VWAP) and one "i" chip for the
// notes. The words of a legend and the notes are in a box that opens above the row while the pointer is on
// a chip or the chip has the keyboard focus, and stays open after a click (the next click, Esc or another
// chip closes it). Closed, the words are still in the page for a screen reader and for the tests that read
// them; only the row is on the candles. What the row says and which note is a warning: src/chartLegends.ts.

import { useEffect, useState, type KeyboardEvent } from "react";
import { legendTitle, notesChip, noteIsWarning, orderedNotes } from "../chartLegends";
import { cx } from "../format";
import type { ChartLegend } from "../signalReads";

/**
 * A chip is as tall as a line of the chart's own readout. The row sits above the chart's canvases (z-[4]): the
 * library adds its own element to the chart's box after this one, so with the same level it would cover the
 * chips and no pointer would reach them.
 */
const CHIP = "pointer-events-auto inline-flex items-center gap-1 whitespace-nowrap rounded-[2px] px-1 transition-colors hover:bg-ink-700 focus-visible:bg-ink-700";
const CHIP_INK = "text-fg-dim hover:text-fg focus-visible:text-fg";

export function ChartLegends(props: { legends: ChartLegend[]; notes: string[]; bottom: number }) {
  const { legends } = props;
  const notes = orderedNotes(props.notes);
  const chip = notesChip(notes);
  const ids = [...legends.map((legend) => legend.id as string), ...(chip ? ["notes"] : [])];
  const [pinned, setPinned] = useState<string | null>(null);
  const [near, setNear] = useState<string | null>(null);
  // a layer that was switched off takes its box with it
  useEffect(() => {
    if (pinned && !ids.includes(pinned)) setPinned(null);
  }, [pinned, ids.join()]);
  const open = pinned ?? near;
  const toggle = (id: string) => setPinned((now) => (now === id ? null : id));
  const keys = (event: KeyboardEvent) => {
    if (event.key === "Escape" && (pinned || near)) {
      event.stopPropagation();
      setPinned(null);
      setNear(null);
    }
  };
  // the box of a legend: open above the row, or kept for a screen reader out of sight
  const box = (id: string) => (open === id ? "pointer-events-auto absolute bottom-full left-0 z-[3] max-h-40 w-max max-w-full overflow-auto rounded-[2px] border border-ink-600 bg-ink-850/95 px-1.5 py-1 shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]" : "sr-only");
  return (
    <div className="pointer-events-none absolute left-1.5 z-[4] max-w-[calc(100%-76px)] text-read leading-[14px]" style={{ bottom: props.bottom }} data-flow-note data-legend-open={open ?? undefined} onMouseLeave={() => setNear(null)} onKeyDown={keys}>
      <div className="relative">
        {legends.map((legend) => (
          <div key={legend.id} className={box(legend.id)} data-legend-box={legend.id}>
            <span data-chart-legend={legend.id} className="flex w-fit flex-wrap items-center gap-x-2 text-fg-dim">
              {legend.items.map((item, i) => (
                <span key={i} className="inline-flex items-center gap-1" title={item.title}>
                  {item.color && <i className="inline-block h-2 w-2 rounded-[1px]" style={{ background: item.color }} />}
                  {item.text}
                </span>
              ))}
            </span>
          </div>
        ))}
        {chip && (
          <div className={box("notes")} data-legend-box="notes">
            <div data-flow-notes className="flex flex-col gap-0.5">
              {notes.map((note) => (
                <span key={note} data-magnet-legend={note.startsWith("magnets:") ? "" : undefined} className={cx("w-fit", noteIsWarning(note) ? "text-amber" : "text-fg-dim")}>
                  {note}
                </span>
              ))}
            </div>
          </div>
        )}
        <div className="pointer-events-none flex flex-wrap items-center gap-1" data-legend-row>
          {legends.map((legend) => (
            <button
              key={legend.id}
              type="button"
              data-legend-chip={legend.id}
              aria-expanded={open === legend.id}
              title={`${legendTitle(legend)}. Click to keep it open.`}
              className={cx(CHIP, CHIP_INK, "bg-ink-850/90", open === legend.id && "bg-ink-700 text-fg")}
              onMouseEnter={() => setNear(legend.id)}
              onFocus={() => setNear(legend.id)}
              onBlur={() => setNear((now) => (now === legend.id ? null : now))}
              onClick={() => toggle(legend.id)}
            >
              {legend.chip.swatches?.map((color, i) => <i key={i} className="inline-block h-2 w-2 rounded-[1px]" style={{ background: color }} />)}
              {legend.chip.text}
            </button>
          ))}
          {chip && (
            <button
              type="button"
              data-legend-chip="notes"
              aria-expanded={open === "notes"}
              title={`${chip.title}. Click to keep it open.`}
              className={cx(CHIP, "num bg-ink-850/90", chip.warn ? "text-amber" : CHIP_INK, open === "notes" && "bg-ink-700")}
              onMouseEnter={() => setNear("notes")}
              onFocus={() => setNear("notes")}
              onBlur={() => setNear((now) => (now === "notes" ? null : now))}
              onClick={() => toggle("notes")}
            >
              {chip.text}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
