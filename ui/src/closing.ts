// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How a close is sent from a position's buttons: a share at market, the passive Chase Exit, and the Chase Exit with a
// fallback (a passive close that escalates to a reduce-only IOC once the book runs against the position). No DOM and no
// React in here, so it is tested on its own (tests/positions.test.mjs).

import type { ChaseCloseAnswer } from "./types";

/** The range of the escalation threshold the core takes, in bps, and its default. */
export const MIN_ESCALATE_BPS = 2;
export const MAX_ESCALATE_BPS = 500;
export const DEFAULT_ESCALATE_BPS = 30;

/** Why the escalation threshold as typed would be refused; null when it is fine. */
export function escalationProblem(text: string): string | null {
  const bps = Number(text);
  if (text.trim() === "" || !Number.isFinite(bps)) return `enter the escalation in bps (${MIN_ESCALATE_BPS} to ${MAX_ESCALATE_BPS})`;
  if (bps < MIN_ESCALATE_BPS || bps > MAX_ESCALATE_BPS) return `the escalation is ${MIN_ESCALATE_BPS} to ${MAX_ESCALATE_BPS} bps`;
  return null;
}

export function chaseCloseBody(coin: string, fraction: number, escalateText: string): { coin: string; fraction: number; escalate_bps: number } {
  return { coin, fraction, escalate_bps: Number(escalateText) };
}

/** The toast of a passive close that started. */
export function chaseCloseToast(coin: string, percent: number, answer: ChaseCloseAnswer): string {
  return `${coin}: closing ${percent}% passively (reduce-only Smart Maker #${answer.id}) · the rest goes as a reduce-only IOC once the book runs ${answer.escalate_bps} bps against the position`;
}

// the share buttons: 25 / 50 / 75 / 100 % at market, and the passive Chase Exit

/** The shares of a position the one-click buttons close. */
export const CLOSE_SHARES: readonly number[] = [0.25, 0.5, 0.75, 1];

/** Hyperliquid's smallest order, USD: a partial close, and what it leaves, are each worth at least this much. */
export const MIN_CLOSE_USD = 10;

/** The tooltip of Chase Exit: what it is and what it never does. */
export const CHASE_EXIT_NOTE = "passive: follows the best bid/ask, reduce-only, no taker fee - it may not fill if the market runs away";

/** The share chosen last: where Chase Exit starts (the whole position until a share is chosen). */
export function parseShare(value: unknown): number {
  return typeof value === "number" && CLOSE_SHARES.includes(value) ? value : 1;
}

export const sharePercent = (fraction: number): number => Math.round(fraction * 100);

/** A share of a position as the core would close it, and whether the one-click button for it is on. */
export interface CloseShare {
  fraction: number;
  percent: number;
  /** the size closed, in coins: the share rounded down to the lot, the whole position for 100 % */
  size: number;
  /** what the closed part and what is left are worth at the price, USD */
  usd: number;
  leftUsd: number;
  /** false: the button is off, and `reason` says why */
  ok: boolean;
  reason: string | null;
}

const dollars = (usd: number) => `$${usd.toFixed(2)}`;

/**
 * The share of a position a button closes. The core closes `fraction` of the position rounded down to the
 * market's lot, and refuses a partial close worth less than $10 ("N% of this position is $X: Hyperliquid refuses
 * a partial close under $10 - close 100% at market (allowed below $10) or a larger share"); a whole position goes
 * at any size. The desk also keeps what a partial close would leave at $10 or more, so no share leaves a
 * position that only a 100 % close can end: the closed part and the rest must each be worth $10, except at 100 %.
 */
