// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A chart that shows the spread of two markets instead of one: what is picked (the other market,
// the way the two are put together, the window of the Z-Score), the request that asks the desk for
// the synthetic bars, the candles made of its answer, the live bar between two fetches, the Z-Score
// of the closes and the requests that open and close the pair the chart stands for. No DOM and no
// React in here, so it is tested on its own (tests/spread.test.mjs).

import { CHART_SLOTS, type LayerPlot, type ScriptLayerData } from "./scriptChart.ts";
import type { Candle, CandleInterval, Pair } from "./types";
import { theme } from "./theme/theme.ts";

export type SpreadMode = "ratio" | "diff" | "basis_bps";

/** The spread a chart shows: the chart's own market is A, `legB` the other one. */
export interface SpreadConfig {
  legB: string;
  mode: SpreadMode;
  /** the weight of B in `diff` (A - beta x B); 1 otherwise */
  beta: number;
  /** the window of the Z-Score study, in bars; 0 is off */
  z: number;
}

export const SPREAD_MODES: readonly { value: SpreadMode; label: string; title: string }[] = [
  { value: "ratio", label: "A / B", title: "the ratio of the two prices (HYPE/SOL)" },
  { value: "diff", label: "A - β·B", title: "A less beta times B, in price (ETH - 0.05 x BTC)" },
  { value: "basis_bps", label: "Basis", title: "a perp against its spot pair: (A - B) / B in basis points" },
];

export const Z_DEFAULT = 50;
export const Z_MIN = 5;
export const Z_MAX = 500;
/** The bars a spread chart asks for: as many as a chart holds. */
export const SPREAD_BARS = 360;
/** A closed bar is final on the exchange this long after it ended. */
export const SETTLE_MS = 2_500;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The value of the spread of two prices, as the desk's core makes it. NaN when it has none. */
export function spreadOf(mode: SpreadMode, beta: number, a: number, b: number): number {
  const value = mode === "ratio" ? a / b : mode === "diff" ? a - beta * b : ((a - b) / b) * 10_000;
  return Number.isFinite(value) ? value : NaN;
}

export function isSpreadMode(value: unknown): value is SpreadMode {
  return value === "ratio" || value === "diff" || value === "basis_bps";
}

/** The spreads of the four charts as remembered; whatever does not read as one is left out. */
export function parseSpreads(text: string | null | undefined): (SpreadConfig | null)[] {
  let raw: unknown = [];
  try {
    raw = JSON.parse(text || "[]");
  } catch {
    raw = [];
  }
  const list = Array.isArray(raw) ? raw : [];
  return Array.from({ length: CHART_SLOTS }, (_, i) => {
    const item = list[i];
    if (!isObject(item) || typeof item.legB !== "string" || item.legB === "" || item.legB.length > 40 || !isSpreadMode(item.mode)) return null;
    const beta = typeof item.beta === "number" && Number.isFinite(item.beta) && item.beta > 0 && item.beta <= 1e6 ? item.beta : 1;
    const z = typeof item.z === "number" && Number.isFinite(item.z) ? (item.z >= Z_MIN && item.z <= Z_MAX ? Math.round(item.z) : 0) : 0;
    return { legB: item.legB, mode: item.mode, beta: item.mode === "diff" ? beta : 1, z };
  });
}

export function formatSpreads(list: readonly (SpreadConfig | null)[]): string {
  return JSON.stringify(Array.from({ length: CHART_SLOTS }, (_, i) => list[i] ?? null));
}

/** The spreads with chart `index` set to `config` (null: that chart shows one market again). */
export function withSpread(list: readonly (SpreadConfig | null)[], index: number, config: SpreadConfig | null): (SpreadConfig | null)[] {
  return Array.from({ length: CHART_SLOTS }, (_, i) => (i === index ? config : (list[i] ?? null)));
}

/** The `spread` of `POST /api/script/bars`, `/run` and `/backtest`. */
export function spreadBody(config: SpreadConfig): { leg_b: string; mode: SpreadMode; beta?: number } {
  return config.mode === "diff" ? { leg_b: config.legB, mode: config.mode, beta: config.beta } : { leg_b: config.legB, mode: config.mode };
}

/** What a chart's scripts and drawings are filed under: one key for one spread of two markets. */
export function spreadKey(coinA: string, config: SpreadConfig): string {
  return `spread:${coinA}~${config.legB}:${config.mode}${config.mode === "diff" ? `:${config.beta}` : ""}`;
}

