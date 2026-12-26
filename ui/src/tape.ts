// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The tape of the selected market: the bounded buffer of prints, the "large print" threshold, the
// grouping of the prints of one aggressor into a row, and the buy / sell split of the core's CVD windows.
// No DOM and no React in here, so it is tested on its own (tests/tape.test.mjs, tests/v123-tape-group.test.mjs).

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

/** Median of the notionals above zero (0 while there are none). */
export function medianOf(values: readonly number[]): number {
  const usd = values.filter((value) => value > 0).sort((a, b) => a - b);
  if (usd.length === 0) return 0;
  const half = usd.length >> 1;
  return usd.length % 2 === 1 ? usd[half] : (usd[half - 1] + usd[half]) / 2;
}

/** Median notional of the buffered prints (0 while there are none). */
export function medianUsd(prints: TapePrint[]): number {
  return medianOf(prints.map(printUsd));
}

/** Auto from notionals as they are listed: the prints, or the rows of the grouped tape. */
export function autoLargeFrom(values: readonly number[]): number {
  return Math.max(LARGE_FLOOR_USD, LARGE_MEDIAN_MULT * medianOf(values));
}

export function autoLargeUsd(prints: TapePrint[]): number {
  return autoLargeFrom(prints.map(printUsd));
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

/** One row per print, or one row per aggressor and moment (the prints of one market order that swept several resting orders). */
export type TapeGrouping = "trade" | "aggressor";

export const isTapeGrouping = (value: string): value is TapeGrouping => value === "trade" || value === "aggressor";

/**
 * The tape starts grouped by aggressor: a sweep of five resting orders is one order, and the 200 prints the desk
 * keeps still read as about a hundred rows of them. The CVD and the buffer are the same in both views.
 */
export const DEFAULT_GROUPING: TapeGrouping = "aggressor";

export interface TapeRow {
  /** stays with the print (or the group's first print) while newer ones arrive above it */
  key: number;
  t_ms: number;
  /** a grouped row: the volume-weighted price of its fills, at the decimals of its prints */
  px: string;
  /** a grouped row: the sum of the fills' sizes */
  sz: string;
  usd: number;
  /** the buyer was the aggressor */
  buy: boolean;
  large: boolean;
  /** grouped view only: fills in the row (a row of one print says 1) */
  fills?: number;
  /** grouped view only: the lowest and the highest price of the fills, present when the order swept more than one level */
  pxLo?: string;
  pxHi?: string;
}

/** What a row is made of before the thresholds are applied: one print, or the prints of one aggressor at one moment. */
export interface TapeUnit {
  key: number;
  t_ms: number;
  px: string;
  sz: string;
  usd: number;
  buy: boolean;
  fills?: number;
  pxLo?: string;
  pxHi?: string;
}

const DECIMAL = /^\d+(\.\d+)?$/;

/** Sum of wire numbers without float noise ("0.1" + "0.2" is "0.3"); a text that is not a plain decimal falls back to float addition. */
export function sumDecimals(texts: readonly string[]): string {
  if (texts.every((text) => DECIMAL.test(text))) {
    const places = columnDecimals(texts as string[]);
    let total = 0n;
    for (const text of texts) {
      const dot = text.indexOf(".");
      const whole = dot < 0 ? text : text.slice(0, dot);
      const frac = (dot < 0 ? "" : text.slice(dot + 1)).padEnd(places, "0");
      total += BigInt(whole + frac);
    }
    const digits = total.toString().padStart(places + 1, "0");
    if (places === 0) return digits;
    const out = `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
    return out.replace(/\.?0+$/, "");
  }
  return String(texts.reduce((sum, text) => sum + Number(text), 0));
}

/** The key that makes prints one row: the exact time, the side and the aggressor's key; `null` for a print that does not name it. */
function groupKey(print: TapePrint): string | null {
  const taker = print[4];
  return taker === undefined ? null : `${print[0]}|${print[3]}|${taker}`;
}

/** Every print its own unit, newest first. */
function printUnits(tape: Pick<Tape, "prints" | "first">): TapeUnit[] {
  const units: TapeUnit[] = [];
  const { prints, first } = tape;
  for (let i = prints.length - 1; i >= 0; i--) {
    const print = prints[i];
    units.push({ key: first + i, t_ms: print[0], px: print[1], sz: print[2], usd: printUsd(print), buy: print[3] === "B" });
  }
  return units;
}

/**
 * The prints of one aggressor at one moment as one unit, the newest unit first. The key of a group is the number of
 * its first print (it does not change while the group grows or newer rows arrive above it); a print without an
 * aggressor key is a unit of its own. Nothing is dropped: the units' notionals add up to the prints'.
 */
function aggressorUnits(tape: Pick<Tape, "prints" | "first">): TapeUnit[] {
  const { prints, first } = tape;
  const groups = new Map<string, number[]>();
  const order: { at: number; members: number[] }[] = [];
  prints.forEach((print, i) => {
    const key = groupKey(print);
    const known = key === null ? undefined : groups.get(key);
    if (known) {
      known.push(i);
      return;
    }
    const members = [i];
    if (key !== null) groups.set(key, members);
    order.push({ at: i, members });
  });
  const units: TapeUnit[] = [];
  for (const { members } of order) {
    const head = prints[members[0]];
    if (members.length === 1) {
      units.push({ key: first + members[0], t_ms: head[0], px: head[1], sz: head[2], usd: printUsd(head), buy: head[3] === "B", fills: 1 });
      continue;
    }
    const fills = members.map((i) => prints[i]);
    const sz = sumDecimals(fills.map((print) => print[2]));
    const usd = fills.reduce((sum, print) => sum + printUsd(print), 0);
    let lo = fills[0][1];
    let hi = fills[0][1];
    for (const print of fills) {
      if (Number(print[1]) < Number(lo)) lo = print[1];
      if (Number(print[1]) > Number(hi)) hi = print[1];
    }
    const swept = Number(lo) !== Number(hi);
    const total = Number(sz);
    // one level: the price as the exchange wrote it; several: the volume-weighted one, at the decimals the prints carry
    const px = swept && total > 0 ? (usd / total).toFixed(columnDecimals(fills.map((print) => print[1]))) : head[1];
    units.push({ key: first + members[0], t_ms: head[0], px, sz, usd, buy: head[3] === "B", fills: fills.length, ...(swept ? { pxLo: lo, pxHi: hi } : {}) });
  }
  // the newest unit first, by its newest print (the prints of one moment arrive together, so this is the order of the stream)
  const newest = new Map(order.map(({ members }) => [first + members[0], members[members.length - 1]]));
  return units.sort((a, b) => (newest.get(b.key) as number) - (newest.get(a.key) as number));
}

/** The units of a tape: one per print, or one per aggressor and moment. Newest first. */
export function tapeUnits(tape: Pick<Tape, "prints" | "first">, grouping: TapeGrouping = "trade"): TapeUnit[] {
  return grouping === "aggressor" ? aggressorUnits(tape) : printUnits(tape);
}

/** The newest `count` units as rows; a unit under `minUsd` (the whale filter, 0 = all) is left out; a unit of `largeFrom` or more is large. */
export function unitRows(units: readonly TapeUnit[], count: number, largeFrom: number, minUsd = 0): TapeRow[] {
  const rows: TapeRow[] = [];
  for (const unit of units) {
    if (rows.length >= count) break;
    if (unit.usd < minUsd) continue;
    const row: TapeRow = { key: unit.key, t_ms: unit.t_ms, px: unit.px, sz: unit.sz, usd: unit.usd, buy: unit.buy, large: unit.usd >= largeFrom };
    if (unit.fills !== undefined) {
      row.fills = unit.fills;
      if (unit.pxLo !== undefined && unit.pxHi !== undefined) {
        row.pxLo = unit.pxLo;
        row.pxHi = unit.pxHi;
      }
    }
    rows.push(row);
  }
  return rows;
}

/** The newest `count` prints (or aggressors) as rows, the newest first; a row under `minUsd` (the whale filter, 0 = every print) is left out. */
export function tapeRows(tape: Pick<Tape, "prints" | "first">, count: number, largeFrom: number, minUsd = 0, grouping: TapeGrouping = "trade"): TapeRow[] {
  return unitRows(tapeUnits(tape, grouping), count, largeFrom, minUsd);
}

/** How many of the buffered prints are of at least `minUsd`. */
export function countAtLeast(prints: readonly TapePrint[], minUsd: number): number {
  if (!(minUsd > 0)) return prints.length;
  let n = 0;
  for (const print of prints) if (printUsd(print) >= minUsd) n += 1;
  return n;
}

/** How many of the units are of at least `minUsd`. */
export function unitsAtLeast(units: readonly TapeUnit[], minUsd: number): number {
  if (!(minUsd > 0)) return units.length;
  let n = 0;
  for (const unit of units) if (unit.usd >= minUsd) n += 1;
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
