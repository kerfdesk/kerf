// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Pairs form's statistics (`/api/pairs/stats`): the request for an estimate and for the beta a
// pair trades, how the answer reads, and what a pair card says of its ratio and z-score. No DOM and
// no React in here, so it is tested on its own (tests/pair-stats.test.mjs).

import { fmtDuration, fmtPx, rounded } from "./format.ts";
import type { Pair, PairEntry, PairHedge, PairInterval, PairStats, PairZStats } from "./types";

export const STATS_INTERVALS: PairInterval[] = ["15m", "1h"];

/** The core's limits on the window of the statistics, in bars. */
export const MIN_BARS = 30;
export const MAX_BARS = 360;
export const DEFAULT_BARS = 168;

/** The statistics fields of the pair form, as typed. */
export interface StatsForm {
  interval: PairInterval;
  bars: string;
  hedge: PairHedge;
  beta: string;
}

/** Why the window cannot be asked for, or `null`. */
export function barsProblem(text: string): string | null {
  const bars = Number(text);
  return text.trim() !== "" && Number.isInteger(bars) && bars >= MIN_BARS && bars <= MAX_BARS ? null : `${MIN_BARS} to ${MAX_BARS} bars`;
}

/** The beta typed, `null` when empty or not above zero. */
export function betaOf(text: string): number | null {
  const beta = Number(text);
  return text.trim() !== "" && Number.isFinite(beta) && beta > 0 ? beta : null;
}

/**
 * The request of an estimate: the beta is the least-squares slope of the window, whatever the beta
 * field holds. Dollar-neutral builds the spread with 1.
 */
export function estimateRequest(legA: string, legB: string, form: StatsForm): Record<string, unknown> | null {
  if (!legA || !legB || legA === legB || barsProblem(form.bars)) return null;
  const base = { leg_a: legA, leg_b: legB, interval: form.interval, bars: Number(form.bars) };
  return form.hedge === "dollar_neutral" ? { ...base, hedge: "dollar_neutral" } : { ...base, hedge: "beta" };
}

/**
 * The request that keeps the pair's z-score: the statistics are built with the hedge the pair
 * trades (dollar-neutral, or exactly the beta in the field), or the card shows none. `null` when
 * there is no beta to build them with.
 */
export function tradedStatsRequest(legA: string, legB: string, form: StatsForm): Record<string, unknown> | null {
  if (!legA || !legB || legA === legB) return null;
  const bars = barsProblem(form.bars) ? DEFAULT_BARS : Number(form.bars);
  const base = { leg_a: legA, leg_b: legB, interval: form.interval, bars };
  if (form.hedge === "dollar_neutral") return { ...base, hedge: "dollar_neutral" };
  const beta = betaOf(form.beta);
  return beta == null ? null : { ...base, hedge: "beta", beta };
}

/** What the form sends of its beta: 1 for a dollar-neutral pair, else the field. */
export function betaSent(form: Pick<StatsForm, "hedge" | "beta">): number {
  return form.hedge === "dollar_neutral" ? 1 : (betaOf(form.beta) ?? 1);
}

/** An estimated beta as the field takes it: four decimals, no trailing zeros. */
export function betaText(beta: number): string {
  return String(Number(beta.toFixed(4)));
}

/** Why an estimated beta is no beta to trade with (`null`: usable). The core refuses a beta that is not above zero. */
export function betaWarning(beta: number): string | null {
  return beta > 0 ? null : `the estimated beta ${betaText(beta)} is not above zero: the legs did not move together over this window. Use dollar-neutral, or type a beta.`;
}

const signed = (value: number, digits: number) => `${rounded(value, digits) >= 0 ? "+" : ""}${rounded(value, digits).toFixed(digits)}`;

/** A z-score: "+1.84", or a dash. */
export function zText(z: number | null | undefined): string {
  return z == null || !Number.isFinite(z) ? "—" : signed(z, 2);
}

/** A funding rate, % a year: "+8.1% APR", or a dash. */
export function aprText(apr: number | null | undefined): string {
  return apr == null || !Number.isFinite(apr) ? "—" : `${signed(apr, 1)}% APR`;
}

/** Half-life in bars of the window's interval: "6.6 bars (6.6 h)", or "does not revert". */
export function halfLifeText(bars: number | null | undefined, interval: PairInterval): string {
  if (bars == null || !Number.isFinite(bars)) return "does not revert";
  const hours = interval === "1h" ? bars : bars / 4;
  return `${rounded(bars, 1).toFixed(1)} bars (${rounded(hours, 1).toFixed(1)} h)`;
}

/** The funding the pair collects for the direction chosen, from an estimate. */
export function statsFunding(stats: Pick<PairStats, "net_funding_apr_pct">, long: boolean): number | null {
  return long ? stats.net_funding_apr_pct.long_spread : stats.net_funding_apr_pct.short_spread;
}

export interface StatsRows {
  ratio: string;
  mean: string;
  beta: string;
  z: string;
  zNow: string;
  correlation: string;
  halfLife: string;
  funding: string;
  window: string;
}

/** An estimate as the form writes it, for the spread of the direction chosen. */
export function statsRows(stats: PairStats, long: boolean): StatsRows {
  return {
    ratio: fmtPx(stats.ratio),
    mean: fmtPx(stats.ratio_mean),
    beta: betaText(stats.beta),
    z: zText(stats.z),
    zNow: zText(stats.z_now),
    correlation: rounded(stats.correlation, 2).toFixed(2),
    halfLife: halfLifeText(stats.half_life_bars, stats.interval),
    funding: aprText(statsFunding(stats, long)),
    window: `${stats.points} ${stats.interval} bars`,
  };
}

/** How old the statistics behind a z-score are: "1h · 168 bars · 12m ago". */
export function zAgeText(z: PairZStats | null | undefined, now: number): string {
  if (!z) return "";
  return `${z.interval} · ${z.bars} bars · ${fmtDuration(Math.max(0, now - z.at_ms))} ago`;
}

export interface CardCells {
  ratio: string;
  z: string;
  /** what the z-score is built from, or why there is none */
  zTitle: string;
  funding: string;
}

/** What a pair card says of its ratio, z-score and combined funding. */
export function cardCells(pair: Pick<Pair, "ratio" | "z_score" | "z_stats" | "net_funding_apr_pct">, now: number): CardCells {
  const stats = pair.z_stats;
  return {
    ratio: pair.ratio == null ? "—" : fmtPx(pair.ratio),
    z: zText(pair.z_score),
    zTitle: stats
      ? `z-score of the spread at the current prices against the last statistics of these legs (${zAgeText(stats, now)}). Window mean ratio ${fmtPx(stats.mean_ratio)}, correlation ${rounded(stats.correlation, 2).toFixed(2)}, half-life ${halfLifeText(stats.half_life_bars, stats.interval)}.`
      : "no z-score: it needs statistics of these legs built with the beta this pair trades - compute them in the pair form (Estimate), or start a pair, which does it",
    funding: aprText(pair.net_funding_apr_pct),
  };
}

/** The entry mode a card shows: older cores send none, and a carry is always passive. */
export function entryOf(pair: Pick<Pair, "config">): PairEntry {
  return pair.config.kind === "carry" ? "passive" : (pair.config.entry ?? "passive");
}
