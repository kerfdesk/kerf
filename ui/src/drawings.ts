// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The chart's drawings: a horizontal line (or a ray), a trend line, a rectangle, a measurement, Fibonacci retracements and
// extensions, a parallel channel, a text note and the R:R boxes of a long and a short, kept per
// market in this browser. A drawing sits at times and prices, never at pixels, so it stays where it
// was drawn when the chart is zoomed or moved. No DOM and no React in here (the storage is passed
// in), so it is tested on its own (tests/drawings.test.mjs).

import { channelOf, fibExtLevels, fibLevels, reachEnds, type Reach } from "./drawingGeometry.ts";
import { cleanStyle, type DrawStyle } from "./drawingStyle.ts";
import { boxProblem, isRiskKind, moveRiskHandle, riskHandles } from "./riskBox.ts";

export type DrawingKind = "hline" | "trend" | "rect" | "measure" | "fib" | "fibext" | "channel" | "note" | "long" | "short";

/** A point of a drawing: the time (ms) and the price. */
export interface DrawPoint {
  t: number;
  px: number;
}

/** One take-profit target of an R:R box: its price and the share of the position it closes (%). */
export interface RiskTarget {
  px: number;
  share: number;
}

/** What an R:R box adds to a drawing: its targets and the risk it is sized by. */
export interface RiskSetup {
  targets: RiskTarget[];
  /** `usd`: dollars lost at the stop; `pct`: a share of the account's equity */
  risk: { mode: "usd" | "pct"; value: number };
}

/** An alert of the desk set from a drawing, and what it stands for ("line", "upper", "fib 0.618"). */
export interface AlertLink {
  id: number;
  what: string;
}

export interface Drawing {
  id: string;
  kind: DrawingKind;
  /**
   * The first point. A horizontal line uses only its price; a note is anchored here; an R:R box
   * has its entry here (and its left edge).
   */
  a: DrawPoint;
  /** the second point; an R:R box has its stop here (and its right edge); null for the one-point kinds */
  b: DrawPoint | null;
  /** the third point of an extension and a channel */
  c?: DrawPoint;
  /** what the user chose over the tool's look */
  style?: Partial<DrawStyle>;
  /** a note's text */
  text?: string;
  /** a trend line or a channel drawn on past its points */
  extend?: Exclude<Reach, "none">;
  /** a horizontal line that starts at its candle and runs on to the right (a ray) instead of across the whole chart */
  ray?: boolean;
  /** a retracement that also has 1.272 and 1.618 */
  extra?: boolean;
  /** a channel with its middle line */
  middle?: boolean;
  /** the alerts of the desk set from this drawing */
  alerts?: AlertLink[];
  rr?: RiskSetup;
}

export interface ToolInfo {
  kind: DrawingKind;
  label: string;
  title: string;
  /** the points a tool takes: the clicks it needs */
  points: 1 | 2 | 3;
  /** the buttons of the toolbar are in groups */
  group: "draw" | "fib" | "risk";
  /** one of the six tools of the toolbar's own row; the others are under its More menu */
  main?: boolean;
}

export const DRAWING_KINDS: readonly ToolInfo[] = [
  { kind: "hline", label: "─ Line/Ray", title: "H-Line / Ray: click a price for a horizontal line across the chart; Shift+click a candle for a ray that starts there", points: 1, group: "draw", main: true },
  { kind: "trend", label: "╱ Trendline", title: "trendline: click its two ends (extend it to the right or both ways in the panel under the chart)", points: 2, group: "draw", main: true },
  { kind: "rect", label: "▭ Zone", title: "zone box: click two opposite corners", points: 2, group: "draw", main: true },
  { kind: "measure", label: "Measure", title: "measure: click the start and the end of a move for its size in %, bps and dollars of price, and its length in candles and time", points: 2, group: "draw", main: true },
  { kind: "channel", label: "Channel", title: "parallel channel: click the two ends of a line, then a point for its parallel", points: 3, group: "draw" },
  { kind: "note", label: "Note", title: "text note: click where it goes, then type its text", points: 1, group: "draw" },
  { kind: "fib", label: "Retr", title: "Fibonacci retracement: click where a move starts and where it ends", points: 2, group: "fib" },
  { kind: "fibext", label: "Ext", title: "Fibonacci extension: click the start and the end of a move, then where the next one starts", points: 3, group: "fib" },
  { kind: "long", label: "R:R", title: "live R:R box: press at the entry and drag to the stop (a stop above makes a short), or just click for a box sized by the candles; drag its handles, size it by risk and send it with EXECUTE on the box", points: 1, group: "risk", main: true },
  { kind: "short", label: "Short", title: "short R:R box: click the entry; drag its stop and targets, size it by risk and send it", points: 1, group: "risk" },
];

