// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The derivative panes under the price: open interest and its change, the funding rate, the basis of
// a perp against its spot pair and the gap between the mark and the oracle. Every value comes from
// `POST /api/script/bars` (open interest, mark and oracle from the desk's own recording, sampled
// every 5 s and the last sample of a bar kept; funding as Hyperliquid settled it; the basis as the
// core computes it over the two markets' candles) and from the live funding of the market. A bar
// the desk did not record has no value: nothing is invented. No DOM and no React in here, so it is
// tested on its own (tests/derivatives.test.mjs).

import { clockText } from "./scriptChart.ts";
import type { Market } from "./types";

export type DerivId = "oi" | "funding" | "oifund" | "basis" | "markOracle";

/** One value per candle of the chart; null where there is none. */
export type Values = (number | null)[];

/** What `POST /api/script/bars` answers, as far as the panes read it. A series the desk has nothing for is an empty list. */
export interface BarsAnswer {
  time: number[];
  open?: (number | null)[];
  high?: (number | null)[];
  low?: (number | null)[];
  close?: (number | null)[];
  oi?: (number | null)[];
  funding?: (number | null)[];
  mark?: (number | null)[];
  oracle?: (number | null)[];
  market?: { spot?: boolean; recorded?: null | { intervals?: [number, number][]; flow_bars?: number; context_bars?: number }; spread?: { leg_b?: string; mode?: string } };
  closed?: number;
}

export const DERIVS: readonly { id: DerivId; label: string; title: string }[] = [
  { id: "oi", label: "OI + ΔOI", title: "open interest (line) and its change from bar to bar (bars), from the desk's own recording: nothing where it did not record" },
  { id: "funding", label: "Funding", title: "the funding rate Hyperliquid settled each hour (bps per hour), and the rate predicted for the hour in progress as the last value" },
  { id: "oifund", label: "OI + Funding", title: "open interest (line) and the funding rate Hyperliquid settled each hour (bars) in one pane, the last bar being the rate predicted for the hour in progress: from the desk's own recording and Hyperliquid's settled rates, nothing where there is none" },
  { id: "basis", label: "Basis", title: "a perp against its spot pair on Hyperliquid, (perp - spot) / spot in bps, from the two markets' candles" },
  { id: "markOracle", label: "Mark - oracle", title: "the gap between the mark price and the oracle price in bps, from the desk's own recording: nothing where it did not record" },
];

/** The panes that are switched on. */
export type DerivChoice = Record<DerivId, boolean>;

export const NO_DERIVS: DerivChoice = { oi: false, funding: false, oifund: false, basis: false, markOracle: false };

/** The panes of the choice, in the order they stand under the candles. */
export function derivOrder(choice: DerivChoice): DerivId[] {
  return DERIVS.filter((deriv) => choice[deriv.id]).map((deriv) => deriv.id);
}

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** The values of an answer's series at the candles' open times: a candle the answer lacks, or a gap in it, has none. */
export function alignValues(time: readonly number[], values: readonly (number | null)[] | undefined, candles: readonly { t: number }[]): Values {
  const out: Values = new Array<number | null>(candles.length).fill(null);
  if (!values || values.length === 0 || time.length === 0) return out;
  const at = new Map<number, number>();
  time.forEach((t, i) => at.set(t, i));
  candles.forEach((candle, i) => {
    const index = at.get(candle.t);
    const value = index === undefined ? null : values[index];
    out[i] = finite(value) ? value : null;
  });
  return out;
}

/** The change of a series from one bar to the next. A bar with no value, or one after a bar with none, has no change. */
export function changes(values: Values): Values {
  return values.map((value, i) => (i > 0 && finite(value) && finite(values[i - 1]) ? value - (values[i - 1] as number) : null));
}

/** (mark - oracle) / oracle in bps for each bar that has both. */
export function markOracleBps(mark: Values, oracle: Values): Values {
  return mark.map((m, i) => {
    const o = oracle[i];
    return finite(m) && finite(o) && o > 0 ? ((m - o) / o) * 10_000 : null;
  });
}

/** An hourly funding rate (a fraction) in bps per hour. */
export function fundingBps(rate: number): number {
  return rate * 10_000;
}

/** An hourly funding rate (a fraction) as a yearly rate in percent: paid every hour, not compounded. */
export function fundingApr(rate: number): number {
  return rate * 24 * 365 * 100;
}

/** The funding panes' values: each bar's settled rate in bps per hour, and the live rate of the market in place of the last bar's. */
export function fundingValues(settled: Values, predicted: number | null | undefined): { values: Values; predicted: number | null } {
  const values = settled.map((rate) => (finite(rate) ? fundingBps(rate) : null));
  const live = finite(predicted) ? fundingBps(predicted) : null;
  if (live !== null && values.length > 0) values[values.length - 1] = live;
  return { values, predicted: live };
}

