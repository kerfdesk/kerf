// The Experimental / Labs switch (src/labs.ts), its pure rules: what the choice is, what it hides, what is running behind it, and the places the
// rest of the page asks (the palette, Setup's index, the hotkey list, the workspace's panel titles, the sandbox's and the test driver's seed).
// The page itself is tests/labs-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCommands } from "../src/commands.ts";
import { ACTIONS } from "../src/hotkeyCatalog.ts";
import { helpSections } from "../src/hotkeyHelp.ts";
import {
  LABS_ACTIONS,
  LABS_NAME,
  LABS_PLACEHOLDER,
  actionWhat,
  effectiveBottomTab,
  effectiveMainTab,
  isLabsAction,
  isLabsBottomTab,
  isLabsMainTab,
  isLabsPanelKind,
  isLabsPreset,
  labsRunning,
  labsRunningText,
  mainTabsFor,
  panelHintFor,
  panelKindsFor,
  panelTitleFor,
  parseLabs,
  pulseViewFor,
  scriptsTabHint,
  scriptsTabLabel,
  workspacePageHint,
} from "../src/labs.ts";
import { MAIN_TABS, PRESETS } from "../src/layouts.ts";
import { labsSeed, seedLabs, SANDBOX_PREFS_KEY, SimPrefs } from "../src/demo/prefs.ts";
import { SETUP_CONTROLS, searchSetup, setupControlsFor } from "../src/setupSearch.ts";
import { PANEL_KINDS, PANEL_TITLES, panelTitle } from "../src/workspaceTree.ts";
import { withLabs } from "./browser.mjs";

test("the choice is OFF unless the saved section says on, in its own version", () => {
  assert.equal(parseLabs(undefined), false, "nothing saved: off");
  assert.equal(parseLabs(null), false);
  assert.equal(parseLabs({}), false);
  assert.equal(parseLabs({ v: 1, on: false }), false);
  assert.equal(parseLabs({ v: 1, on: true }), true);
  assert.equal(parseLabs({ v: 2, on: true }), false, "a version this page does not know is the default, off");
  assert.equal(parseLabs({ v: 1, on: "yes" }), false, "only a real true turns it on");
  assert.equal(parseLabs("on"), false);
  assert.equal(LABS_NAME, "Experimental / Labs modules");
});

test("main tabs: the Edge Radar and Pairs / Spread are Labs ones; a hidden tab is Smart Maker & Ladder", () => {
  assert.deepEqual(mainTabsFor(MAIN_TABS, true), ["radar", "pairs", "smart", "guard"]);
  assert.deepEqual(mainTabsFor(MAIN_TABS, false), ["smart", "guard"]);
  assert.equal(effectiveMainTab("radar", false), "smart");
  assert.equal(effectiveMainTab("pairs", false), "smart");
  assert.equal(effectiveMainTab("guard", false), "guard", "HIP-3 Guard is core");
  assert.equal(effectiveMainTab("smart", false), "smart");
  for (const tab of MAIN_TABS) assert.equal(effectiveMainTab(tab, true), tab, "on: nothing changes");
  assert.deepEqual(MAIN_TABS.filter(isLabsMainTab), ["radar", "pairs"]);
});

test("bottom tabs: News and the Stress test are Labs tabs (the log shows instead); SCRIPTS is the Replay Lab alone", () => {
  assert.equal(isLabsBottomTab("news"), true);
  assert.equal(isLabsBottomTab("stress"), true, "the debug Stress test tab is behind the Labs switch");
  for (const tab of ["log", "orders", "positions", "basket", "analytics", "alerts", "desks", "scripts", "rules"]) assert.equal(isLabsBottomTab(tab), false, `${tab} is core`);
  assert.equal(effectiveBottomTab("news", false), "log");
  assert.equal(effectiveBottomTab("news", true), "news");
  assert.equal(effectiveBottomTab("stress", false), "log");
  assert.equal(effectiveBottomTab("stress", true), "stress");
  assert.equal(effectiveBottomTab("scripts", false), "scripts", "the tab stays: it is the Replay Lab");
  assert.equal(scriptsTabLabel(true), "Scripts");
  assert.equal(scriptsTabLabel(false), "Replay Lab");
  assert.match(scriptsTabHint(false), /^Replay: record/);
  assert.match(scriptsTabHint(true), /KERF Script/);
});

