// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The file a layout travels in: one layout or all of them as a JSON file the user keeps, and the
// reading of such a file when it comes back (a picked file or a dropped one). The file is
// `{"kerf_layouts": 1, "exported_ms": ..., "layouts": [{"name": ..., "layout": ...}], "drawings"?: ..., "theme"?: ...}`.
//
// A layout file carries the arrangement and nothing else, and both directions are built from an allow-list:
//   - going out, every layout is read back through `readLayout` and written again field by field: an address, a key, a path, a
//     balance or an account label that somehow reached a stored layout is not in the file. A script goes by its name and inputs, never
//     its code. Drawings (price levels, notes) and the theme are in the file only when the caller asks for them.
//   - coming in, the file is untrusted text. Its size, its nesting and the number of layouts are bounded before anything is built;
//     each layout is read through the same allow-list and what is stored is the CLEANED layout, never the object of the file; a panel
//     of a kind this desk does not have is left out with its reason; script code is never taken; a file that is not a layouts file
//     (or one of a newer format) is refused with the reason. Nothing here saves anything: the caller shows what the file holds first.
//
// No DOM and no React in here, so it is tested on its own (tests/layout-file.test.mjs, tests/v123-layout-file.test.mjs).
// Erasable TypeScript only.

import { formatFlow, parseFlow } from "./flow.ts";
import { MAX_DRAWINGS, parseDrawings, type Drawing } from "./drawings.ts";
import { BOTTOM_TABS, CHART_LAYOUTS, DOM_VIEWS, MAX_FILE_BYTES, MAX_LAYOUT_BYTES, cleanName, fileProblem, findSaved, layoutBytes, nameProblem, readLayout, sameName, savedBytes, type StoredLayout } from "./layouts.ts";
import type { ThemeFile, ThemeFont } from "./types";
import { captureWorkspace, isPanelKind, parseWorkspace, type PanelKind } from "./workspaceTree.ts";

/** The version of the file's format. */
export const FILE_FORMAT = 1;

/** What a file may hold: bounds that keep a hostile one from costing the page anything. */
export const MAX_FILE_LAYOUTS = 200;
/** How deep the JSON of a file may nest (a layout with the deepest workspace the page reads is about 32 levels). */
export const MAX_JSON_DEPTH = 48;
export const MAX_FILE_MARKETS = 40;
/** The page's own limits of a workspace tree (workspaceTree.ts reads no more than this): a file over them is refused for that layout. */
export const WORKSPACE_MAX_DEPTH = 10;
export const WORKSPACE_MAX_NODES = 120;
/** The core's limit of a theme (crates/kerf: `POST /api/theme`). */
export const MAX_THEME_BYTES = 128 * 1024;

export interface FileLayout {
  name: string;
  layout: Record<string, unknown>;
}

/** The drawings of a file: market -> drawings. An object with no prototype: a market called `__proto__` is a key like any other, never the prototype. */
export type FileDrawings = Record<string, Drawing[]>;

export interface LayoutsFile {
  kerf_layouts: number;
  exported_ms: number;
  layouts: FileLayout[];
  /** price levels and notes of the markets the layouts name: only when the person asked for them */
  drawings?: FileDrawings;
  /** the look of the desk (colours, fonts): only when the person asked for it */
  theme?: ThemeFile;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const quoted = (name: string) => JSON.stringify(Array.from(name).slice(0, 60).join(""));
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
/** Characters that draw nothing or reorder text (zero-width, bidi marks, line and paragraph separators, the byte order mark). */
const FORMATTING = new RegExp("[\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff]", "g");

// ---------------------------------------------------------------------------------------------
// the arrangement, field by field

const oneOf =
  (choices: readonly string[]) =>
  (value: unknown): string | undefined =>
    typeof value === "string" && choices.includes(value) ? value : undefined;
const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/** The values of a panel's own state a file may carry, by the kind of panel. Whatever else a panel holds (any other key, any other value) is not in a file. */
const PANEL_STATE: Partial<Record<PanelKind, Record<string, (value: unknown) => unknown>>> = {
  chart: { layout: oneOf(CHART_LAYOUTS), flow: (value) => (typeof value === "string" ? formatFlow(parseFlow(value)) : undefined) },
  dom: { view: oneOf(DOM_VIEWS), strip: bool, quick: bool },
  positions: { tab: oneOf(BOTTOM_TABS) },
  xray: { view: oneOf(["xray", "tape"]) },
  pulse: { view: oneOf(["pulse", "perp", "news"]) },
};

/** The workspace as a file carries it: the tree as the page reads it, each panel with the state of the list above and nothing more. */
function fileWorkspace(raw: Record<string, unknown>): Record<string, unknown> {
  const captured = captureWorkspace(parseWorkspace(raw));
  const panels = captured.panels;
  if (!isObject(panels)) return captured;
  const kept: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(panels)) {
    if (!isObject(entry) || !isPanelKind(entry.kind)) continue;
    const out: Record<string, unknown> = { kind: entry.kind };
    for (const [key, valid] of Object.entries(PANEL_STATE[entry.kind] ?? {})) {
      const value = valid(entry[key]);
      if (value !== undefined) out[key] = value;
    }
    kept[id] = out;
  }
  return { ...captured, panels: kept };
}

