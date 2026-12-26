// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Adaptive Slice of the Passive TWAP form: the settings as typed, what is wrong with them, the
// `adaptive` object the TWAP routes take, what a slice would be on the book now (the preview), and
// how a running TWAP says what its last slice was sized on. The sizing is the core's
// (`plan_adaptive` in crates/hl-engines/src/passive_twap.rs); the preview repeats its arithmetic on
// the book the page holds. No DOM and no React in here, so it is tested on its own
// (tests/adaptive.test.mjs).

import type { AdaptiveConfig, AdaptiveSliceView } from "./types";

/** The settings as the form keeps them (text, like every other field of the form). */
export interface AdaptiveForm {
  enabled: boolean;
  /** a slice is at most this percent of the size on the order's side near the mid */
  depthShare: string;
  /** how far from the mid that size is read, bps */
  depthBps: string;
  /** seconds between slices, at least and at most */
  minGapS: string;
  maxGapS: string;
  /** the most one slice may be worth, USD; empty = no cap */
  maxSliceUsd: string;
  /** a slice trades at most this many times the even schedule's pace over its gap */
  paceCap: string;
}

export const DEFAULT_ADAPTIVE: AdaptiveForm = { enabled: false, depthShare: "25", depthBps: "10", minGapS: "5", maxGapS: "60", maxSliceUsd: "", paceCap: "4" };

/** The core's limits. */
export const MIN_GAP_S = 5;
export const MIN_SLICE_USD = 12.5;
export const DEPTH_BPS_MIN = 1;
export const DEPTH_BPS_MAX = 500;
export const PACE_CAP_MIN = 1;
export const PACE_CAP_MAX = 20;

export interface AdaptiveProblems {
  depthShare: string | null;
  depthBps: string | null;
  minGap: string | null;
  maxGap: string | null;
  maxSlice: string | null;
  paceCap: string | null;
}

const number = (text: string): number => (text.trim() === "" ? NaN : Number(text));

/** What is wrong with each field, in the words shown next to it (`null`: fine). */
export function adaptiveProblems(form: AdaptiveForm): AdaptiveProblems {
  const share = number(form.depthShare);
  const bps = number(form.depthBps);
  const min = number(form.minGapS);
  const max = number(form.maxGapS);
  const cap = form.maxSliceUsd.trim() === "" ? null : Number(form.maxSliceUsd);
  const pace = number(form.paceCap);
  return {
    depthShare: Number.isFinite(share) && share > 0 && share <= 100 ? null : "above 0, at most 100 %",
    depthBps: Number.isFinite(bps) && bps >= DEPTH_BPS_MIN && bps <= DEPTH_BPS_MAX ? null : `${DEPTH_BPS_MIN} to ${DEPTH_BPS_MAX} bps`,
    minGap: Number.isFinite(min) && min >= MIN_GAP_S ? null : `${MIN_GAP_S} s or more`,
    maxGap: !Number.isFinite(max) ? "a number of seconds" : Number.isFinite(min) && max < min ? "not under the shortest gap" : null,
    maxSlice: cap === null || (Number.isFinite(cap) && cap >= MIN_SLICE_USD) ? null : `$${MIN_SLICE_USD} or more, or empty`,
    paceCap: Number.isFinite(pace) && pace >= PACE_CAP_MIN && pace <= PACE_CAP_MAX ? null : `${PACE_CAP_MIN} to ${PACE_CAP_MAX} ×`,
  };
}

const FIELD_NAME: Record<keyof AdaptiveProblems, string> = { depthShare: "Depth share", depthBps: "Depth", minGap: "Min gap", maxGap: "Max gap", maxSlice: "Max slice", paceCap: "Pace cap" };

/** Why the form cannot be sent because of Adaptive Slice, as a sentence for the start button (`null`: ready, or it is off). */
export function adaptiveBlocked(form: AdaptiveForm): string | null {
  if (!form.enabled) return null;
  const problems = adaptiveProblems(form);
  const field = (Object.keys(FIELD_NAME) as (keyof AdaptiveProblems)[]).find((name) => problems[name]);
  return field ? `Adaptive Slice, ${FIELD_NAME[field]}: ${problems[field]}.` : null;
}

