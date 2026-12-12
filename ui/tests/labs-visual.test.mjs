// The Experimental / Labs switch in a real browser, on the desk's simulated core, at 1280x720 and 1920x1080: a clean profile is the execution
// core (two main tabs, no News and no Scripts tab, no Labs command, panel or spread button, the Replay Lab where SCRIPTS was) and shows every core
// surface; one click on the switch in Setup -> Workspace shows KERF Script, News-to-Trade, Pairs / Spread and the Edge Radar with no reload and one
// click hides them again; the choice survives a reload; a saved workspace that holds a Labs panel draws a placeholder whose button turns the switch
// on; a pair or a script strategy that runs while the switch is off is said under the header, with the one click that shows the modules; the
// palette, the hotkeys and Setup follow the switch. The rules themselves are tests/labs.test.mjs.
//
// Every test of this file opens the desk with `labs: false` (the clean profile): the other browser tests open it with the Labs modules on (see
// `withLabs` in browser.mjs). Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { captureWorkspace, normalise } from "../src/workspaceTree.ts";
import { optionsIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("labs");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SETUP = "[data-setup]";
const CORE_TABS = ["Smart Maker & Ladder", "HIP-3 Guard"];
const ALL_TABS = ["Edge Radar", "Pairs / Spread", "Smart Maker & Ladder", "HIP-3 Guard"];

// helpers

/** the main tabs of the classic page, by their words (a count or a dot after the name is not part of it) */
const mainTabs = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((tab) => tab.textContent.replace(/\s+\d+\s*$/, "").trim()),
  );
/** every tab of the bottom panel, shown in the strip or kept in its More menu: id and words */
const bottomTabs = () =>
  desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel] [data-tab]")].map((tab) => ({ id: tab.dataset.tab, label: tab.textContent.replace(/\s+\d+\s*$/, "").trim() })));
const bottomIds = async () => (await bottomTabs()).map((tab) => tab.id);
const savedLabs = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.labs ?? null);
const settled = () => sleep(450);
const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
};
const closeSetup = async () => {
  await desk.press("^Close$", SETUP);
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.frame();
};
const SWITCH = '[data-setup-control="labs"] [role="switch"]';
const switchState = () => desk.page.evaluate((s) => document.querySelector(s)?.getAttribute("aria-checked"), SWITCH);
/** the switch in Setup -> Workspace, pressed once (Setup is opened and closed around it) */
async function clickSwitch(expect) {
  await openSetup();
  await goTab("workspace");
  assert.equal(await switchState(), String(!expect), `the switch says ${expect ? "off" : "on"} before the click`);
  await desk.page.click((s) => document.querySelector(s), SWITCH);
  await desk.frame();
  assert.equal(await switchState(), String(expect), `the switch says ${expect ? "on" : "off"} after the click`);
  await closeSetup();
  await desk.frame();
}
const rowIds = async () => (await desk.paletteRows()).map((row) => row.id);
const closePalette = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector('[data-overlay] input[placeholder^="Search"]'), { what: "the palette closed" });
};
/** a workspace stored in the settings, as the tests of the workspace seed one */
const seedPrefs = (ws, extra = {}) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(ws), name: null }, ...extra } }) });
const stackJson = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const split = (id, dir, sizes, ...children) => ({ type: "split", id, dir, sizes, children });
const entries = (...kinds) => Object.fromEntries(kinds.map((kind) => [kind, { kind }]));
/** the chart, the order entry and the four Labs panels: radar, pairs, the script panel and a Pulse panel left on its News view */
const labsWorkspace = () =>
  normalise({
    root: split("r", "row", [0.5, 0.5], split("c1", "column", [0.6, 0.4], stackJson("a", "chart"), stackJson("b", "order")), split("c2", "column", [0.25, 0.25, 0.25, 0.25], stackJson("d", "radar"), stackJson("e", "pairs"), stackJson("f", "script"), stackJson("g", "pulse"))),
    panels: { ...entries("chart", "order", "radar", "pairs", "script"), pulse: { kind: "pulse", view: "news" } },
  });
