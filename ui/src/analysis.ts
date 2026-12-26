// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart's analysis tools keep: the fixed range volume profiles (a time range each) and the
// anchored VWAPs (a time each) of a market, saved in this browser beside the market's drawings, and
// the choice of studies the Studies menu makes (TPO, the derivative panes, the footprint table). A
// range or an anchor sits at a time, never at a pixel, so it stays where it was put when the chart
// is zoomed, moved or changes its timeframe. No DOM and no React in here (the storage is passed
// in), so it is tested on its own (tests/analysis.test.mjs).

import { NO_DERIVS, DERIVS, type DerivChoice, type DerivId } from "./derivatives.ts";

export type AnalysisTool = "frvp" | "avwap";

export const ANALYSIS_TOOLS: readonly { tool: AnalysisTool; label: string; title: string; hint: string }[] = [
  { tool: "frvp", label: "FRVP", title: "fixed range volume profile: drag a time range on the chart, from the desk's own recording of trades", hint: "drag a time range on the chart" },
  { tool: "avwap", label: "AVWAP", title: "anchored VWAP with bands at 1 and 2 standard deviations: click the candle to start from", hint: "click the candle to anchor on" },
];

/** A fixed range volume profile: the range, the prices the candles of it spanned when it was drawn (they size its rows), and the edge it is drawn at. */
export interface FrvpItem {
  id: string;
  from: number;
  to: number;
  lo: number;
  hi: number;
  side: "left" | "right";
}

/** An anchored VWAP: the time of the candle it starts from and the tone of its line. */
export interface AvwapItem {
  id: string;
  t: number;
  tone: number;
}

export interface AnalysisSet {
  frvp: FrvpItem[];
  avwap: AvwapItem[];
}

export const EMPTY_ANALYSIS: AnalysisSet = { frvp: [], avwap: [] };

/** Profiles and anchors kept per market. The oldest go first. */
export const MAX_FRVP = 12;
export const MAX_AVWAP = 8;
/** The tones an anchor's line takes in turn. */
export const AVWAP_TONES = 5;

const KEY_PREFIX = "kerf.chart.analysis:";