/** How many parts a stored tree has and how deep it goes, counted without recursion limits of its own (a hostile tree is not walked past the bounds). */
function treeSize(root: unknown): { nodes: number; depth: number } {
  let nodes = 0;
  let depth = 0;
  const todo: { node: unknown; level: number }[] = [{ node: root, level: 0 }];
  while (todo.length > 0) {
    const { node, level } = todo.pop() as { node: unknown; level: number };
    if (!isObject(node)) continue;
    nodes += 1;
    depth = Math.max(depth, level);
    if (nodes > WORKSPACE_MAX_NODES || level > WORKSPACE_MAX_DEPTH) return { nodes, depth };
    if (node.type === "split" && Array.isArray(node.children)) for (const child of node.children) todo.push({ node: child, level: level + 1 });
  }
  return { nodes, depth };
}

/** What a workspace of a file holds that this desk will not take: a panel of a kind it does not have, a damaged entry. `problem`: the tree is bigger than the page reads. */
function workspaceReport(raw: Record<string, unknown>): { notes: string[]; problem: string | null } {
  const notes: string[] = [];
  const entries = isObject(raw.panels) ? Object.entries(raw.panels) : [];
  for (const [id, entry] of entries) {
    if (!isObject(entry)) notes.push(`panel ${quoted(id)} is not a panel entry: left out`);
    else if (typeof entry.kind !== "string") notes.push(`panel ${quoted(id)} has no kind: left out`);
    else if (!isPanelKind(entry.kind)) notes.push(`panel ${quoted(id)} is a ${quoted(entry.kind)} panel, a kind this KERF does not have: left out`);
    else if (!/^[a-z][a-z0-9-]{0,23}$/.test(id)) notes.push(`panel ${quoted(id)} has an id this KERF does not take: left out`);
  }
  if (raw.root === null || raw.root === undefined) return { notes, problem: null };
  const size = treeSize(raw.root);
  if (size.nodes > WORKSPACE_MAX_NODES) return { notes, problem: `its workspace has more than ${WORKSPACE_MAX_NODES} parts` };
  if (size.depth > WORKSPACE_MAX_DEPTH) return { notes, problem: `its workspace nests deeper than ${WORKSPACE_MAX_DEPTH} levels` };
  return { notes: notes.length > 8 ? [...notes.slice(0, 8), `and ${notes.length - 8} more panels of the file left out`] : notes, problem: null };
}

/** The names of the scripts of a layout, chart by chart: from the scripts of a stored layout (1.2.2 files carried them whole) or from the names of a file of this version. */
function scriptNamesOf(layout: StoredLayout, raw: Record<string, unknown>): string[][] {
  const out: string[][] = [[], [], [], []];
  const scripts = layout.charts?.scripts;
  if (scripts) scripts.forEach((list, chart) => chart < 4 && out[chart].push(...list.map((script) => script.name)));
  const charts = isObject(raw.charts) ? raw.charts : null;
  const named = charts && Array.isArray(charts.script_names) ? charts.script_names : null;
  if (named && !scripts) {
    named.slice(0, 4).forEach((list, chart) => {
      if (!Array.isArray(list)) return;
      for (const name of list.slice(0, 4)) if (typeof name === "string" && name.length <= 80) out[chart].push(name.replace(CONTROLS, "").replace(FORMATTING, "").trim());
    });
  }
  return out.map((list) => list.filter((name) => name !== ""));
}