test("workspace panels: Radar and Pairs are Labs ones; the Script panel is the Replay Lab; News is a view of Pulse", () => {
  assert.deepEqual(PANEL_KINDS.filter(isLabsPanelKind), ["radar", "pairs"]);
  const off = panelKindsFor(PANEL_KINDS, false);
  assert.ok(!off.includes("radar") && !off.includes("pairs"));
  for (const core of ["chart", "dom", "order", "positions", "xray", "footprint", "derivs", "pulse", "rules", "script", "guard", "analytics", "markets"]) assert.ok(off.includes(core), `${core} is offered with Labs off`);
  assert.deepEqual(panelKindsFor(PANEL_KINDS, true), [...PANEL_KINDS]);
  assert.equal(panelTitleFor("script", PANEL_TITLES.script, false), "Replay Lab");
  assert.equal(panelTitleFor("script", PANEL_TITLES.script, true), "Script / Backtest");
  assert.equal(panelTitleFor("chart", PANEL_TITLES.chart, false), "Chart");
  assert.match(panelHintFor("script", "x", false), /^Replay: record/);
  assert.equal(panelHintFor("script", "x", true), "x");
  assert.equal(pulseViewFor("news", false), "pulse");
  assert.equal(pulseViewFor("news", true), "news");
  assert.equal(pulseViewFor("perp", false), "perp");
  // the tree's own title function agrees
  const ws = { root: null, panels: { script: { kind: "script" }, "chart-2": { kind: "chart" } } };
  assert.equal(panelTitle(ws, "script"), "Script / Backtest");
  assert.equal(panelTitle(ws, "script", false), "Replay Lab");
  assert.equal(panelTitle(ws, "chart-2", false), "Chart 2");
});

test("the placeholder says what the panel is and how to get it", () => {
  assert.match(LABS_PLACEHOLDER, /This panel is a Labs module/);
  assert.ok(LABS_PLACEHOLDER.includes("Experimental / Labs modules"));
  assert.ok(LABS_PLACEHOLDER.includes("Setup -> Workspace"));
});

test("built-in layouts: only Pairs puts a Labs page on screen", () => {
  assert.deepEqual(PRESETS.filter((preset) => isLabsPreset(preset.id)).map((preset) => preset.id), ["pairs"]);
});

test("hotkeys: the keys of the Edge Radar and Pairs pages are Labs ones; Alt+1 and Alt+2 do nothing while it is off", () => {
  assert.deepEqual([...LABS_ACTIONS], ["tab_radar", "tab_pairs"]);
  assert.ok(ACTIONS.some((action) => action.id === "tab_radar"), "the catalogue keeps them: a binding survives the switch");
  assert.equal(isLabsAction("tab_smart"), false);
  assert.equal(isLabsAction("tab_guard"), false);
  assert.equal(workspacePageHint(1, true), "the classic page 1");
  assert.equal(workspacePageHint(1, false), "nothing");
  assert.equal(workspacePageHint(2, false), "nothing");
  assert.equal(workspacePageHint(3, false), "the Smart Maker & Ladder page");
  assert.equal(workspacePageHint(4, false), "the HIP-3 Guard page");
  assert.equal(workspacePageHint(5, false), "nothing");
  const one = ACTIONS.find((action) => action.id === "workspace_1");
  const three = ACTIONS.find((action) => action.id === "workspace_3");
  assert.match(actionWhat(one, true), /the classic page 1/);
  assert.match(actionWhat(one, false), /with none saved, nothing$/);
  assert.match(actionWhat(three, false), /Smart Maker & Ladder page$/);
  assert.equal(actionWhat({ id: "open_setup", what: "Opens Setup" }, false), "Opens Setup");
  // the hotkey list names a key bound to a Labs page only while the switch is on
  const bindings = Object.fromEntries(ACTIONS.map((action) => [action.id, action.default]));
  bindings.tab_radar = "Alt+Shift+9";
  const ids = (labs) => helpSections(bindings, false, labs).sections.flatMap((section) => section.rows.flatMap((row) => row.ids));
  assert.ok(ids(true).includes("tab_radar"));
  assert.ok(!ids(false).includes("tab_radar"));
  assert.ok(ids(false).includes("open_setup"), "the rest of the list is the same");
});

