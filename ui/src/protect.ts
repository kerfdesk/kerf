// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Position protection (Auto-BE, step trailing stop): the fields of the popover and the config it
// sends. No DOM and no React in here, so it is tested on its own (tests/protect.test.mjs).

import { fmtFixed, fmtTickPx, pxAlone, pxDecimals, pxText } from "./format.ts";
import type { PositionBe, ProtectConfig, ProtectSnapshot } from "./types";

/** How far behind the best mark a trailing stop follows: in % of the mark, in bps of it, or in price units. */
export type TrailUnit = "pct" | "bps" | "usd";

/** When a trailing stop starts: at once, at a profit in % of the entry, or when the mark reaches a price. */
export type TrailStart = "now" | "pct" | "px";

/** What the profit trigger of an Auto-BE is counted in: % of the entry or bps of it. */
export type TriggerUnit = "pct" | "bps";

/** The popover's fields, as typed. */
export interface ProtectDraft {
  mode: ProtectConfig["mode"];
  /** Auto-BE: the profit that moves the stop to breakeven, in `triggerUnit`; empty with `afterTp1`: the first take-profit alone does */
  trigger: string;
  /** Auto-BE: what `trigger` is counted in */
  triggerUnit: TriggerUnit;
  /** Auto-BE: also (or, with no trigger, only) when the first take-profit of the position's ladder fills */
  afterTp1: boolean;
  /** Auto-BE: bps beyond the fee breakeven; empty = exactly the fee breakeven */
  offset: string;
  /** trailing: profit in % of the entry that starts it */
  activate: string;
  /** trailing: distance of the stop from the best mark, in `unit` */
  trail: string;
  /** trailing: smallest improvement worth a move, bps */
  minStep: string;
  /** trailing: what starts it */
  start: TrailStart;
  /** trailing: the mark price that starts it */
  activatePx: string;
  /** trailing: the unit of `trail` */
  unit: TrailUnit;
}

export const DEFAULT_PROTECT: ProtectDraft = { mode: "auto_be", trigger: "0.8", triggerUnit: "pct", afterTp1: false, offset: "", activate: "1", trail: "0.5", minStep: "20", start: "pct", activatePx: "", unit: "pct" };

/** The distance a unit starts with when the user switches to it (a price distance depends on the market). */
export const TRAIL_DEFAULT: Record<TrailUnit, string> = { pct: "0.5", bps: "50", usd: "" };

/** What the profit trigger of an Auto-BE starts with in each unit: the same +0.8%. */
export const TRIGGER_DEFAULT: Record<TriggerUnit, string> = { pct: "0.8", bps: "80" };

// the exchange counts every stop move against the request budget; the core raises a shorter pause
const COOLDOWN_MS = 3000;

// the core's ranges for an Auto-BE
const TRIGGER_PCT: [number, number] = [0.01, 100];
const TRIGGER_BPS: [number, number] = [1, 10_000];
const OFFSET_BPS: [number, number] = [0, 500];
// the core takes at most this much of the price as a fee, a side
const MAX_FEE = 0.05;

function within(text: string, min: number, max: number): number | null {
  const value = Number(text);
  return text.trim() !== "" && value >= min && value <= max ? value : null;
}

/** The profit trigger of an Auto-BE draft in % of the entry; null when only the first take-profit fires it, or the field is not a valid number. */
export function triggerPct(draft: ProtectDraft): number | null {
  if (draft.triggerUnit === "bps") {
    const bps = within(draft.trigger, ...TRIGGER_BPS);
    return bps == null ? null : bps / 100;
  }
  return within(draft.trigger, ...TRIGGER_PCT);
}

/** The trigger as the other unit says it (0.8% is 80 bps); a field that is empty or not a number starts at the unit's default, or stays empty when the first take-profit alone fires. */
export function triggerInUnit(draft: ProtectDraft, unit: TriggerUnit): string {
  if (unit === (draft.triggerUnit === "bps" ? "bps" : "pct")) return draft.trigger;
  const value = Number(draft.trigger);
  if (draft.trigger.trim() === "") return draft.afterTp1 ? "" : TRIGGER_DEFAULT[unit];
  if (!(value > 0) || !isFinite(value)) return TRIGGER_DEFAULT[unit];
  return String(Number((unit === "bps" ? value * 100 : value / 100).toFixed(6)));
}

