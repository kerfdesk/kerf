// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The stress test table: the scenarios field as typed, and the core's answer as rows. No DOM and no
// React in here, so it is tested on its own (tests/positions.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtFixed, fmtPct, fmtSignedUsd, fmtUsd } from "./format.ts";
import type { StressAnswer, StressMargin } from "./types";

/** The most scenarios one test runs, and the range of a move, as the core takes them. */
export const MAX_SHOCKS = 12;
export const MIN_SHOCK_PCT = -100;
export const MAX_SHOCK_PCT = 1000;

/** What the core runs when no scenarios are sent. */
export const DEFAULT_SHOCKS_TEXT = "-5, -10, -15, -25, +15";

/** The scenarios field: percent moves of every mark, separated by commas or spaces. Empty means the core's own list. */
export function parseShocks(text: string): { shocks: number[] | null; problem: string | null } {
  const tokens = text
    .split(/[,;\s]+/)
    .map((token) => token.trim().replace(/%$/, ""))
    .filter(Boolean);
  if (tokens.length === 0) return { shocks: null, problem: null };
  if (tokens.length > MAX_SHOCKS) return { shocks: null, problem: `at most ${MAX_SHOCKS} scenarios` };
  const shocks: number[] = [];
  for (const token of tokens) {
    const value = Number(token);
    if (!Number.isFinite(value)) return { shocks: null, problem: `${token} is not a number` };
    if (!(value > MIN_SHOCK_PCT && value <= MAX_SHOCK_PCT)) return { shocks: null, problem: `${token}%: a move is above ${MIN_SHOCK_PCT}% and at most +${MAX_SHOCK_PCT}%` };
    shocks.push(value);
  }
  return { shocks, problem: null };
}

export function stressBody(shocks: number[] | null): { shocks_pct?: number[] } {
  return shocks ? { shocks_pct: shocks } : {};
}

/** "-10%", "+15%", "-12.5%". */
export function shockLabel(pct: number): string {
  return fmtPct(pct, Number.isInteger(pct) ? 0 : 1);
}

export interface StressRow {
  key: number;
  label: string;
  pnl: number;
  pnlText: string;
  accountAfter: string;
  crossEquity: string;
  crossMaintenance: string;
  /** maintenance over equity, in percent of it; 100% or more is liquidation */
  ratio: string;
  liquidated: boolean;
  /** what is liquidated, in words: "ok", "cross", "ETH", "cross + ETH" */
  status: string;
  coins: string[];
}

/** One row per scenario: the numbers formatted, and what the move liquidates. */
export function stressRows(answer: StressAnswer, nameOf: (coin: string) => string): StressRow[] {
  return answer.scenarios.map((scenario, key) => {
    const coins = scenario.positions.filter((p) => p.liquidated).map((p) => nameOf(p.coin));
    const parts = [...(scenario.cross_liquidated ? ["cross"] : []), ...coins];
    return {
      key,
      label: shockLabel(scenario.shock_pct),
      pnl: scenario.pnl_change_usd,
      pnlText: fmtSignedUsd(scenario.pnl_change_usd),
      accountAfter: fmtUsd(scenario.account_value_after_usd),
      crossEquity: fmtUsd(scenario.cross_equity_after_usd),
      crossMaintenance: fmtUsd(scenario.cross_maintenance_after_usd),
      ratio: scenario.cross_margin_ratio != null ? `${fmtFixed(scenario.cross_margin_ratio * 100, 1)}%` : scenario.cross_liquidated ? "no equity" : "—",
      liquidated: parts.length > 0,
      status: parts.length > 0 ? parts.join(" + ") : "ok",
      coins,
    };
  });
}

/** The move of every mark that liquidates the cross positions, or why there is none. */
export function crossLiquidationText(answer: Pick<StressAnswer, "cross_liquidation_shock_pct">): { text: string; title: string } {
  const shock = answer.cross_liquidation_shock_pct;
  if (shock == null) {
    return { text: "none", title: "No move of every mark above -100% liquidates the cross positions, or there are none (or they are below their maintenance margin already)." };
  }
  return { text: shockLabel(shock), title: `The cross positions are liquidated once every mark has moved ${fmtPct(shock, 2)}: equity and maintenance margin both move linearly with the move, so this is exact.` };
}

/** Where the margin of a position in the test came from. */
export function marginSourceText(position: Pick<StressMargin, "cross" | "margin" | "margin_from">): string {
  if (position.cross) return "shares the account's equity";
  return position.margin == null ? "isolated" : `${fmtUsd(position.margin)} from ${position.margin_from}`;
}
