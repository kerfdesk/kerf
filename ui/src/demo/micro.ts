// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order flow signals of one simulated market, a port of the core's own
// (crates/hl-engines/src/microstructure.rs): the weighted order book imbalance, VPIN over buckets
// of equal dollar volume, and absorption at the touch. The sandbox feeds it from its own book and
// prints with the simulated clock; the formulas, limits and the order of the checks are the
// core's, so what the sandbox shows is what the desk would compute on the same book and trades.
// No DOM, no random numbers, erasable TypeScript only.

import type { AdaptiveConfig, AdaptiveSliceView, Micro, MicroAbsorption } from "../types";

/** Levels of each side the imbalance reads. */
export const OBI_LEVELS = 10;
export const OBI_HALF_LIFE_BPS = 5;
/** Full buckets VPIN averages over, at most. */
export const VPIN_MAX_BUCKETS = 64;
/** The desk's VPIN is a fast one: buckets of two seconds of the market's average volume, ten of them. */
export const VPIN_DEFAULT_BUCKETS = 10;
export const VPIN_BUCKET_SECONDS = 2;
/** VPIN has no value with fewer full buckets than this. */
export const VPIN_MIN_BUCKETS = 5;
/** The smallest bucket, USD. */
export const VPIN_MIN_BUCKET_USD = 1_000;
export const ABSORPTION_WINDOW_MS = 3_000;
export const ABSORPTION_RATIO = 2;
export const ABSORPTION_HOLD = 0.5;
/** An absorption counts as current for this long. */
export const ABSORPTION_TTL_MS = 5_000;
/** Absorptions kept for the chart and the ladder. */
export const ABSORPTIONS_KEPT = 16;

export type BookSide = "bid" | "ask";

/** A book level: price and size, best first. */
export type Level = readonly [px: number, sz: number];

/**
 * Weighted imbalance of the top `levels` levels of each side: `(B - A) / (B + A)`, each level's
 * notional weighted by `2^(-distance / halfLife)` with its distance from the mid in bps. Null
 * without both sides or a usable price.
 */
export function weightedObi(bids: readonly Level[], asks: readonly Level[], levels = OBI_LEVELS, halfLifeBps = OBI_HALF_LIFE_BPS): number | null {
  if (bids.length === 0 || asks.length === 0) return null;
  const mid = (bids[0][0] + asks[0][0]) / 2;
  if (!(mid > 0) || !Number.isFinite(mid) || !(halfLifeBps > 0)) return null;
  const weigh = (side: readonly Level[]): number => {
    let sum = 0;
    for (let i = 0; i < side.length && i < levels; i += 1) {
      const [px, sz] = side[i];
      const distanceBps = (Math.abs(px - mid) / mid) * 10_000;
      const value = sz * px * Math.exp(-(distanceBps / halfLifeBps) * Math.LN2);
      if (Number.isFinite(value)) sum += value;
    }
    return sum;
  };
  const b = weigh(bids);
  const a = weigh(asks);
  return b + a > 0 ? Math.max(-1, Math.min(1, (b - a) / (b + a))) : null;
}

/** VPIN over equal-volume buckets, in a fixed ring. */
export class Vpin {
  private bucket: number;
  private window: number;
  private ring: number[] = new Array<number>(VPIN_MAX_BUCKETS).fill(0);
  private len = 0;
  private head = 0;
  private sum = 0;
  private buy = 0;
  private sell = 0;

  /** Buckets of `bucketUsd` (at least the smallest), averaged over the last `window` (1 to the most the ring holds). */
  constructor(bucketUsd: number, window: number) {
    this.bucket = Number.isFinite(bucketUsd) ? Math.max(bucketUsd, VPIN_MIN_BUCKET_USD) : VPIN_MIN_BUCKET_USD;
    this.window = Math.max(1, Math.min(VPIN_MAX_BUCKETS, window));
  }

  /** The bucket a market of `dayVolumeUsd` a day gets: two seconds of its average volume. */
  static bucketFor(dayVolumeUsd: number): number {
    if (Number.isFinite(dayVolumeUsd) && dayVolumeUsd > 0) return Math.max((dayVolumeUsd / 86_400) * VPIN_BUCKET_SECONDS, VPIN_MIN_BUCKET_USD);
    return VPIN_MIN_BUCKET_USD;
  }

  bucketUsd(): number {
    return this.bucket;
  }

