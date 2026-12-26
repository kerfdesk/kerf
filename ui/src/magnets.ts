// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The geometry of the liquidation magnets drawn on the candle chart: which zone gets which band,
// how strong it is, where its label stands and which zone a pointer holds. Plain functions, so they
// are tested on their own (tests/xray-magnets.test.mjs); chartMagnets.ts paints what they make.

import { zoneLabel } from "./xray.ts";
import type { XrayMagnet } from "./types";

/** A band is never thinner than this, however narrow its zone is. */
export const MIN_BAND_PX = 3;
/** How far from a band the pointer still holds it for the tooltip. */
const HOLD_PX = 3;
export const ALPHA_MIN = 0.09;
export const ALPHA_MAX = 0.38;
const LABEL_H = 13;

/** What the layer draws and why. */
export interface MagnetView {
  zones: readonly XrayMagnet[];
  /** the accounts the zones hold, for the legend */
  accounts: number;
}

export const NO_MAGNETS: MagnetView = { zones: [], accounts: 0 };

/** One zone as the pane draws it: where, how strong, and what its label says. */
export interface MagnetBand {
  zone: XrayMagnet;
  /** top edge and height of the band in the pane, px */
  top: number;
  height: number;
  alpha: number;
  label: string;
  /** the middle of the label, px */
  labelY: number;
}

/** The strength of a band: the largest notional on screen is the strongest, the others by the square root of their share. */
export function magnetAlpha(notional: number, largest: number): number {
  if (!(largest > 0) || !(notional > 0)) return ALPHA_MIN;
  const share = Math.min(1, notional / largest);
  return Number((ALPHA_MIN + (ALPHA_MAX - ALPHA_MIN) * Math.sqrt(share)).toFixed(4));
}

/**
 * The band of a zone in a pane `priceH` tall (`yOf` turns a price into the pane's y): its prices
 * from `lo` to `hi`, at least MIN_BAND_PX tall around their middle, cut to the pane. Null when it
 * lies wholly off the pane or its prices have no place on the scale.
 */
export function bandRect(zone: Pick<XrayMagnet, "lo" | "hi">, yOf: (px: number) => number | null, priceH: number): { top: number; height: number } | null {
  const a = yOf(zone.hi);
  const b = yOf(zone.lo);
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  let top = Math.min(a, b);
  let bottom = Math.max(a, b);
  if (bottom - top < MIN_BAND_PX) {
    const middle = (top + bottom) / 2;
    top = middle - MIN_BAND_PX / 2;
    bottom = middle + MIN_BAND_PX / 2;
  }
  if (bottom < 0 || top > priceH) return null;
  top = Math.max(0, top);
  bottom = Math.min(priceH, bottom);
  return bottom - top > 0 ? { top, height: bottom - top } : null;
}

/** The bands of the zones that are on the pane, in price order (as the zones are), labels kept clear of each other. */
export function magnetBands(zones: readonly XrayMagnet[], yOf: (px: number) => number | null, priceH: number): MagnetBand[] {
  const largest = zones.reduce((best, zone) => Math.max(best, zone.notional_usd), 0);
  const bands: MagnetBand[] = [];
  for (const zone of zones) {
    const rect = bandRect(zone, yOf, priceH);
    if (!rect) continue;
    bands.push({ zone, top: rect.top, height: rect.height, alpha: magnetAlpha(zone.notional_usd, largest), label: zoneLabel(zone), labelY: rect.top + rect.height / 2 });
  }
  // a label shares no row with another: the lower one steps down
  const byY = [...bands].sort((a, b) => a.labelY - b.labelY);
  let last = -Infinity;
  for (const band of byY) {
    band.labelY = Math.max(band.labelY, last + LABEL_H);
    last = band.labelY;
  }
  return bands;
}

/**
 * The zones off the pane, above and below it, each said as one line for its edge: how many and
 * the nearest ("▲ 7 zones above · nearest $1.0M · 1 · +1011 bps"). Null for an edge with none;
 * a zone whose price has no place on the scale is left out.
 */
export function offPaneNotes(zones: readonly XrayMagnet[], yOf: (px: number) => number | null, priceH: number): { above: string | null; below: string | null } {
  const above: XrayMagnet[] = [];
  const below: XrayMagnet[] = [];
  for (const zone of zones) {
    if (bandRect(zone, yOf, priceH)) continue;
    const y = yOf(zone.px);
    if (y == null || !Number.isFinite(y)) continue;
    (y < 0 ? above : below).push(zone);
  }
  const say = (list: XrayMagnet[], where: "above" | "below"): string | null => {
    if (list.length === 0) return null;
    const nearest = list.reduce((best, zone) => (Math.abs(zone.distance_bps) < Math.abs(best.distance_bps) ? zone : best));
    const count = `${list.length} zone${list.length === 1 ? "" : "s"} ${where}`;
    return `${where === "above" ? "▲" : "▼"} ${count} · nearest ${zoneLabel(nearest)}`;
  };
  return { above: say(above, "above"), below: say(below, "below") };
}

/** The band the pointer holds: the thinnest one among those it is on, so a narrow zone inside a wide one is reachable. */
export function bandAt(bands: readonly MagnetBand[], y: number): MagnetBand | null {
  let best: MagnetBand | null = null;
  for (const band of bands) {
    if (y < band.top - HOLD_PX || y > band.top + band.height + HOLD_PX) continue;
    if (best === null || band.height < best.height) best = band;
  }
  return best;
}

/** How strong the thin bar of a zone on the book's or the ladder's edge is: the largest notional is solid, the others fade with the square root of their share. */
export function barOpacity(zone: Pick<XrayMagnet, "notional_usd">, zones: readonly Pick<XrayMagnet, "notional_usd">[]): number {
  const largest = zones.reduce((best, item) => Math.max(best, item.notional_usd), 0);
  if (!(largest > 0)) return 0.35;
  return Number((0.35 + 0.65 * Math.sqrt(Math.min(1, zone.notional_usd / largest))).toFixed(3));
}
