// v1.2.3: a switch (`role="switch"`) is a click target of 24 px at the least, the whole row of it: the track and the words (design review DR-23, the control scale). The desk has
// one switch with words, `Toggle` (src/components/ui.tsx), and a few that stand without words of their own or look otherwise on purpose. A new hand-made `role="switch"`
// anywhere else fails here, and so does one of the allowed ones that lost its 24 px class (`target-sm`, or `btn-sm` for a button of the scale). What truly cannot be a Toggle goes
// on the list below with its reason and its count; a stale entry fails too. The live page (tests/v123-control-scale.test.mjs) measures what the classes promise.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : /\.(tsx|ts)$/.test(name) ? [path.join(dir, name)] : []));
/** the source with its comments blanked (a comment may say the word), the length and the lines kept */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/.*$/gm, (m, head) => head + " ".repeat(m.length - head.length));

/** Where a switch is made by hand: a JSX attribute, an object of props, an assignment, `setAttribute`. A comparison or a selector (`[role='switch']`) is not one. */
const RAW = [/(?<!\[)\brole\s*=\s*\{?\s*["']switch["']/, /\brole\s*:\s*["']switch["']/, /\.role\s*=\s*["']switch["']/, /setAttribute\(\s*["']role["']\s*,\s*["']switch["']/];

/** The classes that make a switch's element 24 px high: the small target, or a button of the scale (`btn-sm`). */
const TALL = /(^|[\s"'`])(target-sm|btn-sm)(?=$|[\s"'`])/;

/**
 * Files that make a switch by hand, how many, and why. The primitive is `Toggle`; the rest are switches that stand without words of their own (the card or the row names them),
 * or are a button that says On / Off, or are drawn as a word inside the track. Each one takes its height from `target-sm` or `btn-sm`.
 */
const ALLOW = new Map([
  ["components/ui.tsx", { count: 1, reason: "the primitive: Toggle, a track and its words in one 24 px row" }],
  ["components/setup/shared.tsx", { count: 1, reason: "Setup's own switch for the right side of a card: no words, the card's name is its name" }],
  ["components/header/DeskHealth.tsx", { count: 1, reason: "the switch of a Desk Health row: the row's words name it" }],
  ["components/HotkeyEditor.tsx", { count: 1, reason: "the Execution hotkeys switch: one element with a stable name and a description, the words are the card's" }],
  ["components/RulesTab.tsx", { count: 1, reason: "a rule's On / Off: a button of the scale that says its state in words" }],
  ["components/CopyLead.tsx", { count: 2, reason: "the follower's ON / OFF word track in a grid cell, and the group's flatten switch beside its words" }],
  ["components/desk/LayoutMenu.tsx", { count: 1, reason: "Focus mode, a row of the Layout menu: a name, a hint and the kit's track (v1.3.1)" }],
  ["components/workspace/PanelsMenu.tsx", { count: 3, reason: "the switch beside a panel's name, here and hidden, and the row of the windows at start (v1.3.1)" }],
  ["components/trading/ToolsCard.tsx", { count: 4, reason: "tiles of the chart's tools: the row is SwitchLine (trading/menuRows.tsx), told that it is a switch" }],
  ["components/ticket/LeanParts.tsx", { count: 1, reason: "a row of the order: its words at the left, the switch at the right edge" }],
  ["components/bots/Switch.tsx", { count: 1, reason: "the one switch of the Bots screen, a track with its word beside it" }],
  ["components/PositionActions.tsx", { count: 1, reason: "Keep stop, drawn as a tick, in the position row's menu" }],
  ["components/bots/Switch.tsx", { count: 1, reason: "the switch of Bots (Motion, Chaos): a track that is green when on, with its word beside it in the same 24 px button" }],
]);

/** The opening tag that holds `index` of `text`: from the last `<` before it to the first `>` outside quotes and braces (an arrow `=>` inside a brace is not the end). */
export function openingTagAt(text, index) {
  const start = text.lastIndexOf("<", index);
  if (start < 0) return "";
  let depth = 0;
  let quote = "";
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ">" && depth === 0 && text[i - 1] !== "=") return text.slice(start, i + 1);
  }
  return text.slice(start);
}

function found() {
  const sites = [];
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).replace(/\\/g, "/");
    const text = code(readFileSync(file, "utf8"));
    const lines = text.split("\n");
    let offset = 0;
    lines.forEach((line, i) => {
      for (const pattern of RAW) {
        const hit = pattern.exec(line);
        if (hit) sites.push({ rel, line: i + 1, text: line.trim().slice(0, 100), tag: openingTagAt(text, offset + hit.index) });
      }
      offset += line.length + 1;
    });
  }
  return sites;
}

test("no raw switch in the UI: a switch is a Toggle, or one of the listed ones", () => {
  const counts = new Map();
  for (const site of found()) counts.set(site.rel, (counts.get(site.rel) ?? 0) + 1);
  const loose = [];
  for (const site of found()) if (!ALLOW.has(site.rel)) loose.push(`${site.rel}:${site.line}: ${site.text}`);
  assert.deepEqual(loose, [], "use Toggle (src/components/ui.tsx): the row is the 24 px target, the words are clickable, the focus ring is the desk's; or list the file in ALLOW with its reason");
  for (const [rel, entry] of ALLOW) assert.equal(counts.get(rel) ?? 0, entry.count, `${rel} holds ${counts.get(rel) ?? 0} hand-made switches, the list says ${entry.count} (${entry.reason})`);
});

/** Components that are told `role="switch"` and draw the button themselves: the class is on that button, in the file named here. */
const DRAWN_BY = new Map([["SwitchLine", "components/trading/menuRows.tsx"]]);
const drawnTall = (tag) => {
  const file = DRAWN_BY.get(/^<([A-Z]\w*)/.exec(tag)?.[1] ?? "");
  if (!file) return false;
  const text = code(readFileSync(path.join(SRC, file), "utf8"));
  return TALL.test(openingTagAt(text, text.indexOf("role={props.role")));
};

test("every listed switch carries a 24 px class on its own element", () => {
  const short = found().filter((site) => !TALL.test(site.tag) && !drawnTall(site.tag));
  assert.deepEqual(short.map((site) => `${site.rel}:${site.line}: ${site.tag.replace(/\s+/g, " ").slice(0, 120)}`), [], "a switch is `target-sm` (or a `btn-sm` button): its row is the click target, 24 px at the least");
});

test("the scanner sees the ways a switch is made, and ends a tag where the tag ends", () => {
  const sees = (line) => RAW.some((pattern) => pattern.test(line));
  for (const line of ['<button role="switch" aria-checked={on}>', "<span role='switch' />", '<span role={"switch"} />', '{ role: "switch" }', 'el.role = "switch";', 'el.setAttribute("role", "switch");']) assert.ok(sees(line), `should see: ${line}`);
  for (const line of ["querySelector(\"[role='switch']\")", 'role="checkbox"', 'if (el.getAttribute("role") === "switch") return;', "// role=\"switch\""]) assert.ok(!sees(code(line)), `should not see: ${line}`);
  const jsx = `<div><button type="button" role="switch" onClick={() => go(a > b)} className={cx("target-sm flex", on && "x")}>words</button></div>`;
  const tag = openingTagAt(jsx, jsx.indexOf("role="));
  assert.ok(tag.endsWith(`)}>`), tag);
  assert.ok(TALL.test(tag));
  assert.ok(!TALL.test(`<button role="switch" className="flex h-6 items-center">`));
  assert.ok(!TALL.test(`<button role="switch" className="target-smx flex">`), "a class that only starts with the name is not it");
});