const frameOf = (id) => `[data-ws-frame][data-panel-id="${id}"]`;
const frameText = (id) => desk.text(`${frameOf(id)} [data-ws-body]`);

// the clean profile

test("a clean profile is the execution core: two main tabs, the Replay Lab in place of SCRIPTS, no News, and nothing of the Labs modules anywhere", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false });
    await desk.run(4);
    assert.deepEqual(await mainTabs(), CORE_TABS, `main tabs at ${width}x${height}`);
    assert.equal(await desk.has("^Smart Maker & Ladder$", 'nav[aria-label="Main tabs"]'), true);
    assert.equal(await desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.trim()), "Smart Maker & Ladder", "the first page is Smart Maker & Ladder");
    const tabs = await bottomTabs();
    assert.deepEqual(
      tabs.map((tab) => tab.id),
      ["log", "orders", "positions", "proposals", "basket", "analytics", "desks", "alerts", "scripts", "rules"],
      "the bottom tabs: no News, no Stress test",
    );
    assert.equal(tabs.find((tab) => tab.id === "scripts").label, "Replay Lab", "SCRIPTS is the Replay Lab, named so");
    assert.equal(await savedLabs(), null, "a clean profile stores no choice: the default is off");
    assert.equal(await desk.exists("[data-labs-notice]"), false, "nothing runs in a Labs module: no notice");
    // no Labs word on the page at all (the sandbox's own strip says nothing of them either)
    const words = await desk.page.evaluate(() => document.body.innerText);
    for (const word of ["Edge Radar", "Pairs / Spread", "KERF Script", "News-to-Trade", "Cash & Carry"]) assert.ok(!words.includes(word), `"${word}" is not on the clean desk at ${width}x${height}`);
    await desk.probe(`the clean desk ${width}x${height}`);
  }
});

test("the chart has no Spread button while Labs is off, and a Spread button while it is on", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await desk.press("^Candles$");
  await desk.run(4);
  assert.equal(await desk.exists("[data-spread-toggle]"), false, "no spread toggle on the clean chart");
  assert.equal(await desk.has("^Footprint$"), true, "the order flow views are there");
  await desk.open({ width: 1920, height: 1080 });
  // with Labs on the desk opens on the Edge Radar page: the chart is on Smart Maker & Ladder's
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.run(4);
  assert.equal(await desk.exists("[data-spread-toggle]"), true, "the spread toggle is there with Labs on");
});

