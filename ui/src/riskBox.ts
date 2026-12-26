// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The R:R box: a long or short position drawn on the chart with its entry, its stop and one to four
// take-profit targets, each closing a share of the position. This is the arithmetic around it: the
// shape that is allowed, the R multiples, what `/api/order/plan` is asked for the risk the user
// chose, the numbers of its answers laid out for the box, how the entry is routed (a Smart Maker at
// the touch, a level entry away from it) and the request that goes out with the stop and the
// take-profits on the exchange. No DOM and no React in here, so it is tested on its own
// (tests/risk-box.test.mjs).

import { fmtUsd } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import type { DrawPoint, Drawing, RiskSetup, RiskTarget } from "./drawings.ts";
import type { ExchangeStopConfig, OrderPlan, TpRung } from "./types";

export const MAX_TARGETS = 4;

export type RiskKind = "long" | "short";

export const isRiskKind = (kind: string): kind is RiskKind => kind === "long" || kind === "short";

/** Whether a drawing is an R:R box. */
export const isRiskBox = (drawing: Pick<Drawing, "kind">): boolean => isRiskKind(drawing.kind);

/** The shares of the targets may add up to this much of the position; what no target closes stays under the stop. */
const SHARE_EPS = 1e-6;

/**
 * Why a box of this shape cannot stand: the stop is on the loss side of the entry and every target
 * on the profit side, one to four targets, each with a share above 0, the shares at most 100 %.
 * Null when it can.
 */
export function boxProblem(kind: RiskKind, entry: number, stop: number, targets: readonly RiskTarget[]): string | null {
  if (!(entry > 0) || !(stop > 0)) return "the entry and the stop are prices above zero";
  const long = kind === "long";
  if (long ? stop >= entry : stop <= entry) return `a ${kind}'s stop must be ${long ? "below" : "above"} the entry`;
  if (targets.length < 1) return "a box needs a target";
  if (targets.length > MAX_TARGETS) return `a box has at most ${MAX_TARGETS} targets`;
  let total = 0;
  for (const [i, target] of targets.entries()) {
    if (!(target.px > 0)) return `target ${i + 1}: a price above zero`;
    if (long ? target.px <= entry : target.px >= entry) return `target ${i + 1} must be ${long ? "above" : "below"} the entry`;
    if (!(target.share > 0 && target.share <= 100)) return `target ${i + 1}: the share is above 0 and at most 100 % of the position`;
    total += target.share;
  }
  if (total > 100 + SHARE_EPS) return `the shares of the targets add up to ${Math.round(total * 100) / 100} %: at most 100 % of the position can be closed`;
  return null;
}

/** How many times the risk (the distance from the entry to the stop) a price is from the entry: positive toward profit. */
export function rMultiple(kind: RiskKind, entry: number, stop: number, px: number): number {
  const risk = kind === "long" ? entry - stop : stop - entry;
  if (!(risk > 0)) return NaN;
  return (kind === "long" ? px - entry : entry - px) / risk;
}

/** "+2.00R", "-1.00R". */
export function rText(r: number): string {
  if (!Number.isFinite(r)) return "—";
  const rounded = Math.round(r * 100) / 100;
  return `${rounded > 0 ? "+" : rounded < 0 ? "-" : ""}${Math.abs(rounded).toFixed(2)}R`;
}

/** The box's entry, stop and targets, from the drawing. */
export function boxLevels(drawing: Pick<Drawing, "a" | "b" | "rr">): { entry: number; stop: number; targets: RiskTarget[] } | null {
  if (!drawing.b || !drawing.rr) return null;
  return { entry: drawing.a.px, stop: drawing.b.px, targets: drawing.rr.targets };
}

/** The share of the position the targets close together. */
export function closedShare(targets: readonly RiskTarget[]): number {
  return targets.reduce((sum, target) => sum + target.share, 0);
}