export function analysisKey(coin: string): string {
  return `${KEY_PREFIX}${coin}`;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const num = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The items as stored; anything that is not an item is dropped, never an error. */
export function parseAnalysis(text: string | null | undefined): AnalysisSet {
  if (!text) return { frvp: [], avwap: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { frvp: [], avwap: [] };
  }
  const set: AnalysisSet = { frvp: [], avwap: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return set;
  const body = raw as { frvp?: unknown; avwap?: unknown };
  const seen = new Set<string>();
  if (Array.isArray(body.frvp)) {
    for (const item of body.frvp as Partial<FrvpItem>[]) {
      if (typeof item !== "object" || item === null || typeof item.id !== "string" || seen.has(item.id)) continue;
      if (!num(item.from) || !num(item.to) || !(item.to > item.from) || !num(item.lo) || !num(item.hi) || !(item.lo > 0) || item.hi < item.lo) continue;
      seen.add(item.id);
      set.frvp.push({ id: item.id, from: item.from, to: item.to, lo: item.lo, hi: item.hi, side: item.side === "left" ? "left" : "right" });
    }
  }
  if (Array.isArray(body.avwap)) {
    for (const item of body.avwap as Partial<AvwapItem>[]) {
      if (typeof item !== "object" || item === null || typeof item.id !== "string" || seen.has(item.id) || !num(item.t)) continue;
      seen.add(item.id);
      set.avwap.push({ id: item.id, t: item.t, tone: num(item.tone) ? Math.abs(Math.floor(item.tone)) % AVWAP_TONES : 0 });
    }
  }
  set.frvp = set.frvp.slice(-MAX_FRVP);
  set.avwap = set.avwap.slice(-MAX_AVWAP);
  return set;
}

export function formatAnalysis(set: AnalysisSet): string {
  return JSON.stringify({ frvp: set.frvp.slice(-MAX_FRVP), avwap: set.avwap.slice(-MAX_AVWAP) });
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The profiles and anchors of a market; none when storage is missing or holds something else. */
export function loadAnalysis(coin: string, storage: KeyValueStorage | null = defaultStorage()): AnalysisSet {
  try {
    return storage ? parseAnalysis(storage.getItem(analysisKey(coin))) : { frvp: [], avwap: [] };
  } catch {
    return { frvp: [], avwap: [] };
  }
}

/** What a chart of `coin` takes from a storage change made by another window of the desk: null when it is about another key. */
export function analysisChangedElsewhere(key: string | null, coin: string, storage: KeyValueStorage | null = defaultStorage()): AnalysisSet | null {
  return key === analysisKey(coin) ? loadAnalysis(coin, storage) : null;
}

/** Keeps the items of a market; false when this browser would not take them (they stay on the page). */
export function saveAnalysis(coin: string, set: AnalysisSet, storage: KeyValueStorage | null = defaultStorage()): boolean {
  try {
    if (!storage) return false;
    storage.setItem(analysisKey(coin), formatAnalysis(set));
    return true;
  } catch {
    return false;
  }
}

let counter = 0;

export function analysisId(): string {
  counter += 1;
  return `a${Date.now().toString(36)}${counter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** A profile of the range between two times (in either order), with the prices its candles spanned. */
export function newFrvp(a: number, b: number, lo: number, hi: number, id = analysisId()): FrvpItem {
  return { id, from: Math.min(a, b), to: Math.max(a, b), lo: Math.min(lo, hi), hi: Math.max(lo, hi), side: "right" };
}

/** An anchor at a time; its tone is the next one in turn after those already on the chart. */
export function newAvwap(t: number, existing: readonly AvwapItem[], id = analysisId()): AvwapItem {
  const used = new Set(existing.map((item) => item.tone));
  let tone = existing.length % AVWAP_TONES;
  for (let i = 0; i < AVWAP_TONES; i++) {
    if (!used.has(i)) {
      tone = i;
      break;
    }
  }
  return { id, t, tone };
}

export function addFrvp(set: AnalysisSet, item: FrvpItem): AnalysisSet {
  return { ...set, frvp: [...set.frvp.filter((one) => one.id !== item.id), item].slice(-MAX_FRVP) };
}

export function addAvwap(set: AnalysisSet, item: AvwapItem): AnalysisSet {
  return { ...set, avwap: [...set.avwap.filter((one) => one.id !== item.id), item].slice(-MAX_AVWAP) };
}

export function removeItem(set: AnalysisSet, id: string): AnalysisSet {
  return { frvp: set.frvp.filter((item) => item.id !== id), avwap: set.avwap.filter((item) => item.id !== id) };
}

/** A profile drawn at the other edge of its range. */
export function flipSide(set: AnalysisSet, id: string): AnalysisSet {
  return { ...set, frvp: set.frvp.map((item) => (item.id === id ? { ...item, side: item.side === "right" ? "left" : "right" } : item)) };
}

export function itemCount(set: AnalysisSet): number {
  return set.frvp.length + set.avwap.length;
}

// the Studies menu: what is switched on beside the chart's indicator chips

export type StudyMenuId = "tpo" | "footTable" | "magnets" | "absorption" | "oiProfile" | "whaleVwap" | DerivId;

/** Which of the menu's studies are on. */
export type AnalysisChoice = DerivChoice & { tpo: boolean; footTable: boolean; magnets: boolean; absorption: boolean; oiProfile: boolean; whaleVwap: boolean };

export const NO_ANALYSIS: AnalysisChoice = { ...NO_DERIVS, tpo: false, footTable: false, magnets: false, absorption: false, oiProfile: false, whaleVwap: false };

export const STUDY_MENU: readonly { id: StudyMenuId; label: string; title: string; group: "profile" | "footprint" | "overlay" | "derivative" }[] = [
  { id: "tpo", label: "TPO profile", title: "market profile of each UTC day: thirty-minute letters on the price rows, point of control, 70% value area, initial balance, single prints, poor highs and lows and the earlier days' naked points of control. Built from Hyperliquid's 30m candles, so it is there as soon as the chart is, on any timeframe", group: "profile" },
  { id: "oiProfile", label: "OI profile (net longs/shorts)", title: "where open interest was added or taken out over the visible range, by price row and in four kinds (new longs, new shorts, longs closing, shorts closing), from the desk's own recording of open interest and trades: nothing where it did not record. Bars from the left edge", group: "profile" },
  { id: "footTable", label: "Footprint table", title: "the footprint as a table under the chart: the candles as columns, the prices as rows, volume, delta and the delta's highest and lowest point at the bottom (turns the Footprint flow view on)", group: "footprint" },
  { id: "magnets", label: "Liquidation magnets", title: "bands where the positions X-Ray has read would be liquidated, from its reads of large accounts on the selected market (not the whole market, not exchange data): the bigger the notional, the stronger the band, with its notional, wallets and distance on the right edge", group: "overlay" },
  { id: "absorption", label: "Absorption", title: "a marker at the time and price of each absorption at the touch the desk saw on the selected market: a level took aggressive flow of at least twice what it showed and held (a bid that held is support, an ask that held is resistance). Counted from when this page opened", group: "overlay" },
  { id: "whaleVwap", label: "Whale VWAP", title: "the volume-weighted average price of the recorded prints at or above the whale size (the tape's minimum, $25k until you set one), from the start of the UTC day or the first visible bar, whichever is later: drawn only where the desk recorded", group: "overlay" },
  ...DERIVS.map((deriv) => ({ id: deriv.id as StudyMenuId, label: deriv.label, title: deriv.title, group: "derivative" as const })),
];

/** The choice as it is stored ("tpo,oi"); names it does not know are ignored. */
export function parseAnalysisChoice(text: string | null | undefined): AnalysisChoice {
  const names = (text ?? "").split(",");
  return { tpo: names.includes("tpo"), footTable: names.includes("footTable"), magnets: names.includes("magnets"), absorption: names.includes("absorption"), oiProfile: names.includes("oiProfile"), whaleVwap: names.includes("whaleVwap"), oi: names.includes("oi"), funding: names.includes("funding"), oifund: names.includes("oifund"), basis: names.includes("basis"), markOracle: names.includes("markOracle") };
}

export function formatAnalysisChoice(choice: AnalysisChoice): string {
  return STUDY_MENU.filter((study) => choice[study.id])
    .map((study) => study.id)
    .join(",");
}
