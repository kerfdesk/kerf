// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Urgency of a Smart Maker order (v1.3): how hard it presses for its fill. Pure: no page, no store. The engine's own values are in
// crates/hl-engines/src/urgency.rs; what is said here of them (60 s, 15 s, 2 bps) is said from there.

import type { Urgency } from "./deskShell.ts";

/** What a Maker order of the ticket can be sent with: `now` is a market order, the ticket's Taker. */
export const MAKER_URGENCIES: readonly Urgency[] = ["passive", "normal", "urgent"];

export const URGENCY_LABEL: Readonly<Record<Urgency, string>> = { passive: "Passive", normal: "Normal", urgent: "Urgent", now: "Now" };

export const URGENCY_WHAT: Readonly<Record<Urgency, string>> = {
  passive: "Passive: rests until it is filled or you cancel it, follows the touch, never crosses the spread.",
  normal: "Normal: a maker for up to 60 s, one tick inside the spread where there is room, moved as the best price moves. It takes what is left when the minute is up.",
  urgent: "Urgent: one tick in front of the touch. It takes what is left after 15 s, or as soon as the price moves 2 bps away.",
  now: "Now: a market order through the touch, within the slippage cap.",
};

/** The urgency a Maker order is sent with: the desk's own; a desk set to Now sends its makers Urgent (Now is the Taker). */
export function makerUrgency(pref: Urgency | undefined): Urgency {
  if (pref === "now") return "urgent";
  return pref === "passive" || pref === "normal" || pref === "urgent" ? pref : "normal";
}

/** The queue model's view of a resting order (`chases[].forecast`). */
export interface QueueForecast {
  ahead: number;
  trade_rate: number;
  cancel_rate: number;
  expected_s: number | null;
  median_s: number | null;
  behind_bps: number;
  vol_bps: number | null;
  p10: number;
  p30: number;
  p60: number;
}

/** What the urgency of a task needs of it: the fields a core of 1.2 does not send are absent. */
export interface UrgentTask {
  outcome: string | null;
  urgency?: Urgency;
  take_at_ms?: number | null;
  taking?: string | null;
  forecast?: QueueForecast | null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** "72% in 30 s": the chance of a complete fill, or null without a forecast. */
export function forecastText(forecast: QueueForecast | null | undefined): string | null {
  if (!forecast || !finite(forecast.p30)) return null;
  return `${Math.round(Math.max(0, Math.min(1, forecast.p30)) * 100)}% in 30 s`;
}

/** A time in seconds as a person reads it: "4 s", "25 s", "3 min". */
export function waitText(seconds: number): string {
  if (seconds < 9.5) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 90) return `${Math.round(seconds / 5) * 5} s`;
  return `${Math.round(seconds / 60)} min`;
}

/** The whole forecast, for a tooltip: an estimate, said as one. */
export function forecastTitle(forecast: QueueForecast | null | undefined): string {
  if (!forecast) return "No forecast yet: the order is not resting, or the desk has read too little of the tape.";
  const pct = (value: number) => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
  const half = finite(forecast.median_s) ? ` Half of such orders are filled within ${waitText(forecast.median_s)}.` : "";
  const behind = forecast.behind_bps > 0.05 ? ` It rests ${forecast.behind_bps.toFixed(1)} bps behind the best price.` : "";
  return `An estimate from the queue and the tape of the last minute: a complete fill within 10 s ${pct(forecast.p10)}, 30 s ${pct(forecast.p30)}, 60 s ${pct(forecast.p60)}.${half}${behind}`;
}

/** What a working task says of its urgency: "takes in 42 s", "taking", or null for a passive one (it never takes). */
export function takeText(task: UrgentTask, now: number): string | null {
  if (task.outcome) return null;
  if (task.taking) return "taking";
  if (!finite(task.take_at_ms)) return null;
  const left = Math.ceil((task.take_at_ms - now) / 1000);
  return left > 0 ? `takes in ${left} s` : "taking";
}

/** Whether what is left of a task can be taken now: it works and is not taking yet. */
export function canTake(task: UrgentTask): boolean {
  return !task.outcome && !task.taking;
}

/** The task a Take Now key acts on: the newest working Smart Maker of the market that is not taking yet. */
export function takeTarget<T extends UrgentTask & { id: number; coin: string }>(tasks: readonly T[] | undefined, coin: string): T | null {
  let best: T | null = null;
  for (const task of tasks ?? []) {
    if (task.coin !== coin || !canTake(task)) continue;
    if (!best || task.id > best.id) best = task;
  }
  return best;
}
