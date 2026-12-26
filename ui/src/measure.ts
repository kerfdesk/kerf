// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Measure tool: drag from one point of the chart to another and read the move in price, percent, basis points,
// candles and time. No DOM and no React in here, so it is tested on its own (tests/measure.test.mjs).

export interface MeasurePoint {
  t: number;
  px: number;
}

export interface Measurement {
  /** b less a, in price units, and as a fraction of a's price */
  dPx: number;
  pct: number;
  bps: number;
  /** whole candles between the two points (signed with the time) and the time between them, ms */
  bars: number;
  ms: number;
  up: boolean;
}

export function measure(a: MeasurePoint, b: MeasurePoint, barMs: number): Measurement {
  const dPx = b.px - a.px;
  const fraction = a.px > 0 ? dPx / a.px : 0;
  const ms = b.t - a.t;
  return { dPx, pct: fraction * 100, bps: fraction * 10_000, bars: barMs > 0 ? Math.round(ms / barMs) : 0, ms, up: dPx >= 0 };
}

const sign = (value: number) => (value > 0 ? "+" : value < 0 ? "-" : "");

/** "1h 05m", "45m", "30s", "2d 3h": the length of a span, unsigned. */
export function spanText(ms: number): string {
  const total = Math.abs(ms) / 1000;
  if (total < 60) return `${Math.round(total)}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** The lines of the readout: the move in price and percent, in bps, and the length. `fmtPx` writes a price difference on the market's grid. */
export function measureLines(m: Measurement, fmtDelta: (abs: number) => string): string[] {
  const pct = Math.abs(m.pct) >= 100 ? Math.abs(m.pct).toFixed(0) : Math.abs(m.pct).toFixed(2);
  const bps = Math.abs(m.bps) >= 1000 ? Math.abs(m.bps).toFixed(0) : Math.abs(m.bps).toFixed(1);
  return [`${sign(m.dPx)}${fmtDelta(Math.abs(m.dPx))} (${sign(m.pct)}${pct}%)`, `${sign(m.bps)}${bps} bps`, `${Math.abs(m.bars)} bar${Math.abs(m.bars) === 1 ? "" : "s"} · ${spanText(m.ms)}`];
}
