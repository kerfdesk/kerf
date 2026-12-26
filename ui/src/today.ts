// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The header's Today of the new desk (v1.3): the fees paid since the day began and what resting saved against taking. Pure: no
// page, no store. The figures are the core's (`GET /api/cost/today`, crates/kerf/src/core_today.rs).

import { fmtUsdPublic } from "./format.ts";

/** The core's answer. */
export interface TodayCosts {
  start_ms: number;
  start_h: number;
  fees_usd: number;
  /** fills whose fee the exchange did not report (missing from `fees_usd`) */
  unpriced_fees: number;
  fills: number;
  /** null: there are maker fills and none of them can be priced */
  saved_vs_taker_usd: number | null;
  saved_unpriced: number;
  /** the journal's rows from before this session are in */
  complete: boolean;
}

const usd = (value: number): string => fmtUsdPublic(value);

/** "$1.24", "$15,991.40": the fees of the day (a rebate is written with its minus). */
export const todayFeesText = (today: TodayCosts): string => usd(today.fees_usd);

/** "$0.62": what the maker fills of the day saved against the taker rate, or a dash when none of them can be priced. */
export const todaySavedText = (today: TodayCosts): string => (today.saved_vs_taker_usd == null ? "—" : usd(today.saved_vs_taker_usd));

/** "00:00 UTC": the hour a day begins at. */
export const dayStartLabel = (hour: number): string => `${String(((hour % 24) + 24) % 24).padStart(2, "0")}:00 UTC`;

/** The hour of the UTC day at which this computer's day begins (local midnight), to the nearest hour. */
export function localMidnightUtcHour(offsetMinutes: number = new Date().getTimezoneOffset()): number {
  return ((Math.round(offsetMinutes / 60) % 24) + 24) % 24;
}

/** What the figure is, for its tooltip. */
export function todayTitle(today: TodayCosts | null): string {
  if (!today) return "Today's fees and what resting saved against taking: not read yet.";
  const fills = `${today.fills} fill${today.fills === 1 ? "" : "s"} since ${dayStartLabel(today.start_h)}`;
  const fees = `fees ${todayFeesText(today)} (the exchange's and KERF's, rebates taken off)`;
  const saved =
    today.saved_vs_taker_usd == null
      ? "what the maker fills saved cannot be worked out (a market the desk does not know, or a fee the exchange did not report)"
      : `the maker fills saved ${todaySavedText(today)} against the taker fee of the same size, after everything they paid`;
  const missing = today.unpriced_fees > 0 ? ` ${today.unpriced_fees} fill${today.unpriced_fees === 1 ? "" : "s"} without a reported fee are not in the fees.` : "";
  const early = today.complete ? "" : " The fills from before this session are still being read.";
  return `Today: ${fills}; ${fees}; ${saved}.${missing}${early} The day begins at the hour of Tilt Guard (Setup, Risk & Execution).`;
}
