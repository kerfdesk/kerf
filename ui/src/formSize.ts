// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The size keys: halve or double the size of the Smart Maker form, whichever way the form gives it
// (dollars, coins, a dollar risk or a risk in percent of the equity). No DOM and no React in here, so
// it is tested on its own (tests/form-size.test.mjs).

import type { SizeMode } from "./plan.ts";

/** The fields of the form that hold a size. */
export interface SizeFields {
  sizing: SizeMode;
  usd: string;
  coins: string;
  risk: string;
  riskPct: string;
}

/** The most a doubled size may reach; the core refuses a larger order anyway, and a held key must not run away. */
export const MAX_FORM_SIZE = 1_000_000_000;

const FIELD: Record<SizeMode, keyof Omit<SizeFields, "sizing">> = { usd: "usd", size: "coins", risk: "risk", risk_pct: "riskPct" };

/** A number as a field holds it: the shortest text, no float noise. */
function fieldText(value: number, decimals: number): string {
  const scale = 10 ** decimals;
  // half up, with the binary noise of a product (333.33 / 2 is 166.66499999999999) taken out before it rounds
  return String(Math.round(value * scale + 1e-7) / scale);
}

/**
 * The form's size times `factor`: the field the mode uses and what it holds now, or null when there is no
 * size to scale (the field is empty or not above zero) or the result would be nothing or too large. Dollars and a
 * risk go to the cent, a risk in percent to two decimals, coins to eight.
 */
export function scaledSize(form: SizeFields, factor: number): { field: keyof Omit<SizeFields, "sizing">; value: string; text: string } | null {
  const field = FIELD[form.sizing];
  const now = Number(form[field]);
  if (form[field].trim() === "" || !Number.isFinite(now) || !(now > 0)) return null;
  const decimals = form.sizing === "size" ? 8 : form.sizing === "risk_pct" ? 2 : 2;
  const next = now * factor;
  if (!(next >= Number(`1e-${decimals}`)) || next > MAX_FORM_SIZE) return null;
  const value = fieldText(next, decimals);
  if (!(Number(value) > 0)) return null;
  const unit = form.sizing === "usd" ? "$" : form.sizing === "risk" ? "risk $" : "";
  const suffix = form.sizing === "risk_pct" ? "% of equity risked" : form.sizing === "size" ? " coins" : "";
  return { field, value, text: `${unit}${Number(value).toLocaleString("en-US", { maximumFractionDigits: decimals })}${suffix}` };
}
