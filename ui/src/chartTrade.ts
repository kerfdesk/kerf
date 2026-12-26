// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Trading on the candle chart, the parts that need no DOM: which order a Shift+Click places (the side
// and the type by where the price is against the last price, the refusals of the chart menu's orders),
// the four readings on the plate of a level that is dragged (price, size, distance, what it would
// realize), and a scaled grid shifted in parallel by dragging any of its levels. Tested on its own
// (tests/chart-trade.test.mjs).

import { menuItems, type MenuInput } from "./chartMenu.ts";
import { distanceBps, triggerPnl, type GridInfo, type LevelMove } from "./chart.ts";
import { feeBpsNoRebate } from "./cost.ts";
import { fmtFixed, fmtPct, fmtSignedBps, fmtSignedUsd, fmtSizeUsd, pnlSign } from "./format.ts";
import type { FeeTier, Hello, Market } from "./types.ts";
import { createCell } from "./prefs.ts";

/**
 * Whether the desk page's Smart Maker form has reached this pop-out window (null: this is the desk page, whose
 * form is its own). The pop-out sets it; a Shift+Click there waits for it, like the execution hotkeys.
 */
export const popoutForm = createCell<boolean | null>(null);

// ---- Shift+Click ----

export type ShiftSide = "buy" | "sell";

/**
 * The side a click at `px` takes against the last price. A limit rests on the passive side (a buy below
 * it, a sell above it); a stop entry waits on the aggressive side (a buy above it, a sell below it).
 * Null at the last price itself: neither side is meant.
 */
export function shiftSide(px: number, last: number, stop: boolean): ShiftSide | null {
  if (!(px > 0) || !(last > 0) || Math.abs(px - last) <= last * 1e-9) return null;
  const above = px > last;
  return stop ? (above ? "buy" : "sell") : above ? "sell" : "buy";
}

/** What the chart knows when Shift+Click is pressed (or, for the ghost line, shown). */
export interface ShiftContext {
  px: number;
  pxText: string;
  last: number;
  bestBid: number | null;
  bestAsk: number | null;
  /** Shift+Alt: a stop (breakout) entry instead of a limit */
  stop: boolean;
  oneClick: boolean;
  /** the size of the Smart Maker form, USD (0: none) */
  sizeUsd: number;
  /** the form sizes by risk: what it says of the size ("max risk $100"). The dollars are the core's to say, for the price of the click (`sizeUsd` is then the risk). */
  risk?: string | null;
  /** the form's stop-loss, for a size by risk */
  stopPx?: number | null;
  /** why the market's data cannot be trusted now */
  stale?: string;
  /** a Bar Replay is on the chart: only its own paper orders go there */
  replay: boolean;
  /** a spread chart has no price to trade */
  spread: boolean;
  /** this is a pop-out window, and whether the desk page's Smart Maker form has reached it */
  popout: boolean;
  formReady: boolean;
  /** Reduce only is on in that form (never on a spot pair): a limit order from the chart is reduce-only too, a stop entry only opens */
  reduceOnly?: boolean;
}

export type ShiftPlan = { ok: true; side: ShiftSide; type: "limit" | "stop"; /** null: a size by risk, asked of the core when the order is sent */ usd: number | null; send: boolean; text: string } | { ok: false; reason: string };

/**
 * The order a click places, or why it does not. The refusals are those of the execution hotkeys (no size,
 * stale data, a pop-out without the form) and of the menu's orders (a 1-click price on the wrong side of the
 * book, under the minimum). With 1-click unlocked the order is sent; without it, the order form opens with the price.
 */
