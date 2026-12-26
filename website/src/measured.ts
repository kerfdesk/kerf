// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What resting an order instead of taking costs on the price, as measured: the saving of the /check page and of the calculator rests on it.
// The recorded order book of 2-11 December 2025, 37,440 orders, what had not filled after 90 s taken.
// Checked with live orders on 2026-12-17: 120 orders of about $12 each way, resting cheaper by 2.23 bps, standard error 0.45 (the same three markets,
// a home connection). Small orders: they do not stand for $50k.

export const MEASURED = ["BTC", "ETH", "SOL"] as const;
export const MAX_ORDER_USD = 50_000;

/** At base-tier fees a taker cost 4.67 / 4.73 / 4.83 bps and a resting order 2.98 / 3.24 / 3.64 from a home connection, 2.56 from a server. */
export const WAIT_BPS = {
  /** a home connection, $50k orders: 3.64 - 4.83 + 3.00 */
  pessimistic: 1.81,
  /** a home connection, $10k orders: 3.24 - 4.73 + 3.00 */
  realistic: 1.51,
  /** a server near the exchange, $1k orders: 2.56 - 4.67 + 3.00 */
  optimistic: 0.89,
} as const;
export type Case = keyof typeof WAIT_BPS;
