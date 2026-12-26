// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Breakout entry: what the form's fields may hold, the request it sends, how a standing entry
// reads and its line on the candle chart. No DOM and no React in here, so it is tested on its own
// (tests/entry.test.mjs).

import { placementOfEntry } from "./placement.ts";
import { fmtSizeUsd, pxDecimals, pxText } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import { DEFAULT_PROTECT, protectConfig } from "./protect.ts";
import type { ChartLevel } from "./chart";
import type { StopDraft } from "./components/stops";
import { withoutStopPrice } from "./stopDraft.ts";
import type { ProtectDraft } from "./protect.ts";
import type { EntrySnapshot, EntryState, EntryTrigger, ExchangeStopConfig, ProtectConfig } from "./types";

export type Cross = "up" | "down";
export type EntryStyle = "ioc" | "limit";

/**
 * What the core says of an exchange trigger: it fires on Hyperliquid whether this desk runs or
 * not, but the exchange stop of its fill is attached by KERF, so only while KERF runs.
 */
export const EXCHANGE_TRIGGER_NOTICE = "the trigger rests on Hyperliquid and fires there even while KERF is closed; the exchange stop is attached by KERF when it fills, so only while KERF runs";

// the core's limits and defaults (hl_engines::breakout)
export const DEFAULT_CAP_BPS = 20;
const MIN_CAP_BPS = 1;
const MAX_CAP_BPS = 500;
export const DEFAULT_REST_S = 60;
const MIN_REST_S = 1;
const MAX_REST_S = 86_400;
export const CONFIRM_READINGS = 2;
export const CONFIRM_MS = 300;

/** The Breakout entry form, as typed. */
export interface EntryForm {
  isBuy: boolean;
  /** the trigger level, and the market it was typed for: another market starts without it */
  level: string;
  levelFor: string;
  /** null: the breakout direction of the side (a buy on a cross up, a sell on a cross down) */
  cross: Cross | null;
  sizing: "usd" | "risk";
  usd: string;
  /** Max risk: dollars lost at the exchange stop, fees included */
  risk: string;
  /** who watches the level: this desk, or a trigger order resting on Hyperliquid (perps, IOC style only) */
  trigger: EntryTrigger;
  style: EntryStyle;
  /** bps beyond the level the order may fill; empty = the default */
  cap: string;
  /** resting limit: seconds the remainder rests; empty = the default */
  rest: string;
  /** minutes until a waiting entry is dropped; empty = it waits until canceled */
  expiry: string;
  stopDraft: StopDraft;
  /** the market the stop was set on: its price is not another market's */
  stopFor?: string;
  /** Auto-BE / trailing on the position once its exchange stop is armed */
  protectOn: boolean;
  protect: ProtectDraft;
}

export const DEFAULT_ENTRY_FORM: EntryForm = {
  isBuy: true,
  level: "",
  levelFor: "",
  cross: null,
  sizing: "usd",
  usd: "1000",
  risk: "50",
  trigger: "local",
  style: "ioc",
  cap: "",
  rest: "",
  expiry: "",
  // DEFAULT_STOP spelled out: that module draws and imports the store
  stopDraft: { on: false, mode: "pct", stop: "2", tp: "" },
  protectOn: false,
  protect: { ...DEFAULT_PROTECT, mode: "trail" },
};

/** The trigger the form sends: a spot pair has no trigger orders, so its entry is always watched by this desk. */
export function triggerOf(form: Pick<EntryForm, "trigger">, spot: boolean): EntryTrigger {
  return spot ? "local" : form.trigger;
}

/** The direction a form's entry waits for: the one chosen, else the side's breakout direction. */
export function crossOf(form: Pick<EntryForm, "isBuy" | "cross">): Cross {
  return form.cross ?? (form.isBuy ? "up" : "down");
}

/** A buy on a cross up or a sell on a cross down: the breakout pairs. */
export function isNatural(isBuy: boolean, cross: Cross): boolean {
  return (cross === "up") === isBuy;
}

/** What an entry of this side and direction does, in plain words: the two other pairs are fades. */
export function directionText(isBuy: boolean, cross: Cross): string {
  if (isNatural(isBuy, cross)) return isBuy ? "breakout: buys once the price breaks up through the level" : "breakdown: sells once the price breaks down through the level";
  return isBuy ? "fade: buys once the price falls through the level - against the move, not a breakout" : "fade: sells once the price rises through the level - against the move, not a breakout";
}

