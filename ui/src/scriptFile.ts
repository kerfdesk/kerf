// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Saved scripts are plain text files, `<name>.kerf`, whose first line says which schema they are
// written in. This reads and writes that line the way the desk's core does (crates/kerf-script,
// crates/kerf/src/scripts.rs). No DOM and no React in here, so it is tested on its own
// (tests/script-file.test.mjs).

export const SCHEMA_VERSION = 1;
export const SCHEMA_LINE = `// schema_version: ${SCHEMA_VERSION}`;
export const MAX_SOURCE_BYTES = 64 * 1024;
export const MAX_NAME_CHARS = 48;
export const EXTENSION = ".kerf";

const SCHEMA_PREFIX = "// schema_version:";

/** `text` without its schema line (and without a byte order mark). */
export function stripSchemaLine(text: string): string {
  const plain = text.startsWith("﻿") ? text.slice(1) : text;
  const newline = plain.indexOf("\n");
  const first = newline < 0 ? plain : plain.slice(0, newline);
  if (!first.trim().startsWith(SCHEMA_PREFIX)) return plain;
  return newline < 0 ? "" : plain.slice(newline + 1);
}

/** The script inside a file's text, or why this desk cannot read the file. */
export function readScriptFile(text: string): { ok: true; source: string; schema: number | null } | { ok: false; error: string } {
  const plain = text.startsWith("﻿") ? text.slice(1) : text;
  const first = (plain.split("\n", 1)[0] ?? "").trim();
  let schema: number | null = null;
  if (first.startsWith(SCHEMA_PREFIX)) {
    const raw = first.slice(SCHEMA_PREFIX.length).trim();
    if (!/^\d+$/.test(raw)) return { ok: false, error: `${JSON.stringify(first)} is not a schema line` };
    schema = Number(raw);
    if (schema > SCHEMA_VERSION) return { ok: false, error: `this file is of schema ${schema}; this desk reads up to ${SCHEMA_VERSION}` };
  }
  const source = stripSchemaLine(plain);
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > MAX_SOURCE_BYTES) return { ok: false, error: `a script is at most ${MAX_SOURCE_BYTES / 1024} KiB` };
  return { ok: true, source, schema };
}

/** The text of a file to save or export: the schema line, then the script. */
export function writeScriptFile(source: string): string {
  return `${SCHEMA_LINE}\n${stripSchemaLine(source)}`;
}

/** The name of a file for a script: `My EMA` is `My EMA.kerf`. */
export function fileNameOf(name: string): string {
  return `${name.trim()}${EXTENSION}`;
}

const RESERVED = ["CON", "PRN", "AUX", "NUL"];

/** Why the desk would refuse a script's name; null when it is fine. The same rules as the core. */
export function scriptNameProblem(name: string): string | null {
  const clean = name.trim();
  const rule = `a script's name is 1-${MAX_NAME_CHARS} letters, digits, spaces, - or _`;
  if (clean === "" || Array.from(clean).length > MAX_NAME_CHARS || !/^[A-Za-z0-9 _-]+$/.test(clean) || clean.startsWith(" ")) return rule;
  const upper = clean.toUpperCase();
  if (RESERVED.includes(upper) || /^(COM|LPT)\d$/.test(upper)) return `${clean} is a name Windows keeps for itself`;
  return null;
}

/** A script's name made from the name of a picked file: the extension off, what a name cannot hold turned into a space. */
export function nameFromFile(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, "").replace(/\.kerf$/i, "");
  const clean = base.replace(/[^A-Za-z0-9 _-]+/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(clean).slice(0, MAX_NAME_CHARS).join("").trim();
}

/** The bytes of a script as the core counts them. */
export function sourceBytes(source: string): number {
  return new TextEncoder().encode(source).length;
}
