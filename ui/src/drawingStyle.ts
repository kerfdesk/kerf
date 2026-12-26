// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// How a drawing looks: its color, width, dash and whether it carries its labels, the named
// templates a user saves for them and the default each tool starts from. A drawing keeps only what
// it changes from its tool's look, so a default changed later reaches every drawing that did not
// choose its own. No DOM and no React in here (the storage is passed in), so it is tested on its own
// (tests/drawing-style.test.mjs).

import type { DrawingKind } from "./drawings.ts";
import { DRAWING_BASE_COLOR, DRAWING_SWATCHES, DRAWING_TOOL_COLORS } from "./theme/palette.ts";

export type DashName = "solid" | "dashed" | "dotted";

export interface DrawStyle {
  color: string;
  /** line width, px */
  width: number;
  dash: DashName;
  /** the labels a drawing writes on itself: price tags, levels, the numbers of an R:R box */
  label: boolean;
}

/** The muted tones a drawing can take (src/theme/palette.ts: a drawing keeps the colour it was drawn in, so these are data, not a theme's). */
export const STYLE_COLORS: readonly { name: string; color: string }[] = DRAWING_SWATCHES;

export const STYLE_WIDTHS: readonly number[] = [1, 2, 3, 4];
export const DASHES: readonly DashName[] = ["solid", "dashed", "dotted"];

export const BASE_STYLE: DrawStyle = { color: DRAWING_BASE_COLOR, width: 1, dash: "solid", label: true };

/** What a tool looks like before anything is chosen. */
const TOOL_STYLE: Partial<Record<DrawingKind, Partial<DrawStyle>>> = {
  rect: { width: 1 },
  fib: { color: DRAWING_TOOL_COLORS.fib },
  fibext: { color: DRAWING_TOOL_COLORS.fibext },
  channel: { color: DRAWING_TOOL_COLORS.channel },
  note: { color: DRAWING_TOOL_COLORS.note },
};

/** The most templates kept; the oldest go first. */
export const MAX_TEMPLATES = 12;
export const MAX_TEMPLATE_NAME = 24;

const COLOR = /^#[0-9a-f]{6}$/i;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The parts of a stored style that are a style; null when nothing in it is. */
export function parseStyle(raw: unknown): Partial<DrawStyle> | null {
  if (!isObject(raw)) return null;
  const out: Partial<DrawStyle> = {};
  if (typeof raw.color === "string" && COLOR.test(raw.color)) out.color = raw.color.toLowerCase();
  if (typeof raw.width === "number" && STYLE_WIDTHS.includes(raw.width)) out.width = raw.width;
  if (typeof raw.dash === "string" && (DASHES as readonly string[]).includes(raw.dash)) out.dash = raw.dash as DashName;
  if (typeof raw.label === "boolean") out.label = raw.label;
  return Object.keys(out).length > 0 ? out : null;
}

/** A style as it is stored: the parts that were chosen, in a fixed order. */
export function cleanStyle(style: Partial<DrawStyle> | null | undefined): Partial<DrawStyle> | undefined {
  const parsed = parseStyle(style);
  if (!parsed) return undefined;
  const out: Partial<DrawStyle> = {};
  if (parsed.color !== undefined) out.color = parsed.color;
  if (parsed.width !== undefined) out.width = parsed.width;
  if (parsed.dash !== undefined) out.dash = parsed.dash;
  if (parsed.label !== undefined) out.label = parsed.label;
  return out;
}

export interface StyleTemplate {
  name: string;
  style: DrawStyle;
}

/** The templates and the defaults the user kept. */
export interface StyleBook {
  templates: StyleTemplate[];
  /** the look a tool starts from, where the user chose one */
  defaults: Partial<Record<DrawingKind, DrawStyle>>;
}

export const EMPTY_BOOK: StyleBook = { templates: [], defaults: {} };

const KINDS: readonly DrawingKind[] = ["hline", "trend", "rect", "fib", "fibext", "channel", "note", "long", "short"];