export type FileLayoutResult = { ok: true; layout: Record<string, unknown>; notes: string[]; scripts: string[][] } | { ok: false; error: string };

/**
 * A stored layout (or one read from a file) as a file carries it. Every field is read through `readLayout` and written again from
 * the allow-list; scripts are reduced to their names (`scripts: "names"`, for a file going out) or left out (`"drop"`, for a file
 * coming in: code is never taken from a file). `notes` say what the layout holds that was left out.
 */
export function fileLayout(raw: unknown, options: { scripts: "names" | "drop" }): FileLayoutResult {
  const read = readLayout(raw);
  if (!read.ok) return read;
  const { layout } = read;
  const source = isObject(raw) ? raw : {};
  const notes: string[] = [];
  const out: Record<string, unknown> = { v: layout.v };
  if (layout.tab) out.tab = layout.tab;
  if (layout.coin) out.coin = layout.coin;
  if (layout.cockpit) out.cockpit = layout.cockpit;
  const scripts = scriptNamesOf(layout, source);
  const named = scripts.some((list) => list.length > 0);
  if (layout.charts) {
    const { scripts: _code, ...charts } = layout.charts;
    out.charts = { ...charts, ...(options.scripts === "names" && named ? { script_names: scripts } : {}) };
  }
  if (layout.bottom) out.bottom = layout.bottom;
  if (layout.market) out.market = layout.market;
  if (layout.dom) out.dom = layout.dom;
  if (layout.look) out.look = layout.look;
  if (layout.v === 2 && isObject(source.workspace)) {
    const report = workspaceReport(source.workspace);
    if (report.problem) return { ok: false, error: report.problem };
    notes.push(...report.notes);
    if (layout.workspace) out.workspace = fileWorkspace(layout.workspace);
  }
  if (options.scripts === "drop" && named) {
    const list = scripts.flatMap((names, chart) => names.map((name) => `${quoted(name)} (chart ${chart + 1})`));
    notes.push(`scripts named in the file are not taken (${list.slice(0, 6).join(", ")}${list.length > 6 ? `, and ${list.length - 6} more` : ""}): a layout file holds names, never script code`);
  }
  const clean = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
  return { ok: true, layout: clean, notes, scripts };
}

// ---------------------------------------------------------------------------------------------
// drawings

const MARKET_KEY = /^[A-Za-z0-9@:._/+-]{1,40}$/;
const DRAWING_ID = /^[A-Za-z0-9_-]{1,40}$/;
const NEVER_A_KEY = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A drawing as a file carries it, or null when it stays home: an R:R box carries the risk the person sizes it by (a size), and the alerts a
 * drawing is linked to are numbers of this desk's own list. Everything else of a drawing is its price levels, its look and a note's text.
 */
export function fileDrawing(drawing: Drawing): Drawing | null {
  if (drawing.kind === "long" || drawing.kind === "short") return null;
  if (!DRAWING_ID.test(drawing.id)) return null;
  const { alerts: _alerts, ...rest } = drawing;
  const out: Drawing = { ...rest };
  if (out.text !== undefined) out.text = out.text.replace(CONTROLS, " ").replace(FORMATTING, "");
  return out;
}

/** The drawings of the markets a file goes out with, read from what this desk keeps: at most MAX_FILE_MARKETS markets, MAX_DRAWINGS each, none for a market with nothing carried. */
export function fileDrawingsFrom(entries: readonly { coin: string; drawings: readonly Drawing[] }[]): FileDrawings {
  const out: FileDrawings = Object.create(null) as FileDrawings;
  for (const { coin, drawings } of entries) {
    if (Object.keys(out).length >= MAX_FILE_MARKETS) break;
    if (!MARKET_KEY.test(coin) || NEVER_A_KEY.has(coin) || coin in out) continue;
    const kept = drawings.map(fileDrawing).filter((drawing): drawing is Drawing => drawing !== null);
    if (kept.length > 0) out[coin] = kept.slice(-MAX_DRAWINGS);
  }
  return out;
}

