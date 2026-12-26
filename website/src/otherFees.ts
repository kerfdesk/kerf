// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What other apps add to Hyperliquid's fee on a perp order sent by hand, as their own pages say it. Read the pages again, and set the date, before a
// release. A file of its own: the demo's bundle names no host but the repository and the exchange's pages (tests/demo.test.mjs). No imports: tests load it.

export interface OtherFee {
  name: string;
  bps: number;
  before?: string;
  source: string;
}

export const OTHER_FEES: readonly OtherFee[] = [
  { name: "Insilico Terminal", bps: 1.0, source: "https://docs.insilicoterminal.com/documentation/setup/adding-hyperliquid" },
  { name: "Hyperdash", bps: 1.5, before: "before cashback", source: "https://hyperdash.com/learn/hyperdash-vs-insilico-terminal" },
  { name: "Phantom", bps: 5.0, source: "https://help.phantom.com/hc/en-us/articles/42292249388307" },
];
export const OTHER_FEES_CHECKED = "2026-12-26";
/** The same day in words: "24 December 2026". */
export const checkedOn = (day: string = OTHER_FEES_CHECKED): string => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
/** The rate the calculator compares with: the lowest of them. */
export const THIRD_PARTY_BPS = Math.min(...OTHER_FEES.map((app) => app.bps));