/** The config to send, or the reason it cannot be sent. The ranges are the core's. */
export function protectConfig(draft: ProtectDraft): ProtectConfig | string {
  if (draft.mode === "auto_be") {
    const bps = draft.triggerUnit === "bps";
    const afterTp1 = draft.afterTp1 === true;
    // with the first take-profit as a trigger the profit one may be left out
    const alone = afterTp1 && draft.trigger.trim() === "";
    const value = alone ? 0 : within(draft.trigger, ...(bps ? TRIGGER_BPS : TRIGGER_PCT));
    if (value == null) return `Trigger: ${bps ? "1 to 10000 bps" : "0.01 to 100%"}${afterTp1 ? ", or empty for the first take-profit alone" : ""}`;
    const offset = draft.offset.trim() === "" ? null : within(draft.offset, ...OFFSET_BPS);
    if (draft.offset.trim() !== "" && offset == null) return "Offset: 0 to 500 bps, or empty for the fee breakeven";
    return {
      mode: "auto_be",
      trigger_pct: bps ? 0 : value,
      ...(bps && !alone && { trigger_bps: value }),
      offset_bps: offset,
      ...(afterTp1 && { after_tp1: true }),
      cooldown_ms: COOLDOWN_MS,
    };
  }
  // 0 with no price: the trail starts with the first mark it sees
  let activate = 0;
  let activatePx: number | null = null;
  if (draft.start === "px") {
    activatePx = positive(draft.activatePx);
    if (activatePx == null) return "Activate at: a price above zero";
  } else if (draft.start !== "now") {
    const value = within(draft.activate, 0.01, 100);
    if (value == null) return "Activate at: 0.01 to 100%";
    activate = value;
  }
  // one distance: the unused ones stay 0 or absent
  let trail = 0;
  let trailBps: number | null = null;
  let trailUsd: number | null = null;
  if (draft.unit === "bps") {
    trailBps = within(draft.trail, 5, 5000);
    if (trailBps == null) return "Trail distance: 5 to 5000 bps";
  } else if (draft.unit === "usd") {
    // also 0.05 to 50 % of the entry: the core checks that against the position
    trailUsd = positive(draft.trail);
    if (trailUsd == null) return "Trail distance: a price distance above zero";
  } else {
    const value = within(draft.trail, 0.05, 50);
    if (value == null) return "Trail distance: 0.05 to 50%";
    trail = value;
  }
  const minStep = within(draft.minStep, 5, 500);
  if (minStep == null) return "Min step: 5 to 500 bps";
  return {
    mode: "trail",
    activate_pct: activate,
    trail_pct: trail,
    min_step_bps: minStep,
    ...(trailBps != null && { trail_bps: trailBps }),
    ...(trailUsd != null && { trail_usd: trailUsd }),
    ...(activatePx != null && { activate_px: activatePx }),
    cooldown_ms: COOLDOWN_MS,
  };
}

function positive(text: string): number | null {
  const value = Number(text);
  return text.trim() !== "" && value > 0 && isFinite(value) ? value : null;
}

/** The fields of a protector that is already set, for editing it. */
export function protectDraft(config: ProtectConfig): ProtectDraft {
  if (config.mode === "auto_be") {
    const bps = !(config.trigger_pct > 0) && config.trigger_bps != null && config.trigger_bps > 0;
    // no profit trigger at all: the first take-profit alone, which leaves the field empty
    const trigger = bps ? String(config.trigger_bps) : config.trigger_pct > 0 ? String(config.trigger_pct) : "";
    return {
      ...DEFAULT_PROTECT,
      mode: "auto_be",
      trigger,
      triggerUnit: bps ? "bps" : "pct",
      afterTp1: config.after_tp1 === true,
      offset: config.offset_bps == null ? "" : String(config.offset_bps),
    };
  }
  const unit: TrailUnit = config.trail_bps != null ? "bps" : config.trail_usd != null ? "usd" : "pct";
  const trail = unit === "bps" ? config.trail_bps : unit === "usd" ? config.trail_usd : config.trail_pct;
  const start: TrailStart = config.activate_px != null && config.activate_px > 0 ? "px" : config.activate_pct > 0 ? "pct" : "now";
  return {
    ...DEFAULT_PROTECT,
    mode: "trail",
    start,
    activate: start === "pct" ? String(config.activate_pct) : DEFAULT_PROTECT.activate,
    activatePx: start === "px" ? String(config.activate_px) : "",
    unit,
    trail: String(trail),
    minStep: String(config.min_step_bps),
  };
}