/** The reward of the box in R: each target's multiple weighted by its share, over the shares that close. */
export function weightedR(kind: RiskKind, entry: number, stop: number, targets: readonly RiskTarget[]): number {
  const closed = closedShare(targets);
  if (!(closed > 0)) return NaN;
  return targets.reduce((sum, target) => sum + rMultiple(kind, entry, stop, target.px) * target.share, 0) / 100;
}

// ---- a new box ----

/** How far (as a fraction of the price) a new box's stop and first target start from its entry, and how many bars wide it is. */
export const DEFAULT_STOP_FRACTION = 0.01;
export const DEFAULT_REWARD_R = 2;
export const DEFAULT_BARS_WIDE = 24;

/** The risk a new box asks for until the user chooses another. */
export const DEFAULT_RISK: RiskSetup["risk"] = { mode: "usd", value: 50 };

// ---- a risk that fits the account ----

/** The factory risk is taken to be too much for an account when it is more than this share of its equity, %. */
export const RISK_FIT_PCT = 5;
/** What a box risks, % of the equity, when the factory risk does not fit the account. */
export const ADAPTED_RISK_PCT = 1;
/** The order a box's adapted risk is aimed at: comfortably over Hyperliquid's $10 minimum, so a lot and the stop's slippage do not take it under. */
export const ADAPTED_TARGET_USD = 12;
/** The adapted risk goes above 1 % only as far as this, to reach `ADAPTED_TARGET_USD`; a stop so far away that it would take more is left at 1 %. */
const ADAPTED_MAX_PCT = 5;
/** The entry and exit fees and the slippage of the stop's exit as a share of the price (about 12.5 bps at the base tier): what the estimate adds to the stop's distance. */
const ADAPTED_COST_FRACTION = 0.0015;

export interface EffectiveRisk {
  risk: RiskSetup["risk"];
  /** the factory risk was replaced by one that fits the account */
  adapted: boolean;
  /** a risk the person set is more than the whole equity of the account */
  exceeds: boolean;
}

/** Whether a box's risk is the one a box starts with, untouched. */
export const isFactoryRisk = (risk: RiskSetup["risk"]): boolean => risk.mode === DEFAULT_RISK.mode && risk.value === DEFAULT_RISK.value;

/**
 * The risk a box is really sized by. The factory risk ($50) is replaced by 1 % of the equity (more, up to 5 %, when that is what
 * it takes for the order to reach $12) while the account is too small to carry it, and only while the person has set no risk of their own
 * (`byHand`: the risk used last is stored). A risk the person set is never replaced; one that is more than the whole equity is marked.
 * On an account that carries the factory risk (the sandbox's virtual balance) nothing changes.
 */
export function effectiveRisk(risk: RiskSetup["risk"], input: { equity: number | null; byHand: boolean; entry: number; stop: number }): EffectiveRisk {
  const equity = input.equity != null && input.equity > 0 ? input.equity : null;
  const usd = risk.mode === "usd" ? risk.value : equity != null ? (equity * risk.value) / 100 : null;
  const exceeds = equity != null && usd != null && usd > equity;
  if (equity == null || input.byHand || !isFactoryRisk(risk) || risk.value <= (equity * RISK_FIT_PCT) / 100) return { risk, adapted: false, exceeds };
  const distance = input.entry > 0 ? Math.abs(input.entry - input.stop) / input.entry : 0;
  const needed = distance > 0 ? ((ADAPTED_TARGET_USD * (distance + ADAPTED_COST_FRACTION)) / equity) * 100 : ADAPTED_RISK_PCT;
  // in steps of a tenth of a percent: the equity moves with every tick of an open position, and the plan is not asked again for each of them
  const pct = needed <= ADAPTED_MAX_PCT ? Math.max(ADAPTED_RISK_PCT, Number((Math.ceil(needed * 10) / 10).toFixed(1))) : ADAPTED_RISK_PCT;
  return { risk: { mode: "pct", value: pct }, adapted: true, exceeds: false };
}