/** The whole of a style: what is not given comes from `base`. */
export function fullStyle(style: Partial<DrawStyle> | null | undefined, base: DrawStyle = BASE_STYLE): DrawStyle {
  return { color: style?.color ?? base.color, width: style?.width ?? base.width, dash: style?.dash ?? base.dash, label: style?.label ?? base.label };
}

/** What a tool starts from: the user's default for it, else the tool's own look. */
export function toolStyle(kind: DrawingKind, book: StyleBook = EMPTY_BOOK): DrawStyle {
  return book.defaults[kind] ?? fullStyle(TOOL_STYLE[kind]);
}

/** The look of a drawing: its own choices over what its tool starts from. */
export function resolveStyle(kind: DrawingKind, own: Partial<DrawStyle> | null | undefined, book: StyleBook = EMPTY_BOOK): DrawStyle {
  return fullStyle(own, toolStyle(kind, book));
}

/** The dash of a line, in px, for a canvas. */
export function dashArray(dash: DashName, width: number): number[] {
  if (dash === "dashed") return [6 + width, 4];
  if (dash === "dotted") return [1, 2 + width];
  return [];
}

/** Why a template cannot take this name; null when it can. */
export function templateNameProblem(name: string): string | null {
  const clean = name.trim();
  if (clean === "") return "give the template a name";
  if (Array.from(clean).length > MAX_TEMPLATE_NAME) return `a name is at most ${MAX_TEMPLATE_NAME} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(clean)) return "no control characters in a name";
  return null;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The book with a template saved under `name`: one of that name (letter case aside) is replaced. */
export function saveTemplate(book: StyleBook, name: string, style: DrawStyle): StyleBook {
  const clean = name.trim();
  const rest = book.templates.filter((template) => !sameName(template.name, clean));
  return { ...book, templates: [...rest, { name: clean, style: fullStyle(style) }].slice(-MAX_TEMPLATES) };
}

export function removeTemplate(book: StyleBook, name: string): StyleBook {
  return { ...book, templates: book.templates.filter((template) => !sameName(template.name, name)) };
}

export function findTemplate(book: StyleBook, name: string): StyleTemplate | undefined {
  return book.templates.find((template) => sameName(template.name, name));
}

/** The book with `style` as what `kind` starts from (null: back to the tool's own look). */
export function setDefault(book: StyleBook, kind: DrawingKind, style: DrawStyle | null): StyleBook {
  const defaults = { ...book.defaults };
  if (style) defaults[kind] = fullStyle(style);
  else delete defaults[kind];
  return { ...book, defaults };
}

/** The book as stored; whatever does not read as a template or a default is left out. */
export function parseBook(text: string | null | undefined): StyleBook {
  let raw: unknown;
  try {
    raw = JSON.parse(text || "null");
  } catch {
    return EMPTY_BOOK;
  }
  if (!isObject(raw)) return EMPTY_BOOK;
  const templates: StyleTemplate[] = [];
  if (Array.isArray(raw.templates)) {
    for (const item of raw.templates) {
      if (!isObject(item) || typeof item.name !== "string" || templateNameProblem(item.name) !== null) continue;
      const style = parseStyle(item.style);
      if (!style || templates.some((template) => sameName(template.name, String(item.name)))) continue;
      templates.push({ name: item.name.trim(), style: fullStyle(style) });
    }
  }
  const defaults: Partial<Record<DrawingKind, DrawStyle>> = {};
  if (isObject(raw.defaults)) {
    for (const kind of KINDS) {
      const style = parseStyle(raw.defaults[kind]);
      if (style) defaults[kind] = fullStyle(style);
    }
  }
  if (templates.length === 0 && Object.keys(defaults).length === 0) return EMPTY_BOOK;
  return { templates: templates.slice(-MAX_TEMPLATES), defaults };
}

export function formatBook(book: StyleBook): string {
  if (book.templates.length === 0 && Object.keys(book.defaults).length === 0) return "";
  return JSON.stringify({ templates: book.templates, defaults: book.defaults });
}
