// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { Group } from "./calc.ts";

// The medians of a random sample: 60 accounts a group, drawn on the day below from Hyperliquid's public leaderboard by the volume of the month;
// of each the newest 2,000 fills of the last 30 days at most, and at least 20. A sample of 60 is a guide, not a census.
export const GROUPS_DATE = "17 December 2026";
export const GROUPS: readonly Group[] = [
  { id: "1-10M", label: "$1M to $10M", fromUsd: 1e6, toUsd: 1e7, accounts: 60, takerShare: 0.76, feeBps: 3.17 },
  { id: "10-100M", label: "$10M to $100M", fromUsd: 1e7, toUsd: 1e8, accounts: 60, takerShare: 0.96, feeBps: 2.85 },
  { id: "100M+", label: "$100M and more", fromUsd: 1e8, toUsd: Infinity, accounts: 60, takerShare: 0.8, feeBps: 1.59 },
];