test("every core surface stays reachable with Labs off", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  const { page } = desk;
  // the native chart and its order flow
  await desk.press("^Candles$");
  await page.waitFor(() => document.querySelectorAll("main [data-axis-rows]").length >= 1, { what: "the chart" });
  for (const view of ["CVD", "Footprint", "VPVR", "Heatmap"]) assert.equal(await desk.has(`^${view}$`), true, `the ${view} view`);
  // the order book, the DOM ladder, the tape and X-Ray
  for (const view of ["^Book$", "^DOM$", "^Tape$", "^X-Ray$"]) {
    await desk.press(view, "aside");
    await desk.run(2);
  }
  assert.ok(await desk.exists("aside [data-xray]"), "X-Ray shows in the order book card");
  // every order entry form: Smart Maker, the Scaled Ladder, Passive TWAP, Breakout and Iceberg
  for (const form of ["^Smart Maker$", "^Scaled Ladder$", "^Passive TWAP$", "^Breakout Entry$", "^Iceberg$"]) {
    await desk.press(form, "main");
    await desk.run(1);
  }
  // HIP-3 Guard
  await desk.mainTab("HIP-3 Guard", "HIP-3 GUARD");
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  // the bottom tabs: positions, the execution audit (TCA) and analytics, the Multi-Account Desk, the Replay Lab
  await desk.bottomTab("^Positions");
  await desk.bottomTab("^Analytics");
  assert.ok(await desk.exists("[data-tca-verdict]"), "Post-Trade TCA is in Analytics");
  await desk.bottomTab("^Desks");
  assert.ok((await desk.text("[data-bottom-panel]")).toUpperCase().includes("DESK"), "the Multi-Account Desk");
  await desk.bottomTab("^Replay Lab");
  assert.ok(await desk.exists("[data-replay-lab-body]"), "the L2 Replay Lab is open on its page");
  await desk.bottomTab("^Rules");
  assert.ok(await desk.has("^New rule$", "[data-bottom-panel]"), "Rules stays, with its New rule button");
  // Setup: Anti-Snipe Shield and Crash Mode (Risk & Execution, Advanced)
  await openSetup();
  await goTab("risk");
  await page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => /^Advanced$/.test(b.textContent.trim())));
  await desk.frame();
  for (const id of ["anti-snipe", "crash-mode", "flatten-cap"]) assert.ok(await desk.exists(`[data-setup-control="${id}"]`), `${id} in Setup`);
  await closeSetup();
  // the emergency controls are in the header, whatever the switch says
  for (const button of ["^CANCEL ALL$", "^FLATTEN ALL$"]) assert.equal(await desk.has(button, "header"), true, `${button} is in the header`);
  assert.deepEqual(page.errors, [], "no console error");
  // a market list and Add Panel's core kinds
  await desk.press("^Add Panel$|\\+ Panel", "main");
  const kinds = await page.evaluate(() => [...document.querySelectorAll("[data-add-kind]")].map((item) => item.dataset.addKind));
  for (const kind of ["chart", "dom", "order", "positions", "xray", "footprint", "derivs", "pulse", "rules", "script", "guard", "analytics", "markets"]) assert.ok(kinds.includes(kind), `Add Panel offers ${kind}`);
  for (const kind of ["radar", "pairs"]) assert.ok(!kinds.includes(kind), `Add Panel does not offer ${kind} with Labs off`);
  const script = await page.evaluate(() => document.querySelector('[data-add-kind="script"]').textContent);
  assert.ok(script.startsWith("+Replay Lab") || script.includes("Replay Lab"), "the Script panel is offered as the Replay Lab");
  await desk.key("Escape");
});

// the switch

test("Setup -> Workspace has the switch as a card of the shared primitives, off, and the search finds it", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false });
    await openSetup();
    await goTab("workspace");
    const card = await desk.page.evaluate(() => {
      const el = document.querySelector('[data-setup-control="labs"]');
      if (!el) return null;
      return { card: el.hasAttribute("data-setting-card"), name: el.querySelector("[data-setting-name]")?.textContent.trim(), hint: el.querySelector("[data-setting-hint]")?.textContent.trim(), group: el.closest("[data-setup-group]")?.dataset.setupGroup, state: el.querySelector("[data-state]")?.dataset.state, tag: el.querySelector("[data-tag]") !== null || /Experimental/.test(el.textContent) };
    });
    assert.ok(card, "the card");
    assert.equal(card.card, true, "built with the shared card");
    assert.equal(card.name, "Experimental / Labs modules");
    assert.match(card.hint, /KERF Script/);
    assert.match(card.hint, /News-to-Trade/);
    assert.match(card.hint, /Pairs \/ Spread/);
    assert.match(card.hint, /Cross-Deployer Arb/);
    assert.equal(card.group, "layout", "in the Layout group of Workspace");
    assert.equal(card.state, "off");
    assert.equal(card.tag, true, "it says it is experimental");
    assert.equal(await switchState(), "false");
    // the folded Details name each module and what stays
    await desk.openDetails('[data-setup-control="labs"]');
    const details = await desk.text('[data-setup-control="labs"] [data-details-body]');
    for (const module of ["KERF Script", "News-to-Trade", "Pairs / Spread", "HIP-3 Cross-Deployer Arb"]) assert.ok(details.includes(module), `${module} is listed`);
    for (const core of ["Smart Maker", "Anti-Snipe", "Crash Mode", "X-Ray", "HIP-3 Guard", "L2 Replay Lab", "CANCEL ALL", "FLATTEN ALL"]) assert.ok(details.includes(core), `${core} is named as always on`);
    await desk.probe(`Setup -> Workspace ${width}x${height}`, SETUP);
    // the search
    await desk.typeInto("[data-setup-search], [data-setup] input[type=search], [data-setup] input[placeholder*=earch]", "labs");
    await settled();
    assert.ok(await desk.exists('[data-setup-control="labs"]'), "the search finds the switch");
    await desk.typeInto("[data-setup-search], [data-setup] input[type=search], [data-setup] input[placeholder*=earch]", "news");
    await settled();
    assert.ok(await desk.exists('[data-setup-control="labs"]'), "a search for news finds the switch with Labs off");
    assert.equal(await desk.exists('[data-setup-control="news-to-trade"]'), false, "and not News-to-Trade's block");
    await closeSetup();
  }
});

