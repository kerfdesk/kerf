// The layouts file of 1.2.3 (brief C4, part 2): what goes out is made from an allow-list and carries nothing private; what comes in is
// untrusted and is read through the same allow-list. Pure logic, no browser (the browser walk is tests/v123-layout-file-browser.test.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCells } from "../src/chart.ts";
import {
  MAX_FILE_LAYOUTS,
  MAX_JSON_DEPTH,
  WORKSPACE_MAX_DEPTH,
  WORKSPACE_MAX_NODES,
  buildFile,
  cleanTheme,
  exportable,
  fileDrawingsFrom,
  fileLayout,
  fileText,
  jsonDepth,
  readFileDrawings,
  readImport,
  themeSummary,
} from "../src/layoutFile.ts";
import { MAX_FILE_BYTES, MAX_LAYOUT_BYTES, applyLayout, captureLayout, readLayout } from "../src/layouts.ts";
import { parseDrawings } from "../src/drawings.ts";
import { captureWorkspace, parseWorkspace, presetWorkspace } from "../src/workspaceTree.ts";
import { allowed, slownessNode } from "./timed.mjs";

const NOW = 1_795_900_000_000;
const view = (extra = {}) => ({ tab: "smart", coin: "BTC", chartMode: "candles", chartLayout: "2", interval: "5m", cells: parseCells(""), bottomTab: "positions", bottomHeight: "standard", marketTab: "crypto", favorites: false, domView: "dom", ...extra });

// the values that must never reach a file: recognisable, so a scan finds them in any spelling
const ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
const KEY = `0x${"ab12".repeat(16)}`;
const FOLLOWER = "0xfeedfacefeedfacefeedfacefeedfacefeedface";
const WATCHED = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
const CONFIG_PATH = "C:\\Users\\someone\\AppData\\Roaming\\kerf\\kerf.toml";
const SCRIPT_CODE = "let secret_edge = 4242.4242; plot(secret_edge)";
const BALANCES = ["48213.77", "9876.54", "2500.25", "31337.31"];

/** A stored layout the way a desk with accounts, followers, X-Ray wallets, drawings and a script could have left it, with hostile extra fields added at every level. */
function dirtyLayout() {
  const layout = JSON.parse(
    JSON.stringify(
      captureLayout(
        view({
          workspace: presetWorkspace("orderflow"),
          scripts: [[{ uid: "u1", name: "EMA cross", source: SCRIPT_CODE, inputs: { length: 20 }, hidden: false }], [], [], []],
          look: { density: "compact", studies: "tpo,oi", links: { choices: { chart1: "lime" }, markets: { lime: "ETH" }, own: {} }, tape: { grouping: "trade", whale_min_usd: "50000" } },
        }),
      ),
    ),
  );
  layout.account = ADDRESS;
  layout.agent_key = KEY;
  layout.config_path = CONFIG_PATH;
  layout.recording_path = "D:\\kerf-data\\recording";
  layout.balances = { equity: BALANCES[0], withdrawable: BALANCES[1] };
  layout.followers = [{ address: FOLLOWER, sizing: { mode: "fixed", value: Number(BALANCES[2]) }, max_order_usd: 100 }];
  layout.xray = { watch: [WATCHED], wallets: [{ address: WATCHED, label: "whale one" }], intent: "opens" };
  layout.drawings = [{ id: "d1", kind: "hline", a: { t: 1, px: 123.456789 } }];
  layout.session_link = "http://127.0.0.1:8787/?k=SECRETSESSIONKEY1234567890";
  layout.charts.account = ADDRESS;
  layout.charts.cells[0].wallet = WATCHED;
  layout.look.account_value = BALANCES[3];
  layout.look.links.watch = [WATCHED];
  for (const panel of Object.values(layout.workspace.panels)) Object.assign(panel, { wallet: WATCHED, address: ADDRESS, label: "my main account", size_usd: 2500.25 });
  layout.workspace.panels.xray.watchlist = WATCHED;
  return layout;
}

const text = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