export function shiftPlan(input: ShiftContext): ShiftPlan {
  if (input.replay) return { ok: false, reason: "a Replay trades with its own paper account: use its right-click menu, not the desk's orders" };
  if (input.spread) return { ok: false, reason: "a spread has no price to trade" };
  const side = shiftSide(input.px, input.last, input.stop);
  if (!side) return { ok: false, reason: "this price is the last price: click below it to buy or above it to sell (Shift+Alt: the other way round)" };
  if (input.stale) return { ok: false, reason: `stale market data (${input.stale})` };
  if (input.popout && !input.formReady) return { ok: false, reason: "the Smart Maker form of the desk page has not reached this window: keep the desk page open" };
  if (!(input.sizeUsd > 0)) return { ok: false, reason: "no size in the Smart Maker form" };
  const sideText = side === "buy" ? "BUY" : "SELL";
  const risk = input.risk ?? null;
  // a size by risk is the distance to the stop-loss: on the wrong side of this price there is none
  if (risk !== null && input.stopPx != null && (side === "buy" ? input.stopPx >= input.px : input.stopPx <= input.px))
    return { ok: false, reason: `the size is by risk, and the form's stop-loss is ${side === "buy" ? "above" : "below"} this price` };
  const usd = risk === null ? input.sizeUsd : null;
  const sizeWords = risk ?? fmtSizeUsd(input.sizeUsd);
  if (input.stop) {
    if (input.popout && !input.oneClick) return { ok: false, reason: "the breakout entry form is on the desk page" };
    if (input.oneClick && input.reduceOnly) return { ok: false, reason: "Reduce only is on in the order entry, and a stop entry opens a position" };
    const type = "stop" as const;
    return { ok: true, side, type, usd, send: input.oneClick, text: `${sideText} STOP ${sizeWords} @ ${input.pxText}` };
  }
  if (!input.oneClick && input.popout) return { ok: false, reason: "the order forms are on the desk page: unlock 1-click to place an order from this window" };
  const menu: MenuInput = { px: input.px, pxText: input.pxText, last: input.last, bestBid: input.bestBid, bestAsk: input.bestAsk, oneClick: input.oneClick, quickUsd: usd ?? Infinity, stale: input.stale };
  const item = menuItems(menu).find((candidate) => candidate.action === side);
  if (item && !item.enabled) return { ok: false, reason: item.why ?? "the order is not available" };
  return { ok: true, side, type: "limit", usd, send: input.oneClick, text: `${sideText} ${sizeWords} @ ${input.pxText}${input.oneClick && input.reduceOnly ? " reduce-only" : ""}` };
}

/** What the line at the pointer said of the order a Shift+Click places. */
export interface ShiftLine {
  px: number;
  ok: boolean;
  side: ShiftSide;
  stop: boolean;
}

/**
 * Whether a click would place another order than the line at the pointer names: the price went through the pointer, or the scale moved under it, since the
 * line was drawn (the pointer rests, the market does not). Another price, the other side, a limit for a stop entry, or an order where the line said "refused".
 * A line that says "refused" for a click that is refused too is the same answer. The size is not compared: a form sized in coins is worth other dollars at
 * every tick, and the order is the same one.
 */
export function shiftLineMoved(shown: ShiftLine, px: number, now: Omit<ShiftLine, "px"> | null): boolean {
  if (!now) return true;
  if (!shown.ok && !now.ok) return false;
  return shown.ok !== now.ok || shown.px !== px || shown.side !== now.side || shown.stop !== now.stop;
}

// ---- the plate of a level being dragged ----

export type PlateTone = "side" | "text" | "dim" | "up" | "down";

/** What a reading is about: a narrow plate gives them up in this order (size, distance from the last price, R:R) and keeps the price, the move and the P&L. */
export type PlatePart = "size" | "dist" | "pnl" | "rr" | "moved";

export interface PlateReading {
  text: string;
  tone: PlateTone;
  part?: PlatePart;
}

/**
 * The tone of a profit-and-loss reading, from the sign of the RAW figure (`pnlSign` of src/format.ts): a loss of $0.0015 is red and reads -$0.0015, never
 * green and never with a plus, whatever it rounds to; a zero (and dust) is neither.
 */
export function pnlPlateTone(pnl: number): PlateTone {
  const sign = pnlSign(pnl);
  return sign > 0 ? "up" : sign < 0 ? "down" : "text";
}

/**
 * The readings that fit `room` px: all of them while they do; else without the faint ones and the captions (`from last`); else
 * one by one without the size, the distance from the last price and the R:R, in that order. `measure` is the width of a text and
 * `gap` the space between two readings. What is left may still be wider than `room`: the price, the move and the P&L stay.
 */