/** The box with its effective risk in place of the risk it holds (the same object while they are one). */
export function withEffectiveRisk<T extends Pick<Drawing, "a" | "b" | "rr">>(drawing: T, input: { equity: number | null; byHand: boolean }): { drawing: T; effective: EffectiveRisk | null } {
  if (!drawing.rr || !drawing.b) return { drawing, effective: null };
  const effective = effectiveRisk(drawing.rr.risk, { ...input, entry: drawing.a.px, stop: drawing.b.px });
  return { drawing: effective.adapted ? { ...drawing, rr: { ...drawing.rr, risk: effective.risk } } : drawing, effective };
}

/** The words of an adapted risk, next to the risk field. */
export function adaptedRiskText(effective: EffectiveRisk, equity: number | null): string {
  const share = `${effective.risk.value}% eq`;
  return `risk ${share}: the $${DEFAULT_RISK.value} default exceeds this account${equity != null ? ` (${fmtUsd(equity)})` : ""}`;
}

/** The shares a box of `n` targets starts with. */
export function defaultShares(n: number): number[] {
  if (n <= 1) return [100];
  if (n === 2) return [50, 50];
  if (n === 3) return [50, 30, 20];
  return [40, 30, 20, 10];
}

/**
 * How far from its entry a new box's stop starts on a chart of these candles: three average true
 * ranges of the last fourteen, so the box fits the swings the chart shows, kept between 0.05 % and
 * 3 % of the price. 1 % where there are too few candles to tell.
 */
export function defaultDistance(candles: readonly { h: number; l: number; c: number }[], price: number): number {
  const recent = candles.slice(-15);
  if (recent.length < 2 || !(price > 0)) return price * DEFAULT_STOP_FRACTION;
  let sum = 0;
  for (let i = 1; i < recent.length; i += 1) sum += Math.max(recent[i].h - recent[i].l, Math.abs(recent[i].h - recent[i - 1].c), Math.abs(recent[i].l - recent[i - 1].c));
  return Math.min(price * 0.03, Math.max(price * 0.0005, (3 * sum) / (recent.length - 1)));
}

/**
 * The shape of a new box clicked at `entry`: a stop `distance` away (1 % of the price unless given)
 * and one target at 2R, `bars` candles wide. Prices are rounded by `snap`; a distance too small for
 * the market's grid to tell the stop from the entry falls back to 1 %.
 */
export function newBox(kind: RiskKind, entry: DrawPoint, barMs: number, snap: (px: number) => number, risk: RiskSetup["risk"] = DEFAULT_RISK, distance = entry.px * DEFAULT_STOP_FRACTION): { a: DrawPoint; b: DrawPoint; rr: RiskSetup } {
  const long = kind === "long";
  const levels = (away: number) => ({ stop: snap(long ? entry.px - away : entry.px + away), target: snap(long ? entry.px + away * DEFAULT_REWARD_R : entry.px - away * DEFAULT_REWARD_R) });
  let { stop, target } = levels(distance);
  if (stop === entry.px || target === entry.px || stop === target) ({ stop, target } = levels(entry.px * DEFAULT_STOP_FRACTION));
  return {
    a: { t: entry.t, px: entry.px },
    b: { t: entry.t + barMs * DEFAULT_BARS_WIDE, px: stop },
    rr: { targets: [{ px: target, share: 100 }], risk: { ...risk } },
  };
}

/** A further target one more step out, taking half of the last one's share. Null at the most. */
export function addTarget(kind: RiskKind, entry: number, stop: number, targets: readonly RiskTarget[], snap: (px: number) => number): RiskTarget[] | null {
  if (targets.length >= MAX_TARGETS) return null;
  const long = kind === "long";
  const last = targets[targets.length - 1];
  const step = Math.abs(last.px - entry) || Math.abs(entry - stop);
  const px = snap(long ? last.px + step : last.px - step);
  if (!(px > 0)) return null;
  const left = 100 - closedShare(targets);
  if (left >= 1) return [...targets, { px, share: Math.floor(left) }];
  const taken = Math.max(1, Math.floor(last.share / 2));
  return [...targets.slice(0, -1), { px: last.px, share: last.share - taken }, { px, share: taken }];
}