test("one click shows the Labs modules with no reload; one click hides them again", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false });
    await desk.page.evaluate(() => (window.__noReload = 7));
    assert.deepEqual(await mainTabs(), CORE_TABS);
    await clickSwitch(true);
    assert.equal(await desk.page.evaluate(() => window.__noReload), 7, "the page was not reloaded");
    assert.deepEqual(await mainTabs(), ALL_TABS, `all four main tabs at ${width}x${height}`);
    assert.deepEqual(await bottomIds(), ["log", "orders", "positions", "proposals", "basket", "stress", "analytics", "desks", "alerts", "scripts", "rules", "news"], "News is back");
    assert.equal((await bottomTabs()).find((tab) => tab.id === "scripts").label, "Scripts");
    // each module opens
    await desk.mainTab("Edge Radar", "EDGE RADAR");
    await desk.mainTab("Pairs / Spread", "PAIRS");
    await desk.bottomTab("^Scripts");
    assert.ok(await desk.exists("[data-scripts-tab]"), "KERF Script's editor");
    await desk.bottomTab("^News");
    assert.ok((await desk.text("[data-bottom-panel]")).toUpperCase().includes("NEWS"), "the News tab");
    // the palette lists them
    await desk.palette("radar");
    assert.ok((await rowIds()).includes("tab:radar"), "the palette's Edge Radar command");
    await closePalette();
    await desk.probe(`the desk with Labs on ${width}x${height}`);
    // the Pairs page is up: switching off puts the desk on Smart Maker & Ladder, with nothing to say about it
    await desk.mainTab("Pairs / Spread", "PAIRS");
    await clickSwitch(false);
    assert.equal(await desk.page.evaluate(() => window.__noReload), 7, "still the same page");
    assert.deepEqual(await mainTabs(), CORE_TABS, "hidden again");
    assert.equal(await desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.trim()), "Smart Maker & Ladder", "the page that showed a Labs tab shows Smart Maker & Ladder");
    assert.ok((await desk.text("main")).toUpperCase().includes("ORDER ENTRY"));
    assert.deepEqual(await bottomIds(), ["log", "orders", "positions", "proposals", "basket", "analytics", "desks", "alerts", "scripts", "rules"]);
    assert.equal((await bottomTabs()).find((tab) => tab.id === "scripts").label, "Replay Lab");
    assert.deepEqual(await desk.page.evaluate(() => (window.__noReload = 7)), 7);
    await desk.probe(`hidden again ${width}x${height}`);
  }
});

test("a bottom tab that was News when the switch went off shows the log", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.bottomTab("^News");
  assert.ok(await desk.exists('[data-bottom-panel] [data-tab="news"][aria-selected="true"]'));
  await clickSwitch(false);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [role=tab][aria-selected=true]")?.dataset.tab), "log");
  await clickSwitch(true);
  assert.ok(await desk.exists('[data-bottom-panel] [data-tab="news"]'), "News is back");
});