export function fitPlate(readings: readonly PlateReading[], measure: (text: string) => number, room: number, gap = 8): PlateReading[] {
  const width = (list: readonly PlateReading[]) => list.reduce((sum, reading) => sum + measure(reading.text), 0) + gap * Math.max(0, list.length - 1);
  if (width(readings) <= room) return [...readings];
  let list = readings.filter((reading) => reading.tone !== "dim").map((reading) => ({ ...reading, text: reading.text.replace(" from last", "") }));
  for (const part of ["size", "dist", "rr"] as const) {
    if (width(list) <= room) break;
    // a plate with no P&L (a grid, a stop without its entry) keeps what it has: the cuts are for the numbers that can be spared
    if (!list.some((reading) => reading.part === "pnl")) break;
    list = list.filter((reading) => reading.part !== part);
  }
  return list;
}

/** How far a line has moved from where its order stands, in basis points of that price (positive: up). NaN without a price. */
export function movedBps(from: number, to: number): number {
  return from > 0 && Number.isFinite(to) ? ((to - from) / from) * 10_000 : Number.NaN;
}

/**
 * What a resting limit order pays when it fills at `px`: the maker rate on its whole notional (a rebate is not counted on, as for
 * a take-profit). A limit placed from the chart is a manual order: no KERF fee (the builder rule, src/cost.ts). The fee of the
 * entry of a position it closes is paid already and is not in it.
 */
export function limitFeeUsd(px: number, sz: number, fees: ExitFees): number {
  return (Math.abs(sz) * px * feeBpsNoRebate("limit", fees)) / 10_000;
}

/**
 * What a limit order of `sz` coins filled at `px` makes of the position it meets: when it reduces, closes or flips the position,
 * the P&L of the part that closes (the fee of the whole fill taken off, when the rates are known); when it opens or adds, nothing
 * is realized: its notional and fee, and the position it leaves.
 */
export function limitReading(position: { entry: number; szi: number } | undefined, isBuy: boolean, sz: number, px: number, fees: ExitFees | null, fmt: Pick<PlateFormat, "px">): PlateReading {
  const fee = fees ? limitFeeUsd(px, sz, fees) : null;
  const held = position ? Math.abs(position.szi) : 0;
  const opposite = position !== undefined && held > 0 && Math.sign(position.szi) === (isBuy ? -1 : 1);
  if (position && opposite) {
    const reduced = Math.min(sz, held);
    const pnl = (px - position.entry) * reduced * Math.sign(position.szi) - (fee ?? 0);
    const tail = sz > held + 1e-12 ? "flips it" : sz >= held - 1e-12 ? "closes it" : `reduces ${Math.round((reduced / held) * 100)}%`;
    return { text: `PnL ${fmtSignedUsd(pnl)}${fees ? " after fees" : ""} · ${tail}`, tone: pnlPlateTone(pnl), part: "pnl" };
  }
  const made = position ? resultingPosition(position, isBuy, sz, px) : null;
  const text = [fmtSizeUsd(sz * px), ...(fee !== null ? [`fee ${fmtSizeUsd(fee)}`] : []), ...(made ? [`avg ${fmt.px(made.entry)}`, `pos ${fmtFixed(Math.abs(made.szi), 4).replace(/\.?0+$/, "")}`] : [])];
  return { text: text.join(" · "), tone: "dim", part: "pnl" };
}

/** What a limit order of `sz` coins at `px` makes of a position: its size and average entry afterwards, null when it closes it. */
export function resultingPosition(position: { entry: number; szi: number }, isBuy: boolean, sz: number, px: number): { szi: number; entry: number } | null {
  const signed = isBuy ? sz : -sz;
  const total = position.szi + signed;
  if (Math.abs(total) < 1e-12) return null;
  // the same side: the average of the two; reducing keeps the entry; through zero the rest is at this price
  if (Math.sign(total) === Math.sign(position.szi)) {
    const added = Math.sign(signed) === Math.sign(position.szi);
    return { szi: total, entry: added ? (position.szi * position.entry + signed * px) / total : position.entry };
  }
  return { szi: total, entry: px };
}

/** The range and the levels a grid has once `kind` of its lines is dragged to `px`: a bound moves alone, any other level shifts the whole grid in parallel. */
export function movedGrid(grid: GridInfo, kind: LevelMove["kind"], levelPx: number, px: number): { start: number; end: number; levels: number[] } {
  if (kind === "ladder_start") return { start: px, end: grid.end, levels: [] };
  if (kind === "ladder_end") return { start: grid.start, end: px, levels: [] };
  const delta = px - levelPx;
  return { start: grid.start + delta, end: grid.end + delta, levels: grid.levels.map((level) => level.px + delta) };
}

