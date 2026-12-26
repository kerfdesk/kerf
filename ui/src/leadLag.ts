// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Lead-Lag Ghost Line: the price of another venue (Binance or Coinbase) drawn over Hyperliquid's candles as a thin
// dashed line, with the gap to Hyperliquid's price in basis points in its tag. The quotes come from the desk's read-only
// reference feeds (`state.reference`), which are opt-in; this file picks the quote, measures the gap and keeps the
// line's history while the chart is open. No DOM and no React in here, so it is tested on its own
// (tests/lead-lag.test.mjs).

import type { GhostVenue } from "./chartOverlays.ts";
import type { ReferenceQuote, ReferenceView } from "./types";

export interface GhostQuote {
  venue: string;
  /** the venue's mid, in Hyperliquid's price terms (the core scales a 1000X contract) */
  mid: number;
  /** Hyperliquid's price over the venue's, bps (positive: Hyperliquid is above) */
  gapBps: number | null;
  stale: boolean;
  perp: boolean;
}

/** Hyperliquid's price over the venue's, in bps: positive when Hyperliquid is the dearer. Null without both prices. */
export function gapBps(hl: number | null | undefined, ref: number | null | undefined): number | null {
  if (hl == null || ref == null || !(hl > 0) || !(ref > 0) || !Number.isFinite(hl) || !Number.isFinite(ref)) return null;
  return (hl / ref - 1) * 10_000;
}

const usable = (quote: ReferenceQuote) => quote.mid != null && quote.mid > 0 && quote.state !== "absent" && quote.state !== "blocked";

/** The order `auto` tries the venues in: Binance leads most perps, Coinbase after it. */
const AUTO_ORDER = ["binance", "coinbase"];

/**
 * The quote the line follows: the venue the user chose, or with `auto` the first of Binance, Coinbase that has a price
 * (a live quote before a stale one). Null when the feeds are off, the market has none, or the venue has no price yet.
 */
export function pickQuote(reference: ReferenceView | undefined, coin: string, venue: GhostVenue, hl: number | null): GhostQuote | null {
  if (!reference || !reference.allowed) return null;
  if (reference.coin && reference.coin !== coin) return null;
  const quotes = reference.quotes.filter(usable);
  const order = venue === "auto" ? AUTO_ORDER : [venue];
  let best: ReferenceQuote | null = null;
  for (const name of order) {
    const found = quotes.filter((quote) => quote.venue.toLowerCase() === name);
    // a live quote of the venue, else a stale one
    const pick = found.find((quote) => !quote.stale) ?? found[0];
    if (!pick) continue;
    if (!best || (best.stale && !pick.stale)) best = pick;
    if (!pick.stale) break;
  }
  if (!best || best.mid == null) return null;
  const gap = best.basis_bps != null && Number.isFinite(best.basis_bps) ? best.basis_bps : gapBps(hl, best.mid);
  return { venue: best.venue, mid: best.mid, gapBps: gap, stale: best.stale, perp: Boolean(best.perp) };
}

/** Why the line is not there, in one line; null while it is drawn. */
export function ghostReason(input: { feedsOn: boolean | null; reference: ReferenceView | undefined; coin: string; quote: GhostQuote | null }): string | null {
  if (input.feedsOn === false) return "other venues: the read-only market feeds are off (click Other venues to turn them on)";
  if (!input.reference || !input.reference.allowed) return input.feedsOn === null ? "other venues: the read-only market feeds are off" : "other venues: waiting for the feeds' first quote";
  if (input.reference.coin && input.reference.coin !== input.coin) return `other venues: the feeds follow the selected market only (${input.reference.coin})`;
  if (input.reference.none_reason) return `other venues: ${input.reference.none_reason}`;
  if (!input.quote) return "other venues: no Binance or Coinbase price for this market yet";
  if (input.quote.stale) return `other venues: the ${input.quote.venue} quote is stale`;
  return null;
}

export interface GhostPoint {
  t: number;
  px: number;
}

/** Points are kept at least this far apart, and for this long: a chart open for an hour holds a few thousand of them. */
export const GHOST_GAP_MS = 250;
export const GHOST_KEEP_MS = 90 * 60_000;
export const GHOST_KEEP_POINTS = 24_000;

/** The reference price's history for the chart's market, built while the chart is open (a venue's quotes are not recorded). */
export class GhostSeries {
  private points: GhostPoint[] = [];
  /** the market and venue the points are of: another one starts over */
  key = "";

  clear() {
    this.points = [];
  }

  /** Takes one reading; returns whether it was kept (readings closer than `GHOST_GAP_MS` are skipped, a repeated price is not a point). */
  push(t: number, px: number): boolean {
    if (!(px > 0) || !Number.isFinite(t)) return false;
    let last: GhostPoint | undefined = this.points[this.points.length - 1];
    // a clock that went back (a new session of the core) starts the line again
    if (last && t < last.t) {
      this.points = [];
      last = undefined;
    }
    if (last && t - last.t < GHOST_GAP_MS) return false;
    this.points.push({ t, px });
    const horizon = t - GHOST_KEEP_MS;
    if (this.points[0].t < horizon || this.points.length > GHOST_KEEP_POINTS) {
      let drop = 0;
      while (drop < this.points.length - 1 && (this.points[drop].t < horizon || this.points.length - drop > GHOST_KEEP_POINTS)) drop += 1;
      this.points.splice(0, drop);
    }
    return true;
  }

  /** The points between two times, and the one just before the first of them so the line enters the window from its left edge. */
  between(from: number, to: number): GhostPoint[] {
    const out: GhostPoint[] = [];
    let before: GhostPoint | null = null;
    for (const point of this.points) {
      if (point.t < from) before = point;
      else if (point.t <= to) out.push(point);
    }
    return before ? [before, ...out] : out;
  }

  last(): GhostPoint | null {
    return this.points[this.points.length - 1] ?? null;
  }

  size(): number {
    return this.points.length;
  }
}

/** The tag at the end of the line: "Binance 3,512.4 · +2.1 bps". */
export function ghostTag(quote: Pick<GhostQuote, "venue" | "gapBps" | "stale">, price: string): string {
  const gap = quote.gapBps == null ? "" : ` · ${quote.gapBps >= 0 ? "+" : "-"}${Math.abs(quote.gapBps).toFixed(Math.abs(quote.gapBps) >= 10 ? 1 : 2)} bps`;
  return `${quote.venue} ${price}${gap}${quote.stale ? " (stale)" : ""}`;
}
