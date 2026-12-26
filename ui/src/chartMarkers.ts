// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The two marker layers of the chart that come from events, not from the book: the whale bubbles (a circle for each
// large market hit X-Ray saw on the market, sized by its dollars, with the wallet behind it where the tape knows it)
// and the user's own fills (an arrow at the time and price of each fill, with its +5 s / +30 s markout). This file turns
// the desk's rows into markers, finds the one under a pointer and writes the words of their tooltips. No DOM and no
// React in here, so it is tested on its own (tests/chart-markers.test.mjs).

import { hideAmount, ownLabel } from "./shareMode.ts";
import type { ExecLog, XrayRow } from "./types";

export interface Bubble {
  id: string;
  t: number;
  px: number;
  usd: number;
  buy: boolean;
  /** the wallet that hit, when X-Ray knows it (a print whose taker was read) */
  address: string | null;
  /** its name or its shortened address, or "" without a wallet */
  label: string;
  /** what X-Ray made of the hit ("Open Long"), when it read the account */
  intent: string | null;
}

/** The bubbles of an X-Ray view's tape: the prints of this market worth at least `minUsd`, newest last, at most `limit`. */
export function bubblesFrom(rows: readonly XrayRow[] | undefined, coin: string, minUsd: number, label: (address: string) => string, limit = 160): Bubble[] {
  const out: Bubble[] = [];
  for (const row of rows ?? []) {
    if (row.source !== "print" || row.coin !== coin) continue;
    if (!(row.usd >= minUsd) || !(row.px > 0)) continue;
    const address = typeof row.taker === "string" && /^0x[0-9a-fA-F]{40}$/.test(row.taker) ? row.taker : null;
    out.push({ id: `b${row.id}`, t: row.t_ms, px: row.px, usd: row.usd, buy: row.buy, address, label: address ? label(address) : row.tag ?? "", intent: row.intent_label ?? null });
  }
  out.sort((a, b) => a.t - b.t);
  return out.length > limit ? out.slice(out.length - limit) : out;
}

/** The radius of a bubble, px: the smallest at the threshold, doubling for every tenfold in dollars, never past `max`. */
export function bubbleRadius(usd: number, minUsd: number, min = 4, max = 12): number {
  if (!(usd > 0) || !(minUsd > 0)) return min;
  const steps = Math.log10(Math.max(1, usd / minUsd));
  return Math.min(max, min + steps * (max - min) * 0.55);
}

export interface Placed {
  x: number;
  y: number;
  r: number;
}

/** The nearest of the markers whose circle holds the point (a little generously: a small bubble is hard to hit). */
export function markerAt<T extends Placed>(markers: readonly T[], x: number, y: number, slop = 3): T | null {
  let best: T | null = null;
  let nearest = Infinity;
  for (const marker of markers) {
    const off = Math.hypot(marker.x - x, marker.y - y);
    if (off <= marker.r + slop && off < nearest) {
      best = marker;
      nearest = off;
    }
  }
  return best;
}

/** The tooltip of a bubble. */
export function bubbleLines(bubble: Bubble, fmtPx: (px: number) => string, compactUsd: (usd: number) => string, clock: (t: number) => string): string[] {
  return [
    `${bubble.buy ? "Market buy" : "Market sell"} ${compactUsd(bubble.usd)} @ ${fmtPx(bubble.px)}`,
    bubble.intent ? `${bubble.intent} · ${clock(bubble.t)}` : clock(bubble.t),
    bubble.address ? `${bubble.label} · click for the dossier` : "wallet not known",
  ];
}

export interface OwnFill {
  id: string;
  t: number;
  px: number;
  sz: number;
  usd: number;
  buy: boolean;
  /** markout at +5 s and +30 s in bps, signed as a gain for the user; null until measured */
  m5: number | null;
  m30: number | null;
  liquidity: string;
  /** a fill of the exchange's history (src/fillsHistory.ts): it has no markout, but what the exchange booked for it */
  past?: { dir: string; pnl: number; fee: number };
}

/** How near the right edge of the pane (the price scale) the markout label of a fill may come, px. */
export const MARKOUT_EDGE_PX = 10;
/** The height of a markout label's box, px (the layer draws it 12 px tall, centred on its row). */
export const MARKOUT_H = 12;
/** The room kept between two labels, and between a label and a tag of the rail, px. */
const MARKOUT_GAP = 1;

/** Where one markout label stands: the left edge of its box, the middle of its row and its width (px of the pane). */
export interface MarkoutBox {
  id: string;
  x: number;
  y: number;
  w: number;
}

/** A rectangle of the pane (left, top, width, height), px: a tag a markout label must keep clear of. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const touches = (a: Rect, b: Rect, gap: number) => a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

/**
 * Where the markout label of each fill stands: beside its arrow, on the right of it; where that would come within MARKOUT_EDGE_PX of the
 * pane's right edge (the price scale) it stands on the left of the arrow instead, and it never leaves the pane on either side. A label is
 * drawn only where it touches no other label and none of `avoid` (the tags of the right-hand rail, the page's own labels): on the other side
 * of its arrow when the first side is taken, else it is left out. A fill whose label is left out keeps its arrow and says its markouts in the
 * tooltip of the arrow, so a dense series never piles its labels up on each other or on the scale's tags. `measure` is the width of a text in
 * the chart's font; the fills come oldest first and the first of two that compete keeps the place.
 */
