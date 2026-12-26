import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCells } from "../src/chart.ts";
import { FILE_FORMAT, buildFile, copyName, fileNameFor, fileText, planImport, readImport } from "../src/layoutFile.ts";
import { MAX_FILE_BYTES, MAX_LAYOUT_BYTES, captureLayout } from "../src/layouts.ts";
import { presetWorkspace } from "../src/workspaceTree.ts";

const NOW = 1_795_900_000_000;
const view = (extra = {}) => ({ tab: "smart", coin: "BTC", chartMode: "candles", chartLayout: "1", interval: "5m", cells: [], bottomTab: "positions", bottomHeight: "standard", marketTab: "crypto", favorites: false, domView: "dom", ...extra });
// a layout as the page captures it: its charts hold the three cells the page always keeps (a file is written from the allow-list, which reads the cells the way the page does)
const layoutOf = (name) => ({ name, layout: JSON.parse(JSON.stringify(captureLayout(view({ cells: parseCells(""), workspace: presetWorkspace("orderflow") })))) });

test("the file carries the mark, the time and each layout with its name, exactly as the core keeps it", () => {
  const items = [layoutOf("Flow"), layoutOf("Scalp")];
  const file = buildFile(items, NOW);
  assert.deepEqual(Object.keys(file), ["kerf_layouts", "exported_ms", "layouts"]);
  assert.equal(file.kerf_layouts, FILE_FORMAT);
  assert.equal(file.exported_ms, NOW);
  assert.deepEqual(file.layouts, items);
  assert.ok(fileText(file).endsWith("}\n"));
  assert.deepEqual(JSON.parse(fileText(file)), file, "the text is the JSON");
});

test("export then import gives the layouts back, byte for byte", () => {
  const items = [layoutOf("Flow"), layoutOf("\u0416"), { name: "Old", layout: { v: 1, tab: "pairs" } }];
  const read = readImport(fileText(buildFile(items, NOW)));
  assert.equal(read.ok, true);
  assert.deepEqual(read.items, items);
  assert.deepEqual(read.skipped, []);
});

test("file names: the layout's own name for one, the date for all, letters and digits only", () => {
  assert.equal(fileNameFor([{ name: "My Scalp / ETH-BTC!" }], NOW), "kerf-layout-my-scalp-eth-btc.json");
  assert.equal(fileNameFor([{ name: "///" }], NOW), "kerf-layout-layout.json");
  assert.equal(fileNameFor([{ name: "a" }, { name: "b" }], NOW), `kerf-layouts-${new Date(NOW).toISOString().slice(0, 10)}.json`);
  assert.ok(/^[a-z0-9.-]+$/.test(fileNameFor([{ name: "\u041f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440" }], NOW)));
});

test("a file that is not a layouts file is refused, with the reason", () => {
  const refuse = (text, pattern) => {
    const read = readImport(text);
    assert.equal(read.ok, false, text.slice(0, 60));
    assert.match(read.error, pattern, text.slice(0, 60));
  };
  refuse("", /is empty/);
  refuse("{ nope", /not JSON/);
  refuse("[1, 2]", /not a JSON object/);
  refuse("null", /not a JSON object/);
  refuse('"text"', /not a JSON object/);
  refuse(JSON.stringify({ layouts: [] }), /no "kerf_layouts" mark/);
  refuse(JSON.stringify({ kerf_layouts: "1", layouts: [] }), /not a version/);
  refuse(JSON.stringify({ kerf_layouts: 0, layouts: [] }), /not a version/);
  refuse(JSON.stringify({ kerf_layouts: 2, layouts: [] }), /newer KERF \(format 2\); this one reads format 1/);
  refuse(JSON.stringify({ kerf_layouts: 1 }), /no "layouts" list/);
  refuse(JSON.stringify({ kerf_layouts: 1, layouts: {} }), /no "layouts" list/);
  refuse(JSON.stringify({ kerf_layouts: 1, layouts: [] }), /holds no layouts/);
  refuse(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "x", layout: [] }] }), /no layout in this file can be used: "x": it holds no layout object/);
  refuse(JSON.stringify({ kerf_layouts: 1, layouts: [5] }), /no layout in this file can be used: layout 1: it has no name/);
  // a layout of this desk's own: a saved layout's file is not one
  refuse(JSON.stringify({ v: 2, tab: "pairs" }), /no "kerf_layouts" mark/);
  // too big
  const huge = readImport(" ".repeat(MAX_FILE_BYTES + 1));
  assert.equal(huge.ok, false);
  assert.match(huge.error, /16777216/);
});

