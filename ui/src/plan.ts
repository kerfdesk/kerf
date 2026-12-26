// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order form's plan: how the size is given (notional, coins, a dollar risk or a share of the
// equity), the request `/api/order/plan` gets for it and what its answer says. No DOM and no React
// in here, so it is tested on its own (tests/plan.test.mjs).

import { fmtFixed, fmtSizeUsd, fmtUsd } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import type { ExchangeStopConfig, OrderPlan, PlanMode } from "./types";

/** The form's modes in the order of its switch; `plan` is what the core calls them. */
export type SizeMode = "usd" | "size" | "risk" | "risk_pct";

/** `label` is the whole name (Setup, a screen reader); `short` is what the ticket's capsule of equal segments prints, with the whole words in the tooltip. */
export const SIZE_MODES: { value: SizeMode; plan: PlanMode; label: string; short: string; title: string }[] = [
  { value: "usd", plan: "notional_usd", label: "Notional $", short: "Notional $", title: "Notional $: the size in dollars of notional" },
  { value: "size", plan: "size", label: "Size", short: "Size", title: "Size: the size in coins" },
  { value: "risk", plan: "risk_usd", label: "Risk $", short: "Risk $", title: "Risk $: the size that loses this many dollars if the stop-loss fills, fees included" },
  { value: "risk_pct", plan: "risk_pct_equity", label: "Risk % Eq.", short: "Risk %", title: "Risk % of equity: the size that loses this share of the account's equity if the stop-loss fills, fees included" },
];

/** The modes that measure the size to the stop-loss. */
export function isRiskMode(mode: SizeMode): boolean {
  return mode === "risk" || mode === "risk_pct";
}

/** The fields of the order form the plan reads. */
export interface PlanForm {
  sizing: SizeMode;
  usd: string;
  coins: string;
  risk: string;
  riskPct: string;
  entryPx: string;
  stop: string;
  tpPx: string;
  leverage: string;
}