/** The body of `/api/ladder/move` for a grid line dragged to `px`: a bound re-ranges the grid, any other level shifts both bounds by the same price delta. */
export function ladderShiftBody(move: Pick<LevelMove, "kind" | "oid" | "other" | "grid">, levelPx: number, px: number): { id: number; start_px: number; end_px: number } {
  const grid = move.grid;
  if (move.kind === "ladder_level" && grid) {
    const next = movedGrid(grid, move.kind, levelPx, px);
    return { id: grid.id, start_px: next.start, end_px: next.end };
  }
  const other = move.other ?? px;
  return move.kind === "ladder_start" ? { id: move.oid, start_px: px, end_px: other } : { id: move.oid, start_px: other, end_px: px };
}

/** Why a grid dragged this way is refused before it is sent (the same rule as the core): its nearest level must stay on the passive side of the last price. */
export function gridProblem(long: boolean, nearestPx: number, last: number): string | null {
  if (!(nearestPx > 0)) return "the price must be above zero";
  if (!(last > 0)) return null;
  if (long && nearestPx >= last) return "a buy ladder's levels must stay below the last price";
  if (!long && nearestPx <= last) return "a sell ladder's levels must stay above the last price";
  return null;
}

export interface PlateFormat {
  /** a price as the market writes it */
  px: (value: number) => string;
  /** a size in coins as the market writes it */
  sz: (value: number) => string;
  /** the rates an exit pays, for the P&L after fees; absent or null (not known yet): the P&L of the prices alone */
  fees?: ExitFees | null;
}

/**
 * The rates of a market, in basis points of the notional: what the plate takes an exit's fee from. `builderBps` is KERF's rate on
 * the market; an exit does not pay it (a stop, a take-profit and a manual limit carry no builder code), an algorithm's post-only
 * entry does.
 */
