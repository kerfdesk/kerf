// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Named layouts: what the page decides about its own arrangement (the main tab, the charts and what
// each shows, the bottom panel, the market card), written as a versioned object the core stores
// without reading it. Capturing reads the page into that object; applying reads an object back
// into the page and ignores whatever it does not know or cannot use. No DOM and no React in here, so
// it is tested on its own (tests/layouts.test.mjs).

import { INTERVALS, parseCells, type CellConfig } from "./chart.ts";
import { formatFlow, parseFlow } from "./flow.ts";
import { EMPTY_BOOK, formatBook, parseBook, type StyleBook } from "./drawingStyle.ts";
import { CHART_SLOTS, parseChartScripts, type ChartScript } from "./scriptChart.ts";
import { captureLook, readLook, type LayoutLook } from "./layoutLook.ts";
import { parseSpreads, type SpreadConfig } from "./spread.ts";
import type { CandleInterval } from "./types";
import { CLASSIC, captureWorkspace, isClassic, parseWorkspace, type Workspace } from "./workspaceTree.ts";

/** The newest format this page reads and writes: 2 added the workspace (the screen as panels). Version 1 layouts are read as they were. */
export const LAYOUT_VERSION = 2;
/** The core's limits (crates/kerf/src/layouts.rs): a layout, the whole file, a name. There is no limit on how many layouts are saved. */
export const MAX_NAME_CHARS = 40;
export const MAX_LAYOUT_BYTES = 128 * 1024;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

export const MAIN_TABS = ["radar", "pairs", "smart", "guard"] as const;
export type MainTab = (typeof MAIN_TABS)[number];
export const CHART_LAYOUTS = ["1", "2", "4"] as const;
export type ChartLayout = (typeof CHART_LAYOUTS)[number];
export const CHART_MODES = ["pulse", "candles"] as const;
export type ChartMode = (typeof CHART_MODES)[number];
export const BOTTOM_TABS = ["log", "orders", "positions", "basket", "stress", "analytics", "alerts", "desks", "scripts", "rules", "news", "proposals"] as const;
export type BottomTabId = (typeof BOTTOM_TABS)[number];
export const BOTTOM_HEIGHTS = ["standard", "tall"] as const;
export type BottomHeight = (typeof BOTTOM_HEIGHTS)[number];
export const MARKET_TABS = ["hip3", "crypto", "spot"] as const;
export type MarketTab = (typeof MARKET_TABS)[number];
export const DOM_VIEWS = ["book", "dom", "tape", "xray"] as const;
export type DomView = (typeof DOM_VIEWS)[number];

export const COCKPIT_MODES = ["clean", "scalper", "orderflow"] as const;
export type CockpitMode = (typeof COCKPIT_MODES)[number];
export const isCockpitMode = (value: unknown): value is CockpitMode => COCKPIT_MODES.includes(value as CockpitMode);

export const isMainTab = (value: unknown): value is MainTab => MAIN_TABS.includes(value as MainTab);
export const isChartLayout = (value: unknown): value is ChartLayout => CHART_LAYOUTS.includes(value as ChartLayout);
export const isChartMode = (value: unknown): value is ChartMode => CHART_MODES.includes(value as ChartMode);
export const isBottomTab = (value: unknown): value is BottomTabId => BOTTOM_TABS.includes(value as BottomTabId);
export const isBottomHeight = (value: unknown): value is BottomHeight => BOTTOM_HEIGHTS.includes(value as BottomHeight);
export const isMarketTab = (value: unknown): value is MarketTab => MARKET_TABS.includes(value as MarketTab);
export const isDomView = (value: unknown): value is DomView => DOM_VIEWS.includes(value as DomView);
export const isInterval = (value: unknown): value is CandleInterval => INTERVALS.includes(value as CandleInterval);

