// The file a layout travels in: one layout or all of them as a JSON file the user keeps, and the
// reading of such a file when it comes back (a picked file or a dropped one). The file is
// `{"kerf_layouts": 1, "exported_ms": ..., "layouts": [{"name": ..., "layout": ...}]}`. Reading checks
// everything before anything is saved: the file is a layouts file of a version this page reads, each
// name is one the core takes, each layout is an object of a version this page reads and fits the
// core's limit, and the whole fits the core's file. A file that is not one is refused with the reason;
// a single layout that cannot be used is left out with its reason and the rest are offered. No DOM and
// no React in here, so it is tested on its own (tests/layout-file.test.mjs). Erasable TypeScript only.

import { MAX_FILE_BYTES, MAX_LAYOUT_BYTES, cleanName, fileProblem, findSaved, layoutBytes, nameProblem, readLayout, sameName, savedBytes } from "./layouts.ts";

/** The version of the file's format. */
export const FILE_FORMAT = 1;

export interface FileLayout {
  name: string;
  layout: Record<string, unknown>;
}

export interface LayoutsFile {
  kerf_layouts: number;
  exported_ms: number;
  layouts: FileLayout[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The file for these layouts, as the core keeps them. */
export function buildFile(items: readonly { name: string; layout: Record<string, unknown> }[], now: number): LayoutsFile {
  return { kerf_layouts: FILE_FORMAT, exported_ms: now, layouts: items.map((item) => ({ name: item.name, layout: item.layout })) };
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

export type ImportRead = { ok: true; items: FileLayout[]; skipped: string[] } | { ok: false; error: string };

const quoted = (name: string) => JSON.stringify(Array.from(name).slice(0, 60).join(""));

/** What a file says, or why it is not a layouts file. */
export function readImport(text: string): ImportRead {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes === 0) return { ok: false, error: "this file is empty" };
  if (bytes > MAX_FILE_BYTES) return { ok: false, error: `this file is ${bytes} bytes; the saved layouts hold at most ${MAX_FILE_BYTES} together` };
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
  const items: FileLayout[] = [];
  const skipped: string[] = [];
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
    const read = readLayout(entry.layout);
    if (!read.ok) {
      skipped.push(`${quoted(name)}: ${read.error}`);
      return;
    }
    const size = layoutBytes(entry.layout);
    if (size > MAX_LAYOUT_BYTES) {
      skipped.push(`${quoted(name)}: this layout is ${size} bytes; a layout holds at most ${MAX_LAYOUT_BYTES}`);
      return;
    }
    if (items.some((item) => sameName(item.name, name))) {
      skipped.push(`${quoted(name)}: the file has a layout of that name already`);
      return;
    }
    items.push({ name, layout: entry.layout });
  });
  if (items.length === 0) return { ok: false, error: `no layout in this file can be used: ${skipped[0]}` };
  return { ok: true, items, skipped };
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
