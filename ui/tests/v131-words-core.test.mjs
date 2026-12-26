// "The core" is a word of the code. A person at the desk does not know it: the dialog of "Close 50% of all" said "The core also leaves alone a market
// with a passive close or a reverse working on it, and says why" (owner's lead, 23.12). What the screen says names KERF, or says what happens without
// naming who does it. This test reads every source file of the page with its comments taken out and finds the word in what is left: a string, a
// template, the text of an element.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** The source with its comments blanked, line numbers kept: block comments (JSDoc, a JSX comment's inside) and what follows `//` after a space or at a line's start. */
export const withoutComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/.*$/gm, (line, lead) => lead);

const WORD = /\bthe core\b/i;

test("the comment stripper keeps strings and takes comments out", () => {
  const source = ['const a = "the core says"; // the core answers', "/** the core's size */ const b = 1;", "const url = \"https://example.test/the core\";", "{/* the core */}"].join("\n");
  const lines = withoutComments(source).split("\n");
  assert.equal(WORD.test(lines[0]), true, "a string keeps the word");
  assert.equal(lines[0].includes("answers"), false, "the line comment is gone");
  assert.equal(WORD.test(lines[1]), false, "a block comment is gone");
  assert.equal(WORD.test(lines[2]), true, "an address is not a comment");
  assert.equal(WORD.test(lines[3]), false, "a JSX comment is gone");
});

test("nothing the page says names \"the core\": it says KERF, or what happens", () => {
  const found = [];
  for (const file of files(SRC)) {
    const lines = withoutComments(readFileSync(file, "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (WORD.test(line)) found.push(`${path.relative(SRC, file).replaceAll("\\", "/")}:${index + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(found, []);
});
