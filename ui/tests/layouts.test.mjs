import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CELLS } from "../src/chart.ts";
import {
  applyLayout,
  captureLayout,
  cleanName,
  findSaved,
  layoutBytes,
  fileProblem,
  LAYOUT_VERSION,
  layoutSummary,
  layoutWorkspace,
  MAX_FILE_BYTES,
  MAX_LAYOUT_BYTES,
  MAX_NAME_CHARS,
  nameProblem,
  PRESETS,
  readLayout,
  renameProblem,
  sameName,
  savedBytes,
  saveProblem,
} from "../src/layouts.ts";
import { CLASSIC, presetWorkspace } from "../src/workspaceTree.ts";

const view = (extra = {}) => ({
  tab: "smart",
  coin: "BTC",
  chartMode: "candles",
  chartLayout: "4",
  interval: "5m",
  cells: [
    { coin: "ETH", interval: "1m" },
    { coin: "", interval: "15m" },
    { coin: "xyz:NVDA", interval: "1h" },
  ],
  bottomTab: "positions",
  bottomHeight: "tall",
  marketTab: "crypto",
  favorites: true,
  domView: "dom",
  ...extra,
});

/** Setters that write what they are given into one record, in call order. */
function recorder() {
  const calls = [];
  const note = (name) => (...args) => calls.push([name, ...args]);
  const set = {
    tab: note("tab"),
    selectMarket: note("selectMarket"),
    chartMode: note("chartMode"),
    chartLayout: note("chartLayout"),
    interval: note("interval"),
    cells: note("cells"),
    bottomTab: note("bottomTab"),
    bottomHeight: note("bottomHeight"),
    marketTab: note("marketTab"),
    favorites: note("favorites"),
    domView: note("domView"),
  };
  return { calls, set };
}

const listed = (...coins) => (coin) => coins.includes(coin);

test("a layout is a versioned object that holds everything the page decides", () => {
  const layout = captureLayout(view());
  assert.equal(layout.v, 1, "without a workspace it is a version 1 layout, as it was");
  assert.equal(LAYOUT_VERSION, 2, "the page reads and writes version 2");
  assert.deepEqual(layout, {
    v: 1,
    tab: "smart",
    coin: "BTC",
    charts: { mode: "candles", layout: "4", interval: "5m", cells: view().cells },
    bottom: { tab: "positions", height: "tall" },
    market: { tab: "crypto", favorites: true },
    dom: { view: "dom" },
  });
  assert.ok(layoutBytes(layout) < MAX_LAYOUT_BYTES / 10, "a layout is far below the core's limit");
});

test("no selected market: the layout holds none, and applying it leaves the selection alone", () => {
  const layout = captureLayout(view({ coin: "" }));
  assert.ok(!("coin" in layout));
  const { calls, set } = recorder();
  applyLayout(layout, set, listed("BTC"));
  assert.ok(!calls.some((call) => call[0] === "selectMarket"));
});

test("capturing copies the cells: later changes of the page do not reach the layout", () => {
  const cells = [{ coin: "ETH", interval: "1m" }, ...DEFAULT_CELLS.slice(1)];
  const layout = captureLayout(view({ cells }));
  cells[0].coin = "SOL";
  assert.equal(layout.charts.cells[0].coin, "ETH");
});

test("what is captured is applied: the page ends up as it was", () => {
  const original = view();
  const stored = JSON.parse(JSON.stringify(captureLayout(original)));
  const { calls, set } = recorder();
  const done = applyLayout(stored, set, listed("BTC", "ETH", "xyz:NVDA"));
  assert.deepEqual(done, { ok: true, applied: ["tab", "charts", "bottom panel", "market list", "order book", "market"], skipped: [] });
  const got = Object.fromEntries(calls.map(([name, value]) => [name, value]));
  assert.equal(got.tab, original.tab);
  assert.equal(got.selectMarket, original.coin);
  assert.equal(got.chartMode, original.chartMode);
  assert.equal(got.chartLayout, original.chartLayout);
  assert.equal(got.interval, original.interval);
  assert.deepEqual(got.cells, original.cells);
  assert.equal(got.bottomTab, original.bottomTab);
  assert.equal(got.bottomHeight, original.bottomHeight);
  assert.equal(got.marketTab, original.marketTab);
  assert.equal(got.favorites, original.favorites);
  assert.equal(got.domView, original.domView);
});

