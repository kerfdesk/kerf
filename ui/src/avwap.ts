// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Anchored VWAP: the volume-weighted average of the typical price (high + low + close) / 3 from a
// chosen candle on, with bands at one and two volume-weighted standard deviations of the typical
// price from the anchor. It is computed here from the candles of the chart (their volume), and
// nothing before the anchor is drawn. No DOM and no React in here, so it is tested on its own
// (tests/avwap.test.mjs).

import type { Candle } from "./types";

/** The multiples of the standard deviation the bands are drawn at. */
export const AVWAP_BANDS = [1, 2] as const;

/** One value per candle; null where the line has nothing to show (before the anchor, or no volume has traded since). */
export type Line = (number | null)[];

export interface AnchoredVwap {
  /** the index of the anchor candle in the candles given */
  start: number;
  vwap: Line;
  /** the volume-weighted standard deviation of the typical price since the anchor */
  sd: Line;
  /** the band lines: `bands[k]` is the pair (upper, lower) at `AVWAP_BANDS[k]` deviations */
  bands: { upper: Line; lower: Line }[];
}

/** The index of the candle that holds `t` (it opened at or before it and `interval` has not passed), -1 when `t` is before the first candle or after the last one's end. */
export function candleAt(candles: readonly { t: number }[], interval: number, t: number): number {
  const n = candles.length;
  if (n === 0 || !Number.isFinite(t) || t < candles[0].t || t >= candles[n - 1].t + interval) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (candles[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The anchored VWAP of `candles` from the candle that holds `anchor` (ms). Null when the anchor is
 * not among the candles (it is older than the first one loaded: its volume is not known). A candle
 * with no volume adds nothing; the line starts at the first candle of the anchor with volume.
 *
 * The deviation is the weighted population one: sqrt(sum(v x (p - vwap)^2) / sum(v)), kept with
 * the running (West) update so a long run stays exact.
 */
export function anchoredVwap(candles: readonly Candle[], interval: number, anchor: number): AnchoredVwap | null {
  const start = candleAt(candles, interval, anchor);
  if (start < 0) return null;
  const n = candles.length;
  const blank = (): Line => new Array<number | null>(n).fill(null);
  const out: AnchoredVwap = { start, vwap: blank(), sd: blank(), bands: AVWAP_BANDS.map(() => ({ upper: blank(), lower: blank() })) };
  let weight = 0;
  let mean = 0;
  let spread = 0;
  for (let i = start; i < n; i++) {
    const c = candles[i];
    const w = Number.isFinite(c.v) && c.v > 0 ? c.v : 0;
    if (w > 0) {
      const p = (c.h + c.l + c.c) / 3;
      weight += w;
      const before = mean;
      mean += (w / weight) * (p - mean);
      spread += w * (p - before) * (p - mean);
    }
    if (weight > 0) {
      const sd = Math.sqrt(Math.max(0, spread / weight));
      out.vwap[i] = mean;
      out.sd[i] = sd;
      AVWAP_BANDS.forEach((k, j) => {
        out.bands[j].upper[i] = mean + k * sd;
        out.bands[j].lower[i] = mean - k * sd;
      });
    }
  }
  return out;
}
