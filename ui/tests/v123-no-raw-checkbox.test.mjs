// v1.2.3: the desk has one tick-box, `Check` (src/components/Check.tsx): the box, its words and the whole row are one click target, 24 px high at the least (the small control of
// the scale) and 20 px in a row of a dense table. A raw `<input type="checkbox">` is the box alone, 13 px, with the label left to whoever wrote it: that is what six dialogs and
// bars had. A new one in src/ fails here, and so does a hand-made `role="checkbox"`. What truly cannot use the primitive goes on the allow-list below with its reason; a
// stale entry fails too. (A switch, `role="switch"`, is another control: src/components/ui.tsx `Toggle`.)
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : /\.(tsx|ts)$/.test(name) ? [path.join(dir, name)] : []));
/** the source with its comments blanked (a comment may say the word), line numbers kept */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Where a tick-box is made by hand: a JSX attribute, an object of props, an assignment, `setAttribute`, and a made-up ARIA checkbox. A comparison (`el.type === "checkbox"`) is not one. */
const RAW = [/\btype\s*=\s*\{?\s*["']checkbox["']/, /\btype\s*:\s*["']checkbox["']/, /\.type\s*=\s*["']checkbox["']/, /setAttribute\(\s*["']type["']\s*,\s*["']checkbox["']/, /\brole\s*=\s*\{?\s*["']checkbox["']/, /\brole\s*:\s*["']checkbox["']/];

/** Files that may hold a raw checkbox, and why. */
const ALLOW = new Map([["components/Check.tsx", "the primitive: it draws the browser's checkbox inside the row that is the click target"]]);

function found() {
  const hits = [];
  const used = new Set();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).replace(/\\/g, "/");
    code(readFileSync(file, "utf8"))
      .split("\n")
      .forEach((line, i) => {
        if (!RAW.some((pattern) => pattern.test(line))) return;
        if (ALLOW.has(rel)) used.add(rel);
        else hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 110)}`);
      });
  }
  return { hits, used };
}

test("no raw checkbox in the UI: a tick-box is a Check", () => {
  assert.deepEqual(found().hits, [], "use Check from src/components/Check.tsx (the row is the 24 px target, the words are clickable, the focus ring is the desk's)");
});

test("the allow-list is true: every file it names still holds one", () => {
  const { used } = found();
  for (const rel of ALLOW.keys()) assert.ok(used.has(rel), `${rel} is allowed but holds no raw checkbox any more: take it out of the list`);
});

test("the patterns see the ways a checkbox is made, and not a comparison", () => {
  const sees = (line) => RAW.some((pattern) => pattern.test(line));
  for (const line of ['<input type="checkbox" checked={on} />', "<input type='checkbox' />", '<input type={"checkbox"} />', 'h("input", { type: "checkbox" })', 'el.type = "checkbox";', 'el.setAttribute("type", "checkbox");', '<span role="checkbox" aria-checked={on} />', '{ role: "checkbox" }']) assert.ok(sees(line), `should see: ${line}`);
  for (const line of ['if (el.type === "checkbox" || el.type === "radio") continue;', 'role="switch"', '<input type="text" />', "// a checkbox"]) assert.ok(!sees(code(line)), `should not see: ${line}`);
});
