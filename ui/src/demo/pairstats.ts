// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Statistics of two markets traded as a pair, on the sandbox's own candle closes: the least-squares
// beta of their log returns, the correlation, the spread ln(a) - h ln(b), its z-score and the
// half-life of a fitted AR(1). The desk core computes the same numbers from Hyperliquid's candles.
// No DOM, erasable TypeScript only.

/** Fewer common closes than this say nothing about a spread. */
export const MIN_POINTS = 30;

export interface Close {
  t: number;
  c: number;
}

export interface Stats {
  points: number;
  from_ms: number;
  to_ms: number;
  ratio: number;
  ratio_mean: number;
  beta: number;
  correlation: number;
  hedge: number;
  spread_mean: number;
  spread_std: number;
  z: number;
  half_life_bars: number | null;
}

const mean = (values: number[]): number => values.reduce((sum, v) => sum + v, 0) / values.length;

/** The closes both markets have at the same time. */
function align(a: readonly Close[], b: readonly Close[]): [number, number, number][] {
  const good = (px: number) => Number.isFinite(px) && px > 0;
  const byTime = new Map(b.map((close) => [close.t, close.c] as const));
  const out: [number, number, number][] = [];
  for (const close of a) {
    const other = byTime.get(close.t);
    if (other !== undefined && good(close.c) && good(other)) out.push([close.t, close.c, other]);
  }
  return out;
}

/**
 * The statistics of the pair; `hedge` is the h of the spread (`null`: the estimated beta).
 * Throws an Error with the reason when the window cannot say anything.
 */
export function pairStats(a: readonly Close[], b: readonly Close[], hedge: number | null): Stats {
  const points = align(a, b);
  const n = points.length;
  if (n < MIN_POINTS) throw new Error(`${n} candles of the two markets line up, at least ${MIN_POINTS} are needed`);
  const la = points.map((p) => Math.log(p[1]));
  const lb = points.map((p) => Math.log(p[2]));
  const ra = la.slice(1).map((v, i) => v - la[i]);
  const rb = lb.slice(1).map((v, i) => v - lb[i]);
  const ma = mean(ra);
  const mb = mean(rb);
  const dof = ra.length - 1;
  const cov = ra.reduce((sum, x, i) => sum + (x - ma) * (rb[i] - mb), 0) / dof;
  const varA = ra.reduce((sum, x) => sum + (x - ma) ** 2, 0) / dof;
  const varB = rb.reduce((sum, y) => sum + (y - mb) ** 2, 0) / dof;
  if (!(varB > 0) || !(varA > 0)) throw new Error("one of the markets did not move over the window: no hedge ratio");
  const beta = cov / varB;
  const correlation = Math.max(-1, Math.min(1, cov / Math.sqrt(varA * varB)));
  const h = hedge ?? beta;
  if (!Number.isFinite(h)) throw new Error("the hedge ratio is not a number");
  const spread = la.map((x, i) => x - h * lb[i]);
  const spreadMean = mean(spread);
  const spreadStd = Math.sqrt(spread.reduce((sum, s) => sum + (s - spreadMean) ** 2, 0) / (n - 1));
  if (!(spreadStd > 0)) throw new Error("the spread did not move over the window");
  const deviation = spread.map((s) => s - spreadMean);
  let lagged = 0;
  let cross = 0;
  for (let i = 0; i < n - 1; i += 1) {
    lagged += deviation[i] * deviation[i];
    cross += deviation[i] * deviation[i + 1];
  }
  const phi = cross / lagged;
  return {
    points: n,
    from_ms: points[0][0],
    to_ms: points[n - 1][0],
    ratio: points[n - 1][1] / points[n - 1][2],
    ratio_mean: Math.exp(mean(la.map((x, i) => x - lb[i]))),
    beta,
    correlation,
    hedge: h,
    spread_mean: spreadMean,
    spread_std: spreadStd,
    z: (spread[n - 1] - spreadMean) / spreadStd,
    half_life_bars: phi > 0 && phi < 1 ? Math.log(0.5) / Math.log(phi) : null,
  };
}

/** The z-score of the spread at these prices, against the window's mean and spread. */
export function zAt(stats: Pick<Stats, "hedge" | "spread_mean" | "spread_std">, midA: number, midB: number): number | null {
  if (!(midA > 0 && midB > 0 && Number.isFinite(midA) && Number.isFinite(midB))) return null;
  return (Math.log(midA) - stats.hedge * Math.log(midB) - stats.spread_mean) / stats.spread_std;
}

/**
 * What a pair collects in funding per year on leg A's notional, in percent: long A / short B
 * receives B's rate (times the hedge) and pays A's; a short spread is the reverse. Rates are hourly
 * fractions.
 */
export function netFundingApr(longSpread: boolean, beta: number, fundingA: number, fundingB: number): number {
  const hourly = longSpread ? beta * fundingB - fundingA : fundingA - beta * fundingB;
  return hourly * 24 * 365 * 100;
}
