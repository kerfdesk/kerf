// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The minute the first page draws: a made-up order book of BTC, one market order and one Smart Maker order of the same size. Everything the page says
// about it (the fee, what the price cost, the time) is counted here from the data below and the fees of config.ts. No DOM: tests load it with plain Node.
import { FEES } from "../config.ts";

export const SECONDS = 60;
/** prices are dollars above this one; the two orders are sent at a spread of $1, as in the picture of the desk above, so a market order costs here what its ticket says */
export const BASE = 60_000;
export const LOW = 2.5;
export const HIGH = 15.5;
/** the best bid and the best ask: from which second, which price */
export type Path = readonly (readonly [second: number, price: number])[];
export const BID: Path = [[0, 7], [3.4, 8], [9.8, 9], [18.2, 10], [41, 9], [43, 8], [46.5, 9], [49, 7], [53.2, 8], [56, 7]];
export const ASK: Path = [[0, 8], [3.1, 9], [9.5, 10], [17.8, 11], [41.6, 10], [43.4, 9], [46.1, 10], [49.5, 8], [53, 9], [56.3, 8]];
/** what the Smart Maker order gets: when, at which price, how much BTC */
export const FILLS: readonly (readonly [second: number, price: number, btc: number])[] = [[14.6, 9, 0.0531], [27.3, 10, 0.0402], [41, 10, 0.0733]];

export const QTY = FILLS.reduce((sum, [, , btc]) => sum + btc, 0);
export const DONE = FILLS[FILLS.length - 1][0];
/** the order is said as a round sum: the book moves a few dollars, and the fee by less than a cent with it */
export const ORDER_USD = Math.round((QTY * BASE) / 100) * 100;

export const at = (path: Path, second: number): number => {
  let price = path[0][1];
  for (const [from, next] of path) {
    if (from > second) break;
    price = next;
  }
  return price;
};
/** the middle of the book when both orders are sent: what a price costs is counted from it */
export const MIDDLE = (at(BID, 0) + at(ASK, 0)) / 2;

/** how far the best bid went up while the Smart Maker order waited */
export const ROSE = Math.max(...BID.map(([, price]) => price)) - at(BID, 0);

export interface Cost {
  /** 0..1 */
  filled: number;
  feeUsd: number;
  /** the fee and what the price cost against the middle at the start */
  totalUsd: number;
  /** null while nothing has filled */
  average: number | null;
  /** the second of the last fill; null while there is none */
  lastAt: number | null;
}

const { takerBps, makerBps } = FEES.markets.standard;
const TAKER_PRICE = at(ASK, 0);
export const MARKET: Cost = { filled: 1, feeUsd: (ORDER_USD * takerBps) / 10_000, totalUsd: (ORDER_USD * takerBps) / 10_000 + (TAKER_PRICE - MIDDLE) * QTY, average: BASE + TAKER_PRICE, lastAt: 0 };

/** the Smart Maker order at a second of the minute */
export function maker(second: number): Cost {
  let btc = 0;
  let sum = 0;
  let lastAt: number | null = null;
  for (const [when, price, part] of FILLS) {
    if (when > second) continue;
    lastAt = when;
    btc += part;
    sum += part * price;
  }
  const filled = btc / QTY;
  const feeUsd = ((ORDER_USD * makerBps) / 10_000) * filled;
  return { filled, feeUsd, totalUsd: feeUsd + (sum - MIDDLE * btc), average: btc > 0 ? BASE + sum / btc : null, lastAt };
}

export const usd = (value: number): string => `$${value.toFixed(2)}`;
/** The large figure beside the bar is a price, and only the whole order has one: a third of an order beside a whole one at market read as "eight times cheaper" (24.12). */
export const says = (cost: Cost) => {
  const whole = cost.filled > 0.999;
  const part = `${Math.round(cost.filled * 100)}%`;
  return { fee: whole ? usd(cost.feeUsd) : "", filling: whole ? "" : `filling ${part}`, total: usd(cost.totalUsd), filled: whole ? `filled in ${DONE} s` : "resting at the best price" };
};

export const DESCRIPTION = `A minute of the BTC order book. A market order buys at once at ${Math.round(MARKET.average ?? 0).toLocaleString("en-US")} and pays a ${usd(MARKET.feeUsd)} fee. Smart Maker follows the best bid, fills in ${["no", "one", "two", "three"][FILLS.length]} parts within ${DONE} seconds and pays a ${usd(maker(SECONDS).feeUsd)} fee.`;