/** A price as typed: its value, `null` when empty or not above zero. */
export function typedPrice(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** The number the mode's field holds (0 when empty or not a number). */
export function planValue(form: PlanForm): number {
  const text = form.sizing === "usd" ? form.usd : form.sizing === "size" ? form.coins : form.sizing === "risk" ? form.risk : form.riskPct;
  const value = Number(text);
  return text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Why a stop-loss or take-profit price is on the wrong side of `ref` (the entry, or the price the
 * order would go at), or null. The core checks again.
 */
export function levelSideProblem(isBuy: boolean, ref: number | undefined, stop: number | null, tp: number | null): string | null {
  if (!(ref && ref > 0)) return null;
  if (stop != null && (isBuy ? stop >= ref : stop <= ref)) return `a ${isBuy ? "long's" : "short's"} stop-loss must be ${isBuy ? "below" : "above"} the entry`;
  if (tp != null && (isBuy ? tp <= ref : tp >= ref)) return `a ${isBuy ? "long's" : "short's"} take-profit must be ${isBuy ? "above" : "below"} the entry`;
  return null;
}

/**
 * The request of `/api/order/plan` for the form, or `null` while it cannot be asked: no market, no
 * value, or a risk mode without a stop-loss. Prices left empty are left out. `maker`: the entry rests; a market order takes, and pays the taker fee.
 */
export function planRequest(coin: string, isBuy: boolean, form: PlanForm, maker = true): Record<string, unknown> | null {
  const value = planValue(form);
  if (!coin || !(value > 0)) return null;
  const stop = typedPrice(form.stop);
  if (isRiskMode(form.sizing) && stop == null) return null;
  const mode = SIZE_MODES.find((entry) => entry.value === form.sizing)?.plan ?? "notional_usd";
  const leverage = Number(form.leverage);
  const body: Record<string, unknown> = { coin, is_buy: isBuy, mode, value, maker };
  const entry = typedPrice(form.entryPx);
  const tp = typedPrice(form.tpPx);
  if (entry != null) body.entry_px = entry;
  if (stop != null) body.stop_px = stop;
  if (tp != null) body.tp_px = tp;
  if (Number.isFinite(leverage) && leverage > 0) body.leverage = leverage;
  return body;
}

/**
 * What is wrong with the size field of the form, in the words shown next to it (`null`: fine). A
 * risk mode names the missing stop-loss; the size modes check the $10 minimum at `price`.
 */
export function sizeProblemOf(form: PlanForm, isBuy: boolean, price: number | undefined): string | null {
  if (planValue(form) <= 0) return form.sizing === "usd" || form.sizing === "size" ? "enter a size" : form.sizing === "risk" ? "enter the dollar risk" : "enter the risk in % of the equity";
  if (form.sizing === "risk_pct" && planValue(form) > 100) return "at most 100% of the equity";
  const stop = typedPrice(form.stop);
  if (isRiskMode(form.sizing) && stop == null) return "set the stop-loss price: the risk is measured to it";
  if (form.sizing === "usd" && planValue(form) < MIN_ORDER_USD) return `min $${MIN_ORDER_USD} (Hyperliquid)`;
  if (form.sizing === "size" && price && planValue(form) * price < MIN_ORDER_USD) return `min $${MIN_ORDER_USD} (Hyperliquid)`;
  return levelSideProblem(isBuy, typedPrice(form.entryPx) ?? price, stop, typedPrice(form.tpPx));
}

/** The size an order of the form is sent with: dollars, or coins (the plan's for a risk mode). */
export function orderSize(form: PlanForm, plan: Pick<OrderPlan, "size"> | null): { usd: number | null; size: number | null } {
  if (form.sizing === "usd") return { usd: Number(form.usd), size: null };
  if (form.sizing === "size") return { usd: null, size: Number(form.coins) };
  return { usd: null, size: plan ? Number(plan.size) : null };
}

/**
 * The dollar size of an order for the places that only need a rough figure (the hotkeys, the
 * Ready card): the notional as typed, coins at `price`, and for a risk mode the risk as typed (a
 * dollar amount, or a percent of the equity) once a stop-loss is set: its real size is computed
 * when the order is sent. 0 when the form lacks what the mode needs.
 */
export function sizeUsdOf(form: PlanForm, price: number | undefined): number {
  const value = planValue(form);
  if (form.sizing === "usd") return value;
  if (form.sizing === "size") return price ? value * price : 0;
  return typedPrice(form.stop) != null ? value : 0;
}

/** What the order says of its size in a sentence for a toast: "$1,000", "0.5 ETH" or "max risk $50". */
export function sizeText(form: PlanForm, token: string): string {
  if (form.sizing === "usd") return fmtSizeUsd(Number(form.usd));
  if (form.sizing === "size") return `${form.coins} ${token}`;
  return form.sizing === "risk" ? `max risk $${form.risk}` : `max risk ${form.riskPct}% of equity`;
}

/** The exchange stop of the form's stop-loss and take-profit prices, or `null` without a stop-loss. */
export function planStopConfig(form: PlanForm): ExchangeStopConfig | null {
  const stop = typedPrice(form.stop);
  if (stop == null) return null;
  const tp = typedPrice(form.tpPx);
  return tp == null ? { stop_px: stop } : { stop_px: stop, tp_px: tp };
}

export interface PlanRows {
  size: string;
  notional: string;
  margin: string;
  /** "$12.40", or "no stop-loss" */
  loss: string;
  reward: string;
  rr: string;
  fees: string;
  /** which rates the fees use, as the box says it */
  source: string;
  marginOk: boolean | null;
}

/** The plan as the box writes it. */
export function planRows(plan: OrderPlan, token: string): PlanRows {
  return {
    size: `${plan.size} ${token}`,
    notional: fmtSizeUsd(plan.notional_usd),
    margin: plan.required_margin_usd == null || plan.leverage == null ? "leverage unread" : `${fmtSizeUsd(plan.required_margin_usd)} at ${fmtFixed(plan.leverage, plan.leverage % 1 === 0 ? 0 : 1)}x`,
    loss: plan.est_max_loss_usd == null ? "no stop-loss" : fmtUsd(plan.est_max_loss_usd),
    reward: plan.reward_usd == null ? "-" : fmtUsd(plan.reward_usd),
    rr: plan.rr == null ? "-" : `${fmtFixed(plan.rr, 2)} : 1`,
    fees: fmtUsd(plan.fees_usd),
    source: plan.fees_source === "account" ? "your account's fee rates, builder fee included" : "base fee rates: the account's own are not read yet",
    marginOk: plan.margin_ok,
  };
}
