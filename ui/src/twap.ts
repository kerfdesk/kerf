// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Passive TWAP: which form values the core would refuse, the request the form sends, and how a
// standing schedule reads. No DOM and no React in here, so it is tested on its own
// (tests/twap.test.mjs).

import { adaptiveBlocked, adaptiveConfig, DEFAULT_ADAPTIVE } from "./adaptive.ts";
import type { TwapForm } from "./store";
import type { ExchangeStopConfig, HoldReason } from "./types";

/** Duration presets of the form, in minutes. */
export const DURATION_PRESETS: [string, number][] = [
  ["5m", 5],
  ["15m", 15],
  ["30m", 30],
  ["1h", 60],
];

/** Hyperliquid refuses orders below $10 of notional. */
const MIN_ORDER_USD = 10;
const MAX_DURATION_MIN = 1440;
const MIN_INTERVAL_S = 5;

/** An optional number as typed: `null` when empty, `NaN` when outside what the core accepts. */
export function optionalNumber(text: string, min: number, max = Infinity): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= min && value <= max ? value : NaN;
}

export interface TwapProblems {
  size: string | null;
  duration: string | null;
  interval: string | null;
  guard: string | null;
  spread: string | null;
}

/** What is wrong with each field, in the words shown next to it (`null`: fine). */
export function twapProblems(form: TwapForm): TwapProblems {
  const usd = Number(form.usd);
  const minutes = Number(form.duration);
  const guard = optionalNumber(form.priceGuard, 0);
  return {
    size: !(usd > 0) ? "enter a size" : usd < MIN_ORDER_USD ? `min $${MIN_ORDER_USD} (Hyperliquid)` : null,
    duration: form.duration.trim() !== "" && minutes >= 1 && minutes <= MAX_DURATION_MIN ? null : `1 to ${MAX_DURATION_MIN} minutes`,
    interval: Number.isNaN(optionalNumber(form.interval, MIN_INTERVAL_S)) ? `${MIN_INTERVAL_S} s or more` : null,
    guard: Number.isNaN(guard) || guard === 0 ? "a price above zero" : null,
    spread: Number.isNaN(optionalNumber(form.maxSpread, 0.1, 1000)) ? "0.1 to 1000 bps" : null,
  };
}

const FIELD_NAME: Record<keyof TwapProblems, string> = { size: "Size", duration: "Duration", interval: "Slice interval", guard: "Price Guard", spread: "Max Spread Guard" };

/** Why the form cannot be sent, as a sentence for the start button (`null`: ready). */
export function twapBlocked(coin: string, form: TwapForm): string | null {
  if (!coin) return "Pick a market on the left first.";
  const problems = twapProblems(form);
  const field = (Object.keys(FIELD_NAME) as (keyof TwapProblems)[]).find((name) => problems[name]);
  return field ? `${FIELD_NAME[field]}: ${problems[field]}.` : adaptiveBlocked(form.adaptive ?? DEFAULT_ADAPTIVE);
}

/** The body of `/api/twap/start` and `/api/twap/preview`, or `null` while the form cannot be sent. */
export function twapRequest(coin: string, form: TwapForm, split: boolean, exchangeStop: ExchangeStopConfig | null): Record<string, unknown> | null {
  if (twapBlocked(coin, form)) return null;
  const adaptive = adaptiveConfig(form.adaptive ?? DEFAULT_ADAPTIVE);
  return {
    coin,
    is_buy: form.isBuy,
    usd: Number(form.usd),
    duration_min: Number(form.duration),
    slice_interval_s: optionalNumber(form.interval, MIN_INTERVAL_S),
    randomize: form.randomize,
    price_guard: optionalNumber(form.priceGuard, 0),
    mode: form.mode,
    max_spread_bps: optionalNumber(form.maxSpread, 0.1, 1000),
    split,
    offset_ticks: form.offset,
    shield_enabled: form.shield,
    exchange_stop: exchangeStop,
    // the even schedule unless Adaptive Slice is on
    ...(adaptive ? { adaptive } : {}),
  };
}

const HOLD_TEXT: Record<HoldReason, string> = {
  paused: "paused: stale data or guard",
  guard: "paused: beyond Price Guard",
  spread: "paused: spread above the guard",
  "no book": "paused: no order book yet",
  failed: "paused: the venue failed",
};

/** Why a TWAP's clock stands still, in plain words. */
export function holdText(reason: HoldReason): string {
  return HOLD_TEXT[reason] ?? `paused: ${reason}`;
}
