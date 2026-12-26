// Setup's five tabs as an index: every control is on one tab, found by its label (and by what it says), grouped by tab; Basic and
// Advanced; the saved choice of tab and level; the old names of the three sections Setup had. No DOM.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTIONS } from "../src/hotkeyCatalog.ts";
import {
  DEFAULT_SETUP_PREFS,
  OLD_SETUP_NAMES,
  SETUP_CONTROLS,
  SETUP_TABS,
  controlById,
  groupHits,
  isSetupLevel,
  isSetupTab,
  parseSetupPrefs,
  searchSetup,
  setupScore,
  tabLabel,
} from "../src/setupSearch.ts";
import { STEP_CONTROL } from "../src/setupSteps.ts";
import { setupTarget } from "../src/setupTab.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Setup has five tabs, and every control is on exactly one of them", () => {
  assert.deepEqual(SETUP_TABS.map((tab) => tab.label), ["Account & Mode", "Risk & Execution", "Hotkeys", "Workspace", "Feeds & MCP"]);
  assert.deepEqual(SETUP_TABS.map((tab) => tab.id), ["account", "risk", "hotkeys", "workspace", "feeds"]);
  const ids = new Set();
  for (const item of SETUP_CONTROLS) {
    assert.ok(!ids.has(item.id), `${item.id} twice`);
    ids.add(item.id);
    assert.ok(isSetupTab(item.tab), `${item.id}: ${item.tab}`);
    assert.ok(isSetupLevel(item.level), item.id);
    assert.ok(item.label.length >= 3 && item.help.length >= (item.id.startsWith("hotkey:") ? 8 : 20) && item.keywords.length >= 3, `${item.id} says what it is`);
  }
  for (const tab of SETUP_TABS) assert.ok(SETUP_CONTROLS.some((item) => item.tab === tab.id), `${tab.id} has controls`);
  assert.ok(SETUP_CONTROLS.length >= 50, `${SETUP_CONTROLS.length} controls`);
  assert.equal(tabLabel("risk"), "Risk & Execution");
});

test("Basic and Advanced: the controls the brief names are in the level it names", () => {
  const level = (id) => controlById(id)?.level;
  // v1.3.1: Basic is what a first day needs; the rest is one press away, in All settings, and a link to a setting opens the level it is in
  for (const id of ["account", "agent", "builder-fee", "mode"]) assert.equal(level(id), "basic", id);
  for (const id of ["key-storage", "saved-accounts", "rotate-agent", "network"]) assert.equal(level(id), "advanced", id);
  for (const id of ["size-mode", "max-notional", "one-click", "exec-hotkeys", "dms"]) assert.equal(level(id), "basic", id);
  for (const id of ["smart-maker", "toxicity", "sounds-fills", "auto-be", "trailing", "flatten-cap", "instant-flatten"]) assert.equal(level(id), "advanced", id);
  for (const id of ["density", "sounds", "agent-proposals", "connect-bot"]) assert.equal(level(id), "basic", id);
  for (const id of ["webhook", "diagnostics", "quit", "layouts", "panel-linking", "keep-awake"]) assert.equal(level(id), "advanced", id);
  assert.ok(SETUP_CONTROLS.some((item) => item.level === "advanced") && SETUP_CONTROLS.some((item) => item.level === "basic"));
});

test("every control is found by its own label, and the control is among the first results", () => {
  for (const item of SETUP_CONTROLS) {
    const hits = searchSetup(item.label);
    const at = hits.findIndex((hit) => hit.control.id === item.id);
    assert.ok(at >= 0, `${item.id} is not found by its label "${item.label}"`);
    assert.ok(at < 5, `${item.id} is result ${at + 1} for its own label`);
  }
});

test("every action of the hotkey catalogue is a control of the Hotkeys tab, found by its name", () => {
  for (const action of ACTIONS) {
    const item = controlById(`hotkey:${action.id}`);
    assert.ok(item, action.id);
    assert.equal(item.tab, "hotkeys");
    assert.equal(item.level, "basic");
    assert.equal(searchSetup(action.label).some((hit) => hit.control.id === item.id), true, `${action.label} is found`);
  }
  assert.equal(searchSetup("buy market")[0].control.id, "hotkey:buy_market");
  // the Flatten Slippage Cap card (v1.1.2) and the Instant Flatten card (v1.1.3) are the other things a person means by "flatten": the three come first
  assert.deepEqual(searchSetup("flatten").slice(0, 3).map((hit) => hit.control.id).sort(), ["flatten-cap", "hotkey:flatten_all", "instant-flatten"]);
  assert.equal(controlById("instant-flatten").tab, "risk");
  assert.equal(controlById("instant-flatten").level, "advanced");
});

