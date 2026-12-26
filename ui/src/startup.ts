// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The start-up check of the desk (`state.startup`) and the dust of a FLATTEN ALL, as words: what the banner under the header says, and when a
// residual is only dust. No DOM and no React in here, so it is tested on its own (tests/startup.test.mjs).

import type { FlattenResidual, StartupCheck } from "./types.ts";

/** Hyperliquid refuses an order under this many dollars: a position worth less cannot be closed by one. */
export const DUST_USD = 10;

/** `state.startup` as the page reads it: a check with its counts, or null for anything else (an older core, or a core that has not checked yet). */
export function readStartup(value: unknown): StartupCheck | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const count = (key: string): number => (typeof raw[key] === "number" && Number.isFinite(raw[key]) && (raw[key] as number) >= 0 ? Math.floor(raw[key] as number) : 0);
  if (typeof raw.clean !== "boolean") return null;
  return { t_ms: count("t_ms"), positions: count("positions"), orders: count("orders"), stops: count("stops"), interrupted: count("interrupted"), bots_paused: raw.bots_paused === true, clean: raw.clean };
}

/**
 * The words of the start-up banner, or null when there is nothing to say (no check, or a clean one). Said once per page load: the banner has a
 * button that closes it.
 */
export function startupText(check: StartupCheck | null | undefined): string | null {
  if (!check || check.clean !== false) return null;
  const counts = `Hyperliquid holds ${check.positions} position(s), ${check.orders} resting order(s), ${check.stops} exchange stop(s).`;
  return `Start-up check: ${counts} No algorithm of the last session was resumed - compare before trading.${check.bots_paused ? " The automation API is on PAUSE BOTS." : ""}`;
}

/**
 * Whether a residual of FLATTEN ALL is nothing but dust: every position left is under Hyperliquid's $10 minimum order (the core says so with
 * `dust`, an older core says nothing and its rows are real residuals). One normal row among them keeps the whole alert red.
 */
export function allDust(rows: readonly Pick<FlattenResidual, "dust">[]): boolean {
  return rows.length > 0 && rows.every((row) => row.dust === true);
}

/** What the calm status says about dust. */
export const DUST_TITLE = `Dust (< $${DUST_USD})`;
export const DUST_WHY = `under Hyperliquid's $${DUST_USD} minimum order - nothing more is sent for it; close it from the position row or leave it`;