test("the choice survives a reload (and a clean profile is off)", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, labs: false });
  assert.deepEqual(await mainTabs(), CORE_TABS);
  await clickSwitch(true);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.labs?.on === true, { what: "the choice saved" });
  assert.deepEqual(await savedLabs(), { v: 1, on: true });
  const url = `${desk.server.url}/?seed=42&frozen=1`;
  await desk.page.goto(url, { labs: false });
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "four main tabs after the reload" });
  assert.deepEqual(await mainTabs(), ALL_TABS, "on after a reload");
  await clickSwitch(false);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.labs?.on === false, { what: "the choice saved" });
  await desk.page.goto(url, { labs: false });
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 2, { what: "two main tabs after the reload" });
  assert.deepEqual(await mainTabs(), CORE_TABS, "off after a reload");
});

// the workspace

test("a saved workspace with Labs panels draws placeholders, and the button turns the switch on", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false, workspace: true, prefs: seedPrefs(labsWorkspace()) });
    await desk.page.waitFor((n) => document.querySelectorAll("[data-ws-frame]").length === n, { args: [6], what: "the six panels" });
    await desk.run(4);
    // nothing crashed: no boundary, the frames are all there
    assert.equal(await desk.count("[data-ws-frame]"), 6);
    for (const id of ["radar", "pairs"]) {
      const placeholder = await desk.text(`${frameOf(id)} [data-labs-placeholder]`);
      assert.ok(placeholder.includes("This panel is a Labs module - enable Experimental / Labs modules in Setup -> Workspace"), `${id}: the placeholder says what it is`);
      assert.ok(await desk.exists(`${frameOf(id)} [data-labs-enable]`), `${id}: the button`);
      assert.equal(await desk.exists(`${frameOf(id)} [data-labs-open-setup]`), true, `${id}: a way to Setup`);
    }
    // the panels keep their places and their names in the tree
    const titles = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-ws-frame]")].map((f) => [f.dataset.panelId, f.querySelector("[data-ws-tab]")?.textContent.trim()])));
    assert.equal(titles.radar, "Radar");
    assert.equal(titles.pairs, "Pairs");
    assert.equal(titles.script, "Replay Lab", "the Script panel is the Replay Lab while Labs is off");
    assert.ok(await desk.exists(`${frameOf("script")} [data-replay-lab-body]`), "and shows it");
    assert.equal(await desk.exists(`${frameOf("script")} [data-scripts-tab]`), false, "not the script editor");
    // a Pulse panel left on its News view shows the pulse, with no News segment
    assert.equal(await desk.exists(`${frameOf("pulse")} [data-pulse-panel="pulse"]`), true, "the News view is the pulse while Labs is off");
    assert.ok(!(await frameText("pulse")).includes("News"), "no News segment");
    await desk.probe(`placeholders ${width}x${height}`);
    // the button turns it on: the panels are the panels
    await desk.page.click(() => document.querySelector('[data-ws-frame][data-panel-id="radar"] [data-labs-enable]'));
    await desk.frame();
    await desk.run(2);
    assert.equal(await desk.count("[data-labs-placeholder]"), 0, "no placeholder is left");
    assert.ok((await frameText("radar")).toUpperCase().includes("EDGE RADAR"), "the Radar panel");
    assert.ok((await frameText("pairs")).toUpperCase().includes("PAIR"), "the Pairs panel");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-ws-frame][data-panel-id="script"] [data-ws-tab]').textContent.trim()), "Script / Backtest");
    assert.ok(await desk.exists(`${frameOf("script")} [data-scripts-tab]`), "KERF Script");
    assert.equal(await desk.exists(`${frameOf("pulse")} [data-pulse-panel="news"]`), true, "the Pulse panel shows its News view again");
    assert.equal(await desk.count("[data-ws-frame]"), 6, "the workspace was never changed");
    await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.labs?.on === true, { what: "the choice saved" });
    const stored = await desk.page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.workspace.current.panels).sort());
    assert.deepEqual(stored, ["chart", "order", "pairs", "pulse", "radar", "script"], "the stored workspace still holds every panel");
    await desk.probe(`placeholders turned on ${width}x${height}`);
  }
});