/** The trailing distance as the popover says it: "0.5%", "35 bps", "$1.2". */
export function trailText(draft: ProtectDraft): string {
  return draft.unit === "bps" ? `${draft.trail} bps` : draft.unit === "usd" ? `$${draft.trail}` : `${draft.trail}%`;
}

/** A protector in a few words, for a card or a summary line: "Auto-BE +40 bps / TP1", "Auto-BE after TP1", "trail 0.5%". */
export function protectLabel(config: ProtectConfig): string {
  if (config.mode === "trail") {
    const distance = config.trail_bps != null ? `${config.trail_bps} bps` : config.trail_usd != null ? `$${config.trail_usd}` : `${config.trail_pct}%`;
    return `trail ${distance}`;
  }
  const profit = config.trigger_pct > 0 ? `+${config.trigger_pct}%` : config.trigger_bps != null && config.trigger_bps > 0 ? `+${config.trigger_bps} bps` : "";
  const tp1 = config.after_tp1 === true;
  const when = profit ? (tp1 ? `${profit} / TP1` : profit) : tp1 ? "after TP1" : "";
  const offset = config.offset_bps != null && config.offset_bps > 0 ? ` · fees +${config.offset_bps} bps` : "";
  return `Auto-BE${when ? ` ${when}` : ""}${offset}`;
}

/** The mark that fires the protection, as the core computes it: the entry moved by `pct` percent toward profit. */
export function protectTriggerPx(entryPx: number, isLong: boolean, pct: number): number {
  return entryPx * (isLong ? 1 + pct / 100 : 1 - pct / 100);
}

/**
 * Where the breakeven stop goes, as the core computes it: the entry beyond the round-trip fees
 * (`feeBps` a side: the taker rate, the same both ways; a stop carries no KERF fee), then `offsetBps` further, rounded onto
 * the tick grid toward profit (a long's stop up, a short's down). Null without an entry.
 */
export function breakevenStopPx(entryPx: number, isLong: boolean, feeBps: number, offsetBps: number, szDecimals: number, pxMaxDecimals?: number): number | null {
  if (!(entryPx > 0) || !isFinite(feeBps) || !isFinite(offsetBps)) return null;
  const fee = Math.min(MAX_FEE, Math.max(0, feeBps / 10_000));
  const offset = offsetBps / 10_000;
  const raw = isLong ? ((entryPx * (1 + fee)) / (1 - fee)) * (1 + offset) : ((entryPx * (1 - fee)) / (1 + fee)) * (1 - offset);
  const factor = 10 ** pxDecimals(raw, szDecimals, pxMaxDecimals);
  return isLong ? Math.ceil(raw * factor - 1e-9) / factor : Math.floor(raw * factor + 1e-9) / factor;
}

/** How far beyond the entry the breakeven stop stands, in bps: the round-trip fees at `feeBps` a side, then `offsetBps` more. */
export function breakevenBeyondBps(isLong: boolean, feeBps: number, offsetBps: number): number {
  const fee = Math.min(MAX_FEE, Math.max(0, feeBps / 10_000));
  const offset = offsetBps / 10_000;
  const factor = isLong ? ((1 + fee) / (1 - fee)) * (1 + offset) : ((1 - fee) / (1 + fee)) * (1 - offset);
  return Math.abs(factor - 1) * 10_000;
}

