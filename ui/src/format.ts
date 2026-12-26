// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { deskClock, deskClockMs } from "./deskTime.ts";
import { share } from "./shareMode.ts";

/** Power of ten of a positive number: 141.6 -> 2, 0.05 -> -2 (exact, no floating-point log). */
function magnitude(value: number): number {
  return Number(value.toExponential().split("e")[1]);
}

/**
 * Decimal places Hyperliquid accepts for a price at `px`: at most 5 significant figures and at
 * most `pxMaxDecimals - szDecimals` decimals (integers are always valid); `pxMaxDecimals` is 6 for
 * perps, 8 for spot. `xyz:NVDA` (szDecimals 3) at 130.45 -> 2 decimals (tick 0.01); below 100 ->
 * 3 decimals (tick 0.001).
 */
export function pxDecimals(px: number, szDecimals: number, pxMaxDecimals = 6): number {
  if (!(px > 0) || !isFinite(px)) return 0;
  // The magnitude of the price as it will be shown (5 significant figures): 9.99996 is "10.000",
  // three decimals, not four.
  return Math.max(0, Math.min(4 - magnitude(Number(px.toPrecision(5))), pxMaxDecimals - szDecimals));
}

/** Tick size at `px` as a display string ("0.01", "1"). */
export function fmtTick(px: number, szDecimals: number, pxMaxDecimals = 6): string {
  const decimals = pxDecimals(px, szDecimals, pxMaxDecimals);
  return decimals === 0 ? "1" : (10 ** -decimals).toFixed(decimals);
}

/** Decimals for a column of sizes: enough for the largest value, never more than the lot. */
export function sizeDecimals(maxSize: number, szDecimals: number): number {
  if (!(maxSize > 0)) return Math.min(szDecimals, 2);
  return Math.max(0, Math.min(szDecimals, 4 - magnitude(maxSize)));
}

const grouped = new Map<number, Intl.NumberFormat>();

/**
 * `value` with exactly `digits` decimals and thousands separators. The formatter is made once for each count
 * of decimals: `toLocaleString` with options builds a new one on every call, and with a chart's axis, its
 * footprint cells and the order book to write four times a second that was the heaviest single function of
 * the page (a seventh of its time while the chart was dragged with every study on).
 */
function grouping(value: number, digits: number): string {
  let format = grouped.get(digits);
  if (!format) {
    format = new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    grouped.set(digits, format);
  }
  return format.format(value);
}

/** A number with exactly `decimals` decimals and thousands separators; a value that rounds to zero carries no minus sign. */
export function fmtFixed(value: number | null | undefined, decimals: number): string {
  if (value == null || !isFinite(value)) return "—";
  return grouping(rounded(value, decimals), decimals);
}

/** A size of a column with `decimals`: one too small for them is "<0.001", never a "0.000" that reads as an empty price. */
export function fmtSz(value: number | null | undefined, decimals: number): string {
  if (value != null && value > 0 && rounded(value, decimals) === 0) return `<${fmtFixed(10 ** -decimals, decimals)}`;
  return fmtFixed(value, decimals);
}

/** A price on the market's own tick grid: always the same number of decimals at a price level. */
export function fmtTickPx(value: number | null | undefined, szDecimals: number, pxMaxDecimals = 6): string {
  if (value == null || !isFinite(value)) return "—";
  return fmtFixed(value, pxDecimals(value, szDecimals, pxMaxDecimals));
}

/** An average of prices (an average entry, a fill VWAP): one decimal more than the market's tick, about six significant figures. */
export function fmtAvgPx(value: number | null | undefined, szDecimals: number, pxMaxDecimals = 6): string {
  if (value == null || !isFinite(value)) return "—";
  return fmtFixed(value, pxDecimals(value, szDecimals, pxMaxDecimals) + 1);
}

/** The network as a person reads it: the demo has none, its market is made up. */
export const networkWord = (hello: { network?: string | null; sandbox?: boolean } | null | undefined): string => (hello?.sandbox ? "simulated" : (hello?.network ?? ""));

/**
 * A price that came as text (an answer of the core): its own digits, the thousands apart as everywhere on the desk: "60250.5" is "60,250.5".
 * The average of an order filled at several levels comes with every digit of the division ("446.0741342551231"): of its decimals it keeps the ones
 * that make six significant figures, one more than a price has, as `fmtAvgPx`.
 */