export function closeShare(held: number, px: number | null | undefined, szDecimals: number, fraction: number): CloseShare {
  const percent = sharePercent(fraction);
  const all = Math.abs(held);
  const price = px != null && Number.isFinite(px) && px > 0 ? px : null;
  const off = (reason: string, size = 0, usd = 0, leftUsd = 0): CloseShare => ({ fraction, percent, size, usd, leftUsd, ok: false, reason });
  if (!(all > 0)) return off("no position on this market");
  if (price === null) return off("no price for this market yet");
  if (!(fraction > 0 && fraction <= 1)) return off("close between 1% and 100% of the position");
  if (fraction >= 1) return { fraction, percent: 100, size: all, usd: all * price, leftUsd: 0, ok: true, reason: null };
  const scale = 10 ** Math.max(0, szDecimals);
  const size = Math.floor(all * fraction * scale + 1e-7) / scale;
  if (!(size > 0)) return off("the position is too small to split - close 100%");
  const usd = size * price;
  const leftUsd = Math.max(0, all - size) * price;
  if (usd < MIN_CLOSE_USD) return off(`${percent}% of this position is ${dollars(usd)}: Hyperliquid refuses a partial close under $${MIN_CLOSE_USD} - close 100% at market (allowed below $${MIN_CLOSE_USD}) or a larger share`, size, usd, leftUsd);
  if (leftUsd < MIN_CLOSE_USD) return off(`${percent}% would leave ${dollars(leftUsd)}, under Hyperliquid's $${MIN_CLOSE_USD} minimum: close 100% at market (allowed below $${MIN_CLOSE_USD}) or a smaller share`, size, usd, leftUsd);
  return { fraction, percent, size, usd, leftUsd, ok: true, reason: null };
}

/** The four shares of a position. */
export function closeShares(held: number, px: number | null | undefined, szDecimals: number): CloseShare[] {
  return CLOSE_SHARES.map((fraction) => closeShare(held, px, szDecimals, fraction));
}

/**
 * Why Chase Exit cannot close this share: a maker order cannot rest under $10 even for the whole position
 * (the core: "this close is $X: a maker order under $10 cannot rest on Hyperliquid - close 100% at market
 * (allowed below $10)"), and a partial share follows the rule of every partial close. Null when it can.
 */
export function chaseExitProblem(share: CloseShare): string | null {
  if (share.size === 0) return share.reason;
  // a partial share under $10 is refused first as a partial close; only the whole position reaches the maker's own rule
  if (share.fraction >= 1 && share.usd < MIN_CLOSE_USD) return `this close is ${dollars(share.usd)}: a maker order under $${MIN_CLOSE_USD} cannot rest on Hyperliquid - close 100% at market (allowed below $${MIN_CLOSE_USD})`;
  return share.reason;
}

/**
 * The CHASE EXIT working on a market, if there is one: a Smart Maker the state names in `chase_exits` that has not ended.
 * The position's row shows "Chase Exit working - cancel" instead of the button while it runs.
 */
export function chaseExitWorking<T extends { id: number; coin: string; outcome: unknown }>(chases: readonly T[] | undefined, exits: readonly number[] | undefined, coin: string): T | null {
  if (!exits || exits.length === 0) return null;
  return (chases ?? []).find((chase) => chase.coin === coin && !chase.outcome && exits.includes(chase.id)) ?? null;
}

/** Whether a Smart Maker of the state is a CHASE EXIT (it carries the badge in the task list). */
export function isChaseExit(exits: readonly number[] | undefined, id: number): boolean {
  return exits?.includes(id) === true;
}

/** The body of `POST /api/positions/close` for a share at market. */
export function closeBody(coin: string, fraction: number): { coin: string; fraction: number; maker: false } {
  return { coin, fraction, maker: false };
}

/** The body of `POST /api/positions/chase-exit`. */
export function chaseExitBody(coin: string, fraction: number): { coin: string; fraction: number } {
  return { coin, fraction };
}

/** What a close asks before it goes (1-click locked): the size, the estimated proceeds of a sell (the cost of the buy that closes a short) and what is left. */
export interface CloseAsk {
  title: string;
  /** the first sentence: what is sent */
  sentence: string;
  /** the estimate, with its caveat */
  estimate: string;
}

