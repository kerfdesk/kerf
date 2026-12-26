// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart's legends say when the chart is short. The layers of the order flow (absorption, the open
// interest profile, the Whale VWAP) each have a legend of several words, and the studies and the recording
// add notes (the TPO's source, the coverage of the profile, the magnets' source, a recording that dropped
// records). Stacked over a 214 px chart they covered half of the candles. So the chart shows one row of
// small chips, a chip a layer and a single "i" chip for the notes, and the words are in a box that opens
// above the row when the pointer is on a chip or a chip is clicked. No DOM and no React in here, so it is
// tested on its own (tests/chart-legends.test.mjs).

import type { ChartLegend, LegendItem } from "./signalReads.ts";

/** A note that says something is missing or wrong, not just where a layer comes from. */
export function noteIsWarning(note: string): boolean {
  return note.includes("dropped") || note.startsWith("recording:") || note.includes("is off");
}

/** The notes with the warnings first, each once. */
export function orderedNotes(notes: readonly string[]): string[] {
  const unique = [...new Set(notes)];
  return [...unique.filter(noteIsWarning), ...unique.filter((note) => !noteIsWarning(note))];
}

/** The chip of the notes: how many there are, and whether one of them is a warning. */
export function notesChip(notes: readonly string[]): { text: string; warn: boolean; title: string } | null {
  if (notes.length === 0) return null;
  const ordered = orderedNotes(notes);
  const warn = ordered.some(noteIsWarning);
  return { text: `${warn ? "!" : "i"} ${ordered.length}`, warn, title: ordered.length === 1 ? ordered[0] : `${ordered.length} notes on this chart: ${ordered.join(" · ")}` };
}

/** What a layer's chip says on hover when it is not open: the legend in one line. */
export function legendTitle(legend: ChartLegend): string {
  return legend.items.map((item: LegendItem) => item.text).join(" · ");
}

/** The share of the chart's price area the legend row may take, at most (the box that opens on hover is the reader's own doing). */
export const LEGEND_MAX_SHARE = 0.25;