const KIND_NAMES: readonly DrawingKind[] = DRAWING_KINDS.map((tool) => tool.kind);

/** The clicks a tool takes. */
export function toolPoints(kind: DrawingKind): 1 | 2 | 3 {
  return DRAWING_KINDS.find((tool) => tool.kind === kind)?.points ?? 2;
}

/** Drawings kept per market. The oldest go first. */
export const MAX_DRAWINGS = 100;

const KEY_PREFIX = "kerf.chart.drawings:";

export function drawingsKey(coin: string): string {
  return `${KEY_PREFIX}${coin}`;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const isPoint = (value: unknown): value is DrawPoint => {
  const point = value as DrawPoint | null;
  return typeof point === "object" && point !== null && Number.isFinite(point.t) && Number.isFinite(point.px) && point.px > 0;
};

const point = (p: DrawPoint): DrawPoint => ({ t: p.t, px: p.px });

/** The most a note says. */
export const MAX_NOTE_CHARS = 200;

function parseRisk(raw: unknown): RiskSetup | null {
  const setup = raw as RiskSetup | null;
  if (typeof setup !== "object" || setup === null || !Array.isArray(setup.targets)) return null;
  const risk = setup.risk as RiskSetup["risk"] | null;
  if (typeof risk !== "object" || risk === null || (risk.mode !== "usd" && risk.mode !== "pct") || !(Number.isFinite(risk.value) && risk.value > 0)) return null;
  if (risk.mode === "pct" && risk.value > 100) return null;
  const targets: RiskTarget[] = [];
  for (const target of setup.targets as (RiskTarget | null)[]) {
    if (typeof target !== "object" || target === null || !Number.isFinite(target.px) || !Number.isFinite(target.share)) return null;
    targets.push({ px: target.px, share: target.share });
  }
  return { targets, risk: { mode: risk.mode, value: risk.value } };
}

function parseAlerts(raw: unknown): AlertLink[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const links: AlertLink[] = [];
  for (const item of raw as (AlertLink | null)[]) {
    if (typeof item !== "object" || item === null || !Number.isInteger(item.id) || typeof item.what !== "string" || links.some((link) => link.id === item.id)) continue;
    links.push({ id: item.id, what: item.what.slice(0, 40) });
  }
  return links.length > 0 ? links : undefined;
}

/** One stored drawing, as the page keeps it, or null when it is not one. */
function parseDrawing(item: unknown): Drawing | null {
  const drawing = item as Drawing | null;
  if (typeof drawing !== "object" || drawing === null || typeof drawing.id !== "string") return null;
  const kind = drawing.kind;
  if (!KIND_NAMES.includes(kind)) return null;
  if (!isPoint(drawing.a)) return null;
  const needsB = kind !== "hline" && kind !== "note";
  if (needsB && !isPoint(drawing.b)) return null;
  const needsC = kind === "fibext" || kind === "channel";
  if (needsC && !isPoint(drawing.c)) return null;
  const out: Drawing = { id: drawing.id, kind, a: point(drawing.a), b: needsB ? point(drawing.b as DrawPoint) : null };
  if (needsC) out.c = point(drawing.c as DrawPoint);
  const style = cleanStyle(drawing.style);
  if (style) out.style = style;
  if (kind === "note") {
    if (typeof drawing.text !== "string") return null;
    out.text = drawing.text.slice(0, MAX_NOTE_CHARS);
  }
  if ((kind === "trend" || kind === "channel") && (drawing.extend === "right" || drawing.extend === "both")) out.extend = drawing.extend;
  if (kind === "hline" && drawing.ray === true) out.ray = true;
  if (kind === "fib" && drawing.extra === true) out.extra = true;
  if (kind === "channel" && drawing.middle === true) out.middle = true;
  if (isRiskKind(kind)) {
    const setup = parseRisk(drawing.rr);
    if (!setup || boxProblem(kind, drawing.a.px, (drawing.b as DrawPoint).px, setup.targets) !== null) return null;
    out.rr = setup;
  }
  const alerts = parseAlerts(drawing.alerts);
  if (alerts && kind !== "note" && !isRiskKind(kind)) out.alerts = alerts;
  return out;
}

/** The drawings as stored; anything that is not a drawing is dropped, never an error. */
export function parseDrawings(text: string | null | undefined): Drawing[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const list: Drawing[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const drawing = parseDrawing(item);
    if (!drawing || seen.has(drawing.id)) continue;
    seen.add(drawing.id);
    list.push(drawing);
  }
  return list.slice(-MAX_DRAWINGS);
}

export function formatDrawings(list: readonly Drawing[]): string {
  return JSON.stringify(list.slice(-MAX_DRAWINGS));
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The drawings of a market; none when storage is missing or holds something else. */
export function loadDrawings(coin: string, storage: KeyValueStorage | null = defaultStorage()): Drawing[] {
  try {
    return storage ? parseDrawings(storage.getItem(drawingsKey(coin))) : [];
  } catch {
    return [];
  }
}

/**
 * What a chart of `coin` takes from a storage change made by another window of the desk (a pop-out,
 * the desk page): null when the change is about another key, else the drawings as saved there and
 * the selected one, kept only while it is still among them.
 */
export function drawingsChangedElsewhere(key: string | null, coin: string, selected: string | null, storage: KeyValueStorage | null = defaultStorage()): { drawings: Drawing[]; selected: string | null } | null {
  if (key !== drawingsKey(coin)) return null;
  const drawings = loadDrawings(coin, storage);
  return { drawings, selected: selected !== null && drawings.some((drawing) => drawing.id === selected) ? selected : null };
}

/** Keeps the drawings of a market; false when this browser would not take them (they stay on the page). */
export function saveDrawings(coin: string, list: readonly Drawing[], storage: KeyValueStorage | null = defaultStorage()): boolean {
  try {
    if (!storage) return false;
    storage.setItem(drawingsKey(coin), formatDrawings(list));
    return true;
  } catch {
    return false;
  }
}

let counter = 0;

export function drawingId(): string {
  counter += 1;
  return `${Date.now().toString(36)}${counter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/**
 * A drawing from its clicked points: a rectangle's corners are put in order, a line's second point is
 * ignored. `more` is what the kind carries besides its points (its third point, a note's text, the
 * targets of an R:R box).
 */
export function newDrawing(kind: DrawingKind, a: DrawPoint, b: DrawPoint | null, id = drawingId(), more: Partial<Omit<Drawing, "id" | "kind" | "a" | "b">> = {}): Drawing {
  if (kind === "hline") return { id, kind, a: { t: a.t, px: a.px }, b: null, ...more };
  if (kind === "note") return { id, kind, a: { t: a.t, px: a.px }, b: null, text: "", ...more };
  const second = b ?? a;
  if (kind === "rect") {
    return { id, kind, a: { t: Math.min(a.t, second.t), px: Math.max(a.px, second.px) }, b: { t: Math.max(a.t, second.t), px: Math.min(a.px, second.px) }, ...more };
  }
  return { id, kind, a: { t: a.t, px: a.px }, b: { t: second.t, px: second.px }, ...more };
}

/** A drawing whose corners were dragged about, put in order again (a rectangle's). */
export function settleDrawing(drawing: Drawing): Drawing {
  if (drawing.kind !== "rect" || !drawing.b) return drawing;
  return { ...drawing, a: { t: Math.min(drawing.a.t, drawing.b.t), px: Math.max(drawing.a.px, drawing.b.px) }, b: { t: Math.max(drawing.a.t, drawing.b.t), px: Math.min(drawing.a.px, drawing.b.px) } };
}

export function addDrawing(list: readonly Drawing[], drawing: Drawing): Drawing[] {
  return [...list.filter((item) => item.id !== drawing.id), drawing].slice(-MAX_DRAWINGS);
}

export function removeDrawing(list: readonly Drawing[], id: string): Drawing[] {
  return list.filter((item) => item.id !== id);
}

export interface XY {
  x: number;
  y: number;
}

/** The distance from a point to a segment, in the units of the coordinates. */
export function distanceToSegment(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const at = length === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length));
  return Math.hypot(p.x - (a.x + at * dx), p.y - (a.y + at * dy));
}

/** The width of a note's box in px: the text in the chart's monospace font, with a little room round it. */
export function noteWidth(text: string): number {
  return Math.max(28, Array.from(text || "Note").length * 6 + 10);
}

export const NOTE_HEIGHT = 16;

type Segment = [XY, XY];

function outline(left: number, top: number, right: number, bottom: number): Segment[] {
  const corners: XY[] = [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
  return corners.map((corner, i): Segment => [corner, corners[(i + 1) % 4]]);
}

function reachEndsOf(from: XY, to: XY, extend: Drawing["extend"]): Segment {
  const [start, end] = reachEnds(from, to, extend ?? "none");
  return [start, end];
}

/** What a pointer can take hold of in a drawing, as segments on the screen. Null when a point of the drawing is not on the chart's scale. */
function drawingSegments(drawing: Drawing, project: (point: DrawPoint) => XY | null): Segment[] | null {
  const a = project(drawing.a);
  const b = drawing.b ? project(drawing.b) : null;
  const c = drawing.c ? project(drawing.c) : null;
  if (!a) return null;
  const level = (px: number, from: number, to: number): Segment | null => {
    const at = project({ t: drawing.a.t, px });
    return at ? [{ x: from, y: at.y }, { x: to, y: at.y }] : null;
  };
  const some = (list: (Segment | null)[]): Segment[] => list.filter((item): item is Segment => item !== null);
  switch (drawing.kind) {
    case "trend": {
      if (!b) return null;
      return [reachEndsOf(a, b, drawing.extend)];
    }
    case "rect":
      return b ? outline(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)) : null;
    case "measure":
      return b ? [[a, b]] : null;
    case "fib": {
      if (!b || !drawing.b) return null;
      const left = Math.min(a.x, b.x);
      const right = Math.max(a.x, b.x);
      return [[a, b], ...some(fibLevels(drawing.a, drawing.b, drawing.extra === true).map((line) => level(line.px, left, right)))];
    }
    case "fibext": {
      if (!b || !c || !drawing.b || !drawing.c) return null;
      const left = Math.min(a.x, b.x, c.x);
      const right = Math.max(a.x, b.x, c.x);
      return [[a, b], [b, c], ...some(fibExtLevels(drawing.a, drawing.b, drawing.c).map((line) => level(line.px, left, right)))];
    }
    case "channel": {
      if (!b || !c || !drawing.b || !drawing.c) return null;
      const channel = channelOf(drawing.a, drawing.b, drawing.c);
      if (!channel) return null;
      const ends = (seg: { t1: number; p1: number; t2: number; p2: number }): Segment | null => {
        const from = project({ t: seg.t1, px: seg.p1 });
        const to = project({ t: seg.t2, px: seg.p2 });
        return from && to ? reachEndsOf(from, to, drawing.extend) : null;
      };
      return some([ends(channel.base), ends(channel.parallel), ...(drawing.middle ? [ends(channel.middle)] : [])]);
    }
    case "note":
      return outline(a.x, a.y - NOTE_HEIGHT / 2, a.x + noteWidth(drawing.text ?? ""), a.y + NOTE_HEIGHT / 2);
    case "long":
    case "short": {
      if (!b || !drawing.b || !drawing.rr) return null;
      const left = Math.min(a.x, b.x);
      const right = Math.max(a.x, b.x);
      const prices = [drawing.a.px, drawing.b.px, ...drawing.rr.targets.map((target) => target.px)];
      const rows = some(prices.map((px) => level(px, left, right)));
      if (rows.length === 0) return null;
      const top = Math.min(...rows.map((row) => row[0].y));
      const bottom = Math.max(...rows.map((row) => row[0].y));
      return [...rows, [{ x: left, y: top }, { x: left, y: bottom }], [{ x: right, y: top }, { x: right, y: bottom }]];
    }
    default:
      return null;
  }
}

/** Whether the pointer is inside the body of an R:R box. */
function insideBody(drawing: Drawing, project: (point: DrawPoint) => XY | null, x: number, y: number): boolean {
  if (!isRiskKind(drawing.kind) || !drawing.b || !drawing.rr) return false;
  const a = project(drawing.a);
  const b = project(drawing.b);
  if (!a || !b) return false;
  const ys: number[] = [];
  for (const px of [drawing.a.px, drawing.b.px, ...drawing.rr.targets.map((target) => target.px)]) {
    const at = project({ t: drawing.a.t, px });
    if (!at) return false;
    ys.push(at.y);
  }
  return x >= Math.min(a.x, b.x) && x <= Math.max(a.x, b.x) && y >= Math.min(...ys) && y <= Math.max(...ys);
}

/**
 * How far (px) a pointer at (x, y) is from a drawing: a horizontal line by the distance to its row,
 * a trend line to its segment, a rectangle to its outline, a fib to its levels, a channel to its
 * lines, a note and an R:R box to their outline (a note's inside counts as on it, a box's body as
 * almost on it). `project` puts a point on the screen; null when it cannot (the drawing is not hit).
 */
export function drawingDistance(drawing: Drawing, project: (point: DrawPoint) => XY | null, x: number, y: number): number | null {
  const a = project(drawing.a);
  if (!a) return null;
  // a ray starts at its candle: nothing of it is to the left
  if (drawing.kind === "hline") return drawing.ray && x < a.x - 6 ? null : Math.abs(y - a.y);
  const segments = drawingSegments(drawing, project);
  if (!segments || segments.length === 0) return null;
  if (drawing.kind === "note" && x >= a.x && x <= a.x + noteWidth(drawing.text ?? "") && Math.abs(y - a.y) <= NOTE_HEIGHT / 2) return 0;
  const nearest = Math.min(...segments.map(([from, to]) => distanceToSegment({ x, y }, from, to)));
  return insideBody(drawing, project, x, y) ? Math.min(nearest, 3) : nearest;
}

/** The drawing under a pointer: the nearest one within `reach` px, the later drawn on a tie. */
export function pickDrawing(list: readonly Drawing[], project: (point: DrawPoint) => XY | null, x: number, y: number, reach = 6): Drawing | null {
  let best: Drawing | null = null;
  let nearest = reach + 1e-9;
  for (const drawing of list) {
    const distance = drawingDistance(drawing, project, x, y);
    if (distance !== null && distance <= nearest) {
      best = drawing;
      nearest = distance;
    }
  }
  return best;
}

const NAMES: Record<DrawingKind, string> = {
  hline: "line",
  trend: "trend line",
  rect: "rectangle",
  measure: "measurement",
  fib: "Fib retracement",
  fibext: "Fib extension",
  channel: "channel",
  note: "note",
  long: "long R:R box",
  short: "short R:R box",
};

/** What a drawing is called in a menu. */
export function drawingName(kind: DrawingKind): string {
  return NAMES[kind];
}

// ---- the points a drawing can be taken by ----

export interface Handle {
  id: string;
  at: DrawPoint;
}

/** The points of a drawing a pointer can take hold of and drag: its ends, and for an R:R box its levels. */
export function drawingHandles(drawing: Drawing): Handle[] {
  switch (drawing.kind) {
    case "hline":
      return [];
    case "note":
      return [{ id: "a", at: drawing.a }];
    case "long":
    case "short":
      return riskHandles(drawing);
    default: {
      const handles: Handle[] = [{ id: "a", at: drawing.a }];
      if (drawing.b) handles.push({ id: "b", at: drawing.b });
      if (drawing.c) handles.push({ id: "c", at: drawing.c });
      return handles;
    }
  }
}

/** The drawing with one of its handles dragged to `to`; `tick` is the market's price step (an R:R box keeps a tick between its levels). */
export function moveHandle(drawing: Drawing, handle: string, to: DrawPoint, tick: number): Drawing {
  if (isRiskKind(drawing.kind)) return moveRiskHandle(drawing.kind, drawing, handle, to, tick);
  const at = { t: to.t, px: to.px };
  if (handle === "a") return { ...drawing, a: at };
  if (handle === "b" && drawing.b) return { ...drawing, b: at };
  if (handle === "c" && drawing.c) return { ...drawing, c: at };
  return drawing;
}
