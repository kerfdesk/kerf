// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How a candle chart is moved and scaled: the arithmetic of a pan, a wheel and an axis drag, the little
// state machine of the price scale (Auto or manual, with the price-to-bar lock), the saved choices of the
// chart (crosshair, magnet, lock, the first-run hint), and the one door the rest of the page uses to
// drive a chart: `chartCommand(target, "auto" | "fit" | "reset" | "lock" | "crosshair" | "magnet")`.
// Each chart publishes what it shows as `data-chart-*` attributes of its box (the scale, the lock, the
// price range and the bar spacing), so a test and the hotkey editor read the same thing the user sees.
// The pointer code that applies all this to the library's chart is src/chartPan.ts; nothing in this file
// needs a DOM except the registry, so the rules are tested on their own (tests/chart-nav.test.mjs).

import { prefsStore, type Section } from "./prefsStore.ts";

// ---- the saved choices of the chart (section `chart` of the settings) ----

export interface ChartPrefs {
  v: 1;
  /** the first-run card of the four gestures was shown */
  hint_seen: boolean;
  /** a time zoom scales the price range by the same factor */
  lock: boolean;
  /** the crosshair is drawn */
  crosshair: boolean;
  /** the crosshair and a new drawing's points snap to the candle's open, high, low and close */
  magnet: boolean;
}

export const CHART_SECTION = "chart";
export const DEFAULT_CHART_PREFS: ChartPrefs = { v: 1, hint_seen: false, lock: false, crosshair: true, magnet: false };

/** The section as it was saved, read leniently: a value of the wrong kind, or a version this page does not know, is the default. */
export function parseChartPrefs(section: unknown): ChartPrefs {
  if (typeof section !== "object" || section === null || (section as Section).v !== 1) return { ...DEFAULT_CHART_PREFS };
  const own = section as Section;
  const flag = (key: keyof ChartPrefs) => (typeof own[key] === "boolean" ? (own[key] as boolean) : (DEFAULT_CHART_PREFS[key] as boolean));
  return { v: 1, hint_seen: flag("hint_seen"), lock: flag("lock"), crosshair: flag("crosshair"), magnet: flag("magnet") };
}

export function chartPrefs(): ChartPrefs {
  return parseChartPrefs(prefsStore.get(CHART_SECTION));
}

/** Saves a change of the chart's choices (the other fields stay as they were). */
export function saveChartPrefs(patch: Partial<Omit<ChartPrefs, "v">>): void {
  prefsStore.save(CHART_SECTION, { ...chartPrefs(), ...patch, v: 1 });
}

// ---- the commands ----

export type NavCommand = "auto" | "fit" | "reset" | "lock" | "crosshair" | "magnet";

export const NAV_COMMANDS: readonly NavCommand[] = ["auto", "fit", "reset", "lock", "crosshair", "magnet"];

// ---- the price scale: Auto or manual, and the lock ----

export interface ScaleState {
  /** the price scale follows the candles (and the levels near them) */
  auto: boolean;
  /** a time zoom scales the price range by the same factor */
  lock: boolean;
}

export type ScaleEvent = "vertical-drag" | "price-axis-drag" | "price-wheel" | "fit" | "double-click" | "auto-on" | "auto-off" | "reset" | "market-change" | "lock-on" | "lock-off";

/** What each thing the user (or the chart) does makes of the scale: a manual range is the user's, a change of market or timeframe takes it back. */
export function scaleStep(state: ScaleState, event: ScaleEvent): ScaleState {
  switch (event) {
    case "vertical-drag":
    case "price-axis-drag":
    case "price-wheel":
    case "fit":
    case "auto-off":
      return { ...state, auto: false };
    case "double-click":
    case "auto-on":
    case "reset":
    case "market-change":
      return { ...state, auto: true };
    // a locked ratio needs a range of its own to scale
    case "lock-on":
      return { auto: false, lock: true };
    case "lock-off":
      return { ...state, lock: false };
  }
}

// ---- a drag on the pane ----

/** How far (px) the pointer must travel before a press counts as a drag, and before a vertical move switches the scale to manual. */
export const DRAG_SLOP = 3;

export interface PressGate {
  x0: number;
  y0: number;
  /** the pointer has left the slop: the chart follows it */
  moved: boolean;
  /** it moved more than the slop up or down: the price scale follows it too */
  vertical: boolean;
}

