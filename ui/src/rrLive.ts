// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The live numbers of an R:R box on the chart: how large a position the risk buys, what the box wins and loses after
// the fees the account really pays (the exchange's maker and taker rates; none of its orders carries KERF's fee),
// the reward-to-risk, where the average entry would stand if the box fills on top of a position that is open, and
// where the position would be liquidated. They are estimates drawn on the box while it is dragged; the order itself is
// sized by `/api/order/plan` at the moment it is sent. No DOM and no React in here, so it is tested on its own
// (tests/rr-live.test.mjs).

import { stopWord } from "./stopWord.ts";
import { feeBpsNoRebate } from "./cost.ts";
import type { RiskTarget } from "./drawings.ts";
import { fmtSizeUsd } from "./format.ts";
import { marginProblem, minOrderProblem } from "./riskBox.ts";
import { ambientPooled, UNIFIED_LIQ_TEXT } from "./unifiedAccount.ts";

export type Side = "long" | "short";

/** The rates, in bps of the notional, a fill pays. `builder` is KERF's fee at the account's tier (0.0 to 0.5 bps). */
export interface FeeRates {
  makerBps: number;
  takerBps: number;
  builderBps: number;
}

/**
 * What each leg of a box pays, by the builder rule of the cost module (src/cost.ts). A Smart Maker entry is the person's own
 * post-only order: the maker rate alone, no KERF fee. A take-profit is a limit order (maker) and the stop a stop-market
 * (taker): trigger orders, no KERF fee; an entry that takes pays the taker rate alone. A negative maker rate is a rebate the
 * estimate does not count on, as the plate of a line does.
 */
export function legBps(rates: FeeRates, leg: "entry" | "tp" | "sl", entryMaker = true): number {
  return feeBpsNoRebate(leg === "sl" ? "taker" : leg === "tp" ? "limit" : entryMaker ? "maker" : "taker", rates);
}

export interface PositionNow {
  /** signed size in coins: positive long */
  szi: number;
  entryPx: number;
  /** the price the account's value was taken at (the position's mark); unknown: taken to be the box's entry */
  markPx?: number | null;
  /** the exchange's own liquidation price of this position now (`liquidation_px` of the position state); absent on paper and from an older core */
  liquidationPx?: number | null;
}

export interface MarginInput {
  /** the leverage the position would run at; null when it is not known */
  leverage: number | null;
  /** the market's maximum leverage: it sets the maintenance margin rate (1 / 2x of it) */
  maxLeverage: number | null;
  cross: boolean;
  /** cross margin: the account's value, and the maintenance margin of the positions other than this market's */
  accountValue: number | null;
  otherMaintenanceUsd: number;
  /**
   * cross margin: how many positions of the account share it once the box has filled (the open cross positions on the other markets and this
   * market's own). More than one and the account's value, which backs them all, moves with each: the estimate is approximate.
   */
  crossShared?: number;
  /**
   * the account pools its collateral in spot (Unified / Portfolio Margin): Hyperliquid gives its positions no liquidation price, and the box says so.
   * Absent: the page's own reading of the account (`ambientPooled`, src/unifiedAccount.ts), so a context built from the state alone still knows.
   */
  pooled?: boolean;
  /** what the account has free to margin now (the core's figure); null or absent: the box does not judge the margin */
  freeUsd?: number | null;
}

export interface RiskInput {
  kind: Side;
  entry: number;
  stop: number;
  targets: readonly RiskTarget[];
  risk: { mode: "usd" | "pct"; value: number };
  /** the account's equity, USD (null: a risk in percent cannot be worked out) */
  equity: number | null;
  rates: FeeRates;
  /** size step of the market: sizes are cut down to it */
  szDecimals: number;
  /** the position now open on this market, if any */
  position: PositionNow | null;
  margin: MarginInput;
  /** a Smart Maker entry (a maker order) or a level entry that takes (default maker) */
  entryMaker?: boolean;
  /** the smallest order the exchange takes, USD */
  minNotional?: number;
  /**
   * What the core's plan says of this box: its size (taken as it is, not worked out here), the loss at the stop and what every target wins.
   * With it the numbers of the box are the plan's, and the others (the average entry, the liquidation) are worked out for its size, so the chart and the
   * panel under it print one figure. Absent: the size the risk buys, cut to the lot, with the fees alone (an estimate, until the plan answers).
   */
  planned?: BoxSizing | null;
}

export interface TargetRow {
  n: number;
  px: number;
  share: number;
  r: number;
  grossUsd: number;
  feeUsd: number;
  netUsd: number;
}