export interface ExitFees {
  takerBps: number;
  makerBps: number;
  builderBps: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The rates an exit is priced with: the market's own (the account's fee tier scaled for its dex and growth mode, with this
 * terminal's builder fee, as every estimate of the page prices a trade), or the account's tier from `hello` and the builder's
 * standard rate while the market list has not come. Null when neither is known: the plate then shows the P&L of the prices alone.
 */
export function exitFeesOf(market: Pick<Market, "taker_bps" | "maker_bps" | "builder_bps" | "growth_mode"> | undefined, hello: Pick<Hello, "fees" | "builder"> | null | undefined): ExitFees | null {
  if (market && finite(market.taker_bps) && finite(market.maker_bps) && finite(market.builder_bps)) return { takerBps: market.taker_bps, makerBps: market.maker_bps, builderBps: market.builder_bps };
  const tier: FeeTier | undefined = hello?.fees;
  if (!tier || !finite(tier.taker_bps) || !finite(tier.maker_bps)) return null;
  const builder = hello?.builder;
  const builderBps = builder && builder.active ? (market?.growth_mode ? builder.fee_bps_growth : builder.fee_bps_standard) : 0;
  return { takerBps: tier.taker_bps, makerBps: tier.maker_bps, builderBps: finite(builderBps) ? builderBps : 0 };
}

/**
 * What a stop or a take-profit that fires at `px` pays to close `szi` coins, in dollars: a stop is a trigger market order and
 * pays the taker rate, a take-profit is a limit order and pays the maker rate (never less than nothing: a rebate is not counted
 * on). Neither pays KERF's fee: a trigger order carries no builder code (the builder rule, src/cost.ts). The fee of the entry is
 * paid already and is not in it.
 */
export function exitFeeUsd(kind: "sl" | "tp", px: number, szi: number, fees: ExitFees): number {
  return (Math.abs(szi) * px * feeBpsNoRebate(kind === "sl" ? "taker" : "limit", fees)) / 10_000;
}

/** The P&L a stop or take-profit at `px` would realize against the position's `entry`, the exit's fee taken off. */
export function triggerPnlAfterFees(kind: "sl" | "tp", px: number, entry: number, szi: number, fees: ExitFees): number {
  return triggerPnl(px, entry, szi) - exitFeeUsd(kind, px, szi, fees);
}

/**
 * The reward of a trade against its risk, as the plate writes it: `1:2.4` for a take-profit 2.4 times as far from the entry
 * as the stop is. `risk-free` when the stop is at the entry or beyond it (it locks a gain in); a dash while the trade has no
 * stop or no take-profit, or its take-profit is on the losing side of the entry.
 */
export function riskReward(entry: number, stopPx: number | null | undefined, targetPx: number | null | undefined, long: boolean): string {
  if (!(entry > 0) || stopPx == null || targetPx == null || !(stopPx > 0) || !(targetPx > 0)) return "—";
  const risk = long ? entry - stopPx : stopPx - entry;
  const reward = long ? targetPx - entry : entry - targetPx;
  if (!(reward > 0)) return "—";
  if (!(risk > entry * 1e-9)) return "risk-free";
  const ratio = reward / risk;
  return `1:${ratio >= 100 ? "99+" : ratio >= 10 ? ratio.toFixed(0) : ratio >= 1 ? ratio.toFixed(1) : ratio.toFixed(2)}`;
}

/**
 * The readings on the plate of a held level, for the price `px` it would be dropped at: the price, the size
 * (coins and dollars), how far it is from the last price (percent and bps) and, for a stop or a take-profit,
 * what it would realize against the position's entry and the trade's R:R with it there; for a limit order the position it would make; for a grid
 * its new range, its levels, its size and the distance of its nearest level.
 */
export function plateReadings(move: LevelMove, label: string, levelPx: number, px: number, last: number, fmt: PlateFormat): PlateReading[] {
  const out: PlateReading[] = [];
  const bps = distanceBps(px, last);
  if (move.grid && (move.kind === "ladder_start" || move.kind === "ladder_end" || move.kind === "ladder_level")) {
    const next = movedGrid(move.grid, move.kind, levelPx, px);
    const count = move.grid.levels.length;
    const total = move.grid.levels.reduce((sum, level) => sum + level.sz * level.px, 0);
    // the nearest level of the new grid to the last price
    const nearest = move.kind === "ladder_level" ? (move.long ? Math.max(...next.levels) : Math.min(...next.levels)) : move.long ? Math.max(next.start, next.end) : Math.min(next.start, next.end);
    // a level between the ends is a size on its own line: the plate names the grid it shifts
    const name = move.kind === "ladder_level" ? `GRID #${move.grid.id}` : label;
    out.push({ text: `${name} ${fmt.px(Math.min(next.start, next.end))} - ${fmt.px(Math.max(next.start, next.end))}`, tone: "side" });
    out.push({ text: `${count} levels`, tone: "text" });
    out.push({ text: `total ${fmtSizeUsd(total)}`, tone: "text" });
    out.push({ text: `nearest ${Number.isFinite(distanceBps(nearest, last)) ? fmtPct(distanceBps(nearest, last) / 100) : "—"}`, tone: "dim" });
    return out;
  }
  const isLimit = move.kind === "limit";
  const name = isLimit ? (move.long ? "BUY" : "SELL") : label;
  out.push({ text: `${name} ${fmt.px(px)}`, tone: "side" });
  // the size of the order behind the line: a stop or take-profit closes `szi` coins, a limit or an entry has its own
  const sz = Math.abs(move.szi ?? move.size ?? 0);
  out.push({ text: sz > 0 ? `${fmt.sz(sz)} · ${fmtSizeUsd(sz * px)}` : "size —", tone: "text", part: "size" });
  out.push({ text: Number.isFinite(bps) ? `${fmtSignedBps(bps, 1)} / ${fmtPct(bps / 100)} from last` : "—", tone: "text", part: "dist" });
  const fees = fmt.fees ?? null;
  if ((move.kind === "sl" || move.kind === "tp") && move.entry != null && move.entry > 0 && move.szi) {
    const pnl = fees ? triggerPnlAfterFees(move.kind, px, move.entry, move.szi, fees) : triggerPnl(px, move.entry, move.szi);
    out.push({ text: `PnL ${fmtSignedUsd(pnl)}${fees ? " after fees" : ""}`, tone: pnlPlateTone(pnl), part: "pnl" });
    // the trade's reward against its risk with this line where it is held: the stop moved against the take-profit, or the take-profit against the stop
    const stopPx = move.kind === "sl" ? px : move.stopPx;
    const targetPx = move.kind === "tp" ? px : move.targetPx;
    out.push({ text: `R:R ${riskReward(move.entry, stopPx, targetPx, move.szi > 0)}`, tone: "text", part: "rr" });
  } else if (isLimit && sz > 0) out.push(limitReading(move.position, move.long, sz, px, fees, fmt));
  else out.push({ text: "PnL —", tone: "dim", part: "pnl" });
  // how far the line has been carried from where its order stands
  const moved = movedBps(levelPx, px);
  if (Number.isFinite(moved) && Math.abs(moved) >= 0.05) out.push({ text: `moved ${fmtSignedBps(moved, 1)}`, tone: "text", part: "moved" });
  return out;
}

// ---- the ask before a line is moved (1-click locked) ----

/** What the confirmation of a move is called: the thing the line stands for. */
const MOVE_TITLE: Record<string, string> = {
  sl: "stop",
  tp: "take-profit",
  limit: "limit order",
  entry: "breakout entry level",
  ladder_start: "ladder start",
  ladder_end: "ladder end",
  ladder_level: "ladder",
};

/**
 * What the confirmation of a dragged line says (1-click is locked, so a move asks first, as the page's other orders do): its title,
 * the move itself with its distance in basis points, and the plate's own readings (size, distance from the last price, what it
 * would realize after fees, the R:R) so the answer is given with the numbers in view.
 */
export function moveAsk(move: LevelMove, name: string, from: number, to: number, last: number, fmt: PlateFormat): { title: string; sentence: string; readings: string[] } {
  const what = MOVE_TITLE[move.kind] ?? "order";
  const moved = movedBps(from, to);
  const sentence = `Move the ${what} on ${name} from ${fmt.px(from)} to ${fmt.px(to)}${Number.isFinite(moved) ? ` (${fmtSignedBps(moved, 1)})` : ""}.`;
  // the first reading is the line's name and price, which the sentence has said; the move is the sentence's
  const readings = plateReadings(move, what, from, to, last, fmt)
    .filter((reading) => reading.part !== "moved")
    .slice(1)
    .map((reading) => reading.text);
  return { title: `Move ${what}`, sentence, readings };
}

// ---- the order behind a dragged line ----

/** The lists of the desk's live state that the orders behind the chart's lines are in (the store's own, read at the moment of the drop). */
export interface LiveOrders {
  orders?: readonly { oid: number }[];
  entries?: readonly { id: number; state: string }[];
  ladders?: readonly { id: number }[];
}

/**
 * Whether the order behind a dragged line is still on the desk's live list at the moment of the drop: false when it was filled or
 * canceled while the button was down (its stop or take-profit fired, its limit traded, its waiting entry went off, its grid ended), so
 * the move is not sent. True for what the page holds itself (a replay's lines), for a grid level that is not on the book yet and
 * when there is no list to check against: the core decides then, as it always did.
 */
export function moveStillLive(move: Pick<LevelMove, "kind" | "oid">, live: LiveOrders | null | undefined): boolean {
  if (!live) return true;
  switch (move.kind) {
    case "sl":
    case "tp":
    case "limit":
      return !live.orders || live.orders.some((order) => order.oid === move.oid);
    case "ladder_level":
      return move.oid < 0 || !live.orders || live.orders.some((order) => order.oid === move.oid);
    case "ladder_start":
    case "ladder_end":
      return !live.ladders || live.ladders.some((ladder) => ladder.id === move.oid);
    case "entry":
      return !live.entries || live.entries.some((entry) => entry.id === move.oid && entry.state === "waiting");
    default:
      return true;
  }
}

/** What the notice says when the order behind a dragged line is gone at the drop: `name` is what the chart calls the line ("SL", "limit order"). */
export function goneMoveText(who: string, name: string): string {
  return `${who}${name} was filled or canceled while you were moving it - nothing sent`;
}

/** The rejection of a move the trader answered No to: the chart lets the line go back and says nothing. */
export function moveCanceled(): Error {
  const error = new Error("move canceled");
  error.name = "MoveCanceled";
  return error;
}

export function isMoveCanceled(error: unknown): boolean {
  return error instanceof Error && error.name === "MoveCanceled";
}