test("Setup's index: the switch is a control of Workspace; News-to-Trade and the Labs keys are Labs controls", () => {
  const labs = SETUP_CONTROLS.find((control) => control.id === "labs");
  assert.ok(labs, "the switch is in the index");
  assert.equal(labs.tab, "workspace");
  assert.equal(labs.level, "advanced", "v1.3.1: in All settings");
  assert.ok(labs.palette, "the palette lists it as a Setup row");
  const on = setupControlsFor(true).map((control) => control.id);
  const off = setupControlsFor(false).map((control) => control.id);
  for (const id of ["news-to-trade", "hotkey:tab_radar", "hotkey:tab_pairs"]) {
    assert.ok(on.includes(id), `${id} is there with Labs on`);
    assert.ok(!off.includes(id), `${id} is not there with Labs off`);
  }
  assert.ok(off.includes("labs"), "the switch itself is always there");
  assert.ok(off.includes("layouts") && off.includes("hotkey:tab_smart") && off.includes("hotkey:tab_guard") && off.includes("reference-feeds"));
  // the search follows the list it is given
  assert.ok(searchSetup("news", setupControlsFor(true)).some((hit) => hit.control.id === "news-to-trade"));
  assert.ok(!searchSetup("news", setupControlsFor(false)).some((hit) => hit.control.id === "news-to-trade"));
  for (const word of ["labs", "experimental", "script", "radar", "pairs", "news", "carry", "arbitrage"]) assert.ok(searchSetup(word, setupControlsFor(false)).some((hit) => hit.control.id === "labs"), `"${word}" finds the switch with Labs off`);
});

test("what runs in a hidden module is named; nothing running is nothing said", () => {
  assert.deepEqual(labsRunning({ pairs: [], strategies: [], rules: [] }), []);
  assert.deepEqual(labsRunning({ pairs: undefined, strategies: undefined, rules: undefined }), []);
  // finished pairs, stopped strategies and a news rule that is off are not running
  assert.deepEqual(
    labsRunning({
      pairs: [{ state: "closed" }, { state: "reverted" }, { state: "failed" }],
      strategies: [{ status: "killed" }, { status: "failed" }],
      rules: [{ enabled: false, triggers: [{ kind: "news" }] }, { enabled: true, triggers: [{ kind: "price_above" }] }],
    }),
    [],
  );
  const one = labsRunning({ pairs: [{ state: "open", config: { kind: "spread" } }], strategies: [], rules: [] });
  assert.deepEqual(one, [{ module: "pairs", count: 1, text: "1 open pair" }]);
  const carry = labsRunning({ pairs: [{ state: "opening", config: { kind: "carry" } }, { state: "closing", config: { kind: "carry" } }], strategies: undefined, rules: undefined });
  assert.equal(carry[0].text, "2 Spot-Perp carries");
  const mixed = labsRunning({ pairs: [{ state: "open", config: { kind: "carry" } }, { state: "open" }], strategies: [], rules: [] });
  assert.equal(mixed[0].text, "2 open pairs (1 carry)");
  const all = labsRunning({
    pairs: [{ state: "open" }],
    strategies: [{ status: "running" }, { status: "running" }, { status: "killed" }],
    rules: [{ enabled: true, triggers: [{ kind: "news" }, { kind: "price_above" }] }],
  });
  assert.deepEqual(all.map((item) => item.module), ["pairs", "script", "news"]);
  assert.equal(labsRunningText(all), "Labs modules are hidden, but 1 open pair, 2 script strategies running, 1 news rule armed.");
});