export function newGate(x: number, y: number): PressGate {
  return { x0: x, y0: y, moved: false, vertical: false };
}

/**
 * The gate after the pointer reached (x, y): `begin` is true at the move that started the drag,
 * `engage` at the first move past the slop in y (the scale turns manual there). A purely horizontal
 * drag never engages, however far it goes.
 */
export function gateStep(gate: PressGate, x: number, y: number): { gate: PressGate; begin: boolean; engage: boolean } {
  const far = Math.hypot(x - gate.x0, y - gate.y0) > DRAG_SLOP;
  const moved = gate.moved || far;
  const vertical = gate.vertical || Math.abs(y - gate.y0) > DRAG_SLOP;
  return { gate: { ...gate, moved, vertical }, begin: moved && !gate.moved, engage: vertical && !gate.vertical };
}

// ---- the time axis ----

/** The time scale as the library has it: its width, the width of a bar and how many bars the newest one is left of the right edge (negative: right of it). */
export interface TimeView {
  width: number;
  barSpacing: number;
  /** bars between the newest bar and the right edge of the pane: what `scrollPosition()` says */
  rightOffset: number;
}

/** The bar position (counted from the newest bar, fractional) under a pixel of the pane. */
export function logicalAt(view: TimeView, x: number): number {
  return view.rightOffset - (view.width - 1 - x) / view.barSpacing;
}

/** The pixel of a bar position: the inverse of `logicalAt`. */
export function xOfLogical(view: TimeView, logical: number): number {
  return view.width - 1 - (view.rightOffset - logical) * view.barSpacing;
}

/** A pan: the chart follows the pointer `dx` px to the right (it shows older bars). */
export function panTime(start: TimeView, dx: number): TimeView {
  return { ...start, rightOffset: start.rightOffset - dx / start.barSpacing };
}

/** A pan by `bars` bars toward the newest (positive) or the oldest. */
export function scrollTime(start: TimeView, bars: number): TimeView {
  return { ...start, rightOffset: start.rightOffset + bars };
}

export interface SpacingBounds {
  min: number;
  max: number;
}

/** A zoom of the bars by `factor` that keeps the bar under pixel `anchorX` where it is. */
export function zoomTime(view: TimeView, anchorX: number, factor: number, bounds: SpacingBounds): TimeView {
  const barSpacing = Math.min(bounds.max, Math.max(bounds.min, view.barSpacing * factor));
  const at = logicalAt(view, anchorX);
  // the same bar at the same pixel: rightOffset - (width - 1 - x) / spacing = at
  return { width: view.width, barSpacing, rightOffset: at + (view.width - 1 - anchorX) / barSpacing };
}

/** A drag on the time axis from `fromX` to `toX`: the bars grow when the pointer goes left, around the right edge of the pane. */
export function stretchTime(start: TimeView, fromX: number, toX: number, bounds: SpacingBounds): TimeView {
  const before = Math.max(1, start.width - fromX);
  const after = Math.max(1, start.width - toX);
  const barSpacing = Math.min(bounds.max, Math.max(bounds.min, start.barSpacing * Math.min(10, Math.max(0.1, after / before))));
  return { ...start, barSpacing };
}

/** The zoom factor of a wheel step: about 10 % a notch of a mouse wheel, finer for a trackpad's small deltas. `lines` (deltaMode 1) is a mouse wheel in lines. */
export function wheelFactor(delta: number, deltaMode = 0): number {
  const pixels = deltaMode === 1 ? delta * 33 : deltaMode === 2 ? delta * 400 : delta;
  return Math.exp(-Math.max(-240, Math.min(240, pixels)) * 0.00095);
}

/** The bars of a pan by wheel: a notch of 100 px is a few bars. */
export function wheelPanPx(delta: number, deltaMode = 0): number {
  return deltaMode === 1 ? delta * 33 : deltaMode === 2 ? delta * 400 : delta;
}

// ---- the price axis ----

export interface PriceRange {
  from: number;
  to: number;
}

/** A pan by the pointer: it went `dy` px down, so the chart shows higher prices. `innerPx` is the height the range stands for. */
export function panPrice(start: PriceRange, dy: number, innerPx: number): PriceRange {
  const shift = (dy * (start.to - start.from)) / Math.max(1, innerPx);
  return { from: start.from + shift, to: start.to + shift };
}