test("unknown fields are ignored and missing ones leave that part of the page alone", () => {
  const { calls, set } = recorder();
  const done = applyLayout({ v: 1, tab: "pairs", future: { a: 1 }, charts: { layout: "2", sparkle: true }, bottom: { tab: "alerts" } }, set, listed());
  assert.deepEqual(done, { ok: true, applied: ["tab", "charts", "bottom panel"], skipped: [] });
  assert.deepEqual(calls, [["tab", "pairs"], ["chartLayout", "2"], ["bottomTab", "alerts"]]);
});

test("a layout with nothing in it applies nothing", () => {
  const { calls, set } = recorder();
  assert.deepEqual(applyLayout({ v: 1 }, set, listed()), { ok: true, applied: [], skipped: [] });
  assert.deepEqual(calls, []);
});

test("a value outside its choices is left out, the rest of the layout still applies", () => {
  const read = readLayout({ v: 1, tab: "nope", coin: 5, charts: { mode: "wide", layout: "3", interval: "2m", cells: "x" }, bottom: { tab: "x", height: "huge" }, market: { tab: "bonds", favorites: "yes" }, dom: { view: "cube" } });
  assert.deepEqual(read, { ok: true, layout: { v: 1, charts: {}, bottom: {}, market: {}, dom: {} } });
  const { calls, set } = recorder();
  applyLayout({ v: 1, tab: "nope", dom: { view: "tape" } }, set, listed());
  assert.deepEqual(calls, [["domView", "tape"]]);
});

test("cells are read like the page reads them: a market name and a timeframe each, three of them", () => {
  const read = readLayout({ v: 1, charts: { cells: [{ coin: "ETH", interval: "1h" }, { coin: 7, interval: "9m" }] } });
  assert.deepEqual(read.layout.charts.cells, [{ coin: "ETH", interval: "1h" }, DEFAULT_CELLS[1], DEFAULT_CELLS[2]]);
});

test("not a layout: refused with the reason, and nothing is set", () => {
  const { calls, set } = recorder();
  for (const raw of [null, 5, "x", [1, 2], {}, { v: "1" }, { v: 0 }, { v: 1.5 }]) {
    const done = applyLayout(raw, set, listed());
    assert.equal(done.ok, false, JSON.stringify(raw));
    assert.match(done.error, /not an object|no version/);
  }
  const newer = applyLayout({ v: 3, tab: "pairs" }, set, listed());
  assert.equal(newer.ok, false);
  assert.match(newer.error, /newer KERF \(format 3\); this one reads format 2/);
  assert.deepEqual(calls, []);
});

test("a market this network does not list is skipped with the reason; a chart cell falls back to a busy market", () => {
  const { calls, set } = recorder();
  const done = applyLayout(
    { v: 1, coin: "ZZZ", charts: { cells: [{ coin: "ETH", interval: "5m" }, { coin: "GONE", interval: "15m" }, { coin: "", interval: "1h" }] } },
    set,
    listed("ETH"),
  );
  assert.equal(done.ok, true);
  assert.deepEqual(done.skipped, ["chart 3: GONE is not listed on this network, so it shows a busy market", "market ZZZ is not listed on this network"]);
  assert.deepEqual(calls.find((call) => call[0] === "cells")[1], [{ coin: "ETH", interval: "5m" }, { coin: "", interval: "15m" }, { coin: "", interval: "1h" }]);
  assert.ok(!calls.some((call) => call[0] === "selectMarket"));
});

test("names: 1 to 40 characters, trimmed, no control characters", () => {
  assert.equal(cleanName("  Scalp  "), "Scalp");
  assert.equal(nameProblem(""), "give the layout a name");
  assert.equal(nameProblem("   "), "give the layout a name");
  assert.equal(nameProblem("x".repeat(MAX_NAME_CHARS)), null);
  assert.match(nameProblem("x".repeat(MAX_NAME_CHARS + 1)), /at most 40 characters/);
  // characters, not bytes
  assert.equal(nameProblem("\u0439".repeat(MAX_NAME_CHARS)), null);
  assert.equal(nameProblem("😀".repeat(MAX_NAME_CHARS)), null);
  assert.match(nameProblem("a\nb"), /control characters/);
  assert.match(nameProblem("a\u0007b"), /control characters/);
  assert.equal(nameProblem("Pairs / ETH-BTC"), null);
});

