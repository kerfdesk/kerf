// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fixed range volume profile (FRVP): the recorded volume at price over a time range the user
// dragged on the chart. The numbers are the desk's own recording of trades (`/api/record/flow`, the
// `profile` of the answer: the whole range by price level) and nothing else; where the recording
// does not cover the range the profile says how much of it is covered. No DOM and no React in here,
// so it is tested on its own (tests/frvp.test.mjs).

import { chooseBucket, gapsIn, mergeSpans, needsRead, profileFromLevels, type FlowLoaded, type Span, type VolumeProfile } from "./flow.ts";
import type { RecordFlow } from "./types";

/** How many price rows a range is cut into. */
export const FRVP_ROWS = 60;

/** The most bars one read of a range asks for: the profile of the answer is the whole range, the bars are not used. */
const FRVP_BARS = 60;

/**
 * The price bucket of a range: its price span cut into about `rows` rows, a whole multiple of the
 * market's tick (1, 2, 5, 10, 20, 50 ... ticks). A range with no span is read at the tick itself.
 */
export function frvpBucket(lo: number, hi: number, tick: number, rows = FRVP_ROWS): number {
  if (!(tick > 0)) return 0;
  if (!(hi > lo) || !(rows > 0)) return tick;
  return chooseBucket({ tick, lo, hi, heightPx: rows, minRowPx: 1 });
}

/** The bar width of the read: the range cut into at most 60 bars, a whole second each. */
export function frvpInterval(from: number, to: number): number {
  return Math.max(1_000, Math.ceil((to - from) / FRVP_BARS / 1_000) * 1_000);
}

/** How much of a time range the recording covers. */
export interface RangeCoverage {
  from: number;
  /** the end of the range as it was judged: the range's own, or the core's clock when that is earlier (nothing exists after it) */
  to: number;
  coveredMs: number;
  totalMs: number;
  /** 0 to 100 */
  pct: number;
  /** the parts of the range the recording does not cover */
  gaps: Span[];
}

/** The share of [from, to] the recording covers; `now` (the core's clock, 0 when unknown) cuts the part of the range that has not happened yet. */
export function rangeCoverage(coverage: readonly Span[], from: number, to: number, now = 0): RangeCoverage {
  const end = now > 0 ? Math.min(to, now) : to;
  const total = Math.max(0, end - from);
  const gaps = gapsIn(coverage, from, end);
  let missing = 0;
  for (const [a, b] of gaps) missing += b - a;
  const covered = Math.max(0, total - missing);
  const pct = total > 0 ? (covered / total) * 100 : 0;
  return { from, to: end, coveredMs: covered, totalMs: total, pct, gaps };
}

/** "recorded 62% of this range" for a range the recording does not fully cover; null when it does. */
export function coverageNote(range: RangeCoverage): string | null {
  if (range.totalMs <= 0 || range.gaps.length === 0) return null;
  // never rounded up to 100 while a part is missing
  const shown = Math.min(99, Math.round(range.pct));
  return `recorded ${range.pct > 0 && shown < 1 ? "under 1" : shown}% of this range`;
}

/** What one read of a range gave: the profile and what the recording says about the range. */
export interface FrvpResult {
  profile: VolumeProfile;
  coverage: RangeCoverage;
  bucket: number;
  dropped: number;
  truncated: boolean;
  /** the range as it was asked, ms */
  from: number;
  to: number;
  /** when the answer came, ms */
  at: number;
}

/** The profile of an answer of `/api/record/flow` for [from, to], with the coverage of that range. */
export function frvpResult(answer: RecordFlow, from: number, to: number, now: number, at: number): FrvpResult {
  const bucket = answer.bucket > 0 ? answer.bucket : 0;
  return {
    profile: profileFromLevels(answer.profile ?? [], bucket),
    coverage: rangeCoverage(mergeSpans(answer.coverage?.intervals ?? []), from, to, now),
    bucket,
    dropped: answer.dropped ?? 0,
    truncated: Boolean(answer.truncated),
    from,
    to,
    at,
  };
}

/** The buying share of the profile, 0 to 1 (0.5 with no volume). */
export function buyShare(profile: VolumeProfile): number {
  let buy = 0;
  for (const row of profile.rows) buy += row.buy;
  return profile.total > 0 ? buy / profile.total : 0.5;
}

/**
 * Whether a profile must be read again: what `needsRead` says of a read (another market, bar width
 * or bucket, or a live range that has grown), and also a read that came before the range ended
 * (the end of the range was still to come, and the answer holds only what had happened by then).
 */
export function frvpNeedsRead(loaded: FlowLoaded | null, want: { coin: string; interval: number; bucket: number; from: number; to: number }, now: number): boolean {
  if (needsRead(loaded, want, now)) return true;
  return loaded !== null && loaded.at < want.to && now >= want.to;
}