/** A zoom of the range by `factor` (below 1 stretches the candles) around a price, which stays where it is. */
export function zoomPrice(range: PriceRange, anchor: number, factor: number, minSpan: number, maxSpan: number): PriceRange {
  const span = range.to - range.from;
  const next = Math.min(maxSpan, Math.max(minSpan, span * factor));
  const ratio = next / span;
  return { from: anchor - (anchor - range.from) * ratio, to: anchor + (range.to - anchor) * ratio };
}

/** A drag on the price axis from `fromY` to `toY`: up stretches the candles, down squeezes them, around the middle of the range. */
export function stretchPrice(start: PriceRange, fromY: number, toY: number, minSpan: number, maxSpan: number): PriceRange {
  return zoomPrice(start, (start.from + start.to) / 2, Math.exp((toY - fromY) * 0.007), minSpan, maxSpan);
}

/** The price range a time zoom of `timeFactor` (the bars `timeFactor` times wider) leaves while the ratio is locked: scaled around the middle by the same factor. */
export function lockedRange(range: PriceRange, timeFactor: number, minSpan: number, maxSpan: number): PriceRange {
  return zoomPrice(range, (range.from + range.to) / 2, 1 / timeFactor, minSpan, maxSpan);
}

/** The range of the highs and lows of some candles, with `pad` of its height on each side: what Fit sets. Null for no candles. */
export function fitRange(candles: readonly { h: number; l: number }[], pad = 0.06): PriceRange | null {
  let low = Infinity;
  let high = -Infinity;
  for (const candle of candles) {
    if (candle.l < low) low = candle.l;
    if (candle.h > high) high = candle.h;
  }
  if (!(high >= low) || !isFinite(low) || !isFinite(high)) return null;
  const span = Math.max(high - low, Math.abs(high) * 1e-6, 1e-9);
  return { from: low - span * pad, to: high + span * pad };
}

/** The bar spacing at which `bars` bars fill `width` px, with `rightOffset` bars of room at the right. */
export function fitSpacing(width: number, bars: number, rightOffset: number, bounds: SpacingBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, width / Math.max(1, bars + Math.max(0, rightOffset))));
}

// ---- what is where on a chart ----

export type NavRegion = "pane" | "subpane" | "price-axis" | "time-axis" | "outside";

/** The sizes of a chart's parts in CSS px: the main pane, every pane (the main one and those under it), and the whole chart. */
export interface ChartGeometry {
  paneW: number;
  mainH: number;
  panesH: number;
  chartW: number;
  chartH: number;
}

