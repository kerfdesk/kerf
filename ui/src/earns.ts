// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "How KERF earns" (owner, 23.12): what the window says, from the one rule. Which orders carry KERF's fee is src/cost.ts (`kerfBps`), the rates of the
// account are src/feeTierRule.ts, and docs/fees.md is the long form. No figure of a fee is written here or in the window. Pure: no DOM, no React.

import { kerfBps, type Method } from "./cost.ts";
import { feeBpsFor, fmtBps, fmtVolume, REFERRAL_DISCOUNT_PCT, REFERRAL_DISCOUNT_USD, VIP_PRO_USD, type FeeTierView } from "./feeTierRule.ts";
import { fmtUsdPublic } from "./format.ts";

export const FEES_DOC_URL = "https://github.com/kerfdesk/kerf/blob/main/docs/fees.md";
export const EARNS_TITLE = "How KERF earns";
/** The order size every sum of the window is said for. */
export const EARNS_PER_USD = 1_000;

/** One line of the window: what the person does, and how such orders are filled (null: nothing is sent to an exchange). */
interface Work {
  id: string;
  name: string;
  methods: readonly Method[] | null;
}

/** What costs nothing on top of Hyperliquid's fee. The test holds every one of them to the rule. */
export const FREE_WORK: readonly Work[] = [
  { id: "orders", name: "Your market and limit orders", methods: ["taker", "limit"] },
  { id: "maker", name: "Your Smart Maker and Ladder", methods: ["maker", "limit"] },
  { id: "closes", name: "Stops, closes, Flatten all", methods: ["taker", "maker"] },
  { id: "bot", name: "Orders your bot sends itself", methods: ["taker", "limit"] },
  { id: "ai", name: "Orders an AI proposes", methods: ["taker", "limit", "maker"] },
  { id: "rest", name: "Charts, Review, Paper, updates", methods: null },
];

/** Where the fee is: the post-only orders KERF works itself. */
export const PAID_WORK: readonly (Work & { text: string })[] = [
  { id: "twap", name: "Passive TWAP", text: "KERF works a large order with limit orders. Paid only on what they fill.", methods: ["algo"] },
  { id: "bot-algo", name: "A bot asks KERF to work its order", text: "Smart Maker or a sliced order, on request. Paid only on limit fills.", methods: ["algo"] },
];

/** KERF's fee on EARNS_PER_USD of this work, USD: the dearest way it can be filled. */
export function earnsUsd(work: Work, view: FeeTierView | null): number {
  const rates = { builderBps: feeBpsFor(view, false) };
  return Math.max(0, ...(work.methods ?? []).map((method) => (kerfBps(method, rates) / 10_000) * EARNS_PER_USD));
}

/** "$0", "$0.05". */
export const earnsText = (usd: number): string => (usd > 0 ? fmtUsdPublic(usd) : "$0");

export const PER_TEXT = `per ${fmtUsdPublic(EARNS_PER_USD, 0)} filled`;

export const REFERRAL_TEXT = `Hyperliquid pays KERF a part of its own fee. The code takes ${REFERRAL_DISCOUNT_PCT}% off Hyperliquid's fee on your first ${fmtVolume(REFERRAL_DISCOUNT_USD)}.`;

/** The foot of the window: the account's rate now, and when it falls. */
export function earnsRateText(view: FeeTierView | null): string {
  const now = feeBpsFor(view, false);
  const growth = feeBpsFor(view, true);
  const rate = now === 0 && growth === 0 ? "Your account pays KERF nothing now" : `${fmtBps(now)}${growth === now ? "" : ` (${fmtBps(growth)} on HIP-3 growth markets)`}`;
  const less = view === null || view.tier === "standard" ? `, less from ${fmtVolume(VIP_PRO_USD)} of volume in 14 days` : "";
  return `${rate}${less}. Review shows the fee of each fill.`;
}