/** What the preview of an Auto-BE draft knows about the position: nothing yet for an entry that has not filled. */
export interface BreakevenFacts {
  /** the position's entry; null while there is none */
  entry: number | null;
  isLong: boolean;
  /** taker plus builder fee of the market, bps a side; null when the desk has none */
  feeBps: number | null;
  szDecimals: number;
  pxMaxDecimals?: number;
  /**
   * v1.2.0: where the core says breakeven stands for this OPEN position (`position.be`). Given, its price is the one the line prints and
   * nothing is computed here; an older core sends none and the line keeps the page's own computation.
   */
  core?: Pick<PositionBe, "stop_px" | "buffer_bps"> | null;
}

/**
 * The line under an Auto-BE's fields: where the stop goes and what it is made of. With the entry and
 * the market's fees it is a price, "stop to $130.58 (entry $130.45 + fees + 5 bps)"; with the fees
 * alone (an entry that has not filled) the distance, "stop to entry + fees + 5 bps (+14.0 bps from
 * the entry)"; with neither, the formula in words, "stop to entry + round-trip fees + 5 bps". Empty
 * when the offset is not a number.
 */
export function breakevenPreview(draft: ProtectDraft, facts: BreakevenFacts): string {
  const offset = draft.offset.trim() === "" ? 0 : within(draft.offset, ...OFFSET_BPS);
  if (offset == null) return "";
  const beyond = offset > 0 ? ` + ${offset} bps` : "";
  // the core's own breakeven price of an open position: the one a click on BE sets (the offset is the Auto-BE's own, on top of it)
  const core = facts.core?.stop_px;
  if (facts.entry != null && core != null && isFinite(core)) {
    const price = pxAlone(fmtTickPx(core, facts.szDecimals, facts.pxMaxDecimals));
    const entry = pxAlone(fmtTickPx(facts.entry, facts.szDecimals, facts.pxMaxDecimals));
    return offset > 0 ? `stop to breakeven ${price} + ${offset} bps (entry ${entry} + fees${beyond})` : `stop to ${price} (entry ${entry} + fees)`;
  }
  if (facts.feeBps == null) return `stop to entry + round-trip fees${beyond}`;
  if (facts.entry == null) return `stop to entry + fees${beyond} (${facts.isLong ? "+" : "-"}${fmtFixed(breakevenBeyondBps(facts.isLong, facts.feeBps, offset), 1)} bps from the entry)`;
  const entry = pxAlone(fmtTickPx(facts.entry, facts.szDecimals, facts.pxMaxDecimals));
  const stop = breakevenStopPx(facts.entry, facts.isLong, facts.feeBps, offset, facts.szDecimals, facts.pxMaxDecimals);
  if (stop == null) return `stop to entry + round-trip fees${beyond}`;
  return `stop to ${pxAlone(fmtTickPx(stop, facts.szDecimals, facts.pxMaxDecimals))} (entry ${entry} + fees${beyond})`;
}

/** The profit trigger of an Auto-BE draft as typed: "+0.8%", "+40 bps". */
export function triggerText(draft: ProtectDraft): string {
  return `+${draft.trigger.trim()}${draft.triggerUnit === "bps" ? " bps" : "%"}`;
}

/**
 * When an Auto-BE fires, in words: the profit it waits for and/or the first take-profit. `markPx`
 * is the price of the profit trigger when the position's entry is known, "once the exchange mark
 * reaches 131.49"; without it the profit is told as typed. Empty when the profit trigger is not a
 * valid number and the first take-profit is off.
 */
export function breakevenWhen(draft: ProtectDraft, markPx?: string | null): string {
  const tp1 = draft.afterTp1 === true;
  if (triggerPct(draft) == null) return tp1 ? "once the first take-profit fills" : "";
  const profit = markPx != null ? `once the exchange mark reaches ${pxText(markPx)}` : `once the position is ${triggerText(draft)} in profit`;
  return tp1 ? `${profit} or the first take-profit fills` : profit;
}

/** What fires a protector, for its badge's tooltip: "trigger 131.49", "trigger after TP1", "trigger 131.49 or after TP1", "trails from the start". */
export function triggerWords(protector: Pick<ProtectSnapshot, "trigger" | "trigger_px">, px: (value: number | null) => string): string {
  const at = protector.trigger_px == null ? "" : px(protector.trigger_px);
  switch (protector.trigger) {
    case "tp1":
      return "trigger after TP1";
    case "profit_or_tp1":
      return `trigger ${at} or after TP1`;
    case "at_once":
      return "trails from the start";
    default:
      return `trigger ${at}`;
  }
}