test("the same name in another letter case is the same layout, as the core compares them", () => {
  assert.ok(sameName("Scalp", " scalp "));
  assert.ok(!sameName("Scalp", "Scalps"));
  // the core compares ASCII letters only
  assert.ok(!sameName("Ä", "ä"));
  const saved = [{ name: "Scalp" }, { name: "Review" }];
  assert.equal(findSaved(saved, "REVIEW"), saved[1]);
  assert.equal(findSaved(saved, "none"), undefined);
});

test("saving: the name, the size and the count are checked before the core is asked", () => {
  const layout = captureLayout(view());
  assert.equal(saveProblem("Scalp", layout, []), null);
  assert.equal(saveProblem("", layout, []), "give the layout a name");
  assert.match(saveProblem("big", { blob: "x".repeat(MAX_LAYOUT_BYTES) }, []), /bytes; a layout holds at most 131072/);
  // the size is the JSON in bytes: a multi-byte text counts for what it takes
  assert.equal(layoutBytes({ a: "\u0439" }), new TextEncoder().encode('{"a":"\u0439"}').length);
  // no limit on how many: two hundred are saved and one more goes through
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `l${i}`, layout: { v: 2, n: i } }));
  assert.equal(saveProblem("one more", layout, many), null, "there is no count to reach");
});

test("built-in layouts: three, readable, each setting only what it names", () => {
  assert.deepEqual(PRESETS.map((preset) => preset.name), ["Execution", "Pairs", "Review"]);
  for (const preset of PRESETS) {
    const read = readLayout(preset.layout);
    assert.equal(read.ok, true, preset.name);
    assert.deepEqual(read.layout, preset.layout, `${preset.name} is made of fields the page reads`);
    assert.ok(!("coin" in preset.layout), "a preset never changes the market");
    assert.ok(preset.hint.length > 10);
  }
  const review = PRESETS.find((preset) => preset.id === "review").layout;
  assert.equal(review.bottom.tab, "analytics");
  const { calls, set } = recorder();
  applyLayout(PRESETS.find((preset) => preset.id === "pairs").layout, set, listed());
  assert.deepEqual(calls, [["tab", "pairs"], ["bottomTab", "positions"], ["bottomHeight", "standard"], ["domView", "book"]]);
});

const script = (uid, over = {}) => ({ uid, name: "RSI", source: 'plot_line("r", rsi(close, 14))', inputs: { length: 9 }, hidden: false, ...over });

test("the scripts of the charts are part of a layout only when a chart holds one", () => {
  assert.ok(!("scripts" in captureLayout(view()).charts), "a layout without scripts is what it was");
  assert.ok(!("scripts" in captureLayout(view({ scripts: [[], [], [], []] })).charts));
  const scripts = [[script("a")], [], [script("b", { hidden: true })], []];
  const layout = captureLayout(view({ scripts }));
  assert.deepEqual(layout.charts.scripts, scripts);
  assert.ok(layoutBytes(layout) < MAX_LAYOUT_BYTES / 4, "a few indicators are far below the core's limit");
  // a page that holds fewer lists is given four
  assert.equal(captureLayout(view({ scripts: [[script("a")]] })).charts.scripts.length, 4);
});

test("what is captured of the scripts is applied: each chart gets its own, and the layout says it set the charts", () => {
  const scripts = [[script("a"), script("c", { name: "MACD", inputs: {} })], [script("b")], [], []];
  const stored = JSON.parse(JSON.stringify(captureLayout(view({ scripts }))));
  const calls = [];
  const { set } = recorder();
  const done = applyLayout(stored, { ...set, scripts: (value) => calls.push(value) }, listed("BTC", "ETH", "xyz:NVDA"));
  assert.equal(done.ok, true);
  assert.deepEqual(calls, [scripts]);
  // only the scripts: the charts part is applied and named all the same
  const onlyScripts = applyLayout({ v: 1, charts: { scripts } }, { ...set, scripts: () => {} }, listed());
  assert.deepEqual(onlyScripts, { ok: true, applied: ["charts"], skipped: [] });
  // a page that has no scripts has no setter: nothing breaks
  assert.equal(applyLayout(stored, set, listed("BTC", "ETH", "xyz:NVDA")).ok, true);
});