/** The spread as a chart names it: "ETH / BTC", "ETH - 0.05 x BTC", "ETH basis vs ETH/USDC". */
export function spreadName(nameA: string, nameB: string, config: Pick<SpreadConfig, "mode" | "beta">): string {
  if (config.mode === "ratio") return `${nameA} / ${nameB}`;
  if (config.mode === "diff") return config.beta === 1 ? `${nameA} - ${nameB}` : `${nameA} - ${config.beta} x ${nameB}`;
  return `${nameA} basis vs ${nameB}`;
}

/** Why a spread cannot be drawn, in the words of the page, or null. The core checks again. */
export function spreadProblem(coinA: string, config: SpreadConfig, markets: { isSpot(coin: string): boolean | null }): string | null {
  if (!coinA) return "no market";
  if (config.legB === coinA) return "a spread needs two different markets";
  const a = markets.isSpot(coinA);
  const b = markets.isSpot(config.legB);
  if (b === null) return `${config.legB} is not a market on this network`;
  if (config.mode === "basis_bps") {
    if (a === true) return "the basis is a perp against its spot pair: A is the perp";
    if (b !== true) return "the basis is a perp against its spot pair: B is the spot pair";
  } else if (a === true || b === true) return "a ratio or a difference is of two perps; a perp and its spot pair is the basis";
  if (config.mode === "diff" && !(config.beta > 0)) return "beta is a positive number";
  return null;
}

// ---- the bars ----

/** `POST /api/script/bars` for a spread: the bars both markets have, the values of the spread. */
export interface SpreadAnswer {
  time: number[];
  open: (number | null)[];
  high: (number | null)[];
  low: (number | null)[];
  close: (number | null)[];
  market?: { name?: string; taker_bps?: number; spread?: { leg_a: string; leg_b: string; mode: SpreadMode; beta: number } };
  /** how many bars have closed: the last one may still be forming */
  closed?: number;
}

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** The bars of an answer as candles, oldest first; a bar the desk could not make a value of is left out. A spread has no volume. */
export function spreadCandles(answer: SpreadAnswer | null | undefined): Candle[] {
  const times = Array.isArray(answer?.time) ? (answer as SpreadAnswer).time : [];
  const out: Candle[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    const o = answer?.open?.[i];
    const h = answer?.high?.[i];
    const l = answer?.low?.[i];
    const c = answer?.close?.[i];
    if (!finite(t) || !finite(o) || !finite(h) || !finite(l) || !finite(c)) continue;
    if (out.length > 0 && t <= out[out.length - 1].t) continue;
    out.push({ t, o, h, l, c, v: 0, n: 0 });
  }
  return out;
}

const SPAN_MS: Record<CandleInterval, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

/** The candle list with its forming bar moved to the spread of the live prices: the fetched bars change once per closed bar, the last one follows the market. */
export function withLiveBar(candles: Candle[], interval: CandleInterval, now: number, live: number): Candle[] {
  const last = candles[candles.length - 1];
  if (!last || !Number.isFinite(live) || last.t + SPAN_MS[interval] <= now || last.t > now) return candles;
  if (last.c === live) return candles;
  return [...candles.slice(0, -1), { ...last, c: live, h: Math.max(last.h, live), l: Math.min(last.l, live) }];
}

/** When the bars are asked again: a moment after the forming bar closes. */
export function nextRefresh(candles: readonly Candle[], interval: CandleInterval, now: number): number {
  const span = SPAN_MS[interval];
  const last = candles[candles.length - 1];
  const closes = last && last.t + span > now ? last.t + span : (Math.floor(now / span) + 1) * span;
  return Math.max(500, closes + SETTLE_MS - now);
}

// ---- the Z-Score ----

