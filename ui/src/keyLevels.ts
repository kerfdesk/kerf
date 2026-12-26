// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Auto Key Levels: the levels a trader marks on a fresh chart by hand. The previous UTC day's high and low (PDH / PDL), the
// high and low of the Asia, London and New York sessions of today and of the day before, and the point of control and
// the 70% value area (POC / VAH / VAL) of the candles on show. They are worked out from candles only (hour bars for the
// days, the chart's own candles for the visible profile), so they are estimates of volume: the profile spreads each
// candle's volume evenly over its range. No DOM and no React in here, so it is tested on its own
// (tests/key-levels.test.mjs).

/** A bar as the levels read it: its open time (ms) and its range, and its volume where it has one. */
export interface LevelBar {
  t: number;
  h: number;
  l: number;
  v?: number;
}

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** The UTC midnight at or before a time. */
export function dayStart(t: number): number {
  return Math.floor(t / DAY_MS) * DAY_MS;
}

export interface Range {
  hi: number;
  lo: number;
  /** the first and the last bar that went into it (open times) */
  from: number;
  to: number;
  bars: number;
}

/** The high and low of the bars that open in [from, to); null when none does. */
export function rangeOf(bars: readonly LevelBar[], from: number, to: number): Range | null {
  let hi = -Infinity;
  let lo = Infinity;
  let first = Infinity;
  let last = -Infinity;
  let count = 0;
  for (const bar of bars) {
    if (!(bar.t >= from && bar.t < to) || !(bar.h > 0) || !(bar.l > 0)) continue;
    hi = Math.max(hi, bar.h);
    lo = Math.min(lo, bar.l);
    first = Math.min(first, bar.t);
    last = Math.max(last, bar.t);
    count += 1;
  }
  return count === 0 ? null : { hi, lo, from: first, to: last, bars: count };
}

export interface DayLevels {
  /** the UTC day the levels are of: its start (ms) */
  day: number;
  pdh: number;
  pdl: number;
  /** the bars covered the whole day (from its first hour to its last) */
  complete: boolean;
}

/**
 * The previous UTC day's high and low as of `now`, from `bars` that open on any grid up to an hour. `complete` is false when the
 * bars do not reach the start or the end of the day (a chart that holds six hours of 1-minute candles cannot know yesterday's
 * high): the caller then says so instead of drawing a level that is only part of the day.
 */
export function previousDay(bars: readonly LevelBar[], now: number): DayLevels | null {
  const today = dayStart(now);
  const from = today - DAY_MS;
  const range = rangeOf(bars, from, today);
  if (!range) return null;
  return { day: from, pdh: range.hi, pdl: range.lo, complete: range.from < from + HOUR_MS && range.to >= today - HOUR_MS };
}

export type SessionId = "asia" | "london" | "ny";

/** The sessions in UTC hours: [from, to). The New York session overlaps London's close, as the sessions do in the market. */
export const SESSIONS: readonly { id: SessionId; name: string; from: number; to: number }[] = [
  { id: "asia", name: "Asia", from: 0, to: 8 },
  { id: "london", name: "London", from: 8, to: 16 },
  { id: "ny", name: "New York", from: 13, to: 21 },
];

export interface SessionRange {
  id: SessionId;
  name: string;
  /** the session's own span (ms): where its box is drawn from and to */
  t0: number;
  t1: number;
  hi: number;
  lo: number;
  /** the session is under way at `now` */
  live: boolean;
  /** bars that went into the range, and the bars a whole session would hold */
  bars: number;
}

/** The sessions of the UTC day that holds `now` and of the day before it, that have a bar; the ones that have not begun are left out. */
export function sessionRanges(bars: readonly LevelBar[], now: number): SessionRange[] {
  const today = dayStart(now);
  const out: SessionRange[] = [];
  for (const day of [today - DAY_MS, today]) {
    for (const session of SESSIONS) {
      const t0 = day + session.from * HOUR_MS;
      const t1 = day + session.to * HOUR_MS;
      if (t0 > now) continue;
      const range = rangeOf(bars, t0, t1);
      if (!range) continue;
      out.push({ id: session.id, name: session.name, t0, t1, hi: range.hi, lo: range.lo, live: now >= t0 && now < t1, bars: range.bars });
    }
  }
  return out;
}