test("scripts that do not read as scripts are left out of a layout, as the page's own memory leaves them out", () => {
  const raw = { v: 1, charts: { scripts: [[{ uid: "a", name: "ok", source: "let x = 1" }, { uid: 5 }, "text"], "not a list", null, []] } };
  const read = readLayout(raw);
  assert.equal(read.ok, true);
  assert.deepEqual(read.layout.charts.scripts.map((list) => list.length), [1, 0, 0, 0]);
  assert.equal(read.layout.charts.scripts[0][0].name, "ok");
  assert.ok(!("scripts" in readLayout({ v: 1, charts: { scripts: "nope" } }).layout.charts));
});

// version 2: the workspace

test("a layout with a workspace is version 2: the fields of version 1 and the screen as panels, small and readable back", () => {
  const workspace = presetWorkspace("scalper");
  const layout = captureLayout(view({ workspace }));
  assert.equal(layout.v, 2);
  assert.deepEqual(layout.workspace.root.type, "split");
  assert.equal(layout.tab, "smart", "the fields of version 1 are all there");
  assert.equal(layout.charts.layout, "4");
  assert.ok(layoutBytes(layout) < MAX_LAYOUT_BYTES / 10, "far below the core's limit");
  const stored = JSON.parse(JSON.stringify(layout));
  const read = readLayout(stored);
  assert.equal(read.ok, true);
  assert.deepEqual(read.layout, stored, "reading it gives it back");
  assert.deepEqual(layoutWorkspace(read.layout), workspace, "and the workspace is the one that was captured");
});

test("CLASSIC is captured as an empty tree, and a version 1 layout is on CLASSIC", () => {
  const classic = captureLayout(view({ workspace: CLASSIC }));
  assert.equal(classic.v, 2);
  assert.deepEqual(classic.workspace, { root: null, panels: {} });
  assert.deepEqual(layoutWorkspace(classic), CLASSIC);
  assert.deepEqual(layoutWorkspace(readLayout({ v: 1, tab: "pairs" }).layout), CLASSIC, "a version 1 layout selects CLASSIC");
  assert.deepEqual(layoutWorkspace(readLayout({ v: 2, tab: "pairs" }).layout), CLASSIC, "so does a version 2 layout with no workspace");
  assert.deepEqual(layoutWorkspace(readLayout({ v: 2, workspace: { root: { type: "split", children: [] }, panels: {} } }).layout), CLASSIC, "and one whose tree is empty");
});

test("applying a layout puts its workspace on screen once, after the fields; a version 1 layout puts CLASSIC; a page with no workspace setter is untouched", () => {
  const { calls, set } = recorder();
  const seen = [];
  const withWorkspace = { ...set, workspace: (ws) => seen.push(ws) };
  const v2 = JSON.parse(JSON.stringify(captureLayout(view({ workspace: presetWorkspace("clean") }))));
  const done = applyLayout(v2, withWorkspace, listed("BTC", "ETH", "xyz:NVDA"));
  assert.equal(done.ok, true);
  assert.ok(done.applied.includes("workspace"));
  assert.deepEqual(seen, [presetWorkspace("clean")]);
  seen.length = 0;
  const v1 = applyLayout({ v: 1, tab: "pairs" }, withWorkspace, listed());
  assert.deepEqual(v1, { ok: true, applied: ["tab"], skipped: [] }, "CLASSIC is not named among the parts a version 1 layout sets");
  assert.deepEqual(seen, [CLASSIC]);
  calls.length = 0;
  applyLayout(v2, set, listed("BTC", "ETH", "xyz:NVDA"));
  assert.ok(calls.length > 0, "the fields are applied without a workspace setter all the same");
});

