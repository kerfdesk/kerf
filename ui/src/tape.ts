// The tape of the selected market: the bounded buffer of prints, the "large print" threshold and
// the buy / sell split of the core's CVD windows. No DOM and no React in here, so it is tested on
// its own (tests/tape.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtCompact } from "./format.ts";
import type { Cvd, CvdWindow, TapePrint } from "./types";

/** The browser keeps this many prints, like the core. */
export const TAPE_KEEP = 200;

/** Height of one row of the tape, CSS px, in the Comfortable density (`--row-tape` of index.css; Compact is src/density.ts). */
export const TAPE_ROW_PX = 16;

export interface Tape {
  coin: string;
  /** oldest first, never more than TAPE_KEEP */
  prints: TapePrint[];
  cvd: Cvd;
  /** prints dropped so far: `prints[i]` keeps the number `first + i` for as long as it is buffered */
  first: number;
}

const NO_CVD: Cvd = { m1: { buy: 0, sell: 0 }, m5: { buy: 0, sell: 0 } };

export function emptyTape(coin = ""): Tape {
  return { coin, prints: [], cvd: NO_CVD, first: 0 };
}

/** `tape_init`: the buffer starts over with what the core sent (its newest TAPE_KEEP prints). */
export function tapeInit(coin: string, prints: TapePrint[] | undefined, cvd: Cvd | undefined): Tape {
  const all = prints ?? [];
  return { coin, prints: all.length > TAPE_KEEP ? all.slice(-TAPE_KEEP) : all, cvd: cvd ?? NO_CVD, first: 0 };
}

/**
 * `tape`: the new prints go to the end and the oldest fall out, so the buffer never grows past
 * TAPE_KEEP. A message for another market starts the buffer over. Without new prints the array
 * keeps its identity (only the CVD moved).
 */
export function tapeAppend(tape: Tape, coin: string, prints: TapePrint[] | undefined, cvd: Cvd | undefined): Tape {
  if (tape.coin !== coin) return tapeInit(coin, prints, cvd);
  const all = prints && prints.length > 0 ? tape.prints.concat(prints) : tape.prints;
  const drop = Math.max(0, all.length - TAPE_KEEP);
  return { coin, prints: drop > 0 ? all.slice(drop) : all, cvd: cvd ?? tape.cvd, first: tape.first + drop };
}

/** Notional of a print, USD. */
function printUsd(print: TapePrint): number {
  return Number(print[1]) * Number(print[2]);
}

/** In auto mode a print is large from 5 x the median notional of the buffer, and never below $1,000. */
export const LARGE_MEDIAN_MULT = 5;
export const LARGE_FLOOR_USD = 1000;

/** Median notional of the buffered prints (0 while there are none). */
export function medianUsd(prints: TapePrint[]): number {
  const usd = prints
    .map(printUsd)
    .filter((value) => value > 0)
    .sort((a, b) => a - b);
  if (usd.length === 0) return 0;
  const half = usd.length >> 1;
  return usd.length % 2 === 1 ? usd[half] : (usd[half - 1] + usd[half]) / 2;
}

export function autoLargeUsd(prints: TapePrint[]): number {
  return Math.max(LARGE_FLOOR_USD, LARGE_MEDIAN_MULT * medianUsd(prints));
}

/** The threshold field as typed: dollars above zero, or `null` for auto (empty, zero, not a number). */
export function userLargeUsd(text: string): number | null {
  const value = Number(text);
  return text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : null;
}

/** The notional a print is large from: the user's value when there is one, else auto. */
export function largeUsd(text: string, prints: TapePrint[]): number {
  return userLargeUsd(text) ?? autoLargeUsd(prints);
}

export interface TapeRow {
  /** stays with the print while newer ones arrive above it */
  key: number;
  t_ms: number;
  px: string;
  sz: string;
  usd: number;
  /** the buyer was the aggressor */
  buy: boolean;
  large: boolean;
}

/** The newest `count` prints as rows, the newest first; a print under `minUsd` (the whale filter, 0 = every print) is left out. */
export function tapeRows(tape: Pick<Tape, "prints" | "first">, count: number, largeFrom: number, minUsd = 0): TapeRow[] {
  const rows: TapeRow[] = [];
  const { prints, first } = tape;
  for (let i = prints.length - 1; i >= 0 && rows.length < count; i--) {
    const print = prints[i];
    const usd = printUsd(print);
    if (usd < minUsd) continue;
    rows.push({ key: first + i, t_ms: print[0], px: print[1], sz: print[2], usd, buy: print[3] === "B", large: usd >= largeFrom });
  }
  return rows;
}

/** How many of the buffered prints are of at least `minUsd`. */
export function countAtLeast(prints: readonly TapePrint[], minUsd: number): number {
  if (!(minUsd > 0)) return prints.length;
  let n = 0;
  for (const print of prints) if (printUsd(print) >= minUsd) n += 1;
  return n;
}

/** Rows that fit a list of this height. */
export function tapeRowCount(heightPx: number, rowPx: number = TAPE_ROW_PX): number {
  return heightPx > 0 ? Math.floor(heightPx / rowPx) : 0;
}

/** Decimals of a wire number: "130.45" -> 2, "67000" -> 0. */
function decimalsOf(text: string): number {
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/** One number of decimals for a column of wire numbers: the most any of them carries. */
export function columnDecimals(texts: string[]): number {
  return texts.reduce((most, text) => Math.max(most, decimalsOf(text)), 0);
}

export interface CvdSplit {
  /** share of the aggressive buys in the window's volume, 0..1 (`null`: nothing traded) */
  buyShare: number | null;
  /** buys minus sells, USD */
  net: number;
  total: number;
}

export function cvdSplit(window: CvdWindow | undefined): CvdSplit {
  const buy = Math.max(0, Number(window?.buy) || 0);
  const sell = Math.max(0, Number(window?.sell) || 0);
  const total = buy + sell;
  return { buyShare: total > 0 ? buy / total : null, net: buy - sell, total };
}

/** Notional of a print: "$950", "$1.2K", "$3.4M"; a print under a dollar is "<$1", not "$0". */
export function fmtPrintUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0";
  if (usd > 0 && Math.round(usd) === 0) return "<$1";
  return `$${fmtCompact(Math.abs(usd))}`;
}

/** Net delta of a window: "+$12.4K", "-$950", "$0". */
export function fmtDelta(usd: number): string {
  if (!Number.isFinite(usd) || Math.round(Math.abs(usd)) === 0) return "$0";
  return `${usd > 0 ? "+" : "-"}$${fmtCompact(Math.abs(usd))}`;
}