/** The `adaptive` of a start or preview request; `null` (sent as absent) while it is off or its settings cannot be used. */
export function adaptiveConfig(form: AdaptiveForm): AdaptiveConfig | null {
  if (!form.enabled || adaptiveBlocked(form)) return null;
  return {
    depth_share: number(form.depthShare) / 100,
    depth_bps: number(form.depthBps),
    min_interval_ms: Math.round(number(form.minGapS) * 1000),
    max_interval_ms: Math.round(number(form.maxGapS) * 1000),
    max_slice_usd: form.maxSliceUsd.trim() === "" ? null : Number(form.maxSliceUsd),
    pace_cap: number(form.paceCap),
  };
}

/** The tuning row's summary: nothing while Adaptive Slice is off. */
export function adaptiveSummary(form: AdaptiveForm): string {
  return form.enabled ? ` · Adaptive ${form.depthShare}%` : "";
}

export const ADAPTIVE_HELP =
  "Each slice is a share of what the book shows on your side within a few bps of the mid, so the order never stands out in the queue. The next slice comes sooner when the book leans toward the price leaving your order and later when it leans the other way or the spread is wide. The duration still holds: a slice is never smaller than what the even schedule would have released by now. A deep book does not turn the TWAP into one order: a slice trades at most the pace cap times the even pace (the whole size over the whole duration) over its gap, 4 times unless you set it.";

export const ADAPTIVE_HINT = "slices follow the book, the duration holds";

// the arithmetic of the core, on the page's book

export const OBI_LEVELS = 10;
export const OBI_HALF_LIFE_BPS = 5;

type Level = readonly [string | number, string | number, ...unknown[]];
export interface BookLike {
  bids: readonly Level[];
  asks: readonly Level[];
}

const px = (level: Level) => Number(level[0]);
const sz = (level: Level) => Number(level[1]);

/** The weighted imbalance of the top levels, -1 to +1 (positive: the bids are heavier); null without both sides. */
export function weightedObi(book: BookLike, levels = OBI_LEVELS, halfLifeBps = OBI_HALF_LIFE_BPS): number | null {
  if (book.bids.length === 0 || book.asks.length === 0) return null;
  const mid = (px(book.bids[0]) + px(book.asks[0])) / 2;
  if (!(mid > 0) || !Number.isFinite(mid)) return null;
  const weigh = (side: readonly Level[]) => {
    let total = 0;
    for (const level of side.slice(0, levels)) {
      const price = px(level);
      const distance = (Math.abs(price - mid) / mid) * 10_000;
      const value = sz(level) * price * Math.exp(-(distance / halfLifeBps) * Math.LN2);
      if (Number.isFinite(value)) total += value;
    }
    return total;
  };
  const b = weigh(book.bids);
  const a = weigh(book.asks);
  return b + a > 0 ? Math.max(-1, Math.min(1, (b - a) / (b + a))) : null;
}

/** What a slice would be on the book now. */
export interface AdaptivePreview {
  /** the size on the order's side within the depth, USD */
  depthUsd: number;
  obi: number | null;
  spreadBps: number | null;
  urgency: number;
  sliceUsd: number;
  intervalMs: number;
  /** the pace cap held the slice below what the book would have taken */
  paceCapped: boolean;
}

/** The even schedule's pace, USD per ms: the whole order over the whole duration. 0 (no cap) when either is not a usable number. */
export function evenPace(totalUsd: number, durationMin: number): number {
  const pace = totalUsd / (durationMin * 60_000);
  return Number.isFinite(pace) && pace > 0 ? pace : 0;
}

/**
 * The first slice on a book: `depth_share` of the size on the order's side within `depth_bps` of the
 * mid, more when the book leans toward the price leaving the order, held to `pace_cap` times the
 * even pace over its gap (`paceUsdPerMs`; 0 or not finite: no cap), never under the exchange's
 * minimum; the gap to the next one from the even window, sooner on that lean, later on the other
 * and on a wide spread, within the shortest and longest gap. Null without a book with both sides.
 */
