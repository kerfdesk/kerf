// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How close the desk's estimates came (v1.3): every order that was sent with an estimate, against what its fills cost
// (`GET /api/cost/accuracy`, the receipts of a range counted together). One line under the Leak Audit's verdict.

import type { JournalRange } from "./types.ts";

/** The estimates of a set of orders against their costs (`receipt::Accuracy`). */
export interface Accuracy {
  /** orders sent with an estimate */
  orders: number;
  /** those with a fill */
  compared: number;
  /** the middle distance between cost and estimate, bps of the filled volume */
  median_abs_diff_bps: number | null;
  /** the middle difference with its sign: a plus is a cost above the estimate */
  median_diff_bps: number | null;
  /** share of the compared orders inside the estimate's quartiles, 0..100 */
  in_range_pct: number | null;
  /** the middle size of the market's move between the send and the fills, bps */
  median_abs_wait_bps?: number | null;
  /** the middle distance with that move taken out */
  median_abs_diff_less_wait_bps?: number | null;
}

export interface AccuracyRow extends Accuracy {
  key: string;
  name: string;
}

/** `GET /api/cost/accuracy?range=` */
export interface EstimateAccuracy {
  range: JournalRange;
  from_ms: number;
  total: Accuracy;
  by_way: AccuracyRow[];
  by_market: AccuracyRow[];
}

export function accuracyUrl(range: JournalRange, startH = 0): string {
  return `/api/cost/accuracy?range=${range}&limit=0${range === "today" && startH ? `&start_h=${startH}` : ""}`;
}

const orders = (n: number) => `${n} order${n === 1 ? "" : "s"}`;
const bps = (value: number) => (Math.abs(value) < 0.05 ? "0.0" : value.toFixed(1));

/** The line: null until one estimated order of the range has a fill. */
export function accuracyLine(total: Accuracy): string | null {
  if (total.compared === 0 || total.median_abs_diff_bps == null) return null;
  const inside = total.in_range_pct != null ? `; ${Math.round(total.in_range_pct)}% landed inside the estimate's range` : "";
  const apart = total.median_abs_diff_less_wait_bps != null ? ` (${bps(total.median_abs_diff_less_wait_bps)} bps apart from the market's move while they waited)` : "";
  return `Estimates against the fills: the middle miss is ${bps(total.median_abs_diff_bps)} bps over ${orders(total.compared)}${apart}${inside}`;
}

function rowWords(row: AccuracyRow): string {
  if (row.compared === 0 || row.median_abs_diff_bps == null) return `${row.name}: ${orders(row.orders)}, none filled`;
  const lean = row.median_diff_bps == null || Math.abs(row.median_diff_bps) < 0.05 ? "" : row.median_diff_bps > 0 ? `, costing ${bps(row.median_diff_bps)} bps more than estimated in the middle` : `, costing ${bps(-row.median_diff_bps)} bps less than estimated in the middle`;
  return `${row.name}: ${bps(row.median_abs_diff_bps)} bps over ${orders(row.compared)}${lean}`;
}

/** The tooltip: what is compared, and the same by way and by market. */
export function accuracyTitle(answer: EstimateAccuracy): string {
  const ways = answer.by_way.map(rowWords).join(". ");
  const markets = answer.by_market.slice(0, 6).map(rowWords).join(". ");
  return `Every order the desk sent with an estimate, against what its fills cost (fees plus the price against the mid when it was sent). The miss is the distance between the two, in bps of the filled volume; most of it is what the market did between the send and the fills, which no estimate names ahead - the figure in brackets leaves that move out. A fair range holds half of the orders. ${ways}${ways ? ". " : ""}${markets}${markets ? "." : ""} A fill's Receipt has the two side by side.`.trim();
}