export function pxText(px: string | number | null | undefined): string {
  if (px === null || px === undefined) return "";
  let said = String(px);
  const [, head, tail] = /^-?(\d+)\.(\d+)$/.exec(said) ?? [];
  if (tail) {
    const keep = Number(head) > 0 ? Math.max(0, 6 - head.length) : tail.length - tail.replace(/^0+/, "").length + 6;
    if (tail.length > keep) said = Number(said).toFixed(Math.min(keep, 100)).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  }
  const [whole, ...rest] = said.split(".");
  return [whole.replace(/\B(?=(?:\d{3})+$)/g, ","), ...rest].join(".");
}

/**
 * A price where the market's tick is not at hand: about five significant figures, from no decimals
 * at 10,000 to eight below 0.0001 (a spot token at 0.0000264 keeps its digits).
 */
export function fmtPx(value: number | null | undefined): string {
  if (value == null || !isFinite(value)) return "—";
  const abs = Math.abs(value);
  return fmtFixed(value, abs >= 10000 ? 0 : abs >= 1000 ? 1 : abs >= 100 ? 2 : abs >= 1 ? 3 : abs >= 0.01 ? 5 : abs >= 0.0001 ? 6 : 8);
}

/** The prices of a market are dollars: every perp's, and a spot pair's against USDC. */
export const inDollars = (quote?: string | null): boolean => !quote || quote === "USDC";

/**
 * A price that stands alone, in the words of the desk (the market's strip, a window's title, a position's card, a menu, a confirmation, a notice): "$59,949";
 * of a spot pair against another token, its name after the number, "0.0123 HYPE". `text` is the price as `fmtTickPx`, `fmtAvgPx` or `fmtPx` wrote it. In a
 * column and on a scale (the book, the chart, the tables, the list of markets) the numbers stay bare and the head of the column says it: `priceHead`.
 */
export function pxAlone(text: string, quote?: string | null): string {
  if (!/\d/.test(text)) return text;
  if (!inDollars(quote)) return `${text} ${quote}`;
  return text.startsWith("-") ? `-$${text.slice(1)}` : `$${text}`;
}

/** The head of a column of prices: "Price, $". */
export const priceHead = (word: string, quote?: string | null): string => `${word}, ${inDollars(quote) ? "$" : quote}`;

/** A price in a column headed in dollars: the number alone; one that is in another token (a spot pair in the list of markets) keeps the token's name. */
export const pxInColumn = (text: string, quote?: string | null): string => (inDollars(quote) ? text : pxAlone(text, quote));

/** The number of a price written alone, for a field: "$59,949" and "59,949 HYPE" are "59949". */
export const pxPlain = (text: string): string => text.replace(/[$,]/g, "").replace(/ .*$/, "");

/** Rounds to `digits` decimals and folds -0 into 0. Signed labels round with this first, so a value that shows as zero never gets a minus sign. */
export function rounded(value: number, digits: number): number {
  const r = Number(value.toFixed(digits));
  return r === 0 ? 0 : r;
}

/**
 * Dollars. A figure written here is the person's own (a balance, a margin, a fee, a size, a result) and is the dots in share mode
 * (src/shareMode.ts): a market's own figure (a print of the tape, a book's depth) is `fmtUsdPublic`.
 */
export function fmtUsd(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  return share.amount(fmtUsdPublic(value, digits));
}

/** Dollars of the market, not of the person: a print, a total of the book, an open interest. Share mode leaves them. */
export function fmtUsdPublic(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  const r = rounded(value, digits);
  return `${r < 0 ? "-" : ""}$${grouping(Math.abs(r), digits)}`;
}

/**
 * A figure smaller than this (a hundredth of a cent) is zero for the screen: float noise, neither a gain nor a loss. Under it a sign
 * is not printed and a profit-and-loss figure has no tone (`pnlTone`).
 */
const MONEY_DUST = 5e-5;

/**
 * The digits to write a signed figure with so that its sign is true: `digits`, or, for a figure that is not zero but would round to
 * zero there, `cap` (a loss of $0.0015 reads -$0.0015, never +$0.00). A figure too small even for `cap` stays at `digits` and
 * rounds to zero.
 */
