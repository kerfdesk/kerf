// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The info line in the header of the active chart: the funding rate of the market (per hour, signed), the time to the next hourly
// payment, the 24h volume and the live spread, in one compact line that fits the chart's width by giving up its items from the
// right (the spread first), never by wrapping or clipping. It reads what the page already receives (the market list and the
// book). No DOM and no React in here, so it is tested on its own (tests/chart-info.test.mjs).

import { fmtCompact } from "./format.ts";

/** Hyperliquid pays funding every hour, on the hour (UTC). */
export const FUNDING_INTERVAL_MS = 3_600_000;

export type InfoId = "funding" | "next" | "volume" | "spread";

export interface InfoItem {
  id: InfoId;
  /** the small word before the value */
  label: string;
  value: string;
  /** how the value is coloured: a positive funding is paid by the longs, so the sign says which side is paying */
  tone: "up" | "down" | "text" | "warn";
  title: string;
}

/** Milliseconds to the next hourly payment from `now` (ms since the epoch). */
export function msToNextFunding(now: number): number {
  return FUNDING_INTERVAL_MS - (((now % FUNDING_INTERVAL_MS) + FUNDING_INTERVAL_MS) % FUNDING_INTERVAL_MS);
}

/** "12:34": minutes and seconds to the next payment. */
export function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

/** "+0.0012%/h": the hourly rate as a percent, signed (a rate that rounds to zero is "0.0000%/h"). */
export function fmtFundingRate(rate: number): string {
  const percent = Math.round(rate * 100 * 10_000) / 10_000;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(4)}%/h`;
}

/** The live spread in basis points of the mid, from the best bid and ask; null without both. */
export function spreadBpsOf(bid: number | null | undefined, ask: number | null | undefined): number | null {
  if (!(bid != null && ask != null && bid > 0 && ask > 0 && ask >= bid)) return null;
  const mid = (bid + ask) / 2;
  return ((ask - bid) / mid) * 10_000;
}

/** "$1.2B": the 24h volume compact, one decimal from a billion (the page's compact numbers give two there). */
export function fmtVolume(usd: number): string {
  return `$${Math.abs(usd) >= 999_950_000 ? `${(Math.round(usd / 1e8) / 10).toFixed(1)}B` : fmtCompact(usd)}`;
}

/** "1.2 bps": one decimal below ten, none from there; rounded first so a tiny spread never reads "-0.0". */
export function fmtSpread(bps: number): string {
  const rounded = Math.round(bps * 10) / 10;
  return `${rounded >= 10 ? Math.round(rounded) : rounded.toFixed(1)} bps`;
}

export interface InfoInput {
  /** the hourly funding rate (a fraction: 0.0000125 is 0.00125%); null for a market that has none (a spot pair) */
  funding: number | null;
  /** the 24h notional volume in dollars; null when not known */
  volume: number | null;
  /** the live spread in bps; null without a book */
  spreadBps: number | null;
  /** ms to the next payment; null for a market that has no funding */
  msToFunding: number | null;
}

/** The items the line has, in the order they are kept when room is short: the spread is the first to go. */
export function infoItems(input: InfoInput): InfoItem[] {
  const items: InfoItem[] = [];
  if (input.funding != null && Number.isFinite(input.funding)) {
    items.push({
      id: "funding",
      label: "Fund",
      value: fmtFundingRate(input.funding),
      tone: input.funding > 0 ? "up" : input.funding < 0 ? "down" : "text",
      title: "The funding rate for the hour in progress. Positive: longs pay shorts; negative: shorts pay longs.",
    });
  }
  if (input.msToFunding != null && Number.isFinite(input.msToFunding)) {
    items.push({ id: "next", label: "Next", value: fmtCountdown(input.msToFunding), tone: input.msToFunding < 60_000 ? "warn" : "text", title: "Time to the next hourly funding payment (Hyperliquid pays on the hour, UTC)." });
  }
  if (input.volume != null && Number.isFinite(input.volume) && input.volume > 0) {
    items.push({ id: "volume", label: "Vol", value: fmtVolume(input.volume), tone: "text", title: "The market's 24 hour volume in dollars." });
  }
  if (input.spreadBps != null && Number.isFinite(input.spreadBps)) {
    items.push({ id: "spread", label: "Spr", value: fmtSpread(input.spreadBps), tone: "text", title: "The live spread between the best bid and the best ask, in basis points of the mid." });
  }
  return items;
}

/** What the monospace line takes per character and between two items, px (the chart's small figures). */
const CHAR_PX = 6.6;
const GAP_PX = 10;

/** The width an item takes: its label, a space and its value. */
export function itemWidth(item: Pick<InfoItem, "label" | "value">, charPx = CHAR_PX): number {
  return (item.label.length + 1 + item.value.length) * charPx;
}

/** The first items that fit in `room` px: the line gives up its items from the right, and keeps at least none when even the first does not fit. */
export function fitInfo<T extends Pick<InfoItem, "label" | "value">>(items: readonly T[], room: number, charPx = CHAR_PX, gap = GAP_PX): T[] {
  const out: T[] = [];
  let used = 0;
  for (const item of items) {
    const next = used + (out.length > 0 ? gap : 0) + itemWidth(item, charPx);
    if (next > room) break;
    out.push(item);
    used = next;
  }
  return out;
}