/** Every private thing the fixture holds, searched for in a text; the list of what was found. */
function leaks(file) {
  const found = [];
  const says = (what, pattern) => pattern.test(file) && found.push(what);
  says("a 0x address or key (0x and 4 or more hex digits)", /0x[0-9a-fA-F]{4,}/);
  says("a long hex string", /[0-9a-fA-F]{32,}/);
  says("a drive-letter path", /[A-Za-z]:[\\/]/);
  says("a user or config folder", /AppData|Users|kerf-data|\.toml/i);
  says("the words account / address / balance / follower / wallet / watch / secret / key / path / session / label", /account|address|balance|follower|wallet|watch|secret|\bkey\b|_key|path|session|label|\?k=/i);
  for (const number of [...BALANCES, "123.456789", "4242.4242", "100"]) says(`the number ${number}`, new RegExp(`(^|[^0-9])${number.replace(".", "\\.")}([^0-9]|$)`));
  says("the code of a script", /secret_edge|plot\(/);
  says("a market's drawing", /"px"/);
  return found;
}

test("a layout is written to a file from an allow-list: a desk with accounts, followers, X-Ray wallets, drawings and hostile extra fields exports none of them", () => {
  const dirty = dirtyLayout();
  // the fixture is as dirty as it says
  assert.deepEqual(leaks(text(dirty)).length > 6, true, "the scan finds what the fixture holds (the net catches)");
  const file = fileText(buildFile([{ name: "Main", layout: dirty }], NOW));
  assert.deepEqual(leaks(file), [], "nothing private is in the file");
  const written = JSON.parse(file);
  const layout = written.layouts[0].layout;
  assert.equal(layout.v, 2);
  assert.equal(layout.look.density, "compact", "the look stays: it is what makes the screen the same");
  assert.deepEqual(layout.look.links, { choices: { chart1: "lime" }, markets: { lime: "ETH" }, own: {} }, "which panels follow one market stays");
  assert.deepEqual(layout.look.tape, { grouping: "trade", whale_min_usd: "50000" });
  assert.equal(layout.look.studies, "tpo,oi");
  assert.equal(layout.charts.layout, "2");
  assert.equal(layout.charts.interval, "5m");
  assert.deepEqual(layout.charts.script_names, [["EMA cross"], [], [], []], "a script goes by its name");
  assert.equal("scripts" in layout.charts, false, "never its code");
  assert.deepEqual(Object.keys(layout.workspace.panels).sort(), Object.keys(presetWorkspace("orderflow").panels).sort(), "the panels stay");
  assert.deepEqual(layout.workspace.panels.chart, { kind: "chart", layout: "1", flow: "cvd,footprint,vpvr" }, "a panel keeps the settings that make it look the same, and only those");
  assert.deepEqual(layout.workspace.panels.xray, { kind: "xray", view: "xray" });
  assert.deepEqual(layout.workspace.panels.dom, { kind: "dom", view: "dom" });
  assert.equal(layout.dom.view, "dom");
  assert.deepEqual(Object.keys(written).sort(), ["exported_ms", "kerf_layouts", "layouts"], "no drawings and no theme unless asked for");
});

test("an exported layout reads back as itself, and writing it again changes nothing", () => {
  const dirty = dirtyLayout();
  const first = fileLayout(dirty, { scripts: "names" });
  assert.equal(first.ok, true);
  const second = fileLayout(first.layout, { scripts: "names" });
  assert.deepEqual(second.layout, first.layout, "idempotent");
  const read = readLayout(first.layout);
  assert.equal(read.ok, true);
  assert.equal(read.layout.look.density, "compact");
  assert.deepEqual(read.layout.workspace, captureWorkspace(presetWorkspace("orderflow")), "the screen as the page reads it is the one of the preset");
});

test("a layout's panel state is allow-listed by the kind of panel: other keys and values out of range are not in a file", () => {
  const ws = presetWorkspace("scalper");
  const raw = { v: 2, workspace: { ...captureWorkspace(ws), panels: { ...captureWorkspace(ws).panels, chart: { kind: "chart", layout: "3", flow: "cvd,nonsense", wallet: ADDRESS }, dom: { kind: "dom", view: "cube", quick: "yes", strip: false, note: KEY }, positions: { kind: "positions", tab: "orders", account: ADDRESS } } } };
  const out = fileLayout(raw, { scripts: "drop" }).layout.workspace.panels;
  assert.deepEqual(out.chart, { kind: "chart", flow: "cvd" }, "a chart count of 3 is no choice; an unknown flow view is dropped");
  assert.deepEqual(out.dom, { kind: "dom", strip: false });
  assert.deepEqual(out.positions, { kind: "positions", tab: "orders" });
  assert.deepEqual(out.order, { kind: "order" });
});

test("the drawings of a file: only on request, price levels and notes, never an R:R box (it carries its risk size) or an alert link; the market keys are checked", () => {
  const list = parseDrawings(
    JSON.stringify([
      { id: "line1", kind: "hline", a: { t: 1, px: 101.5 }, b: null, alerts: [{ id: 7, what: "line" }] },
      { id: "zone1", kind: "rect", a: { t: 1, px: 110 }, b: { t: 5, px: 100 } },
      { id: "note1", kind: "note", a: { t: 3, px: 105 }, b: null, text: "entry\u0007 here\u200b" },
      { id: "box1", kind: "long", a: { t: 1, px: 100 }, b: { t: 4, px: 98 }, rr: { targets: [{ px: 106, share: 100 }], risk: { mode: "usd", value: 250 } } },
    ]),
  );
  assert.equal(list.length, 4, "the fixture has an R:R box with a risk of $250");
  const drawings = fileDrawingsFrom([
    { coin: "BTC", drawings: list },
    { coin: "__proto__", drawings: list },
    { coin: "bad coin!", drawings: list },
    { coin: "xyz:NVDA", drawings: [] },
  ]);
  assert.deepEqual(Object.keys(drawings), ["BTC"], "a market with nothing to carry, and a key that is not a market, are not in the file");
  assert.equal(Object.getPrototypeOf(drawings), null, "no prototype to pollute");
  assert.deepEqual(drawings.BTC.map((d) => d.kind), ["hline", "rect", "note"], "the R:R box stays home");
  assert.equal("alerts" in drawings.BTC[0], false);
  assert.equal(drawings.BTC[2].text, "entry  here", "control and formatting characters of a note are dropped");
  const file = JSON.parse(fileText(buildFile([{ name: "A", layout: { v: 1 } }], NOW, { drawings })));
  assert.deepEqual(Object.keys(file), ["kerf_layouts", "exported_ms", "layouts", "drawings"]);
  assert.equal(file.drawings.BTC.length, 3);
  assert.ok(!/250|risk|rr|alerts/.test(JSON.stringify(file.drawings)));
  // and read back from a hostile file
  const hostile = JSON.parse('{"__proto__": [{"id":"p","kind":"hline","a":{"t":1,"px":5},"b":null}], "ETH": [{"id":"ok","kind":"hline","a":{"t":1,"px":5},"b":null}, {"id":"x y","kind":"hline","a":{"t":1,"px":5},"b":null}, {"id":"b","kind":"short","a":{"t":1,"px":5},"b":{"t":2,"px":6},"rr":{"targets":[],"risk":{"mode":"usd","value":1}}}, 7], "../etc": []}');
  const read = readFileDrawings(hostile);
  assert.deepEqual(Object.keys(read.drawings), ["ETH"]);
  assert.deepEqual(read.drawings.ETH.map((d) => d.id), ["ok"]);
  assert.ok(read.notes.some((n) => /R:R box/.test(n)), "the box that was not taken is said");
  assert.equal(({}).polluted, undefined);
});

test("the theme of a file is cut to what the core's validator takes: no background image, no value out of range, no key that is not a token", () => {
  const raw = {
    name: "Night\u202e Desk",
    author: "A. Person",
    colors: { bid: "#A6E3A1", "ask": "salmon", "Not A Token": "#ffffff", surface: "#1e1e2e80", __proto__: "#000000" },
    chart: { up: "#a6e3a1" },
    fonts: { numbers: { family: ["JetBrains Mono", "monospace", "a;b{color:red}"], size_px: 12.345, weight: 500 }, labels: { size_px: 99 }, evil: { family: ["x"] } },
    shape: { radius_card_px: 6, radius_control_px: 40, gap_px: 3 },
    borders: { width_px: 1, color: "#313244", gradient: ["#313244", "nope"] },
    panels: { opacity: 0.9 },
    background: { image: "../../secret.png", dim: 0.4, blur_px: 8 },
    effects: { animations: false, price_flash: "yes" },
    script: "alert(1)",
  };
  const { theme, lost } = cleanTheme(raw);
  assert.equal(theme.name, "Night Desk", "format characters are removed");
  assert.deepEqual(theme.colors, { bid: "#a6e3a1", surface: "#1e1e2e80" });
  assert.deepEqual(theme.chart, { up: "#a6e3a1" });
  assert.deepEqual(theme.fonts, { numbers: { family: ["JetBrains Mono", "monospace"], size_px: 12.35, weight: 500 } });
  assert.deepEqual(theme.shape, { radius_card_px: 6, gap_px: 3 });
  assert.deepEqual(theme.borders, { width_px: 1, color: "#313244" });
  assert.deepEqual(theme.background, { dim: 0.4, blur_px: 8 }, "an image is a file of the config folder and never travels");
  assert.deepEqual(theme.effects, { animations: false });
  assert.ok(!("script" in theme));
  assert.ok(lost >= 6, `the values that were not taken are counted (${lost})`);
  assert.equal(cleanTheme({}).theme, null);
  assert.equal(cleanTheme("x").theme, null);
  assert.match(themeSummary(theme), /"Night Desk" by "A. Person" · 3 colours · fonts for numbers/);
  const file = JSON.parse(fileText(buildFile([{ name: "A", layout: { v: 1 } }], NOW, { theme })));
  assert.equal(file.theme.name, "Night Desk");
});

test("a file made by 1.2.2 imports: its scripts are named and not taken, what it holds that is not layout is dropped", () => {
  const old = {
    kerf_layouts: 1,
    exported_ms: NOW,
    layouts: [{ name: "Old scalp", layout: { v: 2, tab: "smart", coin: "ETH", account: ADDRESS, charts: { mode: "candles", layout: "1", interval: "1m", cells: parseCells(""), scripts: [[{ uid: "u", name: "RSI 14", source: SCRIPT_CODE, inputs: { n: 14 }, hidden: false }], [], [], []] }, workspace: captureWorkspace(presetWorkspace("clean")) } }],
  };
  const read = readImport(JSON.stringify(old));
  assert.equal(read.ok, true);
  assert.deepEqual(read.items.map((i) => i.name), ["Old scalp"]);
  const layout = read.items[0].layout;
  assert.equal("account" in layout, false);
  assert.equal("scripts" in layout.charts, false, "code is never taken from a file");
  assert.deepEqual(leaks(text(layout)).filter((l) => /script|0x|account/.test(l)), []);
  assert.equal(read.notes.length, 1);
  assert.match(read.notes[0], /^"Old scalp": scripts named in the file are not taken \("RSI 14" \(chart 1\)\): a layout file holds names, never script code$/);
  // what 1.2.3 writes (names only) says the same on the way in
  const mine = readImport(fileText(buildFile([{ name: "Mine", layout: dirtyLayout() }], NOW)));
  assert.match(mine.notes[0], /"EMA cross" \(chart 1\)/);
  assert.deepEqual(read.drawings, null);
  assert.deepEqual(read.theme, null);
});

test("a panel kind this desk does not know is left out with its reason; a layout with nothing but unknown panels opens on the fixed page", () => {
  const tree = { root: { type: "split", id: "r", dir: "row", sizes: [0.5, 0.5], children: [{ type: "stack", id: "a", panels: ["hologram", "markets"], active: "hologram" }, { type: "stack", id: "b", panels: ["chart", "time-machine"], active: "chart" }] }, panels: { hologram: { kind: "hologram" }, markets: { kind: "markets" }, chart: { kind: "chart" }, "time-machine": { kind: 7 }, Bad_Id: { kind: "chart" }, odd: "x" } };
  const read = readImport(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "Odd", layout: { v: 2, workspace: tree } }] }));
  assert.equal(read.ok, true);
  assert.deepEqual(Object.keys(read.items[0].layout.workspace.panels).sort(), ["chart", "markets"]);
  assert.ok(read.notes.some((n) => /^"Odd": panel "hologram" is a "hologram" panel, a kind this KERF does not have: left out$/.test(n)), read.notes.join("\n"));
  assert.ok(read.notes.some((n) => /panel "time-machine" has no kind/.test(n)));
  assert.ok(read.notes.some((n) => /panel "Bad_Id" has an id this KERF does not take/.test(n)));
  assert.ok(read.notes.some((n) => /panel "odd" is not a panel entry/.test(n)));
  const only = readImport(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "Nothing", layout: { v: 2, workspace: { root: { type: "stack", id: "a", panels: ["x"], active: "x" }, panels: { x: { kind: "nothing" } } } } }] }));
  assert.equal(only.ok, true);
  assert.deepEqual(only.items[0].layout.workspace, { root: null, panels: {} }, "the fixed page");
  assert.ok(only.notes[0].includes('"nothing" panel'));
});