test("a workspace that is damaged is repaired as it is read: an unknown panel is dropped, the rest stays", () => {
  const read = readLayout({
    v: 2,
    workspace: {
      root: { type: "split", id: "a", dir: "row", sizes: [0.5, 0.5], children: [{ type: "stack", id: "b", panels: ["chart", "hologram"], active: "hologram" }, { type: "stack", id: "c", panels: ["dom"], active: "dom" }] },
      panels: { chart: { kind: "chart" }, hologram: { kind: "hologram" }, dom: { kind: "dom" } },
    },
  });
  assert.equal(read.ok, true);
  const ws = layoutWorkspace(read.layout);
  assert.deepEqual(Object.keys(ws.panels).sort(), ["chart", "dom"]);
  assert.equal(ws.root.children[0].active, "chart");
  // not an object: no workspace, no throw
  for (const bad of [null, 5, "x", [1]]) assert.deepEqual(layoutWorkspace(readLayout({ v: 2, workspace: bad }).layout), CLASSIC);
});

// limits

test("there is no limit on how many layouts are saved: a layout holds at most 128 KiB and the file at most 16 MiB, in the core's words", () => {
  assert.equal(MAX_LAYOUT_BYTES, 128 * 1024);
  assert.equal(MAX_FILE_BYTES, 16 * 1024 * 1024);
  const fat = { blob: "x".repeat(MAX_LAYOUT_BYTES - 64) };
  const bytes = layoutBytes(fat);
  assert.ok(bytes <= MAX_LAYOUT_BYTES);
  const fits = Math.floor(MAX_FILE_BYTES / (bytes + 4));
  const saved = Array.from({ length: fits - 2 }, (_, i) => ({ name: `f${String(i).padStart(3, "0")}`, layout: fat }));
  assert.equal(saveProblem("one more", fat, saved), null, "room for one more");
  const full = [...saved, { name: "f998", layout: fat }, { name: "f999", layout: fat }];
  const refused = saveProblem("one past", fat, full);
  assert.match(refused, /^the saved layouts would take \d+ bytes; together they hold at most 16777216: remove one before saving another$/);
  assert.equal(saveProblem("f001", fat, full), null, "replacing one when the file is full goes through");
  assert.equal(savedBytes([{ name: "ab", layout: { a: 1 } }]), 2 + layoutBytes({ a: 1 }));
  assert.equal(fileProblem(5), "the saved layouts would take 5 bytes; together they hold at most 16777216: remove one before saving another");
  // a name counts in bytes, as the core counts them
  assert.equal(savedBytes([{ name: "\u0439", layout: {} }]), 2 + 2);
});

test("renaming: the core's refusals, said before the core is asked", () => {
  const saved = [{ name: "Scalp" }, { name: "Review" }];
  assert.equal(renameProblem("Scalp", "Fast hands", saved), null);
  assert.equal(renameProblem("scalp", "SCALP", saved), null, "its own name in another case is a rename");
  assert.equal(renameProblem("Scalp", "", saved), "a layout's name is 1-40 characters");
  assert.equal(renameProblem("Scalp", "x".repeat(41), saved), "a layout's name is 1-40 characters");
  assert.equal(renameProblem("Scalp", "a\nb", saved), "a layout's name is 1-40 characters");
  assert.equal(renameProblem("Gone", "Anything", saved), 'no layout is called "Gone"');
  assert.equal(renameProblem("Scalp", " review ", saved), 'a layout is already called "review"');
});

test("a stored layout is told in one line: the page it is on, or the panels of its workspace", () => {
  assert.equal(layoutSummary({ v: 1, tab: "smart" }), "Classic page, Smart Maker tab");
  assert.equal(layoutSummary({ v: 1, tab: "pairs" }), "Classic page, pairs tab");
  assert.equal(layoutSummary({ v: 1 }), "Classic page");
  assert.equal(layoutSummary(captureLayout(view({ workspace: CLASSIC }))), "Classic page, smart tab".replace("smart tab", "Smart Maker tab"));
  assert.equal(layoutSummary(captureLayout(view({ workspace: presetWorkspace("clean") }))), "5 panels: markets, dom, chart, positions, order");
  assert.equal(layoutSummary({ v: 9 }), "can't be read by this KERF");
  assert.equal(layoutSummary("x"), "can't be read by this KERF");
});
