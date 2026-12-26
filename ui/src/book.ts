// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order book card's memory of its levels between two frames, for the size-jump pulse. No DOM
// and no React in here, so it is tested on its own (tests/book.test.mjs).

/** What a level looked like on the previous frame. */
export interface LevelMemory {
  sz: number;
  /** how many jumps so far: a new value remounts the pulse, restarting its animation */
  n: number;
  up: boolean;
  /** when the last jump happened (performance.now()) */
  at: number;
}

/** The levels of the last frame, and the market they belong to. */
export interface BookMemory {
  coin: string;
  levels: Map<number, LevelMemory>;
}

/**
 * The memory after this frame, of the levels on screen only. A level whose size jumped (by 40 %
 * of itself and 15 % of the largest level on screen) counts one more jump. A frame is compared
 * with the last one of the same market only: another market's sizes at the same prices (the same
 * asset on another deployer) are not a jump. With `minGap` (Calm, src/bookCalm.ts) a level pulses at most once in that many ms: a jump
 * sooner after its last pulse is remembered as its size only.
 */
export function rememberLevels(before: BookMemory | null, coin: string, rows: readonly { px: number; sz: number }[], maxSize: number, now: number, minGap = 0): BookMemory {
  const seen = before && before.coin === coin ? before.levels : null;
  const big = maxSize * 0.15;
  const levels = new Map<number, LevelMemory>();
  for (const row of rows) {
    const prev = seen?.get(row.px);
    const delta = prev ? row.sz - prev.sz : 0;
    const jumped = prev !== undefined && Math.abs(delta) >= big && Math.abs(delta) >= prev.sz * 0.4 && (prev.n === 0 || now - prev.at >= minGap);
    levels.set(row.px, jumped ? { sz: row.sz, n: prev.n + 1, up: delta > 0, at: now } : { sz: row.sz, n: prev?.n ?? 0, up: prev?.up ?? true, at: prev?.at ?? 0 });
  }
  return { coin, levels };
}

/** The order book imbalance as two shares of one bar: the bids on the left, the asks on the right. */
export interface ObiShare {
  /** whole percent, 0 to 100; the two add up to 100 */
  bidPct: number;
  askPct: number;
  /** "62%"; "—" while the desk has no reading */
  bidText: string;
  askText: string;
  /** the heavier side, by the shares as shown */
  side: "bid" | "ask" | "flat";
  known: boolean;
}

/**
 * The shares of an imbalance from -1 (all asks) to +1 (all bids): the bids' share is (1 + obi) / 2.
 * A value the desk does not have yet is an even, empty bar and "—".
 */
export function obiShare(obi: number | null | undefined): ObiShare {
  if (typeof obi !== "number" || !Number.isFinite(obi)) return { bidPct: 50, askPct: 50, bidText: "—", askText: "—", side: "flat", known: false };
  const bidPct = Math.round(((1 + Math.max(-1, Math.min(1, obi))) / 2) * 100);
  const askPct = 100 - bidPct;
  return { bidPct, askPct, bidText: `${bidPct}%`, askText: `${askPct}%`, side: bidPct > askPct ? "bid" : bidPct < askPct ? "ask" : "flat", known: true };
}

/** What a book with a missing side says: which half is blank and the words for it. `null` when both sides have levels. */
export interface BookGap {
  kind: "empty" | "asks" | "bids";
  text: string;
}

/** The one-line note for a book with no bids, no asks or neither (a dead market): the spread alone reads "-" and the blank half says nothing else. */
export function bookGap(bids: number, asks: number): BookGap | null {
  if (bids === 0 && asks === 0) return { kind: "empty", text: "No book yet" };
  if (asks === 0) return { kind: "asks", text: "No asks" };
  if (bids === 0) return { kind: "bids", text: "No bids" };
  return null;
}