test("a workspace over the limits the page reads is refused for that layout, with the reason; exactly at the limit it is taken whole", () => {
  const deepTree = (levels) => {
    let node = { type: "stack", id: "leaf", panels: ["chart"], active: "chart" };
    for (let i = 0; i < levels; i += 1) node = { type: "split", id: `s${i}`, dir: i % 2 ? "row" : "column", sizes: [0.5, 0.5], children: [node, { type: "stack", id: `m${i}`, panels: [i === 0 ? "markets" : "chart"], active: i === 0 ? "markets" : "chart" }] };
    return node;
  };
  const wide = (count) => ({ type: "split", id: "w", dir: "row", sizes: Array.from({ length: count }, () => 1 / count), children: Array.from({ length: count }, (_, i) => ({ type: "stack", id: `k${i}`, panels: ["chart"], active: "chart" })) });
  const file = (workspace) => readImport(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "T", layout: { v: 2, workspace }, }, { name: "Fine", layout: { v: 1 } }] }));
  // the page reads 11 levels (depth 0 to 10): the same limit as workspaceTree.ts, proven against its own reader
  const atLimit = { root: deepTree(WORKSPACE_MAX_DEPTH), panels: { chart: { kind: "chart" }, markets: { kind: "markets" } } };
  const over = { root: deepTree(WORKSPACE_MAX_DEPTH + 1), panels: atLimit.panels };
  const keptAtLimit = JSON.stringify(parseWorkspace(atLimit)).includes('"leaf"');
  const keptOver = JSON.stringify(parseWorkspace(over)).includes('"leaf"');
  assert.equal(keptAtLimit && !keptOver, true, "the constants here are the ones the page's reader has");
  assert.deepEqual(file(atLimit).items.map((i) => i.name), ["T", "Fine"]);
  const refused = file(over);
  assert.deepEqual(refused.items.map((i) => i.name), ["Fine"]);
  assert.match(refused.skipped[0], /^"T": its workspace nests deeper than 10 levels$/);
  assert.equal(WORKSPACE_MAX_NODES, 120);
  const crowd = file({ root: wide(WORKSPACE_MAX_NODES + 5), panels: { chart: { kind: "chart" } } });
  assert.match(crowd.skipped[0], /^"T": its workspace has more than 120 parts$/);
});