test("the search is instant and fuzzy: the label first, then what it says, then letters in order and a swapped pair", () => {
  const first = (query) => searchSetup(query)[0]?.control.id;
  assert.equal(first("toxicity"), "toxicity");
  assert.equal(first("leverage"), "leverage");
  assert.equal(first("density"), "density");
  assert.equal(first("max notional"), "max-notional");
  assert.equal(first("dead man"), "dms");
  assert.equal(first("agent"), "agent");
  assert.equal(first("rotate agent key"), "rotate-agent");
  assert.ok(searchSetup("agent key").some((hit) => hit.control.id === "key-storage"));
  assert.equal(first("mcp"), "mcp");
  assert.equal(first("webhook"), "webhook");
  // what the help says and the keywords
  assert.ok(searchSetup("vpin").some((hit) => hit.control.id === "toxicity"));
  assert.ok(searchSetup("caffeine").some((hit) => hit.control.id === "keep-awake"));
  assert.ok(searchSetup("binance").some((hit) => hit.control.id === "reference-feeds"));
  assert.ok(searchSetup("compact").some((hit) => hit.control.id === "density"));
  // letters in order and a swapped pair of letters
  assert.ok(searchSetup("txcty").some((hit) => hit.control.id === "toxicity"));
  assert.ok(searchSetup("lveerage").some((hit) => hit.control.id === "leverage"), "a swapped pair finds its word");
  assert.ok(searchSetup("densiyt").some((hit) => hit.control.id === "density"), "another swapped pair");
  // several words: each has to fit
  assert.ok(searchSetup("trailing stop").some((hit) => hit.control.id === "trailing"));
  assert.deepEqual(searchSetup("qqqqqq"), []);
  assert.deepEqual(searchSetup(""), []);
  assert.deepEqual(searchSetup("   "), []);
  assert.equal(setupScore(controlById("density"), ""), 0);
});

test("results are grouped by tab in the order of the tabs, the best hit of a tab first", () => {
  const groups = groupHits(searchSetup("sound"));
  const order = SETUP_TABS.map((tab) => tab.id);
  const tabs = groups.map((group) => group.tab);
  assert.deepEqual(tabs, [...tabs].sort((a, b) => order.indexOf(a) - order.indexOf(b)), "the order of the tabs");
  assert.ok(tabs.includes("risk") && tabs.includes("workspace"), "sounds are on two tabs");
  for (const group of groups) {
    assert.ok(group.hits.length > 0);
    assert.ok(group.hits.every((hit) => hit.control.tab === group.tab));
    const scores = group.hits.map((hit) => hit.score);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  }
  assert.deepEqual(groupHits([]), []);
});

test("Tilt Guard is in the index, on Risk & Execution, and every one of its controls finds it", () => {
  const item = controlById("tilt-guard");
  assert.ok(item, "tilt-guard is a control of the index");
  assert.equal(item.tab, "risk");
  assert.equal(item.level, "basic", "the block is on the page in Basic too");
  assert.equal(item.palette, false, "the palette has its own row for it: Tilt Guard settings");
  assert.equal(searchSetup("tilt guard")[0].control.id, "tilt-guard");
  // the six controls of the block, each by the words it carries on the page
  for (const words of ["mode", "daily max loss usd", "daily loss percent", "consecutive losses", "losing streak", "revenge size multiplier", "size multiplier", "cooldown", "revenge", "soft", "hard"]) {
    assert.ok(searchSetup(words).some((hit) => hit.control.id === "tilt-guard"), `"${words}" finds Tilt Guard`);
  }
  assert.equal(searchSetup("cooldown")[0].control.id, "tilt-guard");
  assert.equal(searchSetup("losing streak")[0].control.id, "tilt-guard");
  assert.equal(searchSetup("revenge")[0].control.id, "tilt-guard");
});