/** "the mark" for a perp, "the book mid" for a spot pair: what the desk compares with the level. */
export function triggerName(spot: boolean): string {
  return spot ? "book mid" : "mark price";
}

/** An optional number as typed: `null` when empty, `NaN` when outside what the core accepts. */
function optional(text: string, min: number, max = Infinity): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= min && value <= max ? value : NaN;
}

/** The form's level for `coin`: empty when it was typed for another market. */
export function levelOf(form: Pick<EntryForm, "level" | "levelFor">, coin: string): string {
  return form.levelFor === coin ? form.level : "";
}

/** The stop's fields on `coin`: a price typed for another market is not shown and not sent, a distance in percent holds for any. */
export function stopDraftOf(form: Pick<EntryForm, "stopDraft" | "stopFor">, coin: string): StopDraft {
  return form.stopFor === coin ? form.stopDraft : withoutStopPrice(form.stopDraft);
}

export interface EntryContext {
  coin: string;
  spot: boolean;
  /** the trigger price right now (the mark of a perp, the mid of a spot pair) */
  price: number | undefined;
  /** what the form sends as `exchange_stop` */
  stop: ExchangeStopConfig | null;
}

export interface EntryProblems {
  level: string | null;
  size: string | null;
  cap: string | null;
  rest: string | null;
  expiry: string | null;
  protect: string | null;
}

/** Why a level is refused against the trigger price now: crossed already, it would fire at once. */
export function levelProblem(text: string, cross: Cross, price: number | undefined, spot = false): string | null {
  if (text.trim() === "") return "enter the trigger level";
  const level = Number(text);
  if (!(level > 0) || !Number.isFinite(level)) return "a price above zero";
  if (!(price && price > 0)) return null;
  const what = triggerName(spot);
  if (cross === "up" && level <= price) return `crossed already: the ${what} is above it - a cross-up level goes higher`;
  if (cross === "down" && level >= price) return `crossed already: the ${what} is below it - a cross-down level goes lower`;
  return null;
}

/** What is wrong with each field, in the words shown next to it (`null`: fine). The core checks again. */
export function entryProblems(form: EntryForm, context: EntryContext): EntryProblems {
  const cross = crossOf(form);
  const usd = Number(form.usd);
  const risk = Number(form.risk);
  const hasStop = Boolean(context.stop && (Number(context.stop.stop_pct) > 0 || Number(context.stop.stop_px) > 0));
  let size: string | null = null;
  if (form.sizing === "usd") size = !(usd > 0) ? "enter a size" : usd < MIN_ORDER_USD ? `min $${MIN_ORDER_USD} (Hyperliquid)` : null;
  else if (!(risk > 0)) size = "enter the dollar risk";
  else if (context.spot) size = "Max risk needs an exchange stop: not on spot markets";
  else if (!hasStop) size = "Max risk sizes from the exchange stop: attach one below";
  let protect: string | null = null;
  if (form.protectOn) {
    const config = protectConfig(form.protect);
    protect = context.spot ? "not on spot markets" : !hasStop ? "it moves the entry's exchange stop: attach one" : typeof config === "string" ? config : null;
  }
  return {
    level: levelProblem(levelOf(form, context.coin), cross, context.price, context.spot),
    size,
    cap: Number.isNaN(optional(form.cap, MIN_CAP_BPS, MAX_CAP_BPS)) ? `${MIN_CAP_BPS} to ${MAX_CAP_BPS} bps` : null,
    rest: form.style === "limit" && Number.isNaN(optional(form.rest, MIN_REST_S, MAX_REST_S)) ? "1 s to 24 h" : null,
    expiry: Number.isNaN(optional(form.expiry, 1)) ? "1 minute or more" : null,
    protect,
  };
}

const FIELD_NAME: Record<keyof EntryProblems, string> = { level: "Level", size: "Size", cap: "Slippage cap", rest: "Rest time", expiry: "Expiry", protect: "Auto-BE / trailing" };