/** Z-Score of the closes: how many standard deviations a close is from the mean of the last `window` closes (itself included). Nothing before a full window, and nothing where the window is flat. */
export function zScore(candles: readonly { c: number }[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array<number | null>(candles.length).fill(null);
  const size = Math.round(window);
  if (!(size >= 2)) return out;
  for (let i = size - 1; i < candles.length; i += 1) {
    let sum = 0;
    for (let j = i - size + 1; j <= i; j += 1) sum += candles[j].c;
    const mean = sum / size;
    let squares = 0;
    for (let j = i - size + 1; j <= i; j += 1) squares += (candles[j].c - mean) ** 2;
    const deviation = Math.sqrt(squares / size);
    out[i] = deviation > 1e-12 * Math.max(1, Math.abs(mean)) ? (candles[i].c - mean) / deviation : null;
  }
  return out;
}

/** The Z-Score as a pane under the chart, with its two lines at plus and minus 2. Null when it is off. */
export function zLayer(candles: readonly { c: number }[], window: number): ScriptLayerData | null {
  if (!(window >= Z_MIN)) return null;
  const values = zScore(candles, window);
  const plots: LayerPlot[] = [
    { kind: "line", name: "Z", color: theme.color("series-sand"), values },
    { kind: "band", name: "±2", color: theme.color("band-line"), values: candles.map(() => 2), lower: candles.map(() => -2) },
  ];
  return { uid: "zscore", name: `Z-Score ${Math.round(window)}`, pane: "below", hidden: false, plots, markers: [], shadeUntil: null, note: null, error: null, busy: false };
}

// ---- the pair behind the chart ----

/** Why a pair cannot be opened from this chart, or null: a perp and its spot pair are a carry, not a pair of two perps. */
export function pairProblem(config: SpreadConfig): string | null {
  return config.mode === "basis_bps" ? "the basis is a perp against its spot pair: open a carry in the Pairs tab" : null;
}

/** The hedge a chart's spread asks for: a ratio is dollar-neutral, a difference's weight of B (in price) as a share of A's notional at the prices of the moment. */
export function chartHedge(config: SpreadConfig, midA: number, midB: number): { hedge: "beta" | "dollar_neutral"; beta: number } | null {
  if (config.mode === "ratio") return { hedge: "dollar_neutral", beta: 1 };
  if (config.mode === "diff") {
    const beta = (config.beta * midB) / midA;
    return Number.isFinite(beta) && beta > 0 ? { hedge: "beta", beta: Math.round(beta * 1e6) / 1e6 } : null;
  }
  return null;
}

/** The knobs of a pair opened from a chart that the Pairs tab sets itself, with its own starting values. */
export interface PairKnobs {
  tpPct: number;
  slPct: number;
  slippageBps: number;
  sliceUsd: number | null;
  closeMode: "maker" | "taker";
}

export const PAIR_KNOBS: PairKnobs = { tpPct: 0.5, slPct: 0.5, slippageBps: 10, sliceUsd: 250, closeMode: "maker" };

/** The body of `POST /api/pairs/start` for the chart's spread: long spread buys A and sells B, short spread the reverse. */
export function pairOpenBody(config: SpreadConfig, coinA: string, longSpread: boolean, usdPerLeg: number, hedge: { hedge: "beta" | "dollar_neutral"; beta: number }, knobs: PairKnobs = PAIR_KNOBS): Record<string, unknown> {
  return {
    kind: "spread",
    leg_a: coinA,
    leg_b: config.legB,
    long_spread: longSpread,
    usd_per_leg: Math.floor(usdPerLeg * 100) / 100,
    beta: hedge.beta,
    entry: "passive",
    hedge: hedge.hedge,
    tp_pct: knobs.tpPct > 0 ? knobs.tpPct : null,
    sl_pct: knobs.slPct > 0 ? knobs.slPct : null,
    hedge_slippage_bps: knobs.slippageBps,
    slice_usd: knobs.sliceUsd,
    close_mode: knobs.closeMode,
    shield_enabled: true,
    funding_guard: null,
  };
}

/** The pair open (or opening) on the chart's two markets, if there is one. */
export function openPairOf(pairs: readonly Pair[] | undefined, coinA: string, legB: string): Pair | undefined {
  return (pairs ?? []).find((pair) => (pair.state === "open" || pair.state === "opening") && (pair.config.kind ?? "spread") === "spread" && pair.config.leg_a === coinA && pair.config.leg_b === legB);
}

/** Where the pair entered on the chart's own scale: the spread of the average prices of its two legs. Null while a leg has not filled. */
export function pairEntryLevel(pair: Pick<Pair, "leg_a" | "leg_b">, config: Pick<SpreadConfig, "mode" | "beta">): number | null {
  const a = pair.leg_a.entry_px;
  const b = pair.leg_b.entry_px;
  if (a == null || b == null || !(a > 0) || !(b > 0)) return null;
  const level = spreadOf(config.mode, config.beta, a, b);
  return Number.isFinite(level) ? level : null;
}

/** The body of `POST /api/pairs/close`. */
export function pairCloseBody(pair: Pick<Pair, "id">, mode: "maker" | "taker"): { id: number; mode: "maker" | "taker" } {
  return { id: pair.id, mode };
}

/** What the order is of a pair at the chart: "LONG spread: buys ETH, sells BTC". */
export function pairSideText(longSpread: boolean, nameA: string, nameB: string): string {
  return longSpread ? `LONG spread: buys ${nameA}, sells ${nameB}` : `SHORT spread: sells ${nameA}, buys ${nameB}`;
}