test("a hostile file changes nothing and says why: huge, deeply nested, not JSON, wrong types, too many layouts, a newer format", () => {
  const refuse = (input, pattern) => {
    const read = readImport(input);
    assert.equal(read.ok, false, String(input).slice(0, 40));
    assert.match(read.error, pattern);
  };
  refuse(" ".repeat(MAX_FILE_BYTES + 1), new RegExp(String(MAX_FILE_BYTES)));
  // a million brackets are counted, not parsed: fast and refused as nesting
  // "cheap to refuse" is a stated number: 2 s as it stands on the gate machine (KERF_TIMED_TESTS=1), 2 s times this machine's slowness anywhere else
  const slowBefore = slownessNode();
  const started = Date.now();
  refuse("[".repeat(1_000_000), /nests deeper than 48 levels/);
  refuse(`{"kerf_layouts":1,"layouts":${"[".repeat(200)}${"]".repeat(200)}}`, /nests deeper/);
  refuse(`{"a":"${"[".repeat(500)}"}`.replace('"a"', '"kerf_layouts"'), /not a version/);
  assert.ok(Date.now() - started < allowed(2000, Math.max(slowBefore, slownessNode())), "a hostile file is cheap to refuse");
  assert.equal(jsonDepth('{"a":[1,{"b":[2]}]}', 48), 4);
  assert.equal(jsonDepth('["[[[[", "]]]]"]', 48), 1, "brackets inside strings do not count");
  assert.equal(jsonDepth(`["a\\"[[[["]`, 48), 1, "an escaped quote does not end a string");
  assert.equal(MAX_JSON_DEPTH, 48);
  refuse("{", /not JSON/);
  refuse('{"kerf_layouts": 2, "layouts": []}', /newer KERF \(format 2\); this one reads format 1/);
  refuse(JSON.stringify({ kerf_layouts: 1, layouts: Array.from({ length: MAX_FILE_LAYOUTS + 1 }, (_, i) => ({ name: `l${i}`, layout: { v: 1 } })) }), /holds 201 layouts; one file holds at most 200/);
  const ok = readImport(JSON.stringify({ kerf_layouts: 1, layouts: Array.from({ length: MAX_FILE_LAYOUTS }, (_, i) => ({ name: `l${i}`, layout: { v: 1 } })) }));
  assert.equal(ok.ok && ok.items.length, MAX_FILE_LAYOUTS);
  // wrong types, one by one: each layout of the list is left out with its reason, the rest are offered
  const read = readImport(
    JSON.stringify({
      kerf_layouts: 1,
      layouts: [
        { name: "Good", layout: { v: 1, tab: "guard" } },
        { name: 5, layout: { v: 1 } },
        { name: "NoLayout" },
        { name: "ArrayLayout", layout: [1] },
        { name: "StringVersion", layout: { v: "2" } },
        { name: "Float", layout: { v: 1.5 } },
        { name: "Future", layout: { v: 3 } },
        null,
        "text",
        { name: "good", layout: { v: 1 } },
        { name: "Huge", layout: { v: 1, blob: "x".repeat(MAX_LAYOUT_BYTES) } },
      ],
    }),
  );
  assert.equal(read.ok, true);
  assert.deepEqual(read.items.map((i) => i.name), ["Good"]);
  assert.equal(read.skipped.length, 10, read.skipped.join("\n"));
});

