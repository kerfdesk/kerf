// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Funding in the sandbox. The simulated clock settles one funding hour every FUNDING_PERIOD_MS (a
// minute of simulated time), so a visit of a few minutes shows payments on the card and in the
// journal; each one is the market's hourly rate on the oracle price, a long paying a positive
// rate, as on Hyperliquid. The split between pairs and the account follows the desk's.

export const FUNDING_PERIOD_MS = 60_000;

export interface SimShare {
  owner: string;
  pair: number;
  /** the pair's signed leg */
  szi: number;
  usdc: number;
}

/** One payment of one position: positive received, negative paid. */
export interface SimPayment {
  t: number;
  coin: string;
  name: string;
  usdc: number;
  /** the whole signed position it was settled on */
  szi: number;
  rate: number;
  shares: SimShare[];
}

/** Dollars to six decimals, as Hyperliquid reports them (and never a negative zero). */
function usdc6(x: number): number {
  const r = Math.round(x * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

/**
 * The payment of one hour on the whole position `szi`, split between the pairs' legs on the coin
 * by size; `null` when nothing is paid. When the legs are the whole position, what rounding leaves
 * goes to the largest share, so the shares add up to the payment.
 */
export function settlePayment(t: number, coin: string, name: string, szi: number, oracle: number, rate: number, legs: { pair: number; szi: number }[]): SimPayment | null {
  const usdc = usdc6(-szi * oracle * rate);
  if (usdc === 0 || szi === 0 || !Number.isFinite(usdc)) return null;
  const held = legs.filter((leg) => leg.szi !== 0);
  const shares = held.map((leg) => ({ owner: `engine#${leg.pair}`, pair: leg.pair, szi: leg.szi, usdc: usdc6((usdc * leg.szi) / szi) }));
  const legsTotal = held.reduce((sum, leg) => sum + leg.szi, 0);
  if (shares.length > 0 && Math.abs(legsTotal - szi) < 1e-9) {
    const rest = usdc - shares.reduce((sum, share) => sum + share.usdc, 0);
    const largest = shares.reduce((a, b) => (Math.abs(b.szi) > Math.abs(a.szi) ? b : a));
    largest.usdc = usdc6(largest.usdc + rest);
  }
  return { t, coin, name, usdc, szi, rate, shares };
}

/** What no pair owns of a payment: (signed size, dollars). */
export function accountPart(payment: SimPayment): { szi: number; usdc: number } {
  const szi = payment.shares.reduce((left, share) => left - share.szi, payment.szi);
  const usdc = payment.shares.reduce((left, share) => left - share.usdc, payment.usdc);
  return { szi: Math.abs(szi) < 1e-9 ? 0 : szi, usdc: Math.abs(usdc) < 5e-10 ? 0 : usdc };
}

/**
 * The CSV rows of a payment, as the desk's export writes them: one per pair with a share, then
 * the account's part, side `FUNDING`, the owner's size, `empty` cells, then `funding_usd` and
 * `funding_rate`.
 */
export function paymentRows(payment: SimPayment, empty: number): string[] {
  const owners = payment.shares.map((share) => ({ owner: share.owner, szi: share.szi, usdc: share.usdc }));
  const account = accountPart(payment);
  if (owners.length === 0 || account.usdc !== 0) owners.push({ owner: "account", ...account });
  const coin = /^[=+\-@]/.test(payment.coin) ? `'${payment.coin}` : payment.coin;
  const gap = ",".repeat(empty + 1);
  return owners.map((o) => `${new Date(payment.t).toISOString()},,${coin},${payment.name},${o.owner},FUNDING,,${Number(o.szi.toFixed(8))}${gap}${o.usdc.toFixed(6)},${payment.rate}`);
}