export interface AverageEntry {
  before: number | null;
  after: number | null;
  /** the position after the box fills, signed coins and the side it is on */
  szAfter: number;
  sideAfter: Side | null;
  /** what the box does to the position: it opens one, adds to it, reduces it or reverses it */
  effect: "open" | "add" | "reduce" | "reverse";
}

export interface RiskLive {
  size: number;
  notionalUsd: number;
  /** the loss at the stop with the fees of both legs, and what the risk asked for */
  riskUsd: number;
  askedUsd: number;
  stopNetUsd: number;
  stopFeeUsd: number;
  entryFeeUsd: number;
  rows: TargetRow[];
  /** every target taken: the net win after the fees of the entry share and the exit of each */
  winNetUsd: number;
  /** net reward over net risk; null with no target that closes anything */
  rr: number | null;
  /** the same before fees */
  grossRr: number | null;
  average: AverageEntry | null;
  liquidation: { px: number; distancePct: number; /** cross margin shared with this many positions (more than one): the estimate is approximate */ sharedWith: number | null } | null;
  /** the exchange's own liquidation price of the position that is open on the market now, and how far it is from its mark (or the box's entry); null with no open position or none said */
  exchangeLiq: { px: number; distancePct: number } | null;
  /** the account is a unified one: there is no isolated liquidation price, and the panel says so where the price would be */
  pooled: boolean;
  /** why the box cannot be sized or sent, or null */
  problem: string | null;
}

const finite = (value: number) => Number.isFinite(value);

/** A size cut down to the market's step. */
export function cutSize(size: number, szDecimals: number): number {
  const step = 10 ** -Math.max(0, szDecimals);
  return Math.floor(size / step + 1e-9) * step;
}

/** The risk in dollars: as chosen, or its share of the equity. Null when a percent has no equity to take it of. */
export function riskDollars(risk: RiskInput["risk"], equity: number | null): number | null {
  if (!(risk.value > 0)) return null;
  if (risk.mode === "usd") return risk.value;
  return equity != null && equity > 0 ? (equity * risk.value) / 100 : null;
}

/** How the box changes the position, and where the average entry stands after it. */
export function averageEntry(kind: Side, entry: number, size: number, position: PositionNow | null): AverageEntry {
  const signed = kind === "long" ? size : -size;
  const had = position?.szi ?? 0;
  if (!position || had === 0) return { before: null, after: entry, szAfter: signed, sideAfter: kind, effect: "open" };
  const after = had + signed;
  const sideAfter: Side | null = Math.abs(after) < 1e-12 ? null : after > 0 ? "long" : "short";
  if (Math.sign(had) === Math.sign(signed)) {
    const avg = (position.entryPx * Math.abs(had) + entry * size) / (Math.abs(had) + size);
    return { before: position.entryPx, after: avg, szAfter: after, sideAfter, effect: "add" };
  }
  // the other way: the position shrinks and keeps its entry, or is closed, or flips and the rest is at the box's entry
  if (Math.abs(signed) < Math.abs(had)) return { before: position.entryPx, after: position.entryPx, szAfter: after, sideAfter, effect: "reduce" };
  if (Math.abs(signed) === Math.abs(had)) return { before: position.entryPx, after: null, szAfter: 0, sideAfter: null, effect: "reduce" };
  return { before: position.entryPx, after: entry, szAfter: after, sideAfter, effect: "reverse" };
}

/**
 * The price a position of `size` coins is liquidated at, by the exchange's rule: the maintenance margin rate is
 * 1 / (2 x the market's maximum leverage), and `liq = price - side x margin / size / (1 - rate x side)` where `price` is
 * the price the numbers are taken at and `margin` is what the position has beyond its maintenance margin at that price
 * (isolated: its own margin; cross: the account's value at that price less the maintenance margin of everything else).
 * `entry` is that price: for a new position the fill itself, for one that is open its mark, never its average entry (the
 * account's value already holds the profit or loss between the two). Checked against `liquidationPx` of live mainnet
 * positions (tests/mainnet-math.test.mjs). The flat rate is the first margin tier: a position large enough for a higher
 * tier is liquidated sooner than this says. Null when the inputs do not make one, or the position could not be
 * liquidated (a price at or below zero).
 */