  /** A print of `usd`, bought (`buy`) or sold by its aggressor; one larger than the bucket still takes fills it and spills into the next ones. */
  onPrint(usd: number, buy: boolean) {
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    // a print of many buckets only fills the last `window` of them that count
    const cap = this.bucket * (this.window + 1);
    if (usd > cap) usd = cap;
    while (usd > 0) {
      const room = this.bucket - this.buy - this.sell;
      const part = Math.min(usd, room);
      if (buy) this.buy += part;
      else this.sell += part;
      usd -= part;
      if (this.buy + this.sell >= this.bucket * (1 - 1e-12)) {
        this.push(Math.min(Math.abs(this.buy - this.sell) / this.bucket, 1));
        this.buy = 0;
        this.sell = 0;
      }
    }
  }

  private push(value: number) {
    if (this.len === this.window) {
      // the oldest of the window leaves
      const oldest = (this.head + VPIN_MAX_BUCKETS - this.window) % VPIN_MAX_BUCKETS;
      this.sum -= this.ring[oldest];
    } else {
      this.len += 1;
    }
    this.ring[this.head] = value;
    this.sum += value;
    this.head = (this.head + 1) % VPIN_MAX_BUCKETS;
  }

  /** The mean imbalance of the full buckets of the window; null with fewer than the least. */
  value(): number | null {
    return this.len >= Math.min(VPIN_MIN_BUCKETS, this.window) ? Math.max(0, Math.min(1, this.sum / this.len)) : null;
  }

  /** Full buckets in the window. */
  buckets(): number {
    return this.len;
  }

  windowSize(): number {
    return this.window;
  }

  /** How full the bucket being filled is, 0 to 1. */
  filling(): number {
    return Math.max(0, Math.min(1, (this.buy + this.sell) / this.bucket));
  }
}

interface Touch {
  px: number;
  startedMs: number;
  hitUsd: number;
  shownMax: number;
  shownNow: number;
  fired: boolean;
}

const emptyTouch = (): Touch => ({ px: 0, startedMs: 0, hitUsd: 0, shownMax: 0, shownNow: 0, fired: false });

/**
 * Absorption at the best bid and ask: aggressive volume into a level of at least `ratio` times the
 * most size shown there during the window, while the price held within one tick and the shown size
 * stayed at least `hold` of its high. A bid that absorbs sells is support; an ask that absorbs buys,
 * resistance.
 */
export class Absorption {
  windowMs = ABSORPTION_WINDOW_MS;
  ratio = ABSORPTION_RATIO;
  hold = ABSORPTION_HOLD;
  /** the least aggressive volume that counts, USD */
  minHitUsd: number;
  private sides: [Touch, Touch] = [emptyTouch(), emptyTouch()];
  private tick = 0;

  constructor(minHitUsd: number) {
    this.minHitUsd = Math.max(minHitUsd, 0);
  }

  private index(side: BookSide): 0 | 1 {
    return side === "bid" ? 0 : 1;
  }

  /** The best level of a side, `tick` the price step there. */
  onTouch(side: BookSide, px: number, sz: number, tick: number, nowMs: number) {
    if (!(px > 0) || !Number.isFinite(px) || !(tick > 0)) return;
    this.tick = tick;
    const slot = this.index(side);
    let touch = this.sides[slot];
    const improved = side === "bid" ? px > touch.px + tick * 0.5 : px < touch.px - tick * 0.5;
    const broke = side === "bid" ? px < touch.px - tick * 1.5 : px > touch.px + tick * 1.5;
    const stale = Math.max(0, nowMs - touch.startedMs) > this.windowMs;
    if (touch.px === 0 || improved || broke || stale) {
      touch = { ...emptyTouch(), px, startedMs: nowMs };
      this.sides[slot] = touch;
    }
    // the size shown at the level the window watches (a tick through it shows nothing there)
    touch.shownNow = Math.abs(px - touch.px) <= tick * 0.5 ? px * sz : 0;
    touch.shownMax = Math.max(touch.shownMax, touch.shownNow);
  }

  /** A print: a sell into the bid, a buy into the ask, counted at the level it hit. */
  onPrint(px: number, usd: number, buy: boolean) {
    if (!(usd > 0) || !Number.isFinite(usd) || !(this.tick > 0)) return;
    const touch = this.sides[this.index(buy ? "ask" : "bid")];
    if (touch.px > 0 && Math.abs(px - touch.px) <= this.tick * 0.5) touch.hitUsd += usd;
  }

  /** An absorption that just completed on `side` (once per window of a level). */
  check(side: BookSide, nowMs: number): MicroAbsorption | null {
    const touch = this.sides[this.index(side)];
    if (touch.fired || touch.px <= 0 || touch.shownMax <= 0) return null;
    const absorbed = touch.hitUsd >= this.minHitUsd && touch.hitUsd >= this.ratio * touch.shownMax && touch.shownNow >= this.hold * touch.shownMax;
    if (!absorbed) return null;
    touch.fired = true;
    return { side, px: touch.px, hit_usd: touch.hitUsd, shown_usd: touch.shownMax, at_ms: nowMs };
  }
}