test("prototype-pollution keys and look-alikes in a file are never stored and never pollute", () => {
  const body = `{
    "kerf_layouts": 1, "__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted2": true}},
    "layouts": [{
      "name": "P", "__proto__": {"polluted3": true},
      "layout": { "v": 2, "tab": "smart", "__proto__": {"polluted4": 1}, "constructor": {"x": 1}, "prototype": 1,
        "charts": { "mode": "candles", "__proto__": {"polluted5": 1}, "cells": [{"coin":"ETH","interval":"1h","__proto__":{"polluted6":1}}] },
        "look": { "density": "compact", "__proto__": {"polluted7": 1}, "links": {"choices": {"__proto__": "lime", "constructor": "lime", "chart1": "lime"}, "markets": {"__proto__": "BTC"}, "own": {}} },
        "workspace": { "__proto__": {"polluted8": 1}, "root": {"type":"stack","id":"constructor","panels":["constructor","chart"],"active":"chart"}, "panels": {"constructor": {"kind":"chart"}, "chart": {"kind":"chart", "__proto__": {"polluted9": 1}}, "__proto__": {"kind":"chart"}} } } }],
    "drawings": { "__proto__": [{"id":"p","kind":"hline","a":{"t":1,"px":5},"b":null}] },
    "theme": { "__proto__": {"polluted10": 1}, "colors": {"__proto__": "#000000", "bid": "#00ff00"} }
  }`;
  const read = readImport(body);
  assert.equal(read.ok, true);
  for (let i = 1; i <= 10; i += 1) assert.equal(({})[`polluted${i === 1 ? "" : i}`], undefined, `polluted${i}`);
  assert.equal(Object.prototype.polluted, undefined);
  const stored = JSON.stringify(read.items[0].layout);
  assert.ok(!/__proto__|polluted|prototype/.test(stored), stored);
  assert.deepEqual(Object.keys(read.items[0].layout).sort(), ["charts", "look", "tab", "v", "workspace"], "only the fields of the allow-list");
  assert.equal(Object.hasOwn(read.items[0].layout, "__proto__"), false);
  assert.equal(Object.hasOwn(read.items[0].layout, "constructor"), false);
  assert.equal(read.drawings, null, "a market called __proto__ is not one");
  assert.deepEqual(read.theme, { colors: { bid: "#00ff00" } });
  assert.deepEqual(read.items[0].layout.look.links.choices, { chart1: "lime" });
});