test("Add Panel offers the Labs panels only while the switch is on; the Script panel is the Replay Lab while it is off", { skip }, async () => {
  const kinds = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-add-kind]")].map((item) => item.dataset.addKind));
  const openMenu = async () => {
    await desk.page.click(() => document.querySelector("[data-add-panel]"));
    await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the menu" });
  };
  await desk.open({ width: 1920, height: 1080, labs: false, workspace: true, prefs: seedPrefs(normalise({ root: stackJson("a", "chart"), panels: entries("chart") })) });
  await openMenu();
  const off = await kinds();
  assert.ok(!off.includes("radar") && !off.includes("pairs") && off.includes("script") && off.includes("guard"));
  assert.ok((await desk.text('[data-add-kind="script"]')).includes("Replay Lab"));
  await desk.key("Escape");
  await desk.open({ width: 1920, height: 1080, workspace: true, prefs: seedPrefs(normalise({ root: stackJson("a", "chart"), panels: entries("chart") })) });
  await openMenu();
  const on = await kinds();
  assert.ok(on.includes("radar") && on.includes("pairs"));
  assert.ok((await desk.text('[data-add-kind="script"]')).includes("Script / Backtest"));
  await desk.key("Escape");
});

// what runs behind the switch

test("a pair that is open while Labs is off is said under the header, and one click shows the modules", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height });
    const { id } = await desk.post("/api/pairs/start", { kind: "spread", leg_a: "xyz:NVDA", leg_b: "io:NVDA", long_spread: true, usd_per_leg: 1000, beta: 1 });
    await desk.run(120);
    assert.equal((await desk.state()).pairs.find((p) => p.id === id)?.state, "open", "the pair is open");
    assert.equal(await desk.exists("[data-labs-notice]"), false, "Labs is on: nothing to say");
    await clickSwitch(false);
    await desk.run(2);
    const notice = await desk.text("[data-labs-notice]");
    assert.match(notice, /Labs modules are hidden, but 1 open pair/, `the notice at ${width}x${height}`);
    assert.ok(await desk.has("^Show Labs modules$", "[data-labs-notice]"));
    assert.deepEqual(await mainTabs(), CORE_TABS, "the tabs are still hidden");
    await desk.probe(`the notice ${width}x${height}`);
    // the emergency controls are where they were
    assert.equal(await desk.has("^FLATTEN ALL$", "header"), true);
    await desk.press("^Show Labs modules$", "[data-labs-notice]");
    await desk.run(2);
    assert.equal(await desk.exists("[data-labs-notice]"), false, "the modules are shown: the notice goes");
    assert.deepEqual(await mainTabs(), ALL_TABS);
    await desk.mainTab("Pairs / Spread", "PAIRS");
    assert.ok((await desk.text("main")).includes("1000") || (await desk.text("main")).toUpperCase().includes("OPEN"), "the pair is on the Pairs page");
    await desk.post("/api/pairs/close", { id });
    await desk.run(60);
  }
});

test("a script strategy that runs when Labs goes off keeps its chip and is said under the header; the chip brings the modules back", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  const limits = { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 50 };
  const strategy = await desk.post("/api/script/strategy/start", { name: "Always long", source: "enter_long(close > 0)", coin: "HYPE", interval: "1m", limits, entry: "ioc", exit: "flatten", order_usd: 200 });
  await desk.run(20);
  // the page reads the strategies when KERF Script is on screen (and every 2 s while one runs)
  await desk.bottomTab("^Scripts");
  await desk.page.waitFor(() => document.querySelector("[data-strategies-chip]") !== null, { what: "the strategies chip", timeout: 20_000 });
  assert.equal(await desk.exists("[data-labs-notice]"), false, "Labs is on: nothing to say");
  await clickSwitch(false);
  await desk.run(2);
  assert.match(await desk.text("[data-labs-notice]"), /Labs modules are hidden, but 1 script strategy running/);
  assert.ok(await desk.exists("[data-strategies-chip]"), "the header chip is still there");
  assert.deepEqual(await mainTabs(), CORE_TABS);
  await desk.page.click(() => document.querySelector("[data-strategies-chip]"));
  await desk.run(2);
  assert.deepEqual(await mainTabs(), ALL_TABS, "the chip turned the modules on");
  assert.ok(await desk.exists("[data-scripts-tab]"), "and opened KERF Script");
  assert.equal(await desk.exists("[data-labs-notice]"), false);
  await desk.post("/api/script/strategy/stop", { id: strategy.id, flatten: false });
});

