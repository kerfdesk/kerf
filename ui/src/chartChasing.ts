// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order a Smart Maker or a Chase Exit is moving, on the candle chart: a line of its own that says
// `CHASING BID` / `CHASING ASK` with the order's size (the words of the task card and the book, from
// src/chasing.ts) and follows every re-quote, in place of the plain line a resting order has, so the
// two are never taken for each other. No DOM and no React in here, so it is tested on its own
// (tests/chart-chasing.test.mjs).

import type { ChartLevel } from "./chart.ts";
import type { ChasingMark } from "./chasing.ts";
import { fmtCompact } from "./format.ts";
import { ownLabel } from "./shareMode.ts";
import type { Order } from "./types";

/**
 * The orders of the state less the ones a working task is chasing the book with on `coin`: those are
 * drawn by their marks. An order is a task's when the task owns it, or when it is the plain limit
 * at the task's resting price on the task's side (a task whose order goes by another owner's name).
 */
export function ordersLessChased<T extends Pick<Order, "coin" | "owner" | "is_buy" | "px" | "trigger_px">>(coin: string, orders: readonly T[] | undefined, marks: readonly ChasingMark[]): T[] {
  const own = marks.filter((mark) => mark.coin === coin);
  if (own.length === 0 || !orders) return orders ? [...orders] : [];
  const owners = new Set(own.map((mark) => `chase#${mark.id}`));
  return orders.filter((order) => {
    if (order.coin !== coin || order.trigger_px) return true;
    if (owners.has(order.owner)) return false;
    return !own.some((mark) => (mark.side === "bid") === order.is_buy && Number(order.px) === mark.px && order.owner.startsWith("chase#"));
  });
}

/** The lines of the chased orders of `coin`: at the task's resting price, named by the task's own words and the order's size. */
export function chasingLevels(coin: string, marks: readonly ChasingMark[]): ChartLevel[] {
  return marks
    .filter((mark) => mark.coin === coin && mark.px > 0)
    .map((mark) => ({ px: mark.px, label: ownLabel(mark.label, `$${fmtCompact(mark.px * mark.sz)}`), tone: mark.side === "bid" ? ("buy" as const) : ("sell" as const), chasing: mark.side, placement: "local" as const }));
}