export const drawingCount = (drawings: FileDrawings | null | undefined): number => (drawings ? Object.values(drawings).reduce((sum, list) => sum + list.length, 0) : 0);

/** The drawings of a file, read leniently from the allow-list (a drawing that is not one is dropped, R:R boxes are not taken, a market name that is not one is skipped). null: the file has none. */
export function readFileDrawings(raw: unknown): { drawings: FileDrawings | null; notes: string[] } {
  if (raw === undefined) return { drawings: null, notes: [] };
  if (!isObject(raw)) return { drawings: null, notes: ["the drawings of the file are not a list of markets: left out"] };
  const notes: string[] = [];
  const out: FileDrawings = Object.create(null) as FileDrawings;
  let boxes = 0;
  let lost = 0;
  let markets = 0;
  for (const [coin, list] of Object.entries(raw)) {
    if (!MARKET_KEY.test(coin) || NEVER_A_KEY.has(coin) || !Array.isArray(list)) {
      lost += 1;
      continue;
    }
    markets += 1;
    if (markets > MAX_FILE_MARKETS) {
      notes.push(`the file holds drawings of more than ${MAX_FILE_MARKETS} markets: the rest are left out`);
      break;
    }
    const head = list.slice(0, MAX_DRAWINGS * 2);
    boxes += head.filter((item) => isObject(item) && (item.kind === "long" || item.kind === "short")).length;
    const parsed = parseDrawings(JSON.stringify(head.filter((item) => !(isObject(item) && (item.kind === "long" || item.kind === "short")))));
    const kept = parsed.map(fileDrawing).filter((drawing): drawing is Drawing => drawing !== null);
    lost += parsed.length - kept.length;
    if (kept.length > 0) out[coin] = kept.slice(-MAX_DRAWINGS);
  }
  if (boxes > 0) notes.push(`${boxes} R:R box${boxes === 1 ? "" : "es"} of the file ${boxes === 1 ? "is" : "are"} not taken: a box carries the risk it is sized by`);
  if (lost > 0) notes.push(`${lost} drawing${lost === 1 ? "" : "s"} or market name${lost === 1 ? "" : "s"} of the file could not be read: left out`);
  return { drawings: Object.keys(out).length > 0 ? out : null, notes };
}

// ---------------------------------------------------------------------------------------------
// the theme

const COLOUR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
const TOKEN = /^[a-z][a-z0-9-]{0,39}$/;
const FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} -]{0,39}$/u;
const GENERIC = ["monospace", "sans-serif", "system-ui"];
const WEIGHTS = [300, 400, 500, 600, 700, 800];
const round2 = (value: number) => Math.round(value * 100) / 100;

function text60(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = Array.from(value.replace(CONTROLS, "").replace(FORMATTING, "").trim()).slice(0, 60).join("");
  return clean === "" ? undefined : clean;
}

function colours(raw: unknown, lost: { n: number }): Record<string, string> | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= 128) {
      lost.n += 1;
      continue;
    }
    const colour = typeof value === "string" ? value.toLowerCase() : "";
    if (TOKEN.test(name) && !NEVER_A_KEY.has(name) && COLOUR.test(colour)) out[name] = colour;
    else lost.n += 1;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function ranged(value: unknown, lo: number, hi: number, lost: { n: number }): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi) return round2(value);
  lost.n += 1;
  return undefined;
}

/**
 * A theme of a file reduced to what the core's own validator takes: colours `#rrggbb` or `#rrggbbaa` under plain token names, fonts as lists of
 * plain names, numbers inside their bounds, flags. A background image is never carried (it is a file of the config folder, which does not
 * travel). The core validates it again when it is posted. null: nothing in it is a theme value.
 */