// the palette and the hotkeys

test("the palette follows the switch: no Labs command while it is off, the Replay Lab's in SCRIPTS' place, a row for the switch that turns it on", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, labs: false });
  for (const query of ["radar", "pairs", "news", "scripts", "carry"]) {
    await desk.palette(query);
    const ids = await rowIds();
    for (const id of ["tab:radar", "tab:pairs", "bottom:news"]) assert.ok(!ids.includes(id), `"${query}": no ${id}`);
    const labels = (await desk.paletteRows()).map((row) => row.text).join(" | ");
    assert.ok(!/Switch to Edge Radar|Switch to Pairs|Open News|Open scripts/.test(labels), `"${query}": none of the Labs commands (${labels})`);
    await closePalette();
  }
  await desk.palette("replay");
  assert.ok((await rowIds()).includes("bottom:scripts"), "the Replay Lab command");
  assert.match((await desk.paletteRows()).find((row) => row.id === "bottom:scripts").text, /Open Replay Lab/);
  await closePalette();
  await desk.palette("labs");
  const rows = await desk.paletteRows();
  assert.ok(rows.some((row) => row.id === "labs:toggle" && /Turn on Experimental \/ Labs modules/.test(row.text)), "the switch's row");
  assert.ok(rows.some((row) => row.id === "setup:control:labs"), "and Setup's row for it");
  await desk.page.click(() => document.querySelector('[data-overlay] [data-command="labs:toggle"]'));
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the modules on" });
  await desk.frame();
  assert.deepEqual(await mainTabs(), ALL_TABS);
  await desk.palette("radar");
  assert.ok((await rowIds()).includes("tab:radar"), "the Radar command is there once it is on");
  await closePalette();
});

test("hotkeys: Alt+1 and Alt+2 do nothing while Labs is off, Alt+3 and Alt+4 are the two pages; the Hotkeys tab lists no Labs page", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  const selected = () => desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.replace(/\s+\d+\s*$/, "").trim());
  await desk.mainTab("HIP-3 Guard", "HIP-3 GUARD");
  await desk.chord("1", "Digit1", 1, 49);
  assert.equal(await selected(), "HIP-3 Guard", "Alt+1 leaves the page where it is");
  assert.match(await desk.text('[role="status"]'), /No saved workspace 1/);
  await desk.chord("2", "Digit2", 1, 50);
  assert.equal(await selected(), "HIP-3 Guard");
  await desk.chord("3", "Digit3", 1, 51);
  assert.equal(await selected(), "Smart Maker & Ladder", "Alt+3");
  await desk.chord("4", "Digit4", 1, 52);
  assert.equal(await selected(), "HIP-3 Guard", "Alt+4");
  // the Hotkeys tab of Setup and its search
  await openSetup();
  await goTab("hotkeys");
  assert.equal(await desk.exists('[data-hotkey-row="tab_radar"]'), false);
  assert.equal(await desk.exists('[data-hotkey-row="tab_pairs"]'), false);
  assert.equal(await desk.exists('[data-hotkey-row="tab_smart"]'), true);
  assert.equal(await desk.exists('[data-hotkey-row="tab_guard"]'), true);
  assert.match(await desk.text('[data-hotkey-row="workspace_1"]'), /with none saved, nothing/);
  assert.match(await desk.text('[data-hotkey-row="workspace_3"]'), /Smart Maker & Ladder page/);
  await closeSetup();
  // and with it on they are back
  await clickSwitch(true);
  await desk.chord("1", "Digit1", 1, 49);
  assert.equal(await selected(), "Edge Radar", "Alt+1 is the Edge Radar page again");
  await desk.chord("2", "Digit2", 1, 50);
  assert.equal(await selected(), "Pairs / Spread");
  await openSetup();
  await goTab("hotkeys");
  assert.equal(await desk.exists('[data-hotkey-row="tab_radar"]'), true);
  assert.match(await desk.text('[data-hotkey-row="workspace_1"]'), /the classic page 1/);
  await closeSetup();
});