/** The badge's tooltip: the mark, what fires it, the breakeven an Auto-BE is set to, the stop, the peak and the moves, then the core's message. */
export function protectorTitle(protector: ProtectSnapshot, mark: number | null, px: (value: number | null) => string): string {
  const breakeven = protector.breakeven_px != null ? ` · breakeven ${px(protector.breakeven_px)}` : "";
  const moves = `${protector.moves} move${protector.moves === 1 ? "" : "s"}`;
  return `exchange mark ${px(mark)} · ${triggerWords(protector, px)}${breakeven} · stop ${px(protector.stop_px)} · peak ${px(protector.peak_px)} · ${moves}${protector.message ? `\n${protector.message}` : ""}\nclick to change or remove`;
}

/** The toast after a protector is armed: what it waits for. */
export function armedText(armed: ProtectSnapshot, px: (value: number | null) => string): string {
  if (armed.badge === "TRAILING") return "follows the best mark from now";
  if (armed.trigger === "tp1") return `moves the stop to breakeven ${px(armed.breakeven_px)} when the first take-profit fills`;
  if (armed.trigger === "profit_or_tp1") return `fires at ${px(armed.trigger_px)} or when the first take-profit fills`;
  return `fires at ${px(armed.trigger_px)}`;
}

/** What identifies a position for the BE button: the market, the side and the entry. A refusal or a preview kept for one position is no word about another. */
export function beKey(position: { coin: string; szi: string; entry_px: number }): string {
  return `${position.coin}|${Number(position.szi) > 0 ? "long" : "short"}|${position.entry_px}`;
}

/** What the BE button says and does for an open position. */
export interface BreakevenView {
  /** BE can be set now */
  ok: boolean;
  /** the tooltip: the price a click sets, or why it cannot be set */
  tip: string;
  /** the sentence a refused click says (the tooltip's own words) */
  why: string;
  /** where the figures came from: the core's own (`position.be`), or this page's computation for a core that sends none */
  source: "core" | "page";
}

/**
 * The BE button's state for one position. With the core's `position.be` (v1.2.0) the price, the "in profit" test and the words come from
 * it and nothing is computed here: the tooltip names the price the click will set. Without it (an older core) `localStop` (this page's
 * breakeven after the round-trip fees, null without market data) and the mark stand in, as before.
 */
export function breakevenView(position: { szi: string; entry_px: number; mark_px: number | null; be?: PositionBe | null }, px: (value: number | null) => string, localStop: number | null): BreakevenView {
  const long = Number(position.szi) > 0;
  const be = position.be;
  if (be) {
    if (be.ok && be.stop_px != null && isFinite(be.stop_px)) {
      return { ok: true, source: "core", why: "", tip: `Move the exchange stop to breakeven: ${px(be.stop_px)} (entry ${px(position.entry_px)} + ${fmtFixed(be.buffer_bps, 1)} bps fees and funding) - reduce-only trigger on Hyperliquid` };
    }
    const why = `BE is not possible now: ${be.problem ?? (be.stop_px == null ? "waiting for the entry price" : `the ${long ? "long" : "short"} is not far enough in profit`)}`;
    return { ok: false, source: "core", why, tip: why };
  }
  const mark = position.mark_px ?? 0;
  const inProfit = localStop != null && mark > 0 && (long ? mark > localStop : mark < localStop);
  const why = localStop == null ? "waiting for the entry price" : `BE needs the ${long ? "long" : "short"} in profit beyond the round-trip fees: breakeven after fees is ${px(localStop)}, the mark is ${px(mark)}`;
  const tip = inProfit ? `Move the exchange stop to breakeven: ${px(localStop)} (entry ${px(position.entry_px)} + round-trip fees) - reduce-only trigger on Hyperliquid` : why;
  return { ok: inProfit, source: "page", why, tip };
}