function usdText(value: number): string {
  const digits = value < 100 ? 2 : 0;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** The sentence of the confirmation of a close at market, from the position as the table shows it. */
export function closeAsk(input: { name: string; szi: number; upnl: number | null; sizeText: string; share: CloseShare }): CloseAsk {
  const long = input.szi > 0;
  const { share } = input;
  const part = share.percent === 100 ? "the whole" : `${share.percent}% of the`;
  const upnl = input.upnl != null && Math.abs(input.szi) > 0 ? input.upnl * (share.size / Math.abs(input.szi)) : null;
  const pnl = upnl === null ? "" : `, ${upnl >= 0 ? "+" : "-"}${usdText(Math.abs(upnl))} of unrealized P&L realized`;
  return {
    title: `Close ${share.percent}% of ${input.name}`,
    sentence: `${long ? "Sell" : "Buy"} ${input.sizeText} ${input.name} at market, reduce-only: ${part} ${long ? "long" : "short"}.`,
    // closing a short is a buy: it costs about this much, nothing comes in (it read "Estimated proceeds" for both sides until v1.3.1)
    estimate: `Estimated ${long ? "proceeds" : "cost"} about ${usdText(share.usd)} at the mark${pnl}, before fees and slippage.${share.percent === 100 ? "" : ` It leaves about ${usdText(share.leftUsd)} open.`}`,
  };
}

/** The sentence of the confirmation of a Chase Exit. */
export function chaseExitAsk(input: { name: string; szi: number; sizeText: string; share: CloseShare }): CloseAsk {
  const long = input.szi > 0;
  const { share } = input;
  return {
    title: `Chase Exit ${share.percent}% of ${input.name}`,
    sentence: `${long ? "Sell" : "Buy"} ${input.sizeText} ${input.name} with a reduce-only Smart Maker that follows the best ${long ? "ask" : "bid"}: ${share.percent === 100 ? "the whole" : `${share.percent}% of the`} ${long ? "long" : "short"}.`,
    estimate: `Worth about ${usdText(share.usd)}. It never goes to market: ${CHASE_EXIT_NOTE}.`,
  };
}

/** What the fallback of Chase Exit is, for the tooltip of its switch and of the button while it is on. */
export function chaseFallbackNote(escalateText: string): string {
  return `passive like Chase Exit; once the book has run ${escalateText || "N"} bps against the position the rest goes as a reduce-only IOC (a taker fee)`;
}

/** The sentence of the confirmation of a Chase Exit with the fallback on. */
export function chaseCloseAsk(input: { name: string; szi: number; sizeText: string; share: CloseShare; escalateText: string }): CloseAsk {
  const long = input.szi > 0;
  const { share } = input;
  return {
    title: `Chase + IOC ${share.percent}% of ${input.name}`,
    sentence: `${long ? "Sell" : "Buy"} ${input.sizeText} ${input.name} with a reduce-only Smart Maker that follows the best ${long ? "ask" : "bid"}: ${share.percent === 100 ? "the whole" : `${share.percent}% of the`} ${long ? "long" : "short"}.`,
    estimate: `Worth about ${usdText(share.usd)}. Once the book has run ${input.escalateText} bps against the position, what is left goes as a reduce-only IOC at market: a taker fee.`,
  };
}

/** The toast of a close at market that was sent. */
export function closeToast(name: string, percent: number, size: string): string {
  return `${name}: closing ${percent}% at market (reduce-only IOC)${size ? `, ${size}` : ""}`;
}

/** The toast of a Chase Exit that started. */
export function chaseExitToast(name: string, percent: number, answer: { id: number; size: string; side: string }): string {
  return `${name}: CHASE EXIT ${percent}% started - Smart Maker #${answer.id} ${answer.side} ${answer.size}, reduce-only, follows the best ${answer.side === "sell" ? "ask" : "bid"} (never at market)`;
}
