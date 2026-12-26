// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Cluster over profile: the delta of each row of a volume profile (the aggressive buying less the
// aggressive selling traded at its price) written as a small number on the row's bar, where the row
// is tall enough to hold it. The rows are the ones the profile already reads (VPVR and FRVP), so
// nothing more is asked of the recording. No DOM and no React in here, so it is tested on its own
// (tests/profile-delta.test.mjs).

import { compactSize } from "./flow.ts";
import type { ProfileRow } from "./flow.ts";

/** A row must be at least this tall (px) to carry its number: a digit of the chart's 10 px font is 7 px tall, so two numbers one row apart never touch. */
export const MIN_DELTA_ROW_PX = 8;

/** The height of a row of a profile in px, from the first row (they are all one bucket tall); 0 without rows or a place on the scale. */
export function profileRowPx(rows: readonly ProfileRow[], bucket: number, yOf: (px: number) => number | null): number {
  const first = rows[0];
  if (!first) return 0;
  const top = yOf(first.level + bucket);
  const bottom = yOf(first.level);
  return top == null || bottom == null || !Number.isFinite(top) || !Number.isFinite(bottom) ? 0 : Math.abs(bottom - top);
}

/** The delta as a compact signed number ("+1.2K", "-340", "+0.05"); null when the row is balanced. */
export function deltaText(buy: number, sell: number): string | null {
  const delta = buy - sell;
  if (!Number.isFinite(delta) || Math.abs(delta) < 1e-12) return null;
  const text = compactSize(delta);
  // a number the format rounds to nothing is no number
  if (text === "0") return null;
  return `${delta < 0 ? "-" : "+"}${text}`;
}

/** One number to draw: its text, which way it points, and the pane's y of the middle of its row. */
export interface DeltaLabel {
  text: string;
  /** the aggressive buyers won the row (`buy`) or the sellers did (`sell`) */
  tone: "buy" | "sell";
  y: number;
  level: number;
}

/**
 * The numbers of a profile's rows. `yOf` gives the pane's y of a price (null when it has no place on
 * the scale); a row whose height is under `minRowPx`, a row off the pane (above 0 or under `priceH`),
 * and a balanced row get no number.
 */
export function deltaLabels(rows: readonly ProfileRow[], bucket: number, yOf: (px: number) => number | null, priceH: number, minRowPx = MIN_DELTA_ROW_PX): DeltaLabel[] {
  const out: DeltaLabel[] = [];
  for (const row of rows) {
    if (!(row.total > 0)) continue;
    const text = deltaText(row.buy, row.sell);
    if (text === null) continue;
    const top = yOf(row.level + bucket);
    const bottom = yOf(row.level);
    if (top == null || bottom == null || !Number.isFinite(top) || !Number.isFinite(bottom)) continue;
    const height = Math.abs(bottom - top);
    if (height < minRowPx) continue;
    const y = (top + bottom) / 2;
    if (y < 0 || y > priceH) continue;
    out.push({ text, tone: row.buy >= row.sell ? "buy" : "sell", y, level: row.level });
  }
  return out;
}
