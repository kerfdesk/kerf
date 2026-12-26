// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order ticket's words and small decisions, with no DOM and no React, so they are tested on their own
// (tests/v121-order-entry-logic.test.mjs): why the action button is off, what the leverage popover says of a
// setting, and the one line that stands for the "Advanced execution" row. Nothing in here changes what a form sends.

// with their extension, so node --test loads these modules as they are
import { fmtSizeUsd, fmtUsd } from "../../format.ts";
import { MIN_ORDER_USD } from "../../order.ts";

// ---- the reason the action button is off

/** One sentence in sentence case: a capital first letter and a full stop ("enter a size" -> "Enter a size."). */
export function sentence(text: string): string {
  const trimmed = text.trim().replace(/[.\s]+$/, "");
  if (trimmed === "") return "";
  return `${trimmed[0].toUpperCase()}${trimmed.slice(1)}.`;
}

/** The text with a capital first letter (a hint that a constant of another file wrote in lower case). */
export function capFirst(text: string): string {
  return text === "" ? text : `${text[0].toUpperCase()}${text.slice(1)}`;
}

/**
 * The words of a size problem of src/plan.ts as the ticket says them under its button. A price on the wrong side is said where it is
 * typed (the plan's line), so here it is one short pointer to it.
 */
export function sizeReason(problem: string): string {
  if (/^min \$/.test(problem)) return `Minimum order is $${MIN_ORDER_USD}.`;
  if (problem === "enter a size") return "Enter a size.";
  if (problem === "enter the dollar risk") return "Enter the dollar risk.";
  if (problem === "enter the risk in % of the equity") return "Enter the risk in % of equity.";
  if (problem === "at most 100% of the equity") return "Risk can be at most 100% of equity.";
  if (problem.startsWith("set the stop")) return "Add a stop-loss to size by risk.";
  if (/ must be (below|above) the entry$/.test(problem)) return "Fix the stop-loss or take-profit price.";
  return sentence(problem);
}

/** "Not enough margin: $12.40 free, $100.00 needed." (the free figure may not be known yet). */
export function marginReason(neededUsd: number, freeUsd: number | null | undefined): string {
  return freeUsd != null && Number.isFinite(freeUsd) ? `Not enough margin: ${fmtUsd(freeUsd)} free, ${fmtUsd(neededUsd)} needed.` : `Not enough margin: ${fmtUsd(neededUsd)} needed.`;
}

/** What the Smart Maker ticket knows when it decides whether its button may be pressed. Each field is null while it is fine. */
export interface MakerRefusalInput {
  hasMarket: boolean;
  /** there is no list of markets to pick from, and why (the core's words) */
  marketsError?: string | null;
  /** `sizeProblemOf` of src/plan.ts */
  sizeProblem: string | null;
  riskMode: boolean;
  /** a risk mode waits for the core's plan */
  planReady: boolean;
  planError: string;
  /** the plan was asked for (a stop-loss, a take-profit or an entry price is typed, or a risk mode is on) */
  planShown: boolean;
  orderUsd: number;
  sellProblem: string | null;
  margin: { neededUsd: number; freeUsd: number | null } | null;
  chaseProblem: string | null;
  guardProblem: string | null;
  /** the exchange stop is on and its field is empty */
  stopMissing?: "distance" | "price" | null;
  /** the exchange stop or its take-profit is one the core refuses (`stopProblem` of src/stopDraft.ts), as a sentence */
  stopProblem?: string | null;
}

/**
 * The one reason the Smart Maker's button is off, in the order of what the person fixes first: no market, the size, the plan's refusal, a spot sell
 * of more than the balance, the margin, and the engine's own settings. Null: the order can go.
 */
export function makerRefusal(input: MakerRefusalInput): string | null {
  if (!input.hasMarket) return input.marketsError ?? "Pick a market first.";
  if (input.sizeProblem) return sizeReason(input.sizeProblem);
  // while the core works the plan out the button stays on (Start asks for the plan itself) and the form says so: a Mirror or a hotkey that puts the focus on it is not refused for 150 ms
  if (input.riskMode && !input.planReady) return input.planError ? sentence(input.planError) : null;
  if (input.planShown && input.planError) return sentence(input.planError);
  if (input.riskMode && input.orderUsd < MIN_ORDER_USD) return `Minimum order is $${MIN_ORDER_USD}: raise the risk or tighten the stop.`;
  if (input.sellProblem) return sentence(input.sellProblem);
  if (input.stopMissing) return `Enter the stop's ${input.stopMissing}, or switch the stop off.`;
  if (input.stopProblem) return input.stopProblem;
  if (input.margin) return marginReason(input.margin.neededUsd, input.margin.freeUsd);
  if (input.chaseProblem) return "Max chase must be 0 bps or more.";
  if (input.guardProblem) return sentence(input.guardProblem);
  return null;
}

// ---- the leverage popover

/** The risk scale of the leverage slider: calm up to 5x, a middle step to 9x, amber from 10x and red from 20x. */
export type LeverageTone = "calm" | "moderate" | "elevated" | "high";

export interface LeverageNote {
  tone: LeverageTone;
  /** the one word under the slider */
  word: "Conservative" | "Moderate" | "Elevated" | "High risk";
}

export function leverageNote(value: number): LeverageNote {
  if (value >= 20) return { tone: "high", word: "High risk" };
  if (value >= 10) return { tone: "elevated", word: "Elevated" };
  if (value > 5) return { tone: "moderate", word: "Moderate" };
  return { tone: "calm", word: "Conservative" };
}

/**
 * The margin line of the popover: the margin of the ticket's order at the chosen leverage when it has a size ("$250 order → $83.33 margin
 * at 3x"), else what the account's free balance could carry ("$12.71 available → up to $38.13 at 3x"); null when it knows neither.
 */
export function leverageMargin(input: { value: number; orderUsd: number | null; availableUsd: number | null }): string | null {
  const x = input.value;
  if (!(x >= 1)) return null;
  if (input.orderUsd != null && Number.isFinite(input.orderUsd) && input.orderUsd > 0) return `${fmtSizeUsd(input.orderUsd)} order → ${fmtUsd(input.orderUsd / x)} margin at ${x}x`;
  if (input.availableUsd != null && Number.isFinite(input.availableUsd) && input.availableUsd >= 0) return `${fmtUsd(input.availableUsd)} available → up to ${fmtUsd(input.availableUsd * x)} at ${x}x`;
  return null;
}

/** The presets of the popover: the same five buttons whatever the market's maximum (those above it are off, not hidden). */
export const LEVERAGE_PRESETS = [1, 3, 5, 10] as const;

// ---- the "Advanced execution" row

/** The words of the Smart Maker's engine settings that stand in the folded row. */
export function advancedSummary(input: { offsetLabel: string; maxChaseBps: number | null; sliceUsd: number; stealth: boolean; shield: boolean; reduceOnly: boolean; split: boolean; strict: boolean; guard: string }): string {
  const parts = [input.offsetLabel, `Max ${input.maxChaseBps ?? "n/a"} bps`];
  if (input.sliceUsd > 0) parts.push(`Slice $${input.sliceUsd}${input.stealth ? " +-15%" : ""}`);
  parts.push(`Anti-Snipe ${input.shield ? "on" : "off"}`);
  if (input.reduceOnly) parts.push("Reduce only");
  if (input.split) parts.push("Split");
  if (input.strict) parts.push("Zero-Overfill");
  return `${parts.join(" · ")}${input.guard}`;
}