test("a layout of the file that cannot be used is left out with its reason, and the others are offered", () => {
  const good = layoutOf("Good");
  const file = {
    kerf_layouts: 1,
    exported_ms: NOW,
    layouts: [
      good,
      { name: "", layout: {} },
      { name: "x".repeat(41), layout: { v: 1 } },
      { name: "From the future", layout: { v: 9 } },
      { name: "No version", layout: { tab: "pairs" } },
      { name: "Fat", layout: { v: 2, blob: "x".repeat(MAX_LAYOUT_BYTES) } },
      { name: "GOOD", layout: { v: 1 } },
      { name: "  Spaced  ", layout: { v: 1 } },
    ],
  };
  const read = readImport(JSON.stringify(file));
  assert.equal(read.ok, true);
  assert.deepEqual(read.items.map((item) => item.name), ["Good", "Spaced"], "the names are trimmed");
  assert.equal(read.skipped.length, 6);
  assert.match(read.skipped[0], /^layout 2: give the layout a name$/);
  assert.match(read.skipped[1], /^layout 3: a layout's name is at most 40 characters$/);
  assert.match(read.skipped[2], /^"From the future": this layout was saved by a newer KERF \(format 9\)/);
  assert.match(read.skipped[3], /^"No version": this layout has no version$/);
  assert.match(read.skipped[4], /^"Fat": this layout is \d+ bytes; a layout holds at most 131072$/);
  assert.match(read.skipped[5], /^"GOOD": the file has a layout of that name already$/);
});

test("the plan says which layouts are new and which replace one saved now (letter case aside), and whether the file fits", () => {
  const saved = [
    { name: "Flow", layout: { v: 1 } },
    { name: "Keep", layout: { v: 1 } },
  ];
  const plan = planImport([layoutOf("flow"), layoutOf("Fresh")], saved);
  assert.deepEqual(plan.items.map((item) => [item.name, item.replaces]), [["flow", "Flow"], ["Fresh", null]]);
  assert.equal(plan.problem, null);
  const fat = { name: "Fat", layout: { blob: "x".repeat(MAX_LAYOUT_BYTES - 64) } };
  const crowded = Array.from({ length: Math.floor(MAX_FILE_BYTES / (MAX_LAYOUT_BYTES - 40)) }, (_, i) => ({ name: `f${i}`, layout: fat.layout }));
  const refused = planImport([fat], crowded);
  assert.match(refused.problem, /^the saved layouts would take \d+ bytes; together they hold at most 16777216: remove one before saving another$/);
  // replacing what is already there does not add to the file
  assert.equal(planImport([{ name: "f1", layout: fat.layout }], crowded).problem, null);
});

test("a name for a copy: 'Name copy', then 'Name copy 2', never over 40 characters, never one that is taken", () => {
  assert.equal(copyName("Scalp", []), "Scalp copy");
  assert.equal(copyName("Scalp", [{ name: "scalp copy" }]), "Scalp copy 2");
  assert.equal(copyName("Scalp", [{ name: "Scalp copy" }, { name: "Scalp copy 2" }]), "Scalp copy 3");
  const long = copyName("x".repeat(40), []);
  assert.equal(Array.from(long).length, 40);
  assert.ok(long.endsWith(" copy"));
  assert.notEqual(copyName("x".repeat(40), [{ name: long }]), long);
  assert.ok(Array.from(copyName("\u0439".repeat(40), [])).length <= 40);
});
