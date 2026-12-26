// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's own fit of the queue model (v1.3), `GET /api/queue/fit`: the model the desk works with - the one fitted on recorded
// tapes, corrected by the desk's own Smart Maker orders of the last 30 days - and what it said of those orders against what
// happened, in ten buckets of the forecast. The Review page draws the buckets: "forecast vs fact".

import type { Model } from "./estimate.ts";

export interface FitBucket {
  from: number;
  to: number;
  orders: number;
  /** the mean forecast of the bucket's orders, 0 to 1 */
  forecast: number | null;
  /** the share of them filled in full as a maker within the horizon */
  filled: number | null;
}

export interface FitCalibration {
  horizon_s: number;
  forecasts: number;
  buckets: FitBucket[];
}

export interface QueueFit {
  model: Model;
  tapes: Model;
  /** orders of the desk the fit read */
  orders: number;
  outcomes: number;
  shift: number;
  scale: number;
  /** how much of the say the desk's own orders have, 0 to 1 */
  own_share: number;
  tapes_worth_orders: number;
  samples: number;
  since_ms: number | null;
  /** false while the journal's samples of earlier sessions are still being read */
  complete: boolean;
  calibration: FitCalibration[];
}

export const FIT_HORIZONS = [10, 30, 60] as const;
export type FitHorizon = (typeof FIT_HORIZONS)[number];

const pct = (share: number) => `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%`;

export interface FitBar {
  key: string;
  /** "60-70%" */
  label: string;
  orders: number;
  forecast: number | null;
  filled: number | null;
  /** what a pointer over the bucket reads */
  title: string;
}

/** The buckets of one horizon as the chart draws them: every bucket, the empty ones too (the axis is the forecast). */
export function fitBars(fit: Pick<QueueFit, "calibration"> | null, horizon: number): FitBar[] {
  const calibration = fit?.calibration.find((c) => c.horizon_s === horizon);
  if (!calibration) return [];
  return calibration.buckets.map((bucket) => {
    const label = `${Math.round(bucket.from * 100)}-${Math.round(bucket.to * 100)}%`;
    const title =
      bucket.orders === 0 || bucket.forecast == null || bucket.filled == null
        ? `Forecast ${label}: no orders`
        : `Forecast ${label} (mean ${pct(bucket.forecast)}): ${pct(bucket.filled)} filled as a maker within ${horizon} s, of ${bucket.orders} order${bucket.orders === 1 ? "" : "s"}`;
    return { key: label, label, orders: bucket.orders, forecast: bucket.orders > 0 ? bucket.forecast : null, filled: bucket.orders > 0 ? bucket.filled : null, title };
  });
}

/** How far the forecasts of a horizon stood from what happened, over its orders: the mean gap of the buckets weighted by their orders, 0 to 1. Null without orders. */
export function fitGap(bars: FitBar[]): number | null {
  let orders = 0;
  let sum = 0;
  for (const bar of bars) {
    if (bar.forecast == null || bar.filled == null) continue;
    orders += bar.orders;
    sum += Math.abs(bar.forecast - bar.filled) * bar.orders;
  }
  return orders > 0 ? sum / orders : null;
}

/** The line over the chart: whose model the desk works with, in plain words. */
export function fitHeadline(fit: QueueFit): string {
  if (fit.orders === 0) return fit.complete ? "The model of the recorded tapes: no Smart Maker order of this desk to learn from yet." : "Reading the journal's orders.";
  return `Fitted on ${fit.orders} Smart Maker order${fit.orders === 1 ? "" : "s"} of this desk: they have ${pct(fit.own_share)} of the say, the recorded tapes the rest.`;
}

/** The line under the chart for a horizon. */
export function fitVerdict(bars: FitBar[], horizon: number): string {
  const gap = fitGap(bars);
  const orders = bars.reduce((sum, bar) => sum + bar.orders, 0);
  if (gap == null) return `No order has lived through ${horizon} s yet.`;
  return `${orders} order${orders === 1 ? "" : "s"} · forecast and fact ${Math.round(gap * 100)} points apart on average. An order canceled or sent to take before ${horizon} s is left out.`;
}