export function removeTarget(targets: readonly RiskTarget[], index: number): RiskTarget[] {
  if (targets.length <= 1) return [...targets];
  return targets.filter((_, i) => i !== index);
}

// ---- dragging ----

export interface RiskHandle {
  id: string;
  at: DrawPoint;
}

/**
 * Where the box can be taken hold of: the entry at its left end, the stop and each target in the
 * middle of their lines, the right edge at the entry's height. The ids are `entry`, `stop`,
 * `target:0`..., `right`.
 */
export function riskHandles(drawing: Pick<Drawing, "a" | "b" | "rr">): RiskHandle[] {
  const levels = boxLevels(drawing);
  if (!levels || !drawing.b) return [];
  const mid = (drawing.a.t + drawing.b.t) / 2;
  return [
    { id: "entry", at: { t: drawing.a.t, px: levels.entry } },
    { id: "stop", at: { t: mid, px: levels.stop } },
    ...levels.targets.map((target, i) => ({ id: `target:${i}`, at: { t: mid, px: target.px } })),
    { id: "right", at: { t: drawing.b.t, px: levels.entry } },
  ];
}

/**
 * The box with a handle dragged to `to`. The stop and the targets stay on their side of the entry
 * (a tick away at the nearest), the entry stays between the stop and the nearest target, and the
 * right edge stays right of the left. `tick` is the market's price step.
 */
export function moveRiskHandle(kind: RiskKind, drawing: Drawing, handle: string, to: DrawPoint, tick: number): Drawing {
  const levels = boxLevels(drawing);
  if (!levels || !drawing.b || !drawing.rr) return drawing;
  const long = kind === "long";
  const gap = tick > 0 ? tick : 0;
  const nearestTarget = levels.targets.reduce((best, target) => (long ? Math.min(best, target.px) : Math.max(best, target.px)), long ? Infinity : -Infinity);
  if (handle === "entry") {
    const lo = long ? levels.stop + gap : nearestTarget + gap;
    const hi = long ? nearestTarget - gap : levels.stop - gap;
    const px = lo <= hi ? Math.min(hi, Math.max(lo, to.px)) : levels.entry;
    const width = drawing.b.t - drawing.a.t;
    return { ...drawing, a: { t: to.t, px }, b: { t: to.t + width, px: levels.stop } };
  }
  if (handle === "stop") {
    const px = long ? Math.min(to.px, levels.entry - gap) : Math.max(to.px, levels.entry + gap);
    return px > 0 ? { ...drawing, b: { t: drawing.b.t, px } } : drawing;
  }
  if (handle === "right") return { ...drawing, b: { t: Math.max(to.t, drawing.a.t + 1), px: levels.stop } };
  if (handle.startsWith("target:")) {
    const index = Number(handle.slice(7));
    if (!(index >= 0 && index < levels.targets.length)) return drawing;
    const px = long ? Math.max(to.px, levels.entry + gap) : Math.min(to.px, levels.entry - gap);
    if (!(px > 0)) return drawing;
    return { ...drawing, rr: { ...drawing.rr, targets: levels.targets.map((target, i) => (i === index ? { ...target, px } : target)) } };
  }
  return drawing;
}

// ---- the plan ----

/** What the box asks `/api/order/plan`, with no target (the loss, the size) and with each target (its reward). */
export interface PlanAsk {
  base: Record<string, unknown>;
  rungs: Record<string, unknown>[];
}