/** Why the form's trigger cannot be what it is (an exchange trigger fires one capped market order, so no resting limit), or `null`. */
export function triggerProblem(form: Pick<EntryForm, "trigger" | "style">, spot: boolean): string | null {
  return triggerOf(form, spot) === "exchange" && form.style === "limit" ? "an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger" : null;
}

/** Why the form cannot be sent, as a sentence for the arm button (`null`: ready). */
export function entryBlocked(form: EntryForm, context: EntryContext): string | null {
  if (!context.coin) return "Pick a market on the left first.";
  const trigger = triggerProblem(form, context.spot);
  if (trigger) return `Trigger: ${trigger}.`;
  const problems = entryProblems(form, context);
  const field = (Object.keys(FIELD_NAME) as (keyof EntryProblems)[]).find((name) => problems[name]);
  return field ? `${FIELD_NAME[field]}: ${problems[field]}.` : null;
}

/** The body of `/api/entry/start` and `/api/entry/preview`, or `null` while the form cannot be sent. */
export function entryRequest(form: EntryForm, context: EntryContext): Record<string, unknown> | null {
  if (entryBlocked(form, context)) return null;
  const minutes = optional(form.expiry, 1);
  const protect = form.protectOn && !context.spot ? protectConfig(form.protect) : null;
  return {
    coin: context.coin,
    is_buy: form.isBuy,
    level: Number(levelOf(form, context.coin)),
    cross: crossOf(form),
    ...(triggerOf(form, context.spot) === "exchange" ? { trigger: "exchange" } : {}),
    usd: form.sizing === "usd" ? Number(form.usd) : null,
    risk_usd: form.sizing === "risk" ? Number(form.risk) : null,
    style: form.style,
    cap_bps: optional(form.cap, MIN_CAP_BPS, MAX_CAP_BPS),
    rest_s: form.style === "limit" ? optional(form.rest, MIN_REST_S, MAX_REST_S) : null,
    expires_in_s: minutes == null ? null : minutes * 60,
    exchange_stop: context.spot ? null : context.stop,
    protect: typeof protect === "string" ? null : (protect as ProtectConfig | null),
  };
}

/**
 * A level `pct` percent beyond the trigger price in the direction of the cross, on the market's
 * grid, as the field takes it ("25.62", never "25.62000001").
 */
export function levelAt(price: number, cross: Cross, pct: number, szDecimals: number, pxMaxDecimals = 6): string {
  if (!(price > 0)) return "";
  const raw = price * (cross === "up" ? 1 + pct / 100 : 1 - pct / 100);
  return String(Number(raw.toFixed(pxDecimals(raw, szDecimals, pxMaxDecimals))));
}

const OPEN: readonly EntryState[] = ["waiting", "armed", "fired", "resting", "closing"];

/** Whether the entry's trigger is a trigger order on Hyperliquid. */
export function isExchangeEntry(entry: Pick<EntrySnapshot, "trigger_mode">): boolean {
  return entry.trigger_mode === "exchange";
}

/** Waiting, armed on the exchange, or with its order in flight or resting. */
export function isOpenEntry(entry: Pick<EntrySnapshot, "state">): boolean {
  return OPEN.includes(entry.state);
}

/** The state chip: the state, with the confirmation count while a cross is being confirmed. */
export function entryChip(entry: Pick<EntrySnapshot, "state" | "confirm" | "held" | "restored"> & { on_exchange?: boolean }): string {
  // the trigger was sent: it rests on Hyperliquid once the exchange has acknowledged it
  if (entry.state === "armed") return entry.on_exchange ? "armed on exchange" : "arming";
  if (entry.state !== "waiting") return entry.state;
  if (entry.restored) return "checking";
  if (entry.held) return "held";
  return entry.confirm[0] > 0 ? `confirming ${entry.confirm[0]}/${entry.confirm[1]}` : "waiting";
}

/** What holds or would refuse a waiting entry right now, in a sentence; `null` when nothing does. */
export function entryHint(entry: Pick<EntrySnapshot, "state" | "held" | "refusal" | "restored" | "trigger"> & { trigger_mode?: EntryTrigger }): string | null {
  if (entry.state === "armed") return EXCHANGE_TRIGGER_NOTICE;
  if (entry.state !== "waiting") return null;
  if (entry.restored) return `restored after a restart: the first live ${entry.trigger} decides whether it is still armed or was missed`;
  if (entry.held) return `readings do not count: ${entry.held}`;
  if (entry.refusal) return `a cross now would not be sent: ${entry.refusal}`;
  return null;
}

