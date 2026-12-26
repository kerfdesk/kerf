// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A stop that closes only a part of its position. A task's stop (a Smart Maker with a stop, a ladder, a strategy) is placed for what the task bought; the
// position can be larger: bought by hand before, or grown by another order after. The stop then fires for its own size and the rest of the position stays
// open with no stop. The row of the position, the ticket and the screen of a stopped desk say so beside the stop's price ("1.69 of 3.38", amber), and
// Cover all makes the stop the position's (POST /api/positions/stop with `cover`). Pure, tested on its own (tests/stop-cover.test.mjs).

import type { ExchangeStop, Order, Position } from "./types.ts";

/** How much of a position its stops close: `covered` of `size`, both in the market's units. */
export interface PartStop {
  covered: number;
  size: number;
}

type StopOrder = Pick<Order, "coin" | "tpsl" | "is_buy" | "sz">;
type StopTask = Pick<ExchangeStop, "coin" | "is_long" | "status" | "position_stop">;

const WORKING = new Set(["armed", "resizing", "arming"]);

/**
 * The part of a position its stop-loss orders close, or null when they close all of it (or there is none: that is "no stop", said elsewhere). The orders are
 * what rests on the exchange; `stops` are the desk's own tasks for them. A stop set on the position follows its size, and while it is resized its order still
 * has the old size for a moment: that is no part.
 */
export function partStop(position: Pick<Position, "coin" | "szi">, orders: readonly StopOrder[], stops: readonly StopTask[] = []): PartStop | null {
  const szi = Number(position.szi);
  const size = Math.abs(szi);
  if (!(size > 0)) return null;
  const long = szi > 0;
  if (stops.some((stop) => stop.coin === position.coin && stop.is_long === long && stop.position_stop && WORKING.has(stop.status))) return null;
  const mine = orders.filter((order) => order.coin === position.coin && order.tpsl === "sl" && order.is_buy !== long);
  if (mine.length === 0) return null;
  const covered = mine.reduce((sum, order) => sum + (Number(order.sz) || 0), 0);
  // sizes are decimal texts: a sum of them is equal to the position within the rounding of a double
  if (!(covered < size * (1 - 1e-9))) return null;
  return { covered, size };
}

/** A size without trailing zeros, at most `decimals` of them: 1.6900 -> 1.69. */
const plain = (value: number, decimals: number): string => String(Number(value.toFixed(Math.max(0, Math.min(8, decimals)))));

/** "1.69 of 3.38": what stands beside the stop's price. `show` hides the amounts in share mode. */
export function partStopText(part: PartStop, decimals: number, show: (amount: string) => string = (amount) => amount): string {
  return `${show(plain(part.covered, decimals))} of ${show(plain(part.size, decimals))}`;
}

/** What the amber words mean, for a tooltip. */
export function partStopTitle(part: PartStop, decimals: number, name: string): string {
  return `This stop closes ${plain(part.covered, decimals)} of the ${plain(part.size, decimals)} ${name} you hold: it was placed for one order, and the position is larger. The rest stays open when it fires. Cover all makes it close the whole position, at the same price.`;
}

/** What the desk says once the stop covers the position. A sandbox and a PAPER desk send nothing to an exchange, and say so. */
export const coverDone = (name: string, grew: boolean, paper: boolean): string =>
  grew ? `${name}: the ${paper ? "simulated" : "exchange"} stop now closes the whole position` : `${name}: the stop already closes the whole position`;

/** The request of Cover all. */
export const coverBody = (coin: string): { coin: string; cover: true } => ({ coin, cover: true });