test("Setup -> Feeds & MCP has News-to-Trade's block only while Labs is on", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await openSetup();
  await goTab("feeds");
  assert.equal(await desk.exists('[data-setup-control="news-to-trade"]'), false);
  assert.equal(await desk.exists('[data-setup-control="reference-feeds"]'), true, "the read-only feeds are core");
  assert.equal(await desk.exists('[data-setup-control="perp-pulse"]'), true, "and so is the Perp Pulse");
  await closeSetup();
  await clickSwitch(true);
  await openSetup();
  await goTab("feeds");
  assert.equal(await desk.exists('[data-setup-control="news-to-trade"]'), true);
  await closeSetup();
});

test("an armed news rule stays in the matrix, marked Labs, and is said under the header while the switch is off; the editor offers the news trigger only with Labs on", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  const rule = { name: "Headline buy", enabled: true, coin: "HYPE", match: "all", triggers: [{ kind: "news", keywords: ["etf"], window_s: 60 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 6, max_notional_usd: null, live: false };
  await desk.post("/api/rules/save", { rule });
  await desk.run(4);
  const kinds = async () => (await optionsIn(desk.page, '[data-rule-editor] [data-select][aria-label^="Trigger 1 kind"]')).map((o) => o.label);
  const openEditor = async () => {
    await desk.press("^New rule$", "[data-bottom-panel]");
    await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") !== null, { what: "the rule editor" });
  };
  const closeEditor = async () => {
    await desk.press("^Close$", "[data-rule-editor]");
    await desk.page.waitFor(() => !document.querySelector("[data-rule-editor]"), { what: "the editor closed" });
  };
  await desk.bottomTab("^Rules");
  await openEditor();
  assert.ok((await kinds()).includes("News"), "with Labs on the editor offers the news trigger");
  await closeEditor();
  assert.equal(await desk.exists("[data-rule-row] [data-labs-tag]"), false, "no Labs tag with Labs on");
  await clickSwitch(false);
  await desk.run(2);
  // Rules is core: the matrix stays, and the news rule in it is marked
  await desk.bottomTab("^Rules");
  assert.ok(await desk.exists("[data-rule-row]"), "the rule is listed");
  assert.ok(await desk.exists("[data-rule-row] [data-labs-tag]"), "marked as a Labs rule");
  assert.match(await desk.text("[data-labs-notice]"), /Labs modules are hidden, but 1 news rule armed/);
  await openEditor();
  const off = await kinds();
  assert.ok(off.length > 5 && !off.includes("News"), `the trigger kinds with Labs off: ${off.join(", ")}`);
  await closeEditor();
  // the rule itself can still be edited: its news trigger stays listed in its own editor
  await desk.press("^Edit$", "[data-rule-row]");
  await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") !== null, { what: "the rule editor" });
  assert.ok((await kinds()).includes("News"), "a rule that holds a news trigger keeps it listed");
  await closeEditor();
  await desk.press("^Show Labs modules$", "[data-labs-notice]");
  await desk.run(2);
  assert.equal(await desk.exists("[data-labs-notice]"), false);
  assert.deepEqual(desk.page.errors, []);
});
