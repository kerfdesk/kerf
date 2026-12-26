// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fee of a fill, in its line of the execution log (v1.3.1): the sum, and in the tooltip whom it went to. A newcomer asked "how much did I pay, and to
// whom" and the screen had no answer (23.12). The line holds the sum of the fill's fees, KERF's share inside it where there is one; who gets it follows
// the fee rule (src/cost.ts): a taker fill and a fill of an order placed by hand pay Hyperliquid alone; KERF's fee rides only on a post-only order
// of a Passive TWAP or of a bot's Smart Maker.
// No DOM and no React in here. Erasable TypeScript only.

import { fmtUsd } from "./format.ts";
import type { ExecLog } from "./types.ts";

/** The fee of a fill as a sum: to the cent ("$0.45", "$0.02"), and a fee under a cent in full ("$0.0004") so that it is never shown as nothing. */
export const fillFeeText = (usd: number): string => fmtUsd(usd, usd !== 0 && Math.abs(usd) < 0.01 ? 4 : 2);

/** Whom the fee of a fill went to, in a sentence or two. */
export function fillFeeTitle(entry: Pick<ExecLog, "fee_usd" | "result" | "owner" | "est">): string {
  const sum = fillFeeText(entry.fee_usd ?? 0);
  const receipt = entry.est != null ? " A click on the line shows its Receipt." : "";
  if (/\btaker\b/i.test(entry.result)) return `Fee ${sum}: all of it Hyperliquid's taker fee. KERF takes nothing on an order that fills at market.${receipt}`;
  if (entry.owner === "manual") return `Fee ${sum}: all of it Hyperliquid's maker fee. KERF takes nothing on an order placed by hand.${receipt}`;
  return `Fee ${sum}: Hyperliquid's maker fee, and KERF's fee inside it only if the order was a Passive TWAP's or a bot's Smart Maker's. An order of your own pays KERF nothing.${receipt}`;
}
