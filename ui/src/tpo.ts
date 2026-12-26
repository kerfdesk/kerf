// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// TPO (market profile): for each session (a UTC day) the thirty-minute periods, each one a letter,
// laid on the price rows they traded in. From the rows come the point of control (the row with the
// most letters), the 70% value area, the initial balance (the first hour), single prints (rows
// with one letter), poor highs and lows (two or more letters at the extreme) and the naked points
// of control of earlier sessions. The periods are folded from the highs and lows of candles of 30
// minutes or finer: the high and the low of a thirty-minute period are the same whatever candles
// they are read from. No DOM and no React in here, so it is tested on its own (tests/tpo.test.mjs).

import { pocIndex, valueArea } from "./flow.ts";

export const TPO_PERIOD_MS = 1_800_000;
export const SESSION_MS = 86_400_000;
/** the initial balance: the first hour of the session */
export const IB_MS = 3_600_000;

/** The most price rows one session may have: a finer bucket than this is not built. */
const MAX_ROWS = 4_000;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** The letter of the n-th period of a session (A for the first); the 53rd starts over. */
export function letterOf(index: number): string {
  return LETTERS[((index % LETTERS.length) + LETTERS.length) % LETTERS.length];
}

/** Whether candles of this width (ms) can be folded into thirty-minute periods. */
export function fineEnough(interval: number): boolean {
  return interval > 0 && interval <= TPO_PERIOD_MS && TPO_PERIOD_MS % interval === 0;
}

/** One period: the high and the low it traded, its start (ms) on the thirty-minute grid. */
export interface Period {
  t: number;
  high: number;
  low: number;
}

/**
 * The periods of a list of candles (any order, any mix of sources): a period's high is the highest
 * high of the candles in it and its low the lowest low. Candles with no usable high and low are
 * left out. Oldest period first.
 */
export function foldPeriods(candles: readonly { t: number; h: number; l: number }[], period = TPO_PERIOD_MS): Period[] {
  const periods = new Map<number, Period>();
  for (const candle of candles) {
    if (!Number.isFinite(candle.t) || !Number.isFinite(candle.h) || !Number.isFinite(candle.l) || candle.l > candle.h || !(candle.l > 0)) continue;
    const t = Math.floor(candle.t / period) * period;
    const held = periods.get(t);
    if (held) {
      held.high = Math.max(held.high, candle.h);
      held.low = Math.min(held.low, candle.l);
    } else periods.set(t, { t, high: candle.h, low: candle.l });
  }
  return [...periods.values()].sort((a, b) => a.t - b.t);
}

/** One price row of a session. */
export interface TpoRow {
  /** the lower edge of the row */
  level: number;
  /** how many periods traded in it */
  count: number;
  /** their positions in the session (0 is the first period), oldest first */
  periods: number[];
}

export interface TpoSession {
  /** the session's start and end, ms */
  start: number;
  end: number;
  bucket: number;
  /** the periods that traded in the session, oldest first */
  periods: Period[];
  /** lowest price first, every row between the lowest and the highest traded one */
  rows: TpoRow[];
  high: number;
  low: number;
  /** the number of letters in all */
  total: number;
  /** the row of the point of control, and its price (the middle of the row) */
  pocRow: number;
  poc: number;
  /** the lower edge of the lowest row of the value area, the upper edge of its highest */
  valueLow: number;
  valueHigh: number;
  /** the highest high and lowest low of the first hour; null when the session's first period is missing */
  ib: { high: number; low: number } | null;
  /** runs of rows with a single letter, as row indices (ends inclusive) */
  singles: { from: number; to: number }[];
  poorHigh: boolean;
  poorLow: boolean;
  /** the session's first period is missing from the data: what is drawn starts late */
  late: boolean;
  /** the session is over */
  complete: boolean;
}

const round9 = (value: number) => Math.round(value * 1e9) / 1e9;

/**
 * The profile of one session from its periods. Null with no periods or when `bucket` would give
 * more rows than a session may have.
 */
