// v1.2.3 (design review DR-18): the desk has one control for a choice from a list, `Select` (src/components/Select.tsx): a button that opens a themed listbox. The browser's
// own <select> draws a chevron no theme can change, a popup the page cannot style, and a height of its own beside the buttons next to it. A new <select> in src/ fails here.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : /\.(tsx|ts)$/.test(name) ? [path.join(dir, name)] : []));
/** the source with its comments blanked (a comment may say the word), line numbers kept */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/.*$/gm, "$1");

test("no native <select> in the UI", () => {
  const found = [];
  for (const file of walk(SRC)) {
    code(readFileSync(file, "utf8"))
      .split("\n")
      .forEach((line, i) => {
        if (/<select[\s>]|createElement\(\s*["']select["']/.test(line)) found.push(`${path.relative(SRC, file).replace(/\\/g, "/")}:${i + 1}`);
      });
  }
  assert.deepEqual(found, [], "use Select from src/components/Select.tsx");
});