/** "IOC capped at 10.070 (20 bps)" / "limit at 10.070 (20 bps), rests 60s". */
export function orderText(entry: Pick<EntrySnapshot, "style" | "limit_px" | "cap_bps" | "rest_ms"> & { trigger_mode?: EntryTrigger }): string {
  const cap = `${entry.cap_bps} bps`;
  if (entry.trigger_mode === "exchange") return `market trigger on Hyperliquid, capped at ${pxText(entry.limit_px)} (${cap})`;
  return entry.style === "ioc" ? `IOC capped at ${pxText(entry.limit_px)} (${cap})` : `limit at ${pxText(entry.limit_px)} (${cap}), rests ${Math.round(entry.rest_ms / 1000)}s`;
}

/** "BUY 19.9 when the mark price crosses up 10.05 · IOC capped at 10.070 (20 bps)". */
export function entrySummary(entry: Pick<EntrySnapshot, "is_buy" | "total_sz" | "trigger" | "cross" | "level" | "style" | "limit_px" | "cap_bps" | "rest_ms"> & { trigger_mode?: EntryTrigger }): string {
  return `${entry.is_buy ? "BUY" : "SELL"} ${entry.total_sz} when the ${entry.trigger} crosses ${entry.cross} ${pxText(entry.level)} · ${orderText(entry)}`;
}

/** The toast of an entry that was armed. */
export function entryArmedText(answer: { id: number; level: string; limit_px: string; size: string; notional_usd: number; trigger: string; cross: Cross; is_buy: boolean; trigger_mode?: EntryTrigger }, name: string, style: EntryStyle): string {
  if (answer.trigger_mode === "exchange") {
    return `Breakout entry #${answer.id} armed on Hyperliquid · ${answer.is_buy ? "BUY" : "SELL"} ${answer.size} ${name} (${fmtSizeUsd(answer.notional_usd)}) when the ${answer.trigger} crosses ${answer.cross} ${pxText(answer.level)} · market capped at ${pxText(answer.limit_px)} · it fires with this desk closed, its exchange stop is attached only while KERF runs`;
  }
  const order = style === "ioc" ? `IOC capped at ${pxText(answer.limit_px)}` : `limit at ${pxText(answer.limit_px)}`;
  return `Breakout entry #${answer.id} armed · ${answer.is_buy ? "BUY" : "SELL"} ${answer.size} ${name} (${fmtSizeUsd(answer.notional_usd)}) when the ${answer.trigger} crosses ${answer.cross} ${pxText(answer.level)} · ${order} · nothing rests on the exchange until then`;
}

/**
 * The lines of the entries waiting on `coin` for the candle chart. A waiting entry's line can be
 * dragged to a new level; one restored after a restart cannot until the core has checked it, and
 * neither can an exchange trigger: it rests on Hyperliquid, so it is canceled and armed again at
 * the new level. Its line says so.
 */
export function entryLevels(coin: string, entries: readonly EntrySnapshot[] | undefined): ChartLevel[] {
  const levels: ChartLevel[] = [];
  for (const entry of entries ?? []) {
    if (entry.coin !== coin || (entry.state !== "waiting" && entry.state !== "armed")) continue;
    const px = Number(entry.level);
    if (!(px > 0)) continue;
    const side = entry.is_buy ? "BUY" : "SELL";
    const arrow = entry.cross === "up" ? "▲" : "▼";
    const kind = isNatural(entry.is_buy, entry.cross) ? "BREAKOUT" : "FADE";
    const where = entry.state === "armed" ? (entry.on_exchange ? "ARMED ON HL · " : "ARMING · ") : "";
    const level: ChartLevel = { px, label: `${side} ${arrow} ${kind} · ${where}cap ${pxText(entry.limit_px)}`, tone: "breakout", placement: placementOfEntry(entry).placement };
    if (!entry.restored && entry.state === "waiting" && !isExchangeEntry(entry)) level.move = { kind: "entry", oid: entry.id, long: entry.cross === "up" };
    levels.push(level);
  }
  return levels;
}