/** What a Smart Maker reads of a market's flow. */
export interface FlowSignals {
  obi: number | null;
  vpin: number | null;
  /** a side absorbed flow in the last `ABSORPTION_TTL_MS` */
  absorbing: BookSide | null;
  at_ms: number;
}

/** The order flow signals of one market. */
export class Microstructure {
  private vpin: Vpin;
  private absorption: Absorption;
  private obiNow: number | null = null;
  private events: (MicroAbsorption | null)[] = new Array<MicroAbsorption | null>(ABSORPTIONS_KEPT).fill(null);
  private next = 0;
  private lastMs = 0;

  /** A market trading `dayVolumeUsd` a day; its absorptions count from one VPIN bucket of volume (at least $5,000). */
  constructor(dayVolumeUsd: number) {
    const bucket = Vpin.bucketFor(dayVolumeUsd);
    this.vpin = new Vpin(bucket, VPIN_DEFAULT_BUCKETS);
    this.absorption = new Absorption(Math.max(bucket, 5_000));
  }

  /** A book of the market, best first, its price step at the touch `tick`. */
  onBook(bids: readonly Level[], asks: readonly Level[], tick: number, nowMs: number) {
    this.obiNow = weightedObi(bids, asks, OBI_LEVELS, OBI_HALF_LIFE_BPS);
    this.lastMs = nowMs;
    if (bids.length > 0) this.absorption.onTouch("bid", bids[0][0], bids[0][1], tick, nowMs);
    if (asks.length > 0) this.absorption.onTouch("ask", asks[0][0], asks[0][1], tick, nowMs);
    this.collect(nowMs);
  }

  /** A print of the market. */
  onTrade(px: number, sz: number, buy: boolean, nowMs: number) {
    const usd = px * sz;
    this.vpin.onPrint(usd, buy);
    this.absorption.onPrint(px, usd, buy);
    this.lastMs = nowMs;
    this.collect(nowMs);
  }

  private collect(nowMs: number) {
    for (const side of ["bid", "ask"] as const) {
      const event = this.absorption.check(side, nowMs);
      if (event) {
        this.events[this.next] = event;
        this.next = (this.next + 1) % ABSORPTIONS_KEPT;
      }
    }
  }

  obi(): number | null {
    return this.obiNow;
  }

  vpinOf(): Vpin {
    return this.vpin;
  }

  /** The side that absorbed flow most recently, if within the time to live. */
  absorbing(nowMs: number): BookSide | null {
    let best: MicroAbsorption | null = null;
    // the last of equal times wins, as the core's `max_by_key` over the ring does
    for (const event of this.events) {
      if (!event || Math.max(0, nowMs - event.at_ms) > ABSORPTION_TTL_MS) continue;
      if (best === null || event.at_ms >= best.at_ms) best = event;
    }
    return best ? best.side : null;
  }

  signals(nowMs: number): FlowSignals {
    return { obi: this.obiNow, vpin: this.vpin.value(), absorbing: this.absorbing(nowMs), at_ms: nowMs };
  }

  /** The absorptions kept, newest first. */
  absorptions(): MicroAbsorption[] {
    const out: MicroAbsorption[] = [];
    for (let i = 0; i < ABSORPTIONS_KEPT; i += 1) {
      const event = this.events[(this.next + ABSORPTIONS_KEPT - 1 - i) % ABSORPTIONS_KEPT];
      if (event) out.push({ ...event });
    }
    return out;
  }

  /** When the market's book or a print last moved the signals, ms (0 before the first book). */
  last(): number {
    return this.lastMs;
  }

  /** `state.micro` of this market, as the desk sends it. */
  view(coin: string, nowMs: number): Micro {
    return {
      coin,
      obi: this.obiNow,
      vpin: this.vpin.value(),
      vpin_buckets: this.vpin.buckets(),
      vpin_window: VPIN_DEFAULT_BUCKETS,
      vpin_filling: this.vpin.filling(),
      bucket_usd: this.vpin.bucketUsd(),
      absorbing: this.absorbing(nowMs),
      absorptions: this.absorptions(),
    };
  }
}

// Adaptive Slice of the Passive TWAP (crates/hl-engines/src/passive_twap.rs): a slice is a share
// of what the book shows on the order's side near the mid, and comes sooner when the book leans
// toward the price leaving the order. A deep book does not turn the TWAP into one order: a slice
// trades at most `pace_cap` times the even schedule's pace over the gap before the next one.

