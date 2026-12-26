// v1.3.1 (look-131, M-9): the desk asks in its own dialog. "Remove <bot>" asked in the browser's: a grey system box with the page's address
// for a title, the one question of the desk that did not look like the desk (and one a random press could not see or answer). This test reads
// every source file of the page with its comments taken out and finds a call of the browser's confirm, alert or prompt in what is left.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withoutComments } from "./v131-words-core.test.mjs";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** A call of the browser's own dialog: `window.confirm(`, or the bare name; a method of an object (`host.alert(`, `this.confirm(`) is not one. */
const CALL = /(?<![.\w$])(?:(?:window|globalThis|self)\.)?(confirm|alert|prompt)\(/g;
/**
 * The declaration of a method or a function of that name, which is not a call: one with a word before it that only a declaration has
 * (`private confirm(id: string) {`, `private alert(` with its parameters on the next lines), a method with its body (`alert(text) {`),
 * and a signature with the type of what it returns (`alert(level: "info", coin: string): void;`).
 */
const DECLARED = [
  /^\s*(?:(?:private|public|protected|static|async|export|function)\s+)+(?:confirm|alert|prompt)\(/,
  /^\s*(?:confirm|alert|prompt)\([^)]*\)\s*(?::[^{;=]+)?\{\s*$/,
  /^\s*(?:confirm|alert|prompt)\([^)]*\)\s*:[^{;=]+;\s*$/,
];

const calls = (source) =>
  withoutComments(source)
    .split("\n")
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => !DECLARED.some((shape) => shape.test(line)) && [...line.matchAll(CALL)].length > 0);

test("the finder tells a call of the browser's dialog from an object's method and from a declaration", () => {
  const source = [
    'if (!window.confirm("Remove it?")) return;',
    'alert("done");',
    "const name = prompt(`Name`) ?? \"\";",
    'this.host.alert("critical", coin, text);',
    '  alert(level: "info" | "critical", coin: string, message: string): void;',
    "  private confirm(id: string, body: Json): Proposal {",
    "  private alert(",
    "  alert(text) {",
    "      ? this.confirm(match[1], body)",
    "// confirm(\"in a comment\")",
    "const ok = userConfirm(row);",
  ].join("\n");
  assert.deepEqual(calls(source).map(({ index }) => index), [0, 1, 2]);
});

test("no question of the page is the browser's own confirm, alert or prompt", () => {
  const found = [];
  for (const file of files(SRC)) {
    for (const { line, index } of calls(readFileSync(file, "utf8"))) found.push(`${path.relative(SRC, file).replace(/\\/g, "/")}:${index + 1}: ${line.trim().slice(0, 140)}`);
  }
  assert.deepEqual(found, [], `the desk's own dialog (components/header/Modal.tsx) asks instead:\n${found.join("\n")}`);
});
