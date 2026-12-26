// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Order arithmetic the forms share with the core: Hyperliquid's $10 minimum and how a size in
// dollars becomes a size on the lot grid. No DOM and no React in here, so it is tested on its own
// (tests/order.test.mjs).

/** Hyperliquid refuses orders below $10 of notional. */
export const MIN_ORDER_USD = 10;

// how far a request may be rounded up to reach the minimum (+10 %), as in the core
const MAX_ROUND_UP = 1.1;

/**
 * The size the core sends for `usd` of notional at `px`: rounded down to the lot, except that a
 * request of $10 or more which rounding would leave under the $10 minimum gets one lot more while
 * that stays within 110 % of the request ($10 at 128.00 is 0.079, not 0.078 = $9.98). 0 for an
 * unusable price or request.
 */
export function sizeForUsd(usd: number, px: number, szDecimals: number): number {
  if (!(usd > 0) || !(px > 0) || !Number.isFinite(usd) || !Number.isFinite(px)) return 0;
  const factor = 10 ** szDecimals;
  // the epsilon keeps 0.07 * 100 = 7.000000000000001 and 6.999999999999999 on the same lot
  const lots = Math.floor((usd / px) * factor + 1e-9);
  const bumped = (lots + 1) / factor;
  if (usd >= MIN_ORDER_USD && (lots / factor) * px < MIN_ORDER_USD && bumped * px <= usd * MAX_ROUND_UP) return bumped;
  return lots / factor;
}

/** A dollar size rounded down, so it never asks for more than there is: cents, whole dollars from $100. */
export function floorUsd(usd: number): number {
  if (!(usd > 0)) return 0;
  return usd >= 100 ? Math.floor(usd) : Math.floor(usd * 100 + 1e-6) / 100;
}

/** Cents, rounded down. */
export function floorCents(usd: number): number {
  return Math.floor(usd * 100 + 1e-6) / 100;
}

/**
 * One request of a kind at a time. While `run` is on its way a second call gets the same promise
 * and nothing is sent again: a double click or a hotkey on top of a click cannot send CANCEL ALL
 * or FLATTEN ALL twice. `onChange` hears when a request starts and when it has settled.
 */
export function singleFlight<A extends unknown[], T>(run: (...args: A) => Promise<T>, onChange?: (busy: boolean) => void): { (...args: A): Promise<T>; busy(): boolean } {
  let pending: Promise<T> | null = null;
  const call = (...args: A): Promise<T> => {
    if (pending) return pending;
    let started: Promise<T>;
    try {
      started = run(...args);
    } catch (error) {
      return Promise.reject(error);
    }
    const mine = started.finally(() => {
      if (pending === mine) pending = null;
      onChange?.(false);
    });
    pending = mine;
    onChange?.(true);
    return mine;
  };
  call.busy = () => pending !== null;
  return call;
}