export function cleanTheme(raw: unknown): { theme: ThemeFile | null; lost: number } {
  const lost = { n: 0 };
  if (!isObject(raw)) return { theme: null, lost: raw === undefined ? 0 : 1 };
  const theme: ThemeFile = {};
  const name = text60(raw.name);
  if (name) theme.name = name;
  const author = text60(raw.author);
  if (author) theme.author = author;
  const base = colours(raw.colors, lost);
  if (base) theme.colors = base;
  const chart = colours(raw.chart, lost);
  if (chart) theme.chart = chart;
  if (isObject(raw.fonts)) {
    const fonts: NonNullable<ThemeFile["fonts"]> = {};
    for (const role of ["numbers", "labels", "headings"] as const) {
      const entry = raw.fonts[role];
      if (!isObject(entry)) continue;
      const font: ThemeFont = {};
      if (Array.isArray(entry.family)) {
        const names = entry.family.slice(0, 4).filter((item): item is string => typeof item === "string" && (GENERIC.includes(item) || FONT_NAME.test(item)));
        if (names.length > 0) font.family = names;
        if (names.length !== entry.family.length) lost.n += 1;
      }
      const size = ranged(entry.size_px, 9, 20, lost);
      if (size !== undefined) font.size_px = size;
      if (typeof entry.weight === "number" && WEIGHTS.includes(entry.weight)) font.weight = entry.weight;
      else if (entry.weight !== undefined) lost.n += 1;
      if (Object.keys(font).length > 0) fonts[role] = font;
    }
    if (Object.keys(fonts).length > 0) theme.fonts = fonts;
  }
  if (isObject(raw.shape)) {
    const shape: NonNullable<ThemeFile["shape"]> = {};
    const card = ranged(raw.shape.radius_card_px, 0, 16, lost);
    if (card !== undefined) shape.radius_card_px = card;
    const control = ranged(raw.shape.radius_control_px, 0, 16, lost);
    if (control !== undefined) shape.radius_control_px = control;
    const gap = ranged(raw.shape.gap_px, 0, 16, lost);
    if (gap !== undefined) shape.gap_px = gap;
    if (Object.keys(shape).length > 0) theme.shape = shape;
  }
  if (isObject(raw.borders)) {
    const borders: NonNullable<ThemeFile["borders"]> = {};
    const width = ranged(raw.borders.width_px, 0, 3, lost);
    if (width !== undefined) borders.width_px = width;
    if (typeof raw.borders.color === "string" && COLOUR.test(raw.borders.color.toLowerCase())) borders.color = raw.borders.color.toLowerCase();
    else if (raw.borders.color !== undefined) lost.n += 1;
    const gradient = raw.borders.gradient;
    if (Array.isArray(gradient) && gradient.length === 2 && gradient.every((item) => typeof item === "string" && COLOUR.test(item.toLowerCase()))) borders.gradient = [(gradient[0] as string).toLowerCase(), (gradient[1] as string).toLowerCase()];
    else if (gradient !== undefined) lost.n += 1;
    if (Object.keys(borders).length > 0) theme.borders = borders;
  }
  if (isObject(raw.panels)) {
    const opacity = ranged(raw.panels.opacity, 0.5, 1, lost);
    if (opacity !== undefined) theme.panels = { opacity };
  }
  if (isObject(raw.background)) {
    const background: NonNullable<ThemeFile["background"]> = {};
    const dim = ranged(raw.background.dim, 0, 0.95, lost);
    if (dim !== undefined) background.dim = dim;
    const blur = ranged(raw.background.blur_px, 0, 24, lost);
    if (blur !== undefined) background.blur_px = blur;
    if (Object.keys(background).length > 0) theme.background = background;
  }
  if (isObject(raw.effects)) {
    const effects: NonNullable<ThemeFile["effects"]> = {};
    if (typeof raw.effects.animations === "boolean") effects.animations = raw.effects.animations;
    if (typeof raw.effects.price_flash === "boolean") effects.price_flash = raw.effects.price_flash;
    if (Object.keys(effects).length > 0) theme.effects = effects;
  }
  const empty = Object.keys(theme).length === 0;
  if (!empty && new TextEncoder().encode(JSON.stringify(theme)).length > MAX_THEME_BYTES) return { theme: null, lost: lost.n + 1 };
  return { theme: empty ? null : JSON.parse(JSON.stringify(theme)), lost: lost.n };
}