/** The requests of `/api/order/plan` for a box, or the reason it cannot be asked. */
export function planAsk(coin: string, drawing: Pick<Drawing, "kind" | "a" | "b" | "rr">, leverage?: number | null): PlanAsk | string {
  if (!coin) return "no market";
  if (!isRiskKind(drawing.kind) || !drawing.b || !drawing.rr) return "this is not an R:R box";
  const { entry, stop, targets } = boxLevels(drawing) as NonNullable<ReturnType<typeof boxLevels>>;
  const problem = boxProblem(drawing.kind, entry, stop, targets);
  if (problem) return problem;
  const { risk } = drawing.rr;
  if (!(risk.value > 0)) return "enter the risk";
  if (risk.mode === "pct" && risk.value > 100) return "the risk is at most 100 % of the equity";
  const base: Record<string, unknown> = {
    coin,
    is_buy: drawing.kind === "long",
    mode: risk.mode === "usd" ? "risk_usd" : "risk_pct_equity",
    value: risk.value,
    entry_px: entry,
    stop_px: stop,
    maker: true,
  };
  if (leverage != null && Number.isFinite(leverage) && leverage > 0) base.leverage = leverage;
  return { base, rungs: targets.map((target) => ({ ...base, tp_px: target.px })) };
}

export interface RungRow {
  n: number;
  px: number;
  share: number;
  /** the distance from the entry in R */
  r: number;
  /** what the rung's share of the size wins when it fills, fees taken off (the plan's own figure for the target, scaled to the share) */
  rewardUsd: number | null;
}

export interface RiskNumbers {
  size: string;
  notionalUsd: number;
  /** null (with `leverage`) while the account's leverage on the market is unread */
  marginUsd: number | null;
  leverage: number | null;
  marginOk: boolean | null;
  /** what the stop loses with fees and the slippage of its exit, from the plan */
  maxLossUsd: number | null;
  /** the risk as chosen, in dollars and in % of the equity (null when the equity is not known) */
  riskUsd: number | null;
  riskPct: number | null;
  feesUsd: number;
  rows: RungRow[];
  /** every rung's reward added; null while one is missing */
  rewardUsd: number | null;
  /** the shares of the targets, weighted R multiples: what the whole box wins per unit risked */
  rewardR: number;
  warnings: string[];
  /** why the order of this plan cannot be sent (below the exchange's minimum, margin not free), in the words of the button; null when it can */
  problem: string | null;
}

/** The words of an order under the exchange's minimum: the button's reason and the chart's line. */
export function minOrderProblem(minUsd: number = MIN_ORDER_USD): string {
  return `below Hyperliquid's $${minUsd} minimum order`;
}

/** The words of an order that needs more margin than the account has free. `free` unknown: the words say so without a figure. */
export function marginProblem(requiredUsd: number, freeUsd: number | null | undefined): string {
  return freeUsd != null && Number.isFinite(freeUsd) ? `needs ${fmtUsd(requiredUsd)} of margin, ${fmtUsd(freeUsd)} is free` : `needs ${fmtUsd(requiredUsd)} of margin, which is not free`;
}

/**
 * Why the order of a plan cannot be sent whatever the page says of the market: no size, under the exchange's $10 minimum, or more margin
 * than the account has free. `free` is what the account has free to margin now (the core's figure), for the words only: the verdict
 * is the plan's own `margin_ok`.
 */
export function planProblem(plan: Pick<OrderPlan, "size" | "notional_usd" | "margin_ok" | "required_margin_usd">, free?: number | null): string | null {
  if (!(Number(plan.size) > 0)) return "the plan sizes this box to nothing: raise the risk or tighten the stop";
  if (plan.notional_usd < MIN_ORDER_USD) return minOrderProblem();
  if (plan.margin_ok === false && plan.required_margin_usd != null) return marginProblem(plan.required_margin_usd, free);
  return null;
}

