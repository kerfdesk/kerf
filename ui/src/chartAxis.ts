// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The time axis of the charts: which tick gets no label. The library draws a label centred on its tick; a tick nearer the chart's left edge than half a label has its
// label cut by the edge (":40" for "01:40"), so it is given none (the next tick's label is the first one). No DOM and no React in here.

/** Half of a time label (DD.MM or HH:MM: five characters of the numbers font, 0.6 em each) and a pixel, in px at `fontPx`. */
export const timeLabelHalfPx = (fontPx: number): number => Math.ceil((fontPx * 0.6 * 5) / 2) + 1;

/** Whether the label of a tick at `x` (px from the chart's left edge; null: the tick is not on the chart) would be cut by the edge. */
export const labelWouldBeCut = (x: number | null | undefined, fontPx: number): boolean => x !== null && x !== undefined && x < timeLabelHalfPx(fontPx);