/** A layout as it is stored. Every field but `v` may be missing: applying one sets only what it holds. */
export interface LayoutV1 {
  v: 1;
  /** the main tab */
  tab?: MainTab;
  /** the selected market */
  coin?: string;
  /** the cockpit mode the page is in (CLEAN, SCALPER, ORDERFLOW); absent: none */
  cockpit?: CockpitMode;
  charts?: {
    /** the market card's chart: the live pulse or the candles (the layout and timeframes below show in the candles) */
    mode?: ChartMode;
    layout?: ChartLayout;
    /** the timeframe of the first chart, which follows the selected market */
    interval?: CandleInterval;
    /** the market and timeframe of the second, third and fourth chart */
    cells?: CellConfig[];
    /** the scripts each of the four charts holds (KERF Script), as they run */
    scripts?: ChartScript[][];
    /** the spread each of the four charts shows instead of one market (null: its market) */
    spreads?: (SpreadConfig | null)[];
    /** the named looks of the drawing tools and the default look of each tool */
    styles?: StyleBook;
    /** the order flow views of the charts (CVD, Footprint, VPVR, Heatmap), as "cvd,vpvr"; an empty text switches them all off */
    flow?: string;
  };
  bottom?: { tab?: BottomTabId; height?: BottomHeight };
  market?: { tab?: MarketTab; favorites?: boolean };
  /** the order book card: the book, the DOM ladder, the tape or X-Ray */
  dom?: { view?: DomView };
  /** the density, the studies, the panel links and the tape's settings (layoutLook.ts); a layout of 1.2.2 has none and leaves them as they are */
  look?: LayoutLook;
}

/**
 * A layout of version 2: the fields of version 1 and the screen as panels. `workspace` is the tree as
 * plain JSON (see workspaceTree.ts `captureWorkspace`); absent or empty, the layout is on CLASSIC, the
 * fixed page, with the fields it holds, which is what every version 1 layout is.
 */
export interface LayoutV2 extends Omit<LayoutV1, "v"> {
  v: 2;
  workspace?: Record<string, unknown>;
}

/** A layout as the page reads it back: either version. */
export type StoredLayout = LayoutV1 | LayoutV2;

/** The workspace a stored layout puts on screen: its tree, or CLASSIC for a layout that has none (every version 1 layout). */
export function layoutWorkspace(layout: StoredLayout): Workspace {
  return layout.v === 2 && layout.workspace ? parseWorkspace(layout.workspace) : CLASSIC;
}

/** What the page holds now, as plain values. */
export interface LayoutView {
  tab: MainTab;
  /** "" when no market is selected */
  coin: string;
  chartMode: ChartMode;
  chartLayout: ChartLayout;
  interval: CandleInterval;
  cells: CellConfig[];
  /** the scripts of the charts; absent or empty when none is added */
  scripts?: ChartScript[][];
  /** the spreads of the charts; absent or all null when every chart shows its market */
  spreads?: (SpreadConfig | null)[];
  /** the looks saved for the drawing tools; absent or empty when there are none */
  styles?: StyleBook;
  /** the order flow views on, as stored ("cvd,vpvr"); absent or empty when none is */
  flow?: string;
  /** the cockpit mode, absent for none */
  cockpit?: CockpitMode | null;
  bottomTab: BottomTabId;
  bottomHeight: BottomHeight;
  marketTab: MarketTab;
  favorites: boolean;
  domView: DomView;
  /** the look (density, studies, links, tape); absent: the layout names none of it */
  look?: LayoutLook;
  /** the screen as panels; absent: the layout is a version 1 layout, which is on CLASSIC */
  workspace?: Workspace;
}

export function captureLayout(view: LayoutView & { workspace: Workspace }): LayoutV2;
export function captureLayout(view: LayoutView): LayoutV1;
export function captureLayout(view: LayoutView): StoredLayout {
  const base = captureFields(view);
  return view.workspace ? { v: 2, ...base, workspace: captureWorkspace(view.workspace) } : { v: 1, ...base };
}