test("the page has a block for every control of the index (and no block the index does not know)", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      // the pages of the desk fold panels too (components/page/fold.tsx): those are not blocks of Setup
      if (name === "demo" || name === "automation" || name === "review") continue;
      if (readdirSync(dir, { withFileTypes: true }).find((entry) => entry.name === name)?.isDirectory()) walk(file);
      else if (/\.tsx$/.test(name)) files.push(readFileSync(file, "utf8"));
    }
  };
  walk(path.join(UI, "src", "components"));
  const source = files.join("\n");
  // a control is on the page as a block, as a folded section (Fold) or as the card of one of the three steps (STEP_CONTROL)
  const quoted = new Set([...source.matchAll(/(?:data-setup-control=|<Block\s+id=|<Fold\s+id=|shows\(level, )"([a-z0-9-]+)"/g)].map((match) => match[1]));
  for (const id of Object.values(STEP_CONTROL)) quoted.add(id);
  for (const item of SETUP_CONTROLS) {
    if (item.id.startsWith("hotkey:")) continue;
    assert.ok(quoted.has(item.id) || new RegExp(`id="${item.id}"`).test(source), `no block for ${item.id}`);
  }
  for (const id of quoted) {
    if (id === "exec-hotkeys-switch") continue;
    assert.ok(controlById(id), `${id} is a block the index does not know`);
  }
});

test("the saved tab and level are read leniently", () => {
  assert.deepEqual(DEFAULT_SETUP_PREFS, { v: 1, tab: "account", level: "basic", welcomed: false });
  assert.deepEqual(parseSetupPrefs({ v: 1, tab: "feeds", level: "advanced" }), { v: 1, tab: "feeds", level: "advanced", welcomed: false });
  // the wallet wizard was shown once: only a real true counts
  assert.deepEqual(parseSetupPrefs({ v: 1, tab: "account", level: "basic", welcomed: true }), { v: 1, tab: "account", level: "basic", welcomed: true });
  for (const odd of ["true", 1, null, [], {}]) assert.equal(parseSetupPrefs({ v: 1, welcomed: odd }).welcomed, false, JSON.stringify(odd));
  for (const damaged of [undefined, null, 0, "x", [], {}, { v: 2, tab: "feeds", level: "advanced" }, { v: "1", tab: "feeds" }]) assert.deepEqual(parseSetupPrefs(damaged), DEFAULT_SETUP_PREFS, JSON.stringify(damaged));
  assert.deepEqual(parseSetupPrefs({ v: 1, tab: "nope", level: "advanced" }), { v: 1, tab: "account", level: "advanced", welcomed: false });
  assert.deepEqual(parseSetupPrefs({ v: 1, tab: "risk", level: 7 }), { v: 1, tab: "risk", level: "basic", welcomed: false });
});

test("openSetupOn keeps the old names: setup is Account & Mode, extensions and mcp are Feeds & MCP scrolled to their panel; the five new names are taken as they are", () => {
  assert.deepEqual(OLD_SETUP_NAMES.setup, { tab: "account" });
  assert.deepEqual(setupTarget("setup", undefined, "basic"), { tab: "account", control: undefined, level: "basic" });
  assert.deepEqual(setupTarget("extensions", undefined, "basic"), { tab: "feeds", control: "extensions", level: "basic" });
  assert.deepEqual(setupTarget("mcp", undefined, "basic"), { tab: "feeds", control: "mcp", level: "basic" });
  for (const tab of ["account", "risk", "hotkeys", "workspace", "feeds"]) assert.deepEqual(setupTarget(tab, undefined, "advanced"), { tab, control: undefined, level: "advanced" });
  // a control of the new names: its tab and, if Basic hides it, Advanced
  assert.deepEqual(setupTarget("risk", "toxicity", "basic"), { tab: "risk", control: "toxicity", level: "advanced" });
  assert.deepEqual(setupTarget("risk", "size-mode", "basic"), { tab: "risk", control: "size-mode", level: "basic" });
  assert.deepEqual(setupTarget("feeds", "webhook", "basic"), { tab: "feeds", control: "webhook", level: "advanced" });
  assert.deepEqual(setupTarget("hotkeys", "hotkey:buy_market", "basic"), { tab: "hotkeys", control: "hotkey:buy_market", level: "basic" });
  // a control that is not on that tab, or not there at all, is no control: the tab alone opens, and the level stays
  assert.deepEqual(setupTarget("risk", "leverage", "basic"), { tab: "risk", control: undefined, level: "basic" });
  assert.deepEqual(setupTarget("risk", "nope", "advanced"), { tab: "risk", control: undefined, level: "advanced" });
  // a name Setup never had opens the first tab
  assert.deepEqual(setupTarget("nonsense", undefined, "basic"), { tab: "account", control: undefined, level: "basic" });
});