export function previewAdaptive(book: BookLike | null | undefined, isBuy: boolean, cfg: AdaptiveConfig, evenIntervalMs: number, paceUsdPerMs: number): AdaptivePreview | null {
  if (!book || book.bids.length === 0 || book.asks.length === 0) return null;
  const bestBid = px(book.bids[0]);
  const bestAsk = px(book.asks[0]);
  const mid = (bestBid + bestAsk) / 2;
  if (!(mid > 0)) return null;
  const side = isBuy ? book.bids : book.asks;
  let depth = 0;
  for (const level of side) {
    if ((Math.abs(px(level) - mid) / mid) * 10_000 > cfg.depth_bps) break;
    depth += px(level) * sz(level);
  }
  const obi = weightedObi(book);
  const urgency = Math.max(-1, Math.min(1, obi == null ? 0 : isBuy ? obi : -obi));
  const spreadBps = ((bestAsk - bestBid) / mid) * 10_000;
  const penalty = Math.max(0, Math.min(2, spreadBps / 10));
  const longest = Math.max(cfg.max_interval_ms, cfg.min_interval_ms);
  const intervalMs = Math.floor(Math.max(cfg.min_interval_ms, Math.min(longest, evenIntervalMs * (1 - 0.5 * urgency) * (1 + 0.5 * penalty))));
  let usd = cfg.depth_share * depth * (1 + 0.5 * urgency);
  if (cfg.max_slice_usd != null) usd = Math.min(usd, cfg.max_slice_usd);
  // a deep book does not turn the order into one slice
  const paced = Number.isFinite(paceUsdPerMs) && paceUsdPerMs > 0;
  const paceLimit = cfg.pace_cap * paceUsdPerMs * intervalMs;
  const paceCapped = paced && usd > paceLimit;
  if (paceCapped) usd = paceLimit;
  return { depthUsd: depth, obi, spreadBps, urgency, sliceUsd: Math.max(usd, MIN_SLICE_USD), intervalMs, paceCapped };
}

/** "$1,240", "$12.50": a slice in dollars. */
function usdText(value: number): string {
  return `$${value >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(2)}`;
}

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${Math.abs(value).toFixed(2)}`;

/** A dollar figure to two significant digits, so a line that follows the live book does not change with every frame: "$1,200", "$85", "$12.50". */
export function roughUsd(value: number): string {
  if (!(value > 0) || !Number.isFinite(value)) return "$0";
  if (value < 100) return `$${value < 10 ? Math.round(value * 100) / 100 : Math.round(value * 10) / 10}`;
  const step = 10 ** (Math.floor(Math.log10(value)) - 1);
  return `$${(Math.round(value / step) * step).toLocaleString("en-US")}`;
}

/** The preview line under the estimate: what the slices follow, and what one would be now. */
export function previewLine(cfg: AdaptiveConfig, preview: AdaptivePreview | null, evenSliceUsd: number): string {
  const rule = `Slices follow the book: each is ${Math.round(cfg.depth_share * 1000) / 10}% of the size on your side within ${cfg.depth_bps} bps, ${cfg.min_interval_ms / 1000} to ${cfg.max_interval_ms / 1000} s apart`;
  if (!preview) return `${rule}. Waiting for the book.`;
  const limit = preview.paceCapped ? `, held to ${Math.round(cfg.pace_cap * 10) / 10}× the even pace` : "";
  return `${rule}. On this book the first one is about ${roughUsd(preview.sliceUsd)}${limit} (${roughUsd(preview.depthUsd)} shown, lean ${preview.urgency >= 0 ? "+" : "-"}${Math.abs(preview.urgency).toFixed(1)}), the next about ${Math.max(5, Math.round(preview.intervalMs / 5000) * 5)} s later. The duration holds: a slice is raised when the even schedule (${roughUsd(evenSliceUsd)} each) would be ahead of it.`;
}

// a running TWAP

/** The lines of the TWAP card about its last adaptive slice; empty before the first one. The last line says what overrode the book: the duration, or the pace cap. */
export function lastSliceLines(config: AdaptiveConfig | null | undefined, last: AdaptiveSliceView | null | undefined): string[] {
  if (!config || !last) return [];
  const share = Math.round(config.depth_share * 1000) / 10;
  const lines = [
    `depth $${Math.round(last.depth_usd).toLocaleString("en-US")} within ${config.depth_bps} bps · urgency ${signed(last.urgency)}`,
    `slice ${usdText(last.slice_usd)} (${share}% of the depth) · next gap ${(last.interval_ms / 1000).toFixed(0)} s`,
  ];
  if (last.held_to_schedule) lines.push("raised to keep the duration");
  else if (last.pace_capped) lines.push("held to the pace cap");
  return lines;
}