/** The numbers of the box from the plan of its stop and the plans of its targets. `equity` is the account's value, `free` what it has free to margin, when known. */
export function riskNumbers(drawing: Pick<Drawing, "kind" | "a" | "b" | "rr">, base: OrderPlan, rungs: readonly (OrderPlan | null)[], equity: number | null, free?: number | null): RiskNumbers | null {
  const levels = boxLevels(drawing);
  if (!levels || !isRiskKind(drawing.kind) || !drawing.rr) return null;
  const { risk } = drawing.rr;
  const usable = equity != null && equity > 0 ? equity : null;
  const riskUsd = risk.mode === "usd" ? risk.value : usable != null ? (usable * risk.value) / 100 : base.est_max_loss_usd;
  const riskPct = risk.mode === "pct" ? risk.value : usable != null ? (risk.value / usable) * 100 : null;
  const rows: RungRow[] = levels.targets.map((target, i) => {
    const plan = rungs[i] ?? null;
    return { n: i + 1, px: target.px, share: target.share, r: rMultiple(drawing.kind as RiskKind, levels.entry, levels.stop, target.px), rewardUsd: plan && plan.reward_usd != null ? (plan.reward_usd * target.share) / 100 : null };
  });
  const rewardUsd = rows.every((row) => row.rewardUsd != null) ? rows.reduce((sum, row) => sum + (row.rewardUsd as number), 0) : null;
  const warnings = [...base.warnings];
  for (const plan of rungs) for (const warning of plan?.warnings ?? []) if (!warnings.includes(warning)) warnings.push(warning);
  return {
    size: base.size,
    notionalUsd: base.notional_usd,
    marginUsd: base.required_margin_usd,
    leverage: base.leverage,
    marginOk: base.margin_ok,
    maxLossUsd: base.est_max_loss_usd,
    riskUsd,
    riskPct,
    feesUsd: base.fees_usd,
    rows,
    rewardUsd,
    rewardR: weightedR(drawing.kind as RiskKind, levels.entry, levels.stop, levels.targets),
    warnings,
    problem: planProblem(base, free),
  };
}

// ---- the order ----

/** The book as the box reads it: the best bid and ask (either may be missing), and the price of the moment. */
export interface Touch {
  bid: number | null;
  ask: number | null;
  last: number;
  tick: number;
}

export type EntryRoute = { kind: "maker" } | { kind: "level"; cross: "up" | "down" };

/**
 * How the entry of a box goes out: a Smart Maker (the desk's post-only entry at the best price)
 * when the entry is at the touch of its side, else a level entry that waits for the price to come
 * to it, buying a long from above (a cross down, a fade) or from below (a cross up, a breakout).
 */
export function entryRoute(kind: RiskKind, entry: number, touch: Touch): EntryRoute {
  const bid = touch.bid ?? touch.last;
  const ask = touch.ask ?? touch.last;
  const tick = touch.tick > 0 ? touch.tick : 0;
  // prices on a tick grid are compared to a part in a billion, so a tick under the bid is that
  const below = (px: number, level: number) => px < level - 1e-9 * Math.abs(level);
  if (kind === "long") {
    if (below(ask, entry)) return { kind: "level", cross: "up" };
    if (below(entry, bid - tick)) return { kind: "level", cross: "down" };
    return { kind: "maker" };
  }
  if (below(entry, bid)) return { kind: "level", cross: "down" };
  if (below(ask + tick, entry)) return { kind: "level", cross: "up" };
  return { kind: "maker" };
}

/** How much larger than shown the loss at the stop may get before the answer to a box's question is refused: a fifth. */
export const ROUTE_RISK_SLACK = 0.2;

/**
 * Why the answer to a box's question places nothing, or null while the order it shows is still the order the box would send. The question keeps
 * the order as it was at the press of EXECUTE (its size is worked out for that entry) and can stay open for any time.
 * - a Smart Maker "at the touch": it buys at the best price of the moment, with the box's stop. A market a few ticks away is the same order (the
 *   Smart Maker follows the book). Once the best price is further from the stop than the entry by more than a fifth of the stop's distance, the
 *   loss at the stop is that much larger than the Risk shown; and beyond the stop the position would be stopped at once.
 * - a level entry: it waits for the price to cross the level one way. Once the price is on the other side, the cross it waits for has happened.
 */