export function liquidationPx(kind: Side, entry: number, size: number, margin: MarginInput): number | null {
  if (!(entry > 0) || !(size > 0) || !(margin.maxLeverage != null && margin.maxLeverage >= 1)) return null;
  const rate = 1 / (2 * margin.maxLeverage);
  const side = kind === "long" ? 1 : -1;
  const notional = entry * size;
  const maintenance = notional * rate;
  let available: number;
  if (margin.cross && margin.accountValue != null && margin.accountValue > 0) available = margin.accountValue - margin.otherMaintenanceUsd - maintenance;
  else if (margin.leverage != null && margin.leverage >= 1) available = notional / margin.leverage - maintenance;
  else return null;
  if (!(available > 0)) return entry;
  const px = entry - (side * available) / size / (1 - rate * side);
  return px > 0 && finite(px) ? px : null;
}

/**
 * The live numbers of a box. The size is what makes the loss at the stop, both legs' fees included, equal the risk (the plan
 * route does the same sum with the exchange's own lot and slippage); each target's net is its share of the move less the
 * fee of its share of the entry and of its own exit.
 */
export function riskLive(input: RiskInput): RiskLive {
  const { kind, entry, stop, targets, rates } = input;
  const long = kind === "long";
  const empty = (problem: string): RiskLive => ({ size: 0, notionalUsd: 0, riskUsd: 0, askedUsd: 0, stopNetUsd: 0, stopFeeUsd: 0, entryFeeUsd: 0, rows: [], winNetUsd: 0, rr: null, grossRr: null, average: null, liquidation: null, exchangeLiq: null, pooled: false, problem });
  if (!(entry > 0) || !(stop > 0)) return empty("the entry and the stop are prices above zero");
  if (long ? stop >= entry : stop <= entry) return empty(`a ${kind}'s stop must be ${long ? "below" : "above"} the entry`);
  const asked = riskDollars(input.risk, input.equity);
  if (asked == null) return empty(input.risk.mode === "pct" ? "a risk in % of equity needs the account's value" : "enter the risk");
  const dist = Math.abs(entry - stop);
  const entryUnit = (entry * legBps(rates, "entry", input.entryMaker !== false)) / 10_000;
  const stopUnit = (stop * legBps(rates, "sl")) / 10_000;
  const planned = input.planned ?? null;
  const given = planned && Number(planned.size) > 0 && finite(Number(planned.size)) ? Number(planned.size) : null;
  const size = given ?? cutSize(asked / (dist + entryUnit + stopUnit), input.szDecimals);
  const notional = size * entry;
  const entryFee = size * entryUnit;
  const stopFee = size * stopUnit;
  // the plan's loss at the stop counts the slippage of the stop's market exit as well: when it is known it is the loss
  const stopNet = given != null && planned?.lossUsd != null && finite(planned.lossUsd) ? -Math.abs(planned.lossUsd) : -(size * dist + entryFee + stopFee);
  const rows: TargetRow[] = [];
  let win = 0;
  let grossWin = 0;
  let closed = 0;
  targets.forEach((target, i) => {
    const part = (target.share > 0 ? target.share : 0) / 100;
    const gross = (long ? target.px - entry : entry - target.px) * size * part;
    const fee = size * part * entryUnit + size * part * ((target.px * legBps(rates, "tp")) / 10_000);
    rows.push({ n: i + 1, px: target.px, share: target.share, r: dist > 0 ? (long ? target.px - entry : entry - target.px) / dist : NaN, grossUsd: gross, feeUsd: fee, netUsd: gross - fee });
    win += gross - fee;
    grossWin += gross;
    closed += part;
  });
  if (given != null && planned?.winUsd != null && finite(planned.winUsd)) win = planned.winUsd;
  const risk = -stopNet;
  const grossRisk = size * dist;
  const minNotional = input.minNotional ?? 10;
  let problem: string | null = null;
  if (!(size > 0)) problem = "the risk is too small for one lot at this stop";
  else if (notional < minNotional) problem = minOrderProblem(minNotional);
  else if (input.margin.leverage != null && input.margin.leverage >= 1 && input.margin.freeUsd != null && notional / input.margin.leverage > input.margin.freeUsd + 1e-9) problem = marginProblem(notional / input.margin.leverage, input.margin.freeUsd);
  return {
    size,
    notionalUsd: notional,
    riskUsd: risk,
    askedUsd: asked,
    stopNetUsd: stopNet,
    stopFeeUsd: stopFee,
    entryFeeUsd: entryFee,
    rows,
    winNetUsd: win,
    rr: closed > 0 && risk > 0 ? win / closed / risk : null,
    grossRr: closed > 0 && grossRisk > 0 ? grossWin / closed / grossRisk : null,
    average: size > 0 ? averageEntry(kind, entry, size, input.position) : null,
    liquidation: size > 0 ? liquidationOf(kind, entry, size, input.margin, input.position) : null,
    exchangeLiq: exchangeLiqOf(entry, input.position),
    pooled: input.margin.pooled ?? ambientPooled(),
    problem,
  };
}

