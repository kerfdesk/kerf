// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the trading hotkeys send, the parts that need no DOM and no page: the request of a market order, the shares
// the close keys close and how, the cap on a hotkey order, and the words of the toasts. Tested on its own
// (tests/hotkey-orders.test.mjs).

import { fmtSizeUsd, pxText } from "./format.ts";

/** The share each close key closes, and whether it rests as a maker (the 50% key always did) or goes at market as a reduce-only IOC. */
export const CLOSE_KEYS: Record<string, { fraction: number; maker: boolean }> = {
  close_25: { fraction: 0.25, maker: false },
  close_50: { fraction: 0.5, maker: true },
  close_75: { fraction: 0.75, maker: false },
  close_100: { fraction: 1, maker: false },
};

/** How a close key's toast says the close goes. */
export function closeWords(maker: boolean): string {
  return maker ? "as a maker (Smart Maker, reduce-only)" : "at market (reduce-only IOC)";
}

/** The toast of a close key: "NVDA: closing 25% at market (reduce-only IOC) · 12:00:01". */
export function closeNotice(name: string, fraction: number, maker: boolean, at: string): string {
  return `${name}: closing ${Math.round(fraction * 100)}% ${closeWords(maker)} · ${at}`;
}

/** The size a market order is sent with: dollars or coins, whichever the form gave (a risk mode has the plan's size in coins). */
export interface OrderSizeInput {
  usd: number | null;
  size: number | null;
}

/** The body of `POST /api/order/market`: the market, the side, the size the way the form gave it, and reduce-only when the form says so. */
export function marketBody(coin: string, isBuy: boolean, size: OrderSizeInput, reduceOnly: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { coin, is_buy: isBuy };
  if (size.size != null && size.size > 0) body.size = size.size;
  else if (size.usd != null && size.usd > 0) body.usd = size.usd;
  if (reduceOnly) body.reduce_only = true;
  return body;
}

/**
 * Why an order of this notional is not sent by a hotkey: it is above the cap the user set in Setup. Null with no cap
 * (a cap of zero, or none, is no cap) or while the order is within it.
 */
export function capProblem(notionalUsd: number, capUsd: number | null | undefined): string | null {
  if (capUsd == null || !(capUsd > 0)) return null;
  if (!Number.isFinite(notionalUsd)) return null;
  if (notionalUsd <= capUsd + 1e-9) return null;
  return `${fmtSizeUsd(notionalUsd)} is above your hotkey cap of ${fmtSizeUsd(capUsd)}: lower the size, or raise the cap in Setup, Risk & Execution`;
}

/** The toast of a market order that went out. */
export function marketNotice(name: string, done: { side: string; size: string; limit_px: string; slippage_bps: number; reduce_only: boolean }): string {
  return `${name}: ${done.side} ${done.size} at market${done.reduce_only ? ", reduce-only" : ""}, no worse than ${pxText(done.limit_px)} (${done.slippage_bps} bps from the best price)`;
}

/** The toast of Cancel Last: what was canceled, and which task it stopped. */
export function cancelLastNotice(done: { name: string; side: string; px: string; routed?: string }): string {
  return `Canceled the last order: ${done.side} ${done.name} @ ${pxText(done.px)}${done.routed ? ` - ${done.routed}` : ""}`;
}

/** The toast of Move Stop to Breakeven. */
export function breakevenNotice(name: string, done: { stop_px: number; buffer_bps: number }): string {
  return `${name}: the stop is at breakeven, ${pxText(done.stop_px)} (${done.buffer_bps.toFixed(1)} bps past the entry for the fees)`;
}

/** The toast of Chase Exit. */
export function chaseExitNotice(name: string, done: { id: number; size: string; side: string }): string {
  return `${name}: CHASE EXIT #${done.id} ${done.side.toUpperCase()} ${done.size}, passive and reduce-only - it follows the touch and never goes to market`;
}