test("the palette: with Labs off the Labs commands and panels are not listed, the Replay Lab command is; the switch has a row", () => {
  const act = new Proxy({}, { get: () => () => undefined });
  const base = {
    popout: null,
    sandbox: false,
    coin: "BTC",
    name: "BTC",
    spot: false,
    hasPosition: false,
    openPositions: 0,
    oneClick: false,
    execHotkeys: true,
    sound: true,
    chartLayout: "1",
    chartMode: "pulse",
    interval: "1m",
    domView: "book",
    bottomTab: "log",
    bottomHeight: "standard",
    accounts: [],
    account: null,
    flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
    rulesPaused: false,
    awake: { on: false, display: false, active: false, method: null, error: null },
    workspaces: [],
    panels: [],
  };
  const ids = (labs) => new Map(buildCommands({ ...base, ...(labs === undefined ? {} : { labs }) }, act).map((entry) => [entry.id, entry]));
  const off = ids(false);
  const on = ids(true);
  const absent = ids(undefined);
  for (const id of ["tab:radar", "tab:pairs", "bottom:news"]) {
    assert.ok(on.has(id), `${id} is listed with Labs on`);
    assert.ok(absent.has(id), `${id} is listed when the state does not say (the whole catalogue)`);
    assert.ok(!off.has(id), `${id} is not listed with Labs off`);
  }
  for (const id of ["tab:smart", "tab:guard", "bottom:log", "bottom:rules", "bottom:analytics", "basket"]) assert.ok(off.has(id), `${id} stays`);
  assert.equal(on.get("bottom:scripts").label, "Open scripts");
  assert.equal(off.get("bottom:scripts").label, "Open Replay Lab", "the SCRIPTS tab's command is the Replay Lab's");
  assert.match(off.get("bottom:scripts").hint, /^Replay: record/);
  assert.ok(!/script/i.test(off.get("bottom:scripts").keywords.replace(/backtest/g, "")), "its words are the lab's, not KERF Script's");
  assert.equal(on.get("labs:toggle").label, "Turn off Experimental / Labs modules");
  assert.equal(off.get("labs:toggle").label, "Turn on Experimental / Labs modules");
  assert.ok(off.has("setup:control:labs"), "Setup's row for the switch is there with Labs off");
  assert.ok(!off.has("setup:control:news-to-trade") && on.has("setup:control:news-to-trade"));
  // the first two workspace keys have no page to fall back to
  assert.equal(off.get("workspace:slot:1").hint, "none saved");
  assert.equal(off.get("workspace:slot:2").hint, "none saved");
  assert.match(off.get("workspace:slot:3").hint, /Smart Maker/);
  assert.match(on.get("workspace:slot:1").hint, /Edge Radar/);
});

test("the sandbox: ?labs seeds the switch only where nothing is saved, and the test driver's address helper adds it to desk pages only", () => {
  assert.equal(labsSeed("?seed=42&labs=1"), true);
  assert.equal(labsSeed("?labs=0"), false);
  assert.equal(labsSeed("?seed=42"), null);
  assert.equal(labsSeed("?labs=yes"), null);
  const memory = new Map();
  const storage = { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => void memory.set(key, value) };
  assert.equal(seedLabs(storage, true), true);
  const prefs = new SimPrefs(storage);
  assert.deepEqual(prefs.view().sections.labs, { v: 1, on: true });
  assert.equal(seedLabs(storage, false), false, "a choice that is saved is not overwritten");
  assert.deepEqual(new SimPrefs(storage).view().sections.labs, { v: 1, on: true });
  // it keeps the other sections
  memory.set(SANDBOX_PREFS_KEY, JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: { root: null, panels: {} } } } }));
  assert.equal(seedLabs(storage, true), true);
  const sections = new SimPrefs(storage).view().sections;
  assert.ok(sections.workspace && sections.labs.on === true);
  assert.equal(seedLabs(null, true), false, "no storage: nothing to write");
  // the driver
  assert.equal(withLabs("http://127.0.0.1:1/?seed=42&frozen=1"), "http://127.0.0.1:1/?seed=42&frozen=1&labs=1");
  assert.equal(withLabs("http://127.0.0.1:1/?seed=42#connect-wallet"), "http://127.0.0.1:1/?seed=42&labs=1#connect-wallet");
  assert.equal(withLabs("http://127.0.0.1:1/?seed=42&labs=0"), "http://127.0.0.1:1/?seed=42&labs=0", "an address that carries its own choice is left alone");
  assert.equal(withLabs("http://127.0.0.1:1/no-desk.html"), "http://127.0.0.1:1/no-desk.html");
  assert.equal(withLabs("http://127.0.0.1:1/"), "http://127.0.0.1:1/", "the root with no seed is not the sandbox's desk (the website's product page)");
  assert.equal(withLabs("http://127.0.0.1:1/demo/"), "http://127.0.0.1:1/demo/?labs=1");
  assert.equal(withLabs("http://127.0.0.1:1/demo"), "http://127.0.0.1:1/demo?labs=1");
});