/** What a theme is, in a line the review shows before it is applied. */
export function themeSummary(theme: ThemeFile): string {
  const colourCount = Object.keys(theme.colors ?? {}).length + Object.keys(theme.chart ?? {}).length;
  const parts = [
    theme.name ? `${quoted(theme.name)}${theme.author ? ` by ${quoted(theme.author)}` : ""}` : "an unnamed theme",
    `${colourCount} colour${colourCount === 1 ? "" : "s"}`,
    ...(theme.fonts ? [`fonts for ${Object.keys(theme.fonts).join(", ")}`] : []),
    ...(theme.shape ? ["shape"] : []),
    ...(theme.borders ? ["borders"] : []),
    ...(theme.panels ? ["panel opacity"] : []),
    ...(theme.background ? ["background dim and blur"] : []),
    ...(theme.effects ? ["effects"] : []),
  ];
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------------------------
// going out

/** What goes out beside the layouts, when the person asked for it. */
export interface FileExtras {
  drawings?: FileDrawings | null;
  theme?: ThemeFile | null;
}

/** The layouts as a file would carry them (each from the allow-list), and why any was left out. */
export function exportable(items: readonly { name: string; layout: Record<string, unknown> }[]): { items: FileLayout[]; left: string[] } {
  const out: FileLayout[] = [];
  const left: string[] = [];
  for (const item of items) {
    const made = fileLayout(item.layout, { scripts: "names" });
    if (made.ok) out.push({ name: item.name, layout: made.layout });
    else left.push(`${quoted(item.name)}: ${made.error}`);
  }
  return { items: out, left };
}

/** The file for these layouts, as the core keeps them but written from the allow-list. */
export function buildFile(items: readonly { name: string; layout: Record<string, unknown> }[], now: number, extras: FileExtras = {}): LayoutsFile {
  const file: LayoutsFile = { kerf_layouts: FILE_FORMAT, exported_ms: now, layouts: exportable(items).items };
  if (extras.drawings && Object.keys(extras.drawings).length > 0) file.drawings = extras.drawings;
  if (extras.theme && Object.keys(extras.theme).length > 0) file.theme = extras.theme;
  return file;
}

export function fileText(file: LayoutsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** A file name for an export: the layout's own name for one layout, the date for all. Letters, digits and dashes only. */
export function fileNameFor(items: readonly { name: string }[], now: number): string {
  const day = new Date(now).toISOString().slice(0, 10);
  if (items.length === 1) {
    const slug = items[0].name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return `kerf-layout-${slug || "layout"}.json`;
  }
  return `kerf-layouts-${day}.json`;
}

// ---------------------------------------------------------------------------------------------
// coming in

export type ImportRead =
  | {
      ok: true;
      items: FileLayout[];
      /** layouts of the file that are left out, with the reason */
      skipped: string[];
      /** what a layout that is taken leaves out of itself: panels this desk does not have, scripts */
      notes: string[];
      /** the drawings of the file (null: none) and what of them is left out */
      drawings: FileDrawings | null;
      drawingNotes: string[];
      /** the theme of the file (null: none) and what of it is left out */
      theme: ThemeFile | null;
      themeNotes: string[];
    }
  | { ok: false; error: string };

/** The deepest nesting of the brackets of a JSON text, counted without parsing it; stops counting past `limit`. */
export function jsonDepth(text: string, limit: number): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i += 1;
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) {
      depth += 1;
      if (depth > deepest) {
        deepest = depth;
        if (deepest > limit) return deepest;
      }
    } else if (c === 125 || c === 93) depth -= 1;
  }
  return deepest;
}