/** The exchange's own liquidation price of the open position, with its distance from the mark the account was valued at (the box's entry without one). */
function exchangeLiqOf(entry: number, position: PositionNow | null): RiskLive["exchangeLiq"] {
  const px = position?.liquidationPx;
  if (!position || position.szi === 0 || px == null || !(px > 0) || !finite(px)) return null;
  const from = position.markPx != null && position.markPx > 0 ? position.markPx : entry;
  return { px, distancePct: ((px - from) / from) * 100 };
}

function liquidationOf(kind: Side, entry: number, size: number, margin: MarginInput, position: PositionNow | null): RiskLive["liquidation"] {
  // the position that stands once the box has filled: its size is what the liquidation price is worked out for
  const average = averageEntry(kind, entry, size, position);
  const sideAfter = average.sideAfter;
  if (!sideAfter || average.after == null) return null;
  // The exchange's rule works from the price of the moment, not from the average entry: at the fill the market is at
  // the box's entry, and the account is worth what it is worth now plus what the open position makes or loses on the
  // way from its mark to that entry. (Worked from the average entry with today's account value, the estimate was off
  // by about the distance between the two for every add to a position in profit or loss.)
  const had = position?.szi ?? 0;
  const mark = position?.markPx != null && position.markPx > 0 ? position.markPx : entry;
  const moved = had !== 0 ? had * (entry - mark) : 0;
  const atFill: MarginInput = margin.cross && margin.accountValue != null ? { ...margin, accountValue: margin.accountValue + moved } : margin;
  // isolated: the margin of the whole position at its leverage, on the average entry (what the exchange posts for it)
  const price = atFill.cross && atFill.accountValue != null && atFill.accountValue > 0 ? entry : average.after;
  const px = liquidationPx(sideAfter, price, Math.abs(average.szAfter), atFill);
  if (px == null) return null;
  // cross margin shared with other positions: the account's value moves with each of them, so the estimate is a sketch, and says so
  const shared = margin.cross && margin.crossShared != null && margin.crossShared > 1 ? margin.crossShared : null;
  return { px, distancePct: ((px - entry) / entry) * 100, sharedWith: shared };
}

/** "+$98.12" / "-$51.33". */
export function signedUsd(value: number): string {
  const abs = Math.abs(value);
  const text = abs >= 1000 ? abs.toLocaleString("en-US", { maximumFractionDigits: 0 }) : abs.toFixed(2);
  return `${value > 0 ? "+" : value < 0 ? "-" : ""}$${text}`;
}

/** The line a box says of its fees: "1.5 maker / 4.5 taker, no KERF fee". */
export function feeLine(rates: FeeRates): string {
  const num = (value: number) => (Math.round(value * 100) / 100).toString();
  return `${num(rates.makerBps)} maker / ${num(rates.takerBps)} taker, no KERF fee`;
}

// ---- what the box says of itself ----

export type Tone = "head" | "gain" | "loss" | "warn" | "dim" | "plain";

export interface PanelSegment {
  text: string;
  tone: Tone;
}

/** A line of the box's panel: pieces that each carry their own colour. */
export type PanelLine = PanelSegment[];

const dollars = (value: number) => `$${value >= 1000 ? Math.round(value).toLocaleString("en-US") : value.toFixed(2)}`;

/** The size of a box in coins and its notional: the one figure the panel under the chart and the label on the chart both print. */
export interface BoxSizing {
  /** the size as written (the core's own words when the plan gave it) */
  size: string;
  notionalUsd: number;
  /** the plan's loss at the stop (fees and the stop's slippage included) and what all the targets win, net: absent or null where the plan did not say */
  lossUsd?: number | null;
  winUsd?: number | null;
}

/** The words of a box's size and notional. The only place they are written: the panel's "size 0.12 HYPE" and the chart's "LONG 0.12 HYPE · $7.70" read them here. */
export function sizingWords(sizing: BoxSizing): { size: string; notional: string } {
  return { size: sizing.size, notional: fmtSizeUsd(sizing.notionalUsd) };
}

/**
 * The lines the box writes on itself (the panel beside it): the size, the risk and the reward-to-risk, the net P&L at the
 * targets and at the stop after fees, the average entry and the liquidation estimate where there are some, and the rates the
 * fees were worked out with. A box that cannot be sized says why in one line instead.
 */