export function routeGone(shown: EntryRoute, kind: RiskKind, entry: number, stop: number, touch: Touch): string | null {
  const said = (what: string) => `The market moved while this question was open: ${what}. Nothing was sent. Close this and press EXECUTE again for the order as it is now.`;
  if (shown.kind === "level") {
    const now = entryRoute(kind, entry, touch);
    return now.kind === "level" && now.cross !== shown.cross ? said("the price has already passed the entry") : null;
  }
  const long = kind === "long";
  // where a Smart Maker of this side rests now
  const px = long ? (touch.bid ?? touch.last) : (touch.ask ?? touch.last);
  const distance = Math.abs(entry - stop);
  if (!(px > 0) || !(distance > 0)) return null;
  if (long ? px <= stop : px >= stop) return said("the price is beyond the stop of this box");
  // how far the fill would be from the entry, away from the stop
  const away = long ? px - entry : entry - px;
  if (away > ROUTE_RISK_SLACK * distance) return said(`the entry is no longer at the best price, and the loss at the stop would be ${Math.round((away / distance) * 100)}% larger than shown`);
  return null;
}

/** The words of the route, for the confirmation. */
export function routeText(route: EntryRoute, kind: RiskKind, entry: string): string {
  if (route.kind === "maker") return `Smart Maker: a post-only ${kind === "long" ? "buy" : "sell"} at the touch (never crosses the spread), re-quoted as the book moves`;
  const side = kind === "long" ? "buys" : "sells";
  const way = route.cross === "up" ? "rises through" : "falls through";
  return `Level entry: nothing rests on the exchange until the mark ${way} ${entry}, then a capped limit ${side} there`;
}

/** The exchange stop of a box: its stop price, and its targets as a ladder (one target is a plain take-profit). */
export function boxStop(drawing: Pick<Drawing, "a" | "b" | "rr">): ExchangeStopConfig | null {
  const levels = boxLevels(drawing);
  if (!levels) return null;
  const [only] = levels.targets;
  if (levels.targets.length === 1 && only.share >= 100 - SHARE_EPS) return { stop_px: levels.stop, tp_px: only.px };
  const ladder: TpRung[] = levels.targets.map((target) => ({ px: target.px, share_pct: target.share }));
  return { stop_px: levels.stop, tp_ladder: ladder };
}

/** The pieces of the maker form a box's Smart Maker takes as they are. */
export interface MakerSettings {
  offset: number;
  maxChaseBps: number;
  shield: boolean;
  strict: boolean;
}

/** How far beyond its level a level entry may fill, and how long what it did not fill rests. */
export const LEVEL_CAP_BPS = 10;
export const LEVEL_REST_S = 120;

export interface BoxOrder {
  path: "/api/chase/start" | "/api/entry/start";
  body: Record<string, unknown>;
}

/** The request that places the box: the plan's size, the exchange stop with its targets, the route's own fields. */
export function boxOrder(coin: string, drawing: Pick<Drawing, "kind" | "a" | "b" | "rr">, plan: Pick<OrderPlan, "size">, route: EntryRoute, maker: MakerSettings): BoxOrder | string {
  if (!isRiskKind(drawing.kind)) return "this is not an R:R box";
  const stop = boxStop(drawing);
  const size = Number(plan.size);
  if (!stop) return "the box has no stop";
  if (!(size > 0)) return "the plan has no size";
  const isBuy = drawing.kind === "long";
  if (route.kind === "maker") {
    return {
      path: "/api/chase/start",
      body: {
        coin,
        is_buy: isBuy,
        usd: null,
        size,
        offset_ticks: maker.offset,
        max_chase_bps: maker.maxChaseBps,
        slice_usd: null,
        reduce_only: false,
        shield_enabled: maker.shield,
        exchange_stop: stop,
        stealth: false,
        split: false,
        zero_overfill: maker.strict,
      },
    };
  }
  return {
    path: "/api/entry/start",
    body: {
      coin,
      is_buy: isBuy,
      level: drawing.a.px,
      cross: route.cross,
      usd: null,
      size,
      risk_usd: null,
      style: "limit",
      cap_bps: LEVEL_CAP_BPS,
      rest_s: LEVEL_REST_S,
      expires_in_s: null,
      exchange_stop: stop,
      protect: null,
    },
  };
}