test("a name that is taken twice in a file is left out the second time; a name with control characters is refused", () => {
  const read = readImport(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "A", layout: { v: 1 } }, { name: " a ", layout: { v: 1 } }, { name: "bad\u0007name", layout: { v: 1 } }, { name: "B", layout: { v: 1 } }] }));
  assert.deepEqual(read.items.map((i) => i.name), ["A", "B"]);
  assert.match(read.skipped[0], /^"a": the file has a layout of that name already$/);
  assert.match(read.skipped[1], /^layout 3: a layout's name has no control characters$/);
});

test("the stored layout is the cleaned one, never the object of the file", () => {
  const raw = { v: 2, tab: "pairs", note: "mine", charts: { mode: "candles", extra: [1, 2, 3] }, workspace: captureWorkspace(presetWorkspace("clean")) };
  const read = readImport(JSON.stringify({ kerf_layouts: 1, layouts: [{ name: "C", layout: raw }] }));
  assert.equal(read.ok, true);
  const layout = read.items[0].layout;
  assert.equal("note" in layout, false);
  assert.equal("extra" in layout.charts, false);
  assert.notEqual(layout, raw);
  assert.deepEqual(readLayout(layout).layout.tab, "pairs");
});

test("the look is part of a layout: captured when the page gives one, read leniently, applied as a whole, absent in a layout of 1.2.2", () => {
  const withLook = captureLayout(view({ look: { density: "compact", studies: "tpo,whaleVwap,nonsense", links: { choices: { chart2: "amber", pop: "banana" }, markets: { amber: "SOL" }, own: { book: "BTC" } }, tape: { grouping: "trade", whale_min_usd: "12.5" } } }));
  assert.deepEqual(withLook.look.studies, "tpo,whaleVwap", "a study that is not one is not kept");
  assert.deepEqual(withLook.look.links.choices, { chart2: "amber" });
  const read = readLayout(JSON.parse(JSON.stringify(withLook)));
  assert.deepEqual(read.layout.look, withLook.look);
  const calls = [];
  const set = new Proxy({}, { get: (_t, name) => (...args) => calls.push([name, ...args]) });
  const done = applyLayout(withLook, set, () => true);
  assert.equal(done.ok, true);
  assert.ok(done.applied.includes("look"));
  assert.equal(calls.filter((c) => c[0] === "look").length, 1);
  const none = [];
  const set2 = new Proxy({}, { get: (_t, name) => (...args) => none.push([name, ...args]) });
  applyLayout({ v: 1, tab: "guard" }, set2, () => true);
  assert.equal(none.some((c) => c[0] === "look"), false, "a layout with no look leaves the look alone");
  const bad = readLayout({ v: 2, look: { density: "huge", studies: 5, links: "x", tape: { grouping: "cube", whale_min_usd: "9e9" } } });
  assert.equal("look" in bad.layout, false, "nothing in it is a look");
  assert.deepEqual(readLayout({ v: 2, look: { tape: { whale_min_usd: "" } } }).layout.look, { tape: { whale_min_usd: "" } });
  // a layout of 1.2.2 (no look) comes through a file as it did
  assert.equal("look" in fileLayout({ v: 2, tab: "smart", charts: { mode: "candles" } }, { scripts: "names" }).layout, false);
});

test("exportable says which layouts cannot be written and why", () => {
  const made = exportable([{ name: "Fine", layout: { v: 1 } }, { name: "Future", layout: { v: 9 } }, { name: "Tree", layout: { v: 2, workspace: { root: { type: "stack", id: "a", panels: ["chart"], active: "chart" }, panels: { chart: { kind: "chart" } } } } }]);
  assert.deepEqual(made.items.map((i) => i.name), ["Fine", "Tree"]);
  assert.equal(made.left.length, 1);
  assert.match(made.left[0], /^"Future": this layout was saved by a newer KERF \(format 9\)/);
});