/** Which part of the chart a pixel is on: the pane (the candles), a pane under it, the price axis of the main pane, the time axis, or none. */
export function regionAt(x: number, y: number, g: ChartGeometry): NavRegion {
  if (x < 0 || y < 0 || x > g.chartW || y > g.chartH) return "outside";
  if (y > g.panesH) return x <= g.paneW ? "time-axis" : "outside";
  if (x > g.paneW) return y <= g.mainH ? "price-axis" : "outside";
  return y <= g.mainH ? "pane" : "subpane";
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Whether two boxes are closer than `gap` px: the scale bar steps aside from a label this close. */
export function boxesTouch(a: Box, b: Box, gap = 4): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

// ---- Shift held, and the snapping of a price to a candle ----

/** The price of a candle's open, high, low or close nearest to `px`, when it is within `reachPx` pixels of it (`pxPerPrice`: pixels in a unit of price); else `px`. */
export function magnetPrice(candle: { o: number; h: number; l: number; c: number } | null | undefined, px: number, pxPerPrice: number, reachPx = 14): number {
  if (!candle || !(pxPerPrice > 0)) return px;
  let best = px;
  let reach = reachPx + 0.0001;
  for (const level of [candle.o, candle.h, candle.l, candle.c]) {
    const off = Math.abs(level - px) * pxPerPrice;
    if (off < reach) {
      best = level;
      reach = off;
    }
  }
  return best;
}

// ---- what a chart publishes ----

/** What a chart shows of its navigation, as the `data-chart-*` attributes carry it. */
export interface NavSnapshot {
  auto: boolean;
  lock: boolean;
  crosshair: boolean;
  magnet: boolean;
  /** the price range on show (null before the chart has a scale) */
  range: PriceRange | null;
  spacing: number;
  offset: number;
}

export const NO_NAV: NavSnapshot = { auto: true, lock: false, crosshair: true, magnet: false, range: null, spacing: 0, offset: 0 };

const num = (value: number) => (Number.isFinite(value) ? String(Number(value.toPrecision(9))) : "");

/** The attributes of a snapshot: the names and values, for the chart's box. */
export function navAttributes(snapshot: NavSnapshot): Record<string, string> {
  return {
    "data-chart-scale": snapshot.auto ? "auto" : "manual",
    "data-chart-lock": snapshot.lock ? "on" : "off",
    "data-chart-crosshair": snapshot.crosshair ? "on" : "off",
    "data-chart-magnet": snapshot.magnet ? "on" : "off",
    "data-chart-price-from": snapshot.range ? num(snapshot.range.from) : "",
    "data-chart-price-to": snapshot.range ? num(snapshot.range.to) : "",
    "data-chart-spacing": num(Math.round(snapshot.spacing * 1000) / 1000),
    "data-chart-offset": num(Math.round(snapshot.offset * 1000) / 1000),
  };
}

/** Whether two snapshots say the same on screen (a price range is said to nine digits). */
export function sameNav(a: NavSnapshot, b: NavSnapshot): boolean {
  const left = navAttributes(a);
  const right = navAttributes(b);
  return Object.keys(left).every((key) => left[key] === right[key]);
}

// ---- the door of the page: drive a chart from outside ----

/** What a chart gives the registry: its box and how to run a command on it. */
export interface NavHandle {
  wrap: HTMLElement;
  /** `on` forces a toggle (auto, lock, crosshair, magnet) to a value; absent, it flips */
  command(command: NavCommand, on?: boolean): void;
  snapshot(): NavSnapshot;
}

const handles = new Set<NavHandle>();
let hovered: NavHandle | null = null;
let lastHovered: NavHandle | null = null;
const listeners = new Set<() => void>();

/** A chart puts itself in the registry; the returned function takes it out. */
export function registerNav(handle: NavHandle): () => void {
  handles.add(handle);
  return () => {
    handles.delete(handle);
    if (hovered === handle) hovered = null;
    if (lastHovered === handle) lastHovered = null;
  };
}

/** The pointer came onto a chart, or left every chart (null). */
export function pointerOn(handle: NavHandle | null): void {
  hovered = handle;
  if (handle) lastHovered = handle;
}

/** The chart a command without a target goes to: the one under the pointer, else the one the pointer was on last, else the first on the page. */
export function activeNav(): NavHandle | null {
  if (hovered && handles.has(hovered)) return hovered;
  if (lastHovered && handles.has(lastHovered)) return lastHovered;
  let first: NavHandle | null = null;
  for (const handle of handles) {
    if (!first || (handle.wrap.compareDocumentPosition(first.wrap) & 4) !== 0) first = handle;
  }
  return first;
}

/** A chart by its box, by its place among the charts on the page (the first is 0), or `"active"`. */
export type NavTarget = HTMLElement | number | "active";

export function navHandle(target: NavTarget): NavHandle | null {
  if (target === "active") return activeNav();
  const all = [...handles].sort((a, b) => (a.wrap.compareDocumentPosition(b.wrap) & 4 ? -1 : 1));
  if (typeof target === "number") return all[target] ?? null;
  return all.find((handle) => handle.wrap === target || handle.wrap.contains(target)) ?? null;
}

/** Runs a command on a chart; false when there is no such chart. */
export function chartCommand(target: NavTarget, command: NavCommand, on?: boolean): boolean {
  const handle = navHandle(target);
  if (!handle) return false;
  handle.command(command, on);
  return true;
}

/** The choices of the chart changed (a toggle, a window that saved one): every chart looks again. */
export function onNavChange(listener: () => void): () => void {
  listeners.add(listener);
  const off = prefsStore.subscribe(listener);
  return () => {
    listeners.delete(listener);
    off();
  };
}

// ---- the first-run card of the four gestures ----

let tipsNonce = 0;
const tipsListeners = new Set<() => void>();

/** "Show chart tips": the card of the four gestures comes back once, on the chart the command is for. */
export function showChartTips(): void {
  tipsNonce += 1;
  tipsListeners.forEach((listener) => listener());
}

export function tipsRequest(): number {
  return tipsNonce;
}

export function onTipsRequest(listener: () => void): () => void {
  tipsListeners.add(listener);
  return () => tipsListeners.delete(listener);
}

// The keys of the chart (Alt+R and the others) are the hotkey catalogue's: src/deskKeys.ts listens to them, so a key the user rebinds moves with it.