/** The first candle (open time, ms) of the chart that has a value; null when none has. */
export function firstValue(values: Values, candles: readonly { t: number }[]): number | null {
  for (let i = 0; i < values.length; i++) if (finite(values[i])) return candles[i]?.t ?? null;
  return null;
}

/** The spot pair of a perp: the spot market the desk links to it (`carry_perp`). Null when there is none. */
export function spotPairOf(markets: readonly Pick<Market, "coin" | "kind" | "carry_perp">[], perp: string): string | null {
  const found = markets.find((market) => market.kind === "spot" && market.carry_perp === perp);
  return found ? found.coin : null;
}

/** What a pane says under its name about where its values come from, and whether that is a warning. */
export interface DerivNote {
  text: string;
  warn: boolean;
}

export interface NoteInput {
  /** the market is a spot pair */
  spot: boolean;
  /** the first candle that has a value, null when none has */
  from: number | null;
  last: number;
  /** the desk's recording is on (null: not known) */
  recording: boolean | null;
  /** the perp's spot pair (the basis) */
  pair: string | null;
  pairName?: string;
  /** the answer is still on its way */
  loading: boolean;
  error: string | null;
}

/** The note under a pane's name: where the recording covers it, or why there is nothing. */
export function derivNote(id: DerivId, input: NoteInput): DerivNote {
  const { spot, from, last, recording } = input;
  if (input.error) return { text: input.error, warn: true };
  if (id === "basis") {
    if (spot) return { text: "a spot pair has no basis: pick its perp", warn: false };
    if (!input.pair) return { text: "no spot pair on Hyperliquid", warn: false };
    if (input.loading && from === null) return { text: "reading the candles…", warn: false };
    return { text: from === null ? `no bars in common with ${input.pairName ?? input.pair}` : `perp vs ${input.pairName ?? input.pair}, from the candles of both`, warn: from === null };
  }
  if (id === "oifund") {
    if (spot) return { text: "a spot pair has no open interest or funding", warn: false };
    if (input.loading && from === null) return { text: "reading the recording and the funding…", warn: false };
    if (from === null) return { text: "OI not recorded: start the recording in SETUP; funding is Hyperliquid's settled rates", warn: true };
    return { text: `OI recorded from ${clockText(from, last)}; funding settled hourly, the last bar is the predicted rate${recording === false ? " (the recording is off)" : ""}`, warn: recording === false };
  }
  if (id === "funding") {
    if (spot) return { text: "a spot pair has no funding", warn: false };
    if (input.loading && from === null) return { text: "reading the funding…", warn: false };
    return { text: from === null ? "Hyperliquid has no funding history for these bars" : "settled hourly rates; the last value is the rate predicted for this hour", warn: from === null };
  }
  const name = id === "oi" ? "OI" : "mark - oracle";
  if (id === "markOracle" && spot) return { text: "a spot pair has no oracle", warn: false };
  if (id === "oi" && spot) return { text: "a spot pair has no open interest", warn: false };
  if (input.loading && from === null) return { text: "reading the recording…", warn: false };
  if (from === null) return { text: `${name} not recorded: start the recording in SETUP`, warn: true };
  return { text: `${name} recorded from ${clockText(from, last)}${recording === false ? " (the recording is off)" : ""}`, warn: recording === false };
}

/** How the value of a funding bar reads in the pane's label: "0.125 bps/h · 10.9% APR" with a sign. */
export function fundingText(bps: number, predicted = false): string {
  const apr = fundingApr(bps / 10_000);
  const sign = (value: number) => (value > 0 ? "+" : value < 0 ? "-" : "");
  const rate = Math.abs(bps) >= 100 ? Math.abs(bps).toFixed(0) : Math.abs(bps) >= 1 ? Math.abs(bps).toFixed(2) : Math.abs(bps).toFixed(3);
  return `${sign(Number(rate) === 0 ? 0 : bps)}${rate} bps/h · ${sign(Number(Math.abs(apr).toFixed(1)) === 0 ? 0 : apr)}${Math.abs(apr).toFixed(1)}% APR${predicted ? " (predicted)" : ""}`;
}

/** A size (coins) in the pane's label: 3 significant figures with a K / M suffix. */
export function amountText(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 100) return `${sign}${abs.toFixed(0)}`;
  if (abs >= 1) return `${sign}${abs.toFixed(2)}`;
  return `${sign}${abs.toPrecision(2)}`;
}

/** A change of size with its sign. */
export function signedAmount(value: number): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : ""}${amountText(value)}`;
}

/** Basis points with their sign, one decimal below 100 bps. */
export function bpsText(value: number): string {
  const abs = Math.abs(value);
  const text = abs >= 100 ? abs.toFixed(0) : abs.toFixed(abs >= 10 ? 1 : 2);
  return `${Number(text) === 0 ? "" : value > 0 ? "+" : "-"}${text} bps`;
}