/**
 * Whether the order of a box goes out at once or is shown first. A paper session asks nothing (nothing it sends reaches the exchange);
 * a LIVE one shows the order's numbers first, unless 1-click trading is unlocked (the user has said they want no question asked).
 */
export function boxConfirm(execMode: string | undefined, oneClick: boolean): "send" | "ask" {
  return execMode !== "live" || oneClick ? "send" : "ask";
}

/** Why Execute is not possible for this market or mode, or null. */
export function executeProblem(input: { spot: boolean; replay: boolean; link: boolean; stale?: string | null; plan: OrderPlan | null; planError: string; /** what the account has free to margin, for the words of a refusal for margin */ free?: number | null }): string | null {
  if (input.replay) return "Replay has its own R:R tool: this box is a drawing here";
  if (input.spot) return "a spot pair has no stop on the exchange and no risk sizing: the box is a drawing here";
  if (!input.link) return "no connection to the local KERF engine";
  if (input.stale) return `stale data: ${input.stale}`;
  if (input.planError) return input.planError;
  if (!input.plan) return "waiting for the plan…";
  return planProblem(input.plan, input.free);
}

/** The risk of the last box the user sized, as it is remembered; the default when there is none or it is not a risk. */
export function parseRiskPref(text: string | null | undefined): RiskSetup["risk"] {
  try {
    const raw = JSON.parse(text || "null") as { mode?: unknown; value?: unknown } | null;
    if (raw && (raw.mode === "usd" || raw.mode === "pct") && typeof raw.value === "number" && Number.isFinite(raw.value) && raw.value > 0 && (raw.mode === "usd" || raw.value <= 100)) return { mode: raw.mode, value: raw.value };
  } catch {
    // an unreadable choice is no choice
  }
  return { ...DEFAULT_RISK };
}

// ---- a box stretched on the chart, and turned over ----

/**
 * The box a press at `entry` and a release at `stop` make: the side follows the stop (below the entry: a long, above it: a short),
 * the target is at 2R on the other side, and the box is as wide as the pointer travelled in time (24 candles when it did not).
 * Null when the stop is no price or on the entry, or the grid cannot tell the target from the entry.
 */
export function stretchedBox(entry: DrawPoint, stop: number, endT: number, barMs: number, snap: (px: number) => number, risk: RiskSetup["risk"] = DEFAULT_RISK): { kind: RiskKind; a: DrawPoint; b: DrawPoint; rr: RiskSetup } | null {
  const stopPx = snap(stop);
  if (!(stopPx > 0) || !(entry.px > 0) || stopPx === entry.px) return null;
  const kind: RiskKind = stopPx < entry.px ? "long" : "short";
  const away = Math.abs(entry.px - stopPx);
  const target = snap(kind === "long" ? entry.px + away * DEFAULT_REWARD_R : entry.px - away * DEFAULT_REWARD_R);
  if (!(target > 0) || target === entry.px || target === stopPx) return null;
  const width = endT - entry.t >= barMs * 2 ? endT - entry.t : barMs * DEFAULT_BARS_WIDE;
  return { kind, a: { t: entry.t, px: entry.px }, b: { t: entry.t + width, px: stopPx }, rr: { targets: [{ px: target, share: 100 }], risk: { ...risk } } };
}

/** The same box on the other side of its entry: the stop and every target mirrored about it, on the market's grid. Null when it cannot stand there. */
export function flipBox(drawing: Drawing, snap: (px: number) => number): Drawing | null {
  const levels = boxLevels(drawing);
  if (!levels || !drawing.b || !drawing.rr || !isRiskKind(drawing.kind)) return null;
  const kind: RiskKind = drawing.kind === "long" ? "short" : "long";
  const mirror = (px: number) => snap(2 * levels.entry - px);
  const stop = mirror(levels.stop);
  const targets = levels.targets.map((target) => ({ px: mirror(target.px), share: target.share }));
  if (boxProblem(kind, levels.entry, stop, targets) !== null) return null;
  return { ...drawing, kind, b: { t: drawing.b.t, px: stop }, rr: { ...drawing.rr, targets } };
}