export function placeMarkouts(fills: readonly { id: string; x: number; y: number; buy: boolean; label: string }[], width: number, measure: (text: string) => number, avoid: readonly Rect[] = []): MarkoutBox[] {
  const placed: MarkoutBox[] = [];
  const limit = width - MARKOUT_EDGE_PX;
  const clamp = (x: number, w: number) => Math.max(2, Math.min(x, limit - w));
  // the pane's own room for a label: 2 px on the left, the strip beside the price scale on the right
  const room = limit - 2;
  const free = (box: Rect) => !placed.some((other) => touches(box, { x: other.x, y: other.y - MARKOUT_H / 2, w: other.w, h: MARKOUT_H }, MARKOUT_GAP)) && !avoid.some((tag) => touches(box, tag, MARKOUT_GAP));
  for (const fill of fills) {
    const w = measure(fill.label) * 0.9 + 6;
    // a label wider than the pane cannot stand inside it on either side of the arrow: it is left out whole (the arrow's tooltip says the markouts), never cut by the edge
    if (w > room) continue;
    const y = fill.buy ? fill.y + 4 : fill.y - 4;
    // the first place is the arrow's right (its left where that would reach the scale), the second the other side of the arrow
    const right = fill.x + 6;
    const left = fill.x - 6 - w;
    const first = right + w > limit ? left : right;
    const second = first === right ? left : right;
    for (const at of [first, second]) {
      const x = clamp(at, w);
      if (!free({ x, y: y - MARKOUT_H / 2, w, h: MARKOUT_H })) continue;
      placed.push({ id: fill.id, x, y, w });
      break;
    }
  }
  return placed;
}

/** `BUY 0.5 @ 65,432.5 ($32,716.25)`: the side, the size, the price and the dollars of a fill row (a thousands comma is allowed). */
const FILL_DETAIL = /^\s*(BUY|SELL)\s+([\d.,]+)\s*(?:[^\s@]*\s*)?@\s*([\d.,]+)/i;

const toNumber = (text: string) => Number(text.replace(/,/g, ""));

/** The fill of a row of the execution log; null for a row that is not a fill or does not read. */
export function parseFillRow(row: Pick<ExecLog, "fill" | "t_ms" | "detail" | "result" | "m5_bps" | "m30_bps"> & { fill_id?: number | null }, index = 0): OwnFill | null {
  if (!row.fill) return null;
  const match = FILL_DETAIL.exec(row.detail);
  if (!match) return null;
  const sz = toNumber(match[2]);
  const px = toNumber(match[3]);
  if (!(sz > 0) || !(px > 0)) return null;
  const usd = /\(\$([\d.,]+)\)/.exec(row.detail);
  return {
    id: row.fill_id != null ? `f${row.fill_id}` : `f${row.t_ms}.${index}`,
    t: row.t_ms,
    px,
    sz,
    usd: usd ? toNumber(usd[1]) : sz * px,
    buy: match[1].toUpperCase() === "BUY",
    m5: typeof row.m5_bps === "number" && Number.isFinite(row.m5_bps) ? row.m5_bps : null,
    m30: typeof row.m30_bps === "number" && Number.isFinite(row.m30_bps) ? row.m30_bps : null,
    liquidity: row.result,
  };
}

/** The fills of the log on this market, oldest first. The log keeps the newest few hundred rows of the session. */
export function fillsFrom(log: readonly ExecLog[] | undefined, coin: string): OwnFill[] {
  const out: OwnFill[] = [];
  (log ?? []).forEach((row, index) => {
    if (!row.fill || row.coin !== coin) return;
    const fill = parseFillRow(row as ExecLog & { fill_id?: number | null }, index);
    if (fill) out.push(fill);
  });
  out.sort((a, b) => a.t - b.t);
  return out;
}

const usdText = (value: number) => `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(Math.abs(value) >= 10 ? 0 : 2)}`;
const signedUsd = (value: number) => hideAmount(usdText(value));

/**
 * "+5s +0.8 / +30s -1.3": the markout of a fill as the arrow's label, "…" while a markout is not measured yet. A fill of the
 * exchange's history has none: its label is the P&L it closed, nothing when it closed none.
 */
export function markoutLabel(fill: Pick<OwnFill, "m5" | "m30" | "past">): string {
  if (fill.past) return fill.past.pnl !== 0 ? ownLabel("CLOSED", usdText(fill.past.pnl), true) : "";
  const one = (value: number | null) => (value == null ? "…" : `${value >= 0 ? "+" : "-"}${Math.abs(value).toFixed(Math.abs(value) >= 10 ? 0 : 1)}`);
  return `+5s ${one(fill.m5)} / +30s ${one(fill.m30)}`;
}

/** The tooltip of a fill's arrow. */
export function fillLines(fill: OwnFill, fmtPx: (px: number) => string, compactUsd: (usd: number) => string, clock: (t: number) => string): string[] {
  const head = `${fill.buy ? "Bought" : "Sold"} ${compactUsd(fill.usd)} @ ${fmtPx(fill.px)} · ${fill.liquidity}`;
  if (fill.past) {
    const booked = [fill.past.dir, fill.past.pnl !== 0 ? `closed ${signedUsd(fill.past.pnl)}` : "", `fee ${hideAmount(`$${fill.past.fee.toFixed(Math.abs(fill.past.fee) >= 10 ? 0 : 2)}`)}`].filter((part) => part !== "");
    return [head, clock(fill.t), `${booked.join(" · ")} · from the exchange's history`];
  }
  return [head, clock(fill.t), `markout ${markoutLabel(fill)} bps`];
}

/** The tone of a fill's label: the +30 s markout when it is known, else the +5 s. */
export function markoutTone(fill: Pick<OwnFill, "m5" | "m30" | "past">): "gain" | "loss" | "none" {
  const value = fill.past ? fill.past.pnl : (fill.m30 ?? fill.m5);
  if (value == null || value === 0) return "none";
  return value > 0 ? "gain" : "loss";
}