export interface ProfileLevels {
  poc: number;
  vah: number;
  val: number;
  /** the width of a row, price units */
  bucket: number;
  rows: number;
  /** the share of the range's volume inside the value area, 0 to 1 */
  share: number;
}

/**
 * The volume profile of the bars as POC / VAH / VAL. Each bar's volume is spread evenly over the rows its range touches (a
 * bar with no volume counts as one unit, so a chart without volume still has a profile of time); the value area grows from the
 * POC a row at a time, taking the larger neighbour, until it holds `area` (70%) of the volume.
 */
export function visibleProfile(bars: readonly LevelBar[], rows = 48, area = 0.7): ProfileLevels | null {
  let hi = -Infinity;
  let lo = Infinity;
  for (const bar of bars) {
    if (!(bar.h > 0) || !(bar.l > 0) || bar.h < bar.l) continue;
    hi = Math.max(hi, bar.h);
    lo = Math.min(lo, bar.l);
  }
  if (!(hi > lo)) return null;
  const count = Math.max(8, Math.floor(rows));
  const bucket = (hi - lo) / count;
  const volume = new Array<number>(count).fill(0);
  for (const bar of bars) {
    if (!(bar.h > 0) || !(bar.l > 0) || bar.h < bar.l) continue;
    const v = bar.v != null && bar.v > 0 ? bar.v : 1;
    const first = Math.min(count - 1, Math.max(0, Math.floor((bar.l - lo) / bucket)));
    const last = Math.min(count - 1, Math.max(0, Math.floor((bar.h - lo) / bucket - 1e-9)));
    const span = Math.max(1, last - first + 1);
    for (let i = first; i <= Math.max(first, last); i += 1) volume[i] += v / span;
  }
  const total = volume.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  let poc = 0;
  for (let i = 1; i < count; i += 1) if (volume[i] > volume[poc]) poc = i;
  let a = poc;
  let b = poc;
  let held = volume[poc];
  while (held / total < area && (a > 0 || b < count - 1)) {
    const below = a > 0 ? volume[a - 1] : -1;
    const above = b < count - 1 ? volume[b + 1] : -1;
    if (above >= below) {
      b += 1;
      held += volume[b];
    } else {
      a -= 1;
      held += volume[a];
    }
  }
  const centre = (i: number) => lo + (i + 0.5) * bucket;
  return { poc: centre(poc), vah: lo + (b + 1) * bucket, val: lo + a * bucket, bucket, rows: count, share: held / total };
}

/** The candles on show (those that open in [from, to]), for the profile. */
export function barsBetween(bars: readonly LevelBar[], from: number, to: number): LevelBar[] {
  return bars.filter((bar) => bar.t >= from && bar.t <= to);
}

/** What the layer needs: every level with its words, in one list. */
export interface KeyLevelSet {
  day: DayLevels | null;
  sessions: SessionRange[];
  profile: ProfileLevels | null;
  /** the notes for the chart's legend: why a part is missing or only partly there */
  notes: string[];
}

/** Everything the `L` key shows, from the hour bars (days and sessions) and the candles on show (the profile). */
export function keyLevels(input: { hourBars: readonly LevelBar[]; candles: readonly LevelBar[]; candleMs: number; now: number; visible: [number, number] | null; reading?: boolean; error?: string | null }): KeyLevelSet {
  // the chart's own candles join the hour bars where they are no coarser than an hour: they carry the hour that is still forming
  const fine = input.candleMs <= HOUR_MS ? input.candles : [];
  const bars = [...input.hourBars, ...fine];
  const day = previousDay(bars, input.now);
  const sessions = sessionRanges(bars, input.now);
  const shown = input.visible ? barsBetween(input.candles, input.visible[0], input.visible[1]) : input.candles;
  const profile = visibleProfile(shown);
  const notes: string[] = [];
  if (input.error && input.hourBars.length === 0) notes.push(`levels: the hour bars could not be read (${input.error}); only what the chart holds is used`);
  else if (input.reading && input.hourBars.length === 0) notes.push("levels: reading the hour bars…");
  if (!day) notes.push("levels: no bars for the previous UTC day yet");
  else if (!day.complete) notes.push("levels: the previous day's bars are not complete, PDH / PDL may be partial");
  if (!profile) notes.push("levels: not enough candles on show for a POC / VAH / VAL");
  return { day, sessions, profile, notes };
}