function truthfulDigits(value: number, digits: number, cap: number): number {
  if (value === 0 || rounded(value, digits) !== 0) return digits;
  return rounded(value, cap) !== 0 ? cap : digits;
}

/**
 * Dollars with a sign taken from the RAW value, never from the rounded text: a negative number is never written with a plus, whatever
 * the rounding. Cents; a figure under half a cent that is not dust goes to four decimals (-$0.0015). Dust (a loss of 1e-12) is a zero
 * with no sign at all, and so is anything else that is written as zero.
 */
export function fmtSignedUsd(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  const d = truthfulDigits(value, digits, digits === 2 ? 4 : digits);
  const r = rounded(value, d);
  return share.amount(`${r < 0 ? "-" : r === 0 || value < 0 ? "" : "+"}$${grouping(Math.abs(r), d)}`);
}

/** The sign of a profit-and-loss figure, from the raw value: 1 gain, -1 loss, 0 for zero and for dust. */
export function pnlSign(value: number | null | undefined): -1 | 0 | 1 {
  if (value == null || !isFinite(value) || Math.abs(value) < MONEY_DUST) return 0;
  return value > 0 ? 1 : -1;
}

/**
 * The text tone of a profit-and-loss figure, from the sign of the RAW value (never of its rounded text): green above zero, red below,
 * neutral at zero. `soft`: the dimmer pair of a sub-line.
 */
export function pnlTone(value: number | null | undefined, soft = false): string {
  const sign = pnlSign(value);
  if (sign === 0) return soft ? "text-fg-faint" : "text-fg-dim";
  // the dimmer pair keeps 4.5:1 on a card (the palette's red needs its `soft` shade to do it below full strength)
  return sign > 0 ? (soft ? "text-bid/85" : "text-bid") : soft ? "text-ask-soft/85" : "text-ask";
}

/**
 * A profit-and-loss figure of a position as the positions table writes it: `fmtSignedUsd`, except that a zero (and dust) is a plain
 * "$0.00" in the neutral tone, with no sign either way.
 */
export function fmtPnlUsd(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  return pnlSign(value) === 0 ? fmtUsd(0, digits) : fmtSignedUsd(value, digits);
}

/**
 * The SESSION FEE SAVINGS readout of the header: cents, except for a fraction of a cent (the first fills of a session are worth
 * that much: +$0.0036) which gets four decimals, so a fill that saved something never reads "+$0.00".
 */
export function fmtSavings(value: number | null | undefined): string {
  if (value == null || !isFinite(value)) return "—";
  const abs = Math.abs(value);
  return fmtSignedUsd(value, abs > 0 && abs < 0.01 ? 4 : 2);
}

/**
 * The size of an order in dollars, as the forms, the READY TO EXECUTE card and the toasts name it:
 * cents below $100 (a typed $11.50 never reads "$12"), whole dollars from there.
 */
export function fmtSizeUsd(value: number | null | undefined): string {
  if (value == null || !isFinite(value)) return "—";
  return fmtUsd(value, Math.abs(rounded(value, 2)) < 100 ? 2 : 0);
}