export function panelLines(input: {
  kind: Side;
  name: string;
  live: RiskLive;
  equity: number | null;
  rates: FeeRates;
  fmtPx: (px: number) => string;
  fmtSize: (size: number) => string;
  /** a short chart: the rates line is left out */
  compact?: boolean;
  /** the size the core's plan gave the box: written as it is (the numbers of `live` are worked out for it); absent: the estimate's own */
  sizing?: BoxSizing | null;
}): PanelLine[] {
  const { kind, live } = input;
  if (live.problem && live.size <= 0) return [[{ text: kind.toUpperCase(), tone: "head" }, { text: ` ${live.problem}`, tone: "warn" }]];
  const lines: PanelLine[] = [];
  const words = sizingWords(input.sizing ?? { size: input.fmtSize(live.size), notionalUsd: live.notionalUsd });
  lines.push([
    { text: kind.toUpperCase(), tone: "head" },
    { text: ` ${words.size} ${input.name} · ${words.notional}`, tone: "plain" },
  ]);
  const pct = input.equity != null && input.equity > 0 ? ` (${((live.riskUsd / input.equity) * 100).toFixed(2)}% eq)` : "";
  const ratio = live.rr == null || !Number.isFinite(live.rr) ? "—" : `1:${live.rr >= 10 ? live.rr.toFixed(1) : live.rr.toFixed(2)}`;
  lines.push([
    { text: `risk ${dollars(live.riskUsd)}${pct}`, tone: "plain" },
    { text: " · R:R ", tone: "dim" },
    { text: ratio, tone: live.rr != null && live.rr >= 1 ? "gain" : "warn" },
  ]);
  lines.push([
    { text: "net ", tone: "dim" },
    { text: `${live.rows.length > 1 ? `all ${stopWord().tp} ` : `${stopWord().tp} `}${signedUsd(live.winNetUsd)}`, tone: live.winNetUsd >= 0 ? "gain" : "loss" },
    { text: " · ", tone: "dim" },
    { text: `${stopWord().sl} ${signedUsd(live.stopNetUsd)}`, tone: "loss" },
  ]);
  const average = live.average;
  if (average && average.effect !== "open") {
    const was = average.before == null ? "" : input.fmtPx(average.before);
    const text = average.after == null ? `closes the position at ${was}` : average.effect === "reduce" ? `reduces it, entry stays ${was}` : average.effect === "reverse" ? `reverses it, new entry ${input.fmtPx(average.after)}` : `avg ${was} → ${input.fmtPx(average.after)}`;
    lines.push([{ text, tone: "plain" }]);
  }
  const distanceText = (distance: number) => `(${distance >= 0 ? "+" : "-"}${Math.abs(distance).toFixed(1)}%)`;
  // a unified account: the exchange gives no liquidation price, so the field says that (never a bare dash) and the desk's own estimate follows it
  if (live.pooled) lines.push([{ text: `liq ${UNIFIED_LIQ_TEXT}`, tone: "plain" }]);
  if (live.liquidation && live.pooled) {
    lines.push([{ text: `est. liq ≈ ${input.fmtPx(live.liquidation.px)} ${distanceText(live.liquidation.distancePct)} from the unified balance`, tone: "dim" }]);
  } else if (live.liquidation) {
    const shared = live.liquidation.sharedWith;
    // cross margin shared with other positions: no "≈ price" as if it were exact, but the price and the plain words that it is an estimate
    if (shared != null) {
      lines.push([{ text: `liq ${input.fmtPx(live.liquidation.px)} ${distanceText(live.liquidation.distancePct)}`, tone: "plain" }]);
      lines.push([{ text: `≈ est., cross margin shared with ${shared} positions`, tone: "warn" }]);
    } else lines.push([{ text: `liq ≈ ${input.fmtPx(live.liquidation.px)} ${distanceText(live.liquidation.distancePct)}`, tone: "plain" }]);
  } else if (!live.pooled) lines.push([{ text: "liq —", tone: "dim" }]);
  // the position that is open: the exchange's own figure, not an estimate
  if (live.exchangeLiq) lines.push([{ text: `open position: exchange liq ${input.fmtPx(live.exchangeLiq.px)} ${distanceText(live.exchangeLiq.distancePct)}`, tone: "plain" }]);
  if (live.problem) lines.push([{ text: live.problem, tone: "warn" }]);
  if (!input.compact) lines.push([{ text: `fees ${feeLine(input.rates)}`, tone: "dim" }]);
  return lines;
}