/** What a file says, or why it is not a layouts file. */
export function readImport(text: string): ImportRead {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes === 0) return { ok: false, error: "this file is empty" };
  if (bytes > MAX_FILE_BYTES) return { ok: false, error: `this file is ${bytes} bytes; the saved layouts hold at most ${MAX_FILE_BYTES} together` };
  // the nesting is counted before the text is parsed: a file of a million brackets is refused, not built
  if (jsonDepth(text, MAX_JSON_DEPTH) > MAX_JSON_DEPTH) return { ok: false, error: `this file nests deeper than ${MAX_JSON_DEPTH} levels: it is not a KERF layouts file` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `this file is not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!isObject(raw)) return { ok: false, error: "this file is not a KERF layouts file: it is not a JSON object" };
  if (!("kerf_layouts" in raw)) return { ok: false, error: 'this file is not a KERF layouts file: it has no "kerf_layouts" mark' };
  const format = raw.kerf_layouts;
  if (typeof format !== "number" || !Number.isInteger(format) || format < 1) return { ok: false, error: 'this file is not a KERF layouts file: its "kerf_layouts" mark is not a version' };
  if (format > FILE_FORMAT) return { ok: false, error: `this file was exported by a newer KERF (format ${format}); this one reads format ${FILE_FORMAT}` };
  if (!Array.isArray(raw.layouts)) return { ok: false, error: 'this file has no "layouts" list' };
  if (raw.layouts.length === 0) return { ok: false, error: "this file holds no layouts" };
  if (raw.layouts.length > MAX_FILE_LAYOUTS) return { ok: false, error: `this file holds ${raw.layouts.length} layouts; one file holds at most ${MAX_FILE_LAYOUTS}` };
  const items: FileLayout[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];
  raw.layouts.forEach((entry, i) => {
    const where = `layout ${i + 1}`;
    if (!isObject(entry) || typeof entry.name !== "string") {
      skipped.push(`${where}: it has no name`);
      return;
    }
    const name = cleanName(entry.name);
    const problem = nameProblem(name);
    if (problem) {
      skipped.push(`${where}: ${problem}`);
      return;
    }
    if (!isObject(entry.layout)) {
      skipped.push(`${quoted(name)}: it holds no layout object`);
      return;
    }
    // the size of the layout as the file has it is bounded before anything is built from it
    const given = layoutBytes(entry.layout);
    if (given > MAX_LAYOUT_BYTES) {
      skipped.push(`${quoted(name)}: this layout is ${given} bytes; a layout holds at most ${MAX_LAYOUT_BYTES}`);
      return;
    }
    // what is kept is what the allow-list makes of the layout, never the object of the file
    const made = fileLayout(entry.layout, { scripts: "drop" });
    if (!made.ok) {
      skipped.push(`${quoted(name)}: ${made.error}`);
      return;
    }
    if (items.some((item) => sameName(item.name, name))) {
      skipped.push(`${quoted(name)}: the file has a layout of that name already`);
      return;
    }
    items.push({ name, layout: made.layout });
    for (const line of made.notes) notes.push(`${quoted(name)}: ${line}`);
  });
  if (items.length === 0) return { ok: false, error: `no layout in this file can be used: ${skipped[0]}` };
  const drawn = readFileDrawings(raw.drawings);
  const themed = raw.theme === undefined ? { theme: null, lost: 0 } : cleanTheme(raw.theme);
  const themeNotes = themed.lost > 0 ? [`${themed.lost} value${themed.lost === 1 ? "" : "s"} of the theme are not taken (out of range, not a colour, or a file name): left out`] : [];
  if (raw.theme !== undefined && themed.theme === null) themeNotes.push("the theme of the file holds nothing this KERF can use");
  return { ok: true, items, skipped, notes, drawings: drawn.drawings, drawingNotes: drawn.notes, theme: themed.theme, themeNotes };
}

export interface ImportPlanItem extends FileLayout {
  /** the saved layout of that name it replaces, in the spelling the core keeps it in; null for a new one */
  replaces: string | null;
}

export interface ImportPlan {
  items: ImportPlanItem[];
  /** why the whole file cannot be saved (the core's words), null when it can */
  problem: string | null;
}

/** What importing `items` does to the layouts saved now: which are new, which replace one, and whether it fits. */
export function planImport(items: readonly FileLayout[], saved: readonly { name: string; layout?: unknown }[]): ImportPlan {
  const plan = items.map((item) => ({ ...item, replaces: findSaved(saved, item.name)?.name ?? null }));
  const kept = saved.filter((entry) => !items.some((item) => sameName(item.name, entry.name)));
  const total = savedBytes(kept) + savedBytes(items);
  return { items: plan, problem: total > MAX_FILE_BYTES ? fileProblem(total) : null };
}

/** A name for a copy of a layout: "Name copy", "Name copy 2"... (at most 40 characters, not taken). */
export function copyName(name: string, saved: readonly { name: string }[]): string {
  const base = cleanName(name);
  for (let n = 1; n < 1000; n += 1) {
    const suffix = n === 1 ? " copy" : ` copy ${n}`;
    const room = Array.from(base).slice(0, 40 - suffix.length).join("").trimEnd();
    const candidate = `${room}${suffix}`;
    if (!findSaved(saved, candidate)) return candidate;
  }
  return `${Array.from(base).slice(0, 30).join("")} ${Date.now()}`.slice(0, 40);
}