/** 950 -> "950", 999.6 -> "1.0K", 999,960 -> "1.0M" (the unit is chosen after rounding). */
export function fmtCompact(value: number | null | undefined): string {
  if (value == null || !isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (Math.round(abs) === 0) return "0";
  const sign = value < 0 ? "-" : "";
  if (Number((abs / 1e6).toFixed(1)) >= 1000) return `${sign}${(abs / 1e9).toFixed(2)}B`;
  if (Number((abs / 1e3).toFixed(1)) >= 1000) return `${sign}${(abs / 1e6).toFixed(1)}M`;
  if (Math.round(abs) >= 1000) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toFixed(0)}`;
}

/**
 * How the sizes of a column of the book are written: whole, with the decimals of the column, or all of them short ("580.6M") once the largest is `from` or
 * more. A token of a fraction of a cent rests by the hundred million, and eleven digits do not stand beside a price.
 */
export function columnSizes(largest: number, szDecimals: number, from: number): (value: number) => string {
  const decimals = sizeDecimals(largest, szDecimals);
  return largest >= from ? (value) => fmtCompact(value) : (value) => fmtSz(value, decimals);
}

/** The room a price takes in a column, in em of its text: the digits are of one width, the separators are narrow. */
export function priceEm(text: string): number {
  const narrow = (text.match(/[.,]/g) ?? []).length;
  return (text.length - narrow) * 0.64 + narrow * 0.3 + 0.4;
}

/**
 * The plus of a signed figure that is not money (a percent, bps): written for a gain and for zero, never for a loss. A loss that rounds to
 * zero (-0.003%) is an unsigned zero, not "+0.00%" and not "-0.00%": the columns of the tables keep their width.
 */
function plusOf(value: number, rounded_: number): string {
  return rounded_ > 0 || (rounded_ === 0 && value >= 0) ? "+" : "";
}

export function fmtPct(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  const r = rounded(value, digits);
  return `${plusOf(value, r)}${r.toFixed(digits)}%`;
}

export function fmtBps(value: number | null | undefined, digits = 1): string {
  if (value == null || !isFinite(value)) return "—";
  return `${rounded(value, digits).toFixed(digits)} bps`;
}

export function fmtSignedBps(value: number | null | undefined, digits = 2): string {
  if (value == null || !isFinite(value)) return "—";
  const r = rounded(value, digits);
  return `${plusOf(value, r)}${r.toFixed(digits)} bps`;
}

/** The time of day by the desk's clock (Local or UTC, src/deskTime.ts), with milliseconds: "14:03:07.250". */
export const fmtTime = (ms: number): string => deskClockMs(ms);

/** The same to the second: "14:03:07". */
export const fmtClock = (ms: number): string => deskClock(ms);

export function fmtDuration(ms: number): string {
  if (!isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A length of time without empty parts: 15 s -> "15s", 90 s -> "1m 30s", 30 min -> "30m", 90 min -> "1h 30m". */
export function fmtSpan(ms: number): string {
  if (!isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/**
 * Time left until something happens, in its two largest units: "1d 4h", "3h 12m", "12m 05s",
 * "45s". A part of a second left counts as a second (never "0s" before the moment); "now" at
 * zero or below.
 */
export function fmtCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const total = Math.ceil(ms / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function fmtMicros(us: number | null | undefined): string {
  if (us == null || !isFinite(us)) return "—";
  return us < 1000 ? `${Number.isInteger(us) ? us : us.toFixed(1)} µs` : `${(us / 1000).toFixed(1)} ms`;
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return "—";
  // 9.96 ms is "10 ms", not "10.0 ms"
  return `${ms < 9.95 ? ms.toFixed(1) : ms.toFixed(0)} ms`;
}

export function shortAddr(address: string | null | undefined): string {
  if (!address) return "—";
  return share.address(`${address.slice(0, 6)}...${address.slice(-4)}`);
}

/** The dex of a HIP-3 market, from its coin: "xyz" of "xyz:NVDA"; null for a market of Hyperliquid's own (BTC, a spot pair "@107" or "PURR/USDC"). */
export function dexOf(coin: string): string | null {
  const i = coin.indexOf(":");
  return i > 0 ? coin.slice(0, i) : null;
}

/** Strips the dex prefix for display: "xyz:NVDA" -> "NVDA". */
export function symbolOf(coin: string): string {
  const i = coin.indexOf(":");
  return i >= 0 ? coin.slice(i + 1) : coin;
}

/** How many characters of a long market name stay visible at its end when the middle is cut ("xyz:SOMELONGHIP3MARKETNAME2026" -> "xyz:SOME...2026"). */
export const MARKET_TAIL_CHARS = 4;

/**
 * A market name in two parts for a place that may be too narrow for it: the head (which the box cuts with an ellipsis, so the dex prefix
 * "xyz:" is always the first thing read) and the tail (the last characters, which are never cut, so "...NAME2026" and "...NAME2027" stay
 * different). A name short enough to be read whole has no tail.
 */
export function splitMarketName(name: string): { head: string; tail: string } {
  if (name.length <= MARKET_TAIL_CHARS + 6) return { head: name, tail: "" };
  return { head: name.slice(0, -MARKET_TAIL_CHARS), tail: name.slice(-MARKET_TAIL_CHARS) };
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}