function captureFields(view: LayoutView): Omit<LayoutV1, "v"> {
  return {
    tab: view.tab,
    ...(view.coin ? { coin: view.coin } : {}),
    ...(view.cockpit ? { cockpit: view.cockpit } : {}),
    charts: {
      mode: view.chartMode,
      layout: view.chartLayout,
      interval: view.interval,
      cells: view.cells.map((cell) => ({ coin: cell.coin, interval: cell.interval })),
      // only when a chart holds one: a layout without scripts stays as small as it was
      ...(view.scripts && view.scripts.some((list) => list.length > 0) ? { scripts: Array.from({ length: CHART_SLOTS }, (_, i) => view.scripts?.[i] ?? []) } : {}),
      // the same: only when a chart shows a spread, or a look was saved
      ...(view.spreads && view.spreads.some((spread) => spread !== null) ? { spreads: Array.from({ length: CHART_SLOTS }, (_, i) => view.spreads?.[i] ?? null) } : {}),
      ...(view.styles && formatBook(view.styles) !== "" ? { styles: view.styles } : {}),
      // only when a view is on: a layout without flow stays as small as it was
      ...(view.flow ? { flow: formatFlow(parseFlow(view.flow)) } : {}),
    },
    bottom: { tab: view.bottomTab, height: view.bottomHeight },
    market: { tab: view.marketTab, favorites: view.favorites },
    dom: { view: view.domView },
    ...(view.look ? { look: captureLook(view.look) } : {}),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The fields of a stored layout this page understands. A field that is missing, of another kind or
 * outside its choices is left out; an unknown one is not looked at. The workspace of a version 2
 * layout is read leniently (an unknown panel is dropped, sizes are repaired, an empty tree is
 * CLASSIC). An object that is not a layout of a version this page reads is refused with the reason.
 */
export function readLayout(raw: unknown): { ok: true; layout: StoredLayout } | { ok: false; error: string } {
  if (!isObject(raw)) return { ok: false, error: "this layout is not an object" };
  if (typeof raw.v !== "number" || !Number.isInteger(raw.v) || raw.v < 1) return { ok: false, error: "this layout has no version" };
  if (raw.v > LAYOUT_VERSION) return { ok: false, error: `this layout was saved by a newer KERF (format ${raw.v}); this one reads format ${LAYOUT_VERSION}` };
  const layout: StoredLayout = raw.v >= 2 ? { v: 2 } : { v: 1 };
  if (isMainTab(raw.tab)) layout.tab = raw.tab;
  if (typeof raw.coin === "string" && raw.coin !== "" && raw.coin.length <= MAX_NAME_CHARS) layout.coin = raw.coin;
  if (isCockpitMode(raw.cockpit)) layout.cockpit = raw.cockpit;
  if (isObject(raw.charts)) {
    const charts: NonNullable<LayoutV1["charts"]> = {};
    if (isChartMode(raw.charts.mode)) charts.mode = raw.charts.mode;
    if (isChartLayout(raw.charts.layout)) charts.layout = raw.charts.layout;
    if (isInterval(raw.charts.interval)) charts.interval = raw.charts.interval;
    if (Array.isArray(raw.charts.cells)) charts.cells = parseCells(JSON.stringify(raw.charts.cells));
    if (Array.isArray(raw.charts.scripts)) charts.scripts = parseChartScripts(JSON.stringify(raw.charts.scripts));
    if (Array.isArray(raw.charts.spreads)) charts.spreads = parseSpreads(JSON.stringify(raw.charts.spreads));
    if (typeof raw.charts.flow === "string") charts.flow = formatFlow(parseFlow(raw.charts.flow));
    if (isObject(raw.charts.styles)) {
      const book = parseBook(JSON.stringify(raw.charts.styles));
      if (book !== EMPTY_BOOK) charts.styles = book;
    }
    layout.charts = charts;
  }
  if (isObject(raw.bottom)) {
    layout.bottom = {};
    if (isBottomTab(raw.bottom.tab)) layout.bottom.tab = raw.bottom.tab;
    if (isBottomHeight(raw.bottom.height)) layout.bottom.height = raw.bottom.height;
  }
  if (isObject(raw.market)) {
    layout.market = {};
    if (isMarketTab(raw.market.tab)) layout.market.tab = raw.market.tab;
    if (typeof raw.market.favorites === "boolean") layout.market.favorites = raw.market.favorites;
  }
  if (isObject(raw.dom)) {
    layout.dom = {};
    if (isDomView(raw.dom.view)) layout.dom.view = raw.dom.view;
  }
  const look = readLook(raw.look);
  if (look) layout.look = look;
  if (layout.v === 2 && isObject(raw.workspace)) layout.workspace = captureWorkspace(parseWorkspace(raw.workspace));
  return { ok: true, layout };
}

/** What applying a layout does to the page, one call for each part it sets. */
export interface LayoutSetters {
  tab(tab: MainTab): void;
  selectMarket(coin: string): void;
  chartMode(mode: ChartMode): void;
  chartLayout(layout: ChartLayout): void;
  interval(interval: CandleInterval): void;
  cells(cells: CellConfig[]): void;
  /** the scripts of the charts (a page without KERF Script has no use for them) */
  scripts?(scripts: ChartScript[][]): void;
  /** the spreads of the charts */
  spreads?(spreads: (SpreadConfig | null)[]): void;
  /** the looks of the drawing tools */
  styles?(book: StyleBook): void;
  /** the order flow views of the charts, as stored ("cvd,vpvr"; empty: all off) */
  flow?(text: string): void;
  /** the cockpit mode: a layout that names none leaves the mode (null) */
  cockpit?(mode: CockpitMode | null): void;
  bottomTab(tab: BottomTabId): void;
  bottomHeight(height: BottomHeight): void;
  marketTab(tab: MarketTab): void;
  favorites(on: boolean): void;
  domView(view: DomView): void;
  /** the look: density, studies, panel links and tape settings, every part of it (a part the layout does not name goes back to its default) */
  look?(look: LayoutLook): void;
  /** the screen: a version 2 layout's panels, CLASSIC for a layout that has none (every version 1 layout) */
  workspace?(ws: Workspace): void;
}

export interface ApplyResult {
  /** the parts that were set, by name */
  applied: string[];
  /** what could not be used, with the reason: a market this network does not list */
  skipped: string[];
}

/**
 * Sets the page from a stored layout. `hasMarket` says whether a market is listed on this network:
 * a layout saved on another network may name markets that are not.
 */
export function applyLayout(raw: unknown, set: LayoutSetters, hasMarket: (coin: string) => boolean): ({ ok: true } & ApplyResult) | { ok: false; error: string } {
  const read = readLayout(raw);
  if (!read.ok) return read;
  const { layout } = read;
  const applied: string[] = [];
  const skipped: string[] = [];
  if (layout.tab) {
    set.tab(layout.tab);
    applied.push("tab");
  }
  if (layout.charts) {
    const { charts } = layout;
    if (charts.mode) set.chartMode(charts.mode);
    if (charts.layout) set.chartLayout(charts.layout);
    if (charts.interval) set.interval(charts.interval);
    if (charts.cells) {
      set.cells(
        charts.cells.map((cell, i) => {
          if (cell.coin === "" || hasMarket(cell.coin)) return cell;
          skipped.push(`chart ${i + 2}: ${cell.coin} is not listed on this network, so it shows a busy market`);
          return { ...cell, coin: "" };
        }),
      );
    }
    if (charts.scripts) set.scripts?.(charts.scripts);
    if (charts.spreads) set.spreads?.(charts.spreads);
    if (charts.styles) set.styles?.(charts.styles);
    if (charts.flow !== undefined) set.flow?.(charts.flow);
    if (charts.mode || charts.layout || charts.interval || charts.cells || charts.scripts || charts.spreads || charts.styles || charts.flow !== undefined) applied.push("charts");
  }
  if (layout.bottom?.tab || layout.bottom?.height) {
    if (layout.bottom.tab) set.bottomTab(layout.bottom.tab);
    if (layout.bottom.height) set.bottomHeight(layout.bottom.height);
    applied.push("bottom panel");
  }
  if (layout.market && (layout.market.tab || layout.market.favorites !== undefined)) {
    if (layout.market.tab) set.marketTab(layout.market.tab);
    if (layout.market.favorites !== undefined) set.favorites(layout.market.favorites);
    applied.push("market list");
  }
  if (layout.dom?.view) {
    set.domView(layout.dom.view);
    applied.push("order book");
  }
  if (layout.look && set.look) {
    set.look(layout.look);
    applied.push("look");
  }
  if (set.workspace) {
    const workspace = layoutWorkspace(layout);
    set.workspace(workspace);
    if (!isClassic(workspace)) applied.push("workspace");
  }
  // a layout is the page as the user arranged it: one that names no mode puts the page out of the one it was in
  if (set.cockpit) {
    set.cockpit(layout.cockpit ?? null);
    if (layout.cockpit) applied.push("cockpit mode");
  }
  if (layout.coin) {
    if (hasMarket(layout.coin)) {
      set.selectMarket(layout.coin);
      applied.push("market");
    } else {
      skipped.push(`market ${layout.coin} is not listed on this network`);
    }
  }
  return { ok: true, applied, skipped };
}

// names and limits

/** The name as the core keeps it: trimmed. */
export function cleanName(name: string): string {
  return name.trim();
}

/** The core compares names without regard to ASCII letter case. */
export function sameName(a: string, b: string): boolean {
  return cleanName(a).replace(/[A-Z]/g, (c) => c.toLowerCase()) === cleanName(b).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Why a name would be refused; null when it is fine. */
export function nameProblem(name: string): string | null {
  const clean = cleanName(name);
  if (clean === "") return "give the layout a name";
  if (Array.from(clean).length > MAX_NAME_CHARS) return `a layout's name is at most ${MAX_NAME_CHARS} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(clean)) return "a layout's name has no control characters";
  return null;
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** What a stored layout takes: a layout the page holds is never changed, so its size is worked out once (a menu asks for every saved layout's size each time it draws). */
const sizes = new WeakMap<object, number>();

export function layoutBytes(layout: unknown): number {
  if (typeof layout !== "object" || layout === null) return utf8(JSON.stringify(layout));
  let size = sizes.get(layout);
  if (size === undefined) {
    size = utf8(JSON.stringify(layout));
    sizes.set(layout, size);
  }
  return size;
}

/** What the core counts of the file: each layout's name and its JSON, in bytes. */
export function savedBytes(saved: readonly { name: string; layout?: unknown }[]): number {
  return saved.reduce((sum, entry) => sum + utf8(entry.name) + (entry.layout === undefined ? 0 : layoutBytes(entry.layout)), 0);
}

/** The core's words for a file that would hold too much. */
export const fileProblem = (total: number): string => `the saved layouts would take ${total} bytes; together they hold at most ${MAX_FILE_BYTES}: remove one before saving another`;

/**
 * Why saving `layout` under `name` would be refused; null when it would go through. There is no limit
 * on how many layouts are saved: a layout is at most MAX_LAYOUT_BYTES and the file at most MAX_FILE_BYTES.
 */
export function saveProblem(name: string, layout: unknown, saved: readonly { name: string; layout?: unknown }[]): string | null {
  const problem = nameProblem(name);
  if (problem) return problem;
  const bytes = layoutBytes(layout);
  if (bytes > MAX_LAYOUT_BYTES) return `this layout is ${bytes} bytes; a layout holds at most ${MAX_LAYOUT_BYTES}`;
  const others = saved.filter((entry) => !sameName(entry.name, name));
  const total = savedBytes(others) + utf8(cleanName(name)) + bytes;
  if (total > MAX_FILE_BYTES) return fileProblem(total);
  return null;
}

/** Why renaming the layout `from` to `to` would be refused (the core's words); null when it would go through. */
export function renameProblem(from: string, to: string, saved: readonly { name: string }[]): string | null {
  // eslint-disable-next-line no-control-regex
  if (cleanName(to) === "" || Array.from(cleanName(to)).length > MAX_NAME_CHARS || /[\u0000-\u001f\u007f-\u009f]/.test(cleanName(to))) return `a layout's name is 1-${MAX_NAME_CHARS} characters`;
  if (!findSaved(saved, from)) return `no layout is called ${JSON.stringify(Array.from(cleanName(from)).slice(0, MAX_NAME_CHARS).join(""))}`;
  const other = saved.find((entry) => sameName(entry.name, to) && !sameName(entry.name, from));
  if (other) return `a layout is already called ${JSON.stringify(cleanName(to))}`;
  return null;
}

/** The saved layout that has this name, if any. */
export function findSaved<T extends { name: string }>(saved: readonly T[], name: string): T | undefined {
  return saved.find((entry) => sameName(entry.name, name));
}

// the layouts that come with the desk: not stored, they set only what they name

export interface Preset {
  id: "execution" | "pairs" | "review";
  name: string;
  hint: string;
  layout: LayoutV1;
}

export const PRESETS: readonly Preset[] = [
  {
    id: "execution",
    name: "Execution",
    hint: "Smart Maker tab, one candle chart, the DOM ladder, open orders",
    layout: { v: 1, tab: "smart", charts: { mode: "candles", layout: "1" }, bottom: { tab: "orders", height: "standard" }, dom: { view: "dom" } },
  },
  {
    id: "pairs",
    name: "Pairs",
    hint: "Pairs / Spread tab, the order book, positions",
    layout: { v: 1, tab: "pairs", bottom: { tab: "positions", height: "standard" }, dom: { view: "book" } },
  },
  {
    id: "review",
    name: "Review",
    hint: "Analytics in a taller bottom panel, the order book",
    layout: { v: 1, tab: "radar", bottom: { tab: "analytics", height: "tall" }, dom: { view: "book" } },
  },
];

/** One line on what a stored layout holds, for the list in the layouts manager: the page it is on and, for a free workspace, its panels. */
export function layoutSummary(raw: unknown): string {
  const read = readLayout(raw);
  if (!read.ok) return "can't be read by this KERF";
  const ws = layoutWorkspace(read.layout);
  if (isClassic(ws)) return `Classic page${read.layout.tab ? `, ${read.layout.tab === "smart" ? "Smart Maker" : read.layout.tab} tab` : ""}`;
  const kinds = Object.values(ws.panels).map((panel) => panel.kind);
  return `${kinds.length} panel${kinds.length === 1 ? "" : "s"}: ${kinds.join(", ")}`;
}