/** The least a slice may be worth, USD (the exchange's $10 minimum with room). */
export const MIN_SLICE_USD = 12.5;
export const MIN_SLICE_INTERVAL_MS = 5_000;
/** How far ahead of the even schedule's pace an adaptive slice may go, at most. */
export const PACE_CAP_MAX = 20;

/** The settings of a TWAP that does not set its own: the core's `AdaptiveSlice::default`. */
export const ADAPTIVE_DEFAULTS: AdaptiveConfig = { depth_share: 0.25, depth_bps: 10, min_interval_ms: MIN_SLICE_INTERVAL_MS, max_interval_ms: 60_000, max_slice_usd: null, pace_cap: 4 };

/** The settings within their limits, or why they cannot be used (the core's words). */
export function adaptiveProblem(cfg: AdaptiveConfig): string | null {
  if (!(cfg.depth_share > 0 && cfg.depth_share <= 1)) return "the depth share of a slice is above 0 and at most 1";
  if (!(cfg.depth_bps >= 1 && cfg.depth_bps <= 500)) return "the depth is read within 1 to 500 bps of the mid";
  if (cfg.min_interval_ms < MIN_SLICE_INTERVAL_MS || cfg.max_interval_ms < cfg.min_interval_ms) return "slices are at least 5 s apart, and the longest gap is at least the shortest";
  if (cfg.max_slice_usd !== null && !(cfg.max_slice_usd >= MIN_SLICE_USD)) return `a slice may be capped at $${MIN_SLICE_USD.toFixed(2)} or more`;
  if (!(cfg.pace_cap >= 1 && cfg.pace_cap <= PACE_CAP_MAX)) return `a slice may run 1 to ${PACE_CAP_MAX} times the even pace`;
  return null;
}

/**
 * An adaptive slice from a venue's book: its worth (before the lot grid and what is left) and the
 * wait before the next one. `baseIntervalMs` is the even schedule's window, `paceUsdPerMs` its pace
 * (the whole order's worth over the duration; 0 or not finite: no pace cap) and `behindUsd` how far
 * the releases are behind that schedule.
 */
export function planAdaptive(book: { bids: readonly Level[]; asks: readonly Level[] } | null, px: number, isBuy: boolean, adaptive: AdaptiveConfig, baseIntervalMs: number, paceUsdPerMs: number, behindUsd: number): AdaptiveSliceView {
  let depthUsd = 0;
  let obi: number | null = null;
  let spreadBps: number | null = null;
  if (book) {
    const both = book.bids.length > 0 && book.asks.length > 0;
    const mid = both ? (book.bids[0][0] + book.asks[0][0]) / 2 : px;
    for (const [levelPx, sz] of isBuy ? book.bids : book.asks) {
      if (!(mid > 0 && (Math.abs(levelPx - mid) / mid) * 10_000 <= adaptive.depth_bps)) break;
      depthUsd += levelPx * sz;
    }
    obi = weightedObi(book.bids, book.asks, OBI_LEVELS, OBI_HALF_LIFE_BPS);
    if (both && mid > 0) spreadBps = ((book.asks[0][0] - book.bids[0][0]) / mid) * 10_000;
  }
  // hurry when the book leans toward the price leaving the order
  const urgency = Math.max(-1, Math.min(1, obi === null ? 0 : isBuy ? obi : -obi));
  const spreadPenalty = spreadBps === null ? 0 : Math.max(0, Math.min(2, spreadBps / 10));
  const longest = Math.max(adaptive.max_interval_ms, adaptive.min_interval_ms);
  const interval = Math.floor(Math.max(adaptive.min_interval_ms, Math.min(longest, baseIntervalMs * (1 - 0.5 * urgency) * (1 + 0.5 * spreadPenalty))));
  let usd = adaptive.depth_share * depthUsd * (1 + 0.5 * urgency);
  if (adaptive.max_slice_usd !== null) usd = Math.min(usd, adaptive.max_slice_usd);
  // a deep book does not turn the TWAP into one order: at most `pace_cap` times the even pace over the gap
  const paced = Number.isFinite(paceUsdPerMs) && paceUsdPerMs > 0;
  const paceLimit = adaptive.pace_cap * paceUsdPerMs * interval;
  const paceCapped = paced && usd > paceLimit;
  if (paceCapped) usd = paceLimit;
  // the duration holds: never less than the even schedule would have released by now
  const behind = Number.isFinite(behindUsd) ? Math.max(0, behindUsd) : 0;
  const heldToSchedule = behind > usd;
  return { depth_usd: depthUsd, obi, spread_bps: spreadBps, urgency, slice_usd: Math.max(usd, behind, MIN_SLICE_USD), interval_ms: interval, held_to_schedule: heldToSchedule, pace_capped: paceCapped && !heldToSchedule };
}