export function buildSession(periods: readonly Period[], start: number, bucket: number, now = 0): TpoSession | null {
  if (!(bucket > 0)) return null;
  const inside = periods.filter((p) => p.t >= start && p.t < start + SESSION_MS).sort((a, b) => a.t - b.t);
  if (inside.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of inside) {
    lo = Math.min(lo, Math.floor(p.low / bucket + 1e-9));
    hi = Math.max(hi, Math.floor(p.high / bucket + 1e-9));
  }
  if (hi - lo + 1 > MAX_ROWS) return null;
  const rows: TpoRow[] = [];
  for (let key = lo; key <= hi; key++) rows.push({ level: round9(key * bucket), count: 0, periods: [] });
  let total = 0;
  for (const p of inside) {
    const index = Math.round((p.t - start) / TPO_PERIOD_MS);
    const from = Math.floor(p.low / bucket + 1e-9) - lo;
    const to = Math.floor(p.high / bucket + 1e-9) - lo;
    for (let r = from; r <= to; r++) {
      rows[r].count += 1;
      rows[r].periods.push(index);
      total += 1;
    }
  }
  const counts = rows.map((row) => row.count);
  const pocRow = pocIndex(counts);
  const area = valueArea(counts, pocRow, 0.7);
  const first = inside[0];
  const late = first.t !== start;
  const firstHour = inside.filter((p) => p.t < start + IB_MS);
  const ib = !late && firstHour.length > 0 ? { high: Math.max(...firstHour.map((p) => p.high)), low: Math.min(...firstHour.map((p) => p.low)) } : null;
  const singles: { from: number; to: number }[] = [];
  for (let r = 0; r < rows.length; r++) {
    if (rows[r].count !== 1) continue;
    const last = singles[singles.length - 1];
    if (last && last.to === r - 1) last.to = r;
    else singles.push({ from: r, to: r });
  }
  return {
    start,
    end: start + SESSION_MS,
    bucket,
    periods: inside,
    rows,
    high: Math.max(...inside.map((p) => p.high)),
    low: Math.min(...inside.map((p) => p.low)),
    total,
    pocRow,
    poc: round9(rows[pocRow].level + bucket / 2),
    valueLow: rows[area.low].level,
    valueHigh: round9(rows[area.high].level + bucket),
    ib,
    singles,
    poorHigh: rows[rows.length - 1].count >= 2,
    poorLow: rows[0].count >= 2,
    late,
    complete: now > 0 && start + SESSION_MS <= now,
  };
}

/** The sessions of a list of periods, oldest first. */
export function buildSessions(periods: readonly Period[], bucket: number, now = 0): TpoSession[] {
  const starts = new Set<number>();
  for (const p of periods) starts.add(Math.floor(p.t / SESSION_MS) * SESSION_MS);
  const out: TpoSession[] = [];
  for (const start of [...starts].sort((a, b) => a - b)) {
    const session = buildSession(periods, start, bucket, now);
    if (session) out.push(session);
  }
  return out;
}

/** The point of control of an earlier session no later period has traded through. */
export interface NakedPoc {
  /** the session it belongs to */
  start: number;
  /** where the ray starts: the end of the session */
  from: number;
  px: number;
}

/**
 * The naked points of control: of the sessions that are over and whose first period is there, those
 * whose price (the middle of the point of control's row) no period after the session has traded
 * through. The newest `keep` of them, oldest first.
 */
export function nakedPocs(sessions: readonly TpoSession[], periods: readonly Period[], keep = 8): NakedPoc[] {
  const out: NakedPoc[] = [];
  for (const session of sessions) {
    if (!session.complete || session.late) continue;
    const touched = periods.some((p) => p.t >= session.end && p.low <= session.poc && p.high >= session.poc);
    if (!touched) out.push({ start: session.start, from: session.end, px: session.poc });
  }
  return out.slice(-keep);
}

// Where the periods come from: Hyperliquid's own thirty-minute candles, asked for as soon as a chart
// of any market is open (`POST /api/script/bars`), so the profile is there on a cold start and does
// not wait for the chart's candles or depend on their width. The chart's own candles of 30 minutes
// or finer add to the periods in progress.

/** The candle width the TPO reads: the width of a period, so no folding is needed. */
export const TPO_BAR_INTERVAL = "30m" as const;

/** How many 30-minute bars it reads: about eight days, enough for the naked points of control of the sessions before. */
export const TPO_BARS = 400;

/** The request for a market's periods. */
export function tpoBarsRequest(coin: string): { coin: string; interval: typeof TPO_BAR_INTERVAL; bars: number } {
  return { coin, interval: TPO_BAR_INTERVAL, bars: TPO_BARS };
}

/** What the chart says under it while the TPO is on, so nobody takes its periods for the chart's own candles. */
export const TPO_SOURCE_NOTE = "TPO from Hyperliquid's 30m candles";

/** The columns of an answer of `POST /api/script/bars` the periods are made of. */
export interface PeriodBars {
  time: readonly number[];
  high?: readonly (number | null)[];
  low?: readonly (number | null)[];
}

/**
 * The periods of an answer (null before it comes) and of the chart's own candles (given only when
 * they are fine enough to fold: 30 minutes or finer), merged: a period's high is the highest of
 * everything in it and its low the lowest. A bar without a high and a low is left out.
 */
export function periodsFrom(answer: PeriodBars | null, own: readonly { t: number; h: number; l: number }[]): Period[] {
  const read: { t: number; h: number; l: number }[] = [];
  if (answer) {
    answer.time.forEach((t, i) => {
      const h = answer.high?.[i];
      const l = answer.low?.[i];
      if (typeof h === "number" && typeof l === "number") read.push({ t, h, l });
    });
  }
  return foldPeriods([...read, ...own]);
}

/** What the chart's note says: why there is nothing yet or nothing at all, else the source of the periods. */
export function tpoNoteText(state: { error: string | null; reading: boolean; answered: boolean; periods: number }): string {
  if (state.answered) return state.periods === 0 ? "TPO has no candles to build from" : TPO_SOURCE_NOTE;
  if (state.error) return state.periods === 0 ? `TPO: ${state.error}` : `TPO from this chart's candles: Hyperliquid's 30m candles could not be read (${state.error})`;
  return state.periods === 0 ? "TPO: reading Hyperliquid's 30m candles…" : "TPO from this chart's candles while Hyperliquid's 30m candles are read";
}
