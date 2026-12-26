// The free workspace in a real browser, on the desk's simulated core: CLASSIC is the default and its
// page is the fixed one; the three cockpit modes are workspaces of panels; a panel is dragged by its
// header to split the screen or to join another panel as a tab (Esc cancels, a drop on its own place does
// nothing); a divider is dragged to resize (the sizes are committed when it is let go, the least size
// holds, a double click evens the two sides); a panel is maximised and restored (button, double click,
// Esc); popped out and brought back; added by the Add Panel menu and closed; a layout is saved and the
// workspace comes back after a reload; the layouts manager renames, duplicates, deletes (two steps),
// exports and imports; the factory reset goes back to CLASSIC; a version 1 layout applies as CLASSIC; a
// panel that throws stays in its own box. Each at 1920x1080, 1536x864 and 1280x720 where it draws a screen.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, sleep, startDesk } from "./desk-page.mjs";
import { PANEL_MIN } from "../src/workspaceLayout.ts";
import { captureWorkspace, normalise, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("workspace");
});

after(async () => {
  await desk?.stop();
});

// helpers

const seedPrefs = (ws, name = null, extra = {}) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(ws), name } } }), ...extra });
const stackJson = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const split = (id, dir, sizes, ...children) => ({ type: "split", id, dir, sizes, children });
const entries = (...kinds) => Object.fromEntries(kinds.map((kind) => [kind, { kind }]));

/** A workspace of six panels laid out by hand. */
const sixPanels = () =>
  normalise({
    root: split("r", "row", [0.5, 0.5], split("c1", "column", [0.6, 0.4], stackJson("a", "chart"), split("c1r", "row", [0.5, 0.5], stackJson("b", "positions"), stackJson("c", "rules"))), split("c2", "column", [0.5, 0.5], stackJson("d", "dom"), split("c2r", "row", [0.5, 0.5], stackJson("e", "order"), stackJson("f", "radar")))),
    panels: entries("chart", "positions", "rules", "dom", "order", "radar"),
  });

const frames = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-frame]")].map((f) => {
      const r = f.getBoundingClientRect();
      return { id: f.dataset.panelId, kind: f.dataset.panelKind, stack: f.dataset.wsFrame, shown: getComputedStyle(f).display !== "none", maximised: f.hasAttribute("data-ws-maximised"), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), tabs: [...f.querySelectorAll("[data-ws-tab]")].map((t) => t.dataset.wsTab), active: f.querySelector('[data-ws-tab][aria-selected="true"]')?.dataset.wsTab };
    }),
  );
const frameOf = async (id) => (await frames()).find((f) => f.tabs.includes(id));
const area = () => desk.page.evaluate(() => { const r = document.querySelector("[data-workspace]").getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; });
const centerOf = (selector) =>
  desk.page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }, selector);
const persisted = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") ?? "{}").sections?.workspace ?? null);
const settled = () => sleep(450);
const waitFrames = (n) => desk.page.waitFor((count) => document.querySelectorAll("[data-ws-frame]").length === count, { args: [n], what: `${n} panels on screen` });

/** the whole stored workspace has been saved with this many panels (the save waits 300 ms after the last change) */
const savedPanels = (n) => desk.page.waitFor((count) => { const w = JSON.parse(localStorage.getItem("kerf.sandbox.prefs") ?? "{}").sections?.workspace; return w && Object.keys(w.current.panels).length === count; }, { args: [n], what: `${n} panels stored` });

/** a workspace that is stored in the settings, and the desk opened on it: one frame for every stack */
async function openTree(ws, { width = 1920, height = 1080, name = null, prefs = {} } = {}) {
  await desk.open({ width, height, workspace: true, prefs: seedPrefs(ws, name, prefs) });
  await desk.page.waitFor((n) => document.querySelectorAll("[data-ws-frame]").length === n, { args: [stacksOf(ws)], what: "the panels" });
  await desk.run(6);
}
function stacksOf(ws) {
  let count = 0;
  const walk = (node) => (node.type === "stack" ? (count += 1) : node.children.forEach(walk));
  if (ws.root) walk(ws.root);
  return count;
}
/** a choice of the Add Panel menu */
const addKind = async (kind) => {
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the menu" });
  await desk.page.click((k) => document.querySelector(`[data-add-kind="${k}"]`), kind);
  await desk.frame();
};

/** a drag with the button held: the pointer goes in steps, `hold` runs while it is down, then it is let go */
async function dragFrom(from, to, hold) {
  const { page } = desk;
  await page.mouse("mouseMoved", from.x, from.y);
  await page.mouse("mousePressed", from.x, from.y);
  for (let i = 1; i <= 8; i += 1) {
    await page.mouse("mouseMoved", from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8, 1);
    await sleep(20);
  }
  if (hold) await hold();
  await page.mouse("mouseReleased", to.x, to.y);
  await desk.frame();
}

const inside = (outer, f) => f.x >= outer.x - 1 && f.y >= outer.y - 1 && f.x + f.w <= outer.x + outer.w + 1 && f.y + f.h <= outer.y + outer.h + 1;
const overlap = (a, b) => a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;

async function assertScreenHolds(at, expectedPanels) {
  const box = await area();
  const list = (await frames()).filter((f) => f.shown);
  if (expectedPanels !== undefined) assert.equal(list.length, expectedPanels, `${at}: the panels on screen`);
  for (const f of list) assert.ok(inside(box, f), `${at}: ${f.id} is inside the workspace (${JSON.stringify(f)} in ${JSON.stringify(box)})`);
  for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) assert.ok(!overlap(list[i], list[j]), `${at}: ${list[i].id} and ${list[j].id} do not overlap`);
  // every header is one line and none of its buttons is cut or wrapped
  const headers = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-header]")]
      .filter((h) => getComputedStyle(h.closest("[data-ws-frame]")).display !== "none")
      .map((h) => ({ height: Math.round(h.getBoundingClientRect().height), over: h.scrollWidth > h.clientWidth + 1, buttons: [...h.querySelectorAll("[data-ws-btn]")].map((b) => { const r = b.getBoundingClientRect(); const hr = h.getBoundingClientRect(); return r.right <= hr.right + 0.5 && r.left >= hr.left && r.height > 10; }) })),
  );
  for (const h of headers) {
    assert.equal(h.height, 28, `${at}: a header is one line`);
    assert.equal(h.over, false, `${at}: a header does not overflow`);
    assert.ok(h.buttons.every(Boolean), `${at}: the buttons of a header are all inside it`);
  }
  await desk.probe(at);
}

const press = (pattern, scope) => desk.press(pattern, scope);

/** a mode of the switch: pressed again while the desk is still drawing its first frames (a button redrawn under the pointer does not click), so it waits for what the press does and presses once more if it did not */
async function enterMode(mode) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await press(`^${mode}$`, "[data-cockpit-switch]");
    try {
      await desk.page.waitFor((m) => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === m, { args: [mode.toLowerCase()], what: `${mode} to be on`, timeout: 4000 });
      return;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}
const menuButton = (selector, text) => desk.page.click((s, t) => [...document.querySelectorAll(s)].find((b) => b.textContent.includes(t)), selector, text);

// the screens

test("CLASSIC is what the desk opens on: the four tabs, the market column and the bottom panel as always, a switch for the three modes, the Layouts menu and Add Panel in the tab bar", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    assert.equal(await desk.count("[data-workspace]"), 0, `${at}: no panels`);
    assert.equal(await desk.count('nav[aria-label="Main tabs"] [role="tab"]'), 4);
    assert.ok(await desk.exists("aside"), `${at}: the market column`);
    assert.ok(await desk.exists("[data-bottom-panel]"), `${at}: the bottom panel`);
    assert.ok(await desk.exists("[data-add-panel]"), `${at}: Add Panel`);
    assert.ok(await desk.exists("[data-cockpit-switch]") && (await desk.exists("[data-layouts-button]")), `${at}: the switch and the menu`);
    // the tab bar says every tab whole: Add Panel does not push the fourth one out
    const clipped = await desk.page.evaluate(() => { const nav = document.querySelector('nav[aria-label="Main tabs"]'); return nav.scrollWidth > nav.clientWidth + 1; });
    assert.equal(clipped, false, `${at}: the four tabs fit beside the controls`);
    await desk.probe(`${at} · CLASSIC`);
    assert.equal(await desk.stored("kerf.cockpit"), null);
  }
});

test("the three cockpit modes are workspaces of panels with what they show today, at three sizes, and a hand-built six-panel workspace holds too", { skip }, async () => {
  const kinds = { Clean: ["markets", "dom", "chart", "positions", "order"], Scalper: ["dom", "xray", "chart", "positions", "order"], Orderflow: ["chart", "positions", "order", "dom", "xray"] };
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    for (const mode of ["Clean", "Scalper", "Orderflow"]) {
      await enterMode(mode);
      await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the workspace" });
      await desk.run(8);
      const list = await frames();
      assert.equal(await desk.text("[data-workspace-name]"), mode, `${at}: the bar says which workspace`);
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-cockpit-switch]").dataset.cockpit), mode.toLowerCase(), `${at}: the switch lights ${mode}`);
      for (const kind of kinds[mode]) assert.ok(list.some((f) => f.tabs.some((t) => t === kind)), `${at} ${mode}: has ${kind}`);
      assert.equal(await desk.count('nav[aria-label="Main tabs"]'), 0, `${at}: no fixed tabs`);
      await assertScreenHolds(`${at} · ${mode}`);
    }
    // the mode again goes back to the page the user had
    await press("^Orderflow$", "[data-cockpit-switch]");
    await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "CLASSIC again" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-cockpit-switch]").dataset.cockpit), "none");
    await desk.probe(`${at} · back to CLASSIC`);
  }
  for (const [width, height] of VIEWPORTS) {
    await openTree(sixPanels(), { width, height });
    await assertScreenHolds(`${width}x${height} · six panels by hand`, 6);
  }
});

test("SCALPER has the DOM ladder with the tape under it and the 1-click size at hand; ORDERFLOW has CVD, Footprint and VPVR on and X-Ray under the DOM; CLEAN has no tape", { skip }, async () => {
  await desk.open({});
  await enterMode("Scalper");
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null);
  await desk.run(6);
  assert.ok(await desk.exists("[data-flow-signals]"), "SCALPER has the flow strip");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-dom-card="panel"] button[aria-pressed]')].find((b) => b.textContent.trim() === "DOM")?.getAttribute("aria-pressed")), "true", "the DOM ladder");
  assert.ok(await desk.exists("[data-quick-size]"), "the 1-click size is there while 1-click is locked");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-panel]").dataset.xrayPanel), "tape", "the tape under the ladder");
  const dom = await frameOf("dom");
  const tape = await frameOf("xray");
  assert.ok(tape.y >= dom.y + dom.h - 1 && Math.abs(tape.x - dom.x) <= 1, "the tape is under the ladder");
  await enterMode("Orderflow");
  await desk.run(6);
  assert.equal(await desk.stored("kerf.chart.flow"), "cvd,footprint,vpvr", "the flow views of the mode");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-panel]").dataset.xrayPanel), "xray");
  const orderflowDom = await frameOf("dom");
  const xray = await frameOf("xray");
  assert.ok(xray.y >= orderflowDom.y + orderflowDom.h - 1, "X-Ray under the DOM");
  await enterMode("Clean");
  await desk.run(4);
  assert.ok(!(await frameOf("xray")), "CLEAN has no tape");
  assert.ok(!(await desk.exists("[data-flow-signals]")), "no flow strip in CLEAN");
  assert.equal(await desk.stored("kerf.chart.layout"), "1");
});

// drag and drop

test("a panel dragged by its tab splits the screen where it is dropped: the zone is drawn while it goes, Esc cancels the drag, the sizes of the rest hold, and the workspace is stored", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  const before = await frames();
  const chart = await frameOf("chart");
  const from = await centerOf('[data-ws-tab="order"]');
  // Esc during the drag: the zone goes, nothing moves
  await dragFrom(from, { x: chart.x + 40, y: chart.y + chart.h / 2 }, async () => {
    await desk.page.waitFor(() => document.querySelector('[data-ws-drop="left"]') !== null, { what: "the left zone" });
    const zone = await desk.page.evaluate(() => { const r = document.querySelector('[data-ws-drop="left"]').getBoundingClientRect(); return { x: Math.round(r.left), w: Math.round(r.width) }; });
    assert.ok(Math.abs(zone.x - chart.x) <= 1 && Math.abs(zone.w - chart.w / 2) <= 2, `the zone is the left half of the chart: ${JSON.stringify(zone)}`);
    assert.match(await desk.text("[data-ws-ghost]"), /^Order$/i, "the panel travels with the pointer");
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-ws-drag-layer]") === null, { what: "the drag to end" });
  });
  await settled();
  assert.deepEqual(await frames(), before, "cancelled: nothing moved");
  assert.equal(await desk.page.evaluate(() => document.body.classList.contains("ws-dragging")), false, "the page is let go of");
  // let go on the left edge of the chart
  await dragFrom(from, { x: chart.x + 40, y: chart.y + chart.h / 2 });
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null);
  const after = await frames();
  assert.equal(after.length, before.length, "no panel lost");
  const order = await frameOf("order");
  const moved = await frameOf("chart");
  assert.ok(order.x + order.w <= moved.x, "the order entry is left of the chart");
  assert.ok(Math.abs(order.y - moved.y) <= 1 && Math.abs(order.h - moved.h) <= 1, "side by side");
  assert.ok(Math.abs(order.w - moved.w) <= 8, `each took half of the chart's room: ${order.w} and ${moved.w}`);
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.workspace.name === null, { what: "the changed workspace to be stored" });
  const stored = await persisted();
  assert.equal(stored.v, 1);
  assert.equal(stored.name, null, "it is not the built-in any more");
  assert.equal(Object.keys(stored.current.panels).length, 5);
  assert.equal(await desk.text("[data-workspace-name]"), "Clean · changed", "the bar says it is changed");
  await assertScreenHolds("after the split");
});

test("a panel dropped on the middle of another joins it as a tab; on its own place nothing happens; the tabs switch and move apart again", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  const chart = await frameOf("chart");
  const dom = await frameOf("dom");
  // its own place: no zone is drawn and nothing moves
  const own = await centerOf('[data-ws-tab="chart"]');
  const before = await frames();
  await dragFrom(own, { x: chart.x + chart.w / 2, y: chart.y + chart.h / 2 }, async () => {
    assert.ok(!(await desk.exists("[data-ws-drop]")), "no zone over its own place");
  });
  assert.deepEqual(await frames(), before, "nothing moved");
  // the tab of the DOM dropped on the chart's middle
  await dragFrom(await centerOf('[data-ws-tab="dom"]'), { x: chart.x + chart.w / 2, y: chart.y + chart.h / 2 }, async () => {
    await desk.page.waitFor(() => document.querySelector('[data-ws-drop="center"]') !== null, { what: "the tab zone" });
    const zone = await desk.page.evaluate(() => { const r = document.querySelector('[data-ws-drop="center"]').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
    assert.ok(Math.abs(zone.w - chart.w) <= 1 && Math.abs(zone.h - chart.h) <= 1, "the whole panel is the zone");
  });
  const joined = await frameOf("chart");
  assert.deepEqual(joined.tabs, ["chart", "dom"], "the DOM is a tab of the chart");
  assert.equal(joined.active, "dom", "and shows");
  assert.equal((await frames()).length, before.length - 1, "its own frame is gone");
  assert.ok(await desk.exists('[data-ws-frame] [data-dom-card="panel"]'), "the DOM card is the body");
  assert.ok(!(await desk.exists('[data-ws-frame] [data-chart-panel]')), "and the chart is behind it");
  void dom;
  await press("^Chart$", `[data-ws-frame="${joined.stack}"] [role="tablist"]`);
  await desk.page.waitFor(() => document.querySelector("[data-chart-panel]") !== null, { what: "the chart tab" });
  assert.equal((await frameOf("chart")).active, "chart");
  await assertScreenHolds("as tabs");
  // out again: dropped on the right edge of its own stack
  const stack = await frameOf("chart");
  await dragFrom(await centerOf('[data-ws-tab="dom"]'), { x: stack.x + stack.w - 30, y: stack.y + stack.h / 2 });
  const apart = await frameOf("dom");
  const left = await frameOf("chart");
  assert.notEqual(apart.stack, left.stack);
  assert.ok(apart.x >= left.x + left.w, "the DOM is right of the chart again");
  await assertScreenHolds("tabs moved apart");
});

test("a panel dropped on the edge of the whole screen takes a strip of it", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  const box = await area();
  await dragFrom(await centerOf('[data-ws-tab="positions"]'), { x: box.x + box.w / 2, y: box.y + box.h - 4 }, async () => {
    await desk.page.waitFor(() => document.querySelector('[data-ws-drop][data-ws-drop-target="screen"]') !== null, { what: "the screen edge" });
  });
  const positions = await frameOf("positions");
  assert.ok(positions.w >= box.w - 2, `across the whole screen: ${positions.w} of ${box.w}`);
  assert.ok(positions.y + positions.h >= box.y + box.h - 1 && positions.h > box.h * 0.15, "along the bottom");
  await assertScreenHolds("on the screen's edge", 5);
});

// resize

test("a divider is dragged: the panels follow the pointer without the workspace being stored until it is let go; the least size holds; a double click evens the two sides; the keys move it", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  const widths = async () => (await frames()).filter((f) => ["dom", "chart", "order"].includes(f.id)).sort((a, b) => a.x - b.x).map((f) => f.w);
  const [dom0, chart0, order0] = await widths();
  const bar = await desk.page.evaluate(() => { const d = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')][0]; const r = d.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, key: d.dataset.wsDivider }; });
  await savedPanels(5);
  const sizesBefore = JSON.stringify((await persisted()).current.root.sizes);
  await dragFrom(bar, { x: bar.x + 120, y: bar.y }, async () => {
    const [dom1, chart1] = await widths();
    assert.ok(dom1 > dom0 + 100 && chart1 < chart0 - 100, `the panels follow the pointer while it is down: ${dom0}->${dom1}, ${chart0}->${chart1}`);
    await sleep(450);
    assert.equal(JSON.stringify((await persisted()).current.root.sizes), sizesBefore, "nothing is stored while the divider is held");
  });
  const [dom2, chart2, order2] = await widths();
  assert.ok(dom2 - dom0 >= 110 && dom2 - dom0 <= 130, `the divider ended where the pointer did: ${dom0}->${dom2}`);
  assert.equal(order2, order0, "the third column did not move");
  assert.ok(Math.abs(dom2 + chart2 - (dom0 + chart0)) <= 2, "the pair keeps its room");
  await desk.page.waitFor((was) => JSON.stringify(JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.workspace.current.root.sizes) !== was, { args: [sizesBefore], what: "the sizes to be stored once it is let go" });
  await assertScreenHolds("after the resize");
  // the least size: dragged far to the left, the first column stops at the least of the panels in it (the market list over the DOM)
  const least = Math.max(PANEL_MIN.markets.w, PANEL_MIN.dom.w);
  const bar2 = await desk.page.evaluate(() => { const d = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')][0]; const r = d.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await dragFrom(bar2, { x: bar2.x - 1500, y: bar2.y });
  const [dom3] = await widths();
  assert.ok(dom3 >= least - 2 && dom3 <= least + 8, `the first column stops at its least size: ${dom3} (${least})`);
  assert.ok((await widths()).every((w) => w > 100), "nothing collapses");
  // a double click evens the two sides
  const bar3 = await centerOf('[data-ws-divider][data-dir="row"]');
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: bar3.x, y: bar3.y, button: "left", buttons: 1, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: bar3.x, y: bar3.y, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: bar3.x, y: bar3.y, button: "left", buttons: 1, clickCount: 2 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: bar3.x, y: bar3.y, button: "left", buttons: 0, clickCount: 2 });
  await desk.frame();
  const [dom4, chart4] = await widths();
  assert.ok(Math.abs(dom4 - chart4) <= 2, `the two sides are the same: ${dom4} and ${chart4}`);
  // the keys
  await desk.page.evaluate(() => document.querySelector('[data-ws-divider][data-dir="row"]').focus());
  await desk.key("ArrowRight");
  const [dom5] = await widths();
  assert.ok(dom5 > dom4, "the arrow key moves the divider");
  await assertScreenHolds("after the keys");
});

test("the dividers of a hand-built workspace each move the two panels they touch and no other", { skip }, async () => {
  await openTree(sixPanels());
  const before = await frames();
  const bars = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-divider]")].map((d) => ({ key: d.dataset.wsDivider, dir: d.dataset.dir })));
  assert.equal(bars.length, 5, "five dividers between six panels");
  const bar = await desk.page.evaluate(() => { const d = [...document.querySelectorAll('[data-ws-divider][data-dir="column"]')].find((x) => x.dataset.wsDivider.startsWith("c1:")); const r = d.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await dragFrom(bar, { x: bar.x, y: bar.y - 80 });
  const after = await frames();
  const same = (id) => JSON.stringify(before.find((f) => f.id === id)) === JSON.stringify(after.find((f) => f.id === id));
  assert.ok(same("dom") && same("order") && same("radar"), "the right column did not move");
  assert.ok((await frameOf("chart")).h < before.find((f) => f.id === "chart").h - 60, "the chart is shorter");
  assert.ok((await frameOf("positions")).h > before.find((f) => f.id === "positions").h + 60, "the panels under it are taller");
  await assertScreenHolds("six panels, one divider moved", 6);
});

// maximise

test("a panel is maximised by its button and by a double click on its header, fills the workspace, and gives it back by the same, or by Esc; the execution hotkeys keep Esc", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  const before = await frames();
  const box = await area();
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame] [data-ws-btn="maximise"][aria-label="Maximise Chart"]');
  await desk.frame();
  let list = await frames();
  const full = list.find((f) => f.maximised);
  assert.equal(full.id, "chart");
  assert.ok(Math.abs(full.w - box.w) <= 1 && Math.abs(full.h - box.h) <= 1, `it fills the workspace: ${JSON.stringify(full)}`);
  assert.equal(list.filter((f) => f.shown).length, 1, "the others are not shown");
  assert.equal(await desk.count("[data-ws-divider]"), 0, "no dividers over it");
  assert.ok(await desk.exists('[data-ws-btn="maximise"][aria-label="Restore Chart"]'), "the button says Restore");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-ws-btn="maximise"][aria-pressed="true"]') !== null), true);
  await desk.probe("maximised");
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Restore Chart"]');
  await desk.frame();
  assert.deepEqual(await frames(), before, "back exactly where everything was");
  // a double click on the header
  const header = await desk.page.evaluate(() => { const h = document.querySelector('[data-ws-frame][data-panel-id="dom"] [data-ws-grip]').getBoundingClientRect(); return { x: h.left + h.width / 2, y: h.top + h.height / 2 }; });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: header.x, y: header.y, button: "left", buttons: 1, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: header.x, y: header.y, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: header.x, y: header.y, button: "left", buttons: 1, clickCount: 2 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: header.x, y: header.y, button: "left", buttons: 0, clickCount: 2 });
  await desk.frame();
  assert.equal((await frames()).find((f) => f.maximised)?.id, "dom", "a double click on the header maximises");
  // Esc restores (the execution hotkeys are off)
  await desk.key("Escape");
  assert.equal((await frames()).filter((f) => f.maximised).length, 0, "Esc restores");
  assert.deepEqual(await frames(), before);
  // a field with the focus keeps its Esc: nothing is restored from inside a text field
  await desk.page.evaluate(() => document.querySelector('[data-ws-frame][data-panel-id="dom"] [data-ws-btn="maximise"]').click());
  await desk.page.evaluate(() => { const i = document.createElement("input"); i.id = "probe-field"; document.querySelector('[data-ws-frame][data-ws-maximised] [data-ws-body]').appendChild(i); i.focus(); });
  await desk.key("Escape");
  assert.equal((await frames()).find((f) => f.maximised)?.id, "dom", "Esc in a field does not restore");
  await desk.page.evaluate(() => { document.getElementById("probe-field").remove(); document.activeElement?.blur?.(); });
  await desk.key("Escape");
  assert.equal((await frames()).filter((f) => f.maximised).length, 0, "and Esc outside a field does");
  // with the execution hotkeys on, Esc is still only for closing (v1.1.3: it no longer cancels the market's orders): it restores and sends no cancel
  await desk.open({ workspace: true, prefs: seedPrefs(presetWorkspace("clean"), "Clean", { "kerf.hotkeys": "on" }) });
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 5);
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Maximise Chart"]');
  await desk.clearRequests();
  await desk.key("Escape");
  assert.equal((await frames()).filter((f) => f.maximised).length, 0, "Esc restores with the execution hotkeys on too");
  assert.equal((await desk.requests("/api/cancel-market")).length, 0, "and cancels no order");
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Maximise Chart"]');
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Restore Chart"]');
  assert.equal((await frames()).filter((f) => f.maximised).length, 0, "the button still restores");
});

test("a maximised chart keeps its drawing and its place when the others come back (the panel is never drawn again)", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  await desk.page.waitFor(() => document.querySelector("[data-chart-panel] [data-axis-rows]")?.dataset.axisRows !== undefined, { what: "the chart" });
  await desk.page.evaluate(() => { window.__chart = document.querySelector("[data-chart-panel] [data-axis-rows]"); });
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Maximise Chart"]');
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Restore Chart"]');
  assert.equal(await desk.page.evaluate(() => window.__chart === document.querySelector("[data-chart-panel] [data-axis-rows]")), true, "the same chart element, not a new one");
  // a panel that is split elsewhere does not redraw the chart either
  await dragFrom(await centerOf('[data-ws-tab="positions"]'), await (async () => { const o = await frameOf("order"); return { x: o.x + o.w / 2, y: o.y + 40 }; })());
  assert.equal(await desk.page.evaluate(() => window.__chart === document.querySelector("[data-chart-panel] [data-axis-rows]")), true, "moving another panel leaves the chart alone");
});

// pop-out

const lie = (patch) =>
  desk.page.evaluate((p) => {
    const sandbox = window.__KERF_SANDBOX__;
    sandbox.mangle = (m) => (m.t === "hello" ? { ...m, ...p } : m);
    const d = sandbox.desk();
    d.send(d.hello());
  }, patch);

test("a panel popped out leaves a placeholder and comes back when its window is closed or when it is brought back by hand; the sandbox says plainly that it has no windows", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  // the sandbox: the button says why it does nothing
  const sandboxTitle = await desk.page.evaluate(() => document.querySelector('[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]').title);
  assert.match(sandboxTitle, /Pop-out windows need the desk \(kerf\.exe\)/);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]').disabled), true);
  // a desk that has windows: the page is told so and window.open is a window we can watch
  await lie({ sandbox: false });
  await desk.page.evaluate(() => {
    window.__opened = [];
    window.open = (url, name, features) => {
      const handle = { closed: false, close() { this.closed = true; }, focus() {} };
      window.__opened.push({ url, name, features, handle });
      return handle;
    };
  });
  await desk.page.waitFor(() => !document.querySelector('[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]').disabled, { what: "the pop-out button" });
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="order"]') !== null, { what: "the placeholder" });
  const opened = await desk.page.evaluate(() => window.__opened.map((o) => ({ url: o.url, name: o.name, features: o.features })));
  assert.equal(opened.length, 1);
  // (the address also says which window opened it, "&from=<the page's id>")
  assert.match(opened[0].url, /\?pop=panel&kind=order(&from=[0-9a-z]+)?$/);
  assert.equal(opened[0].name, "kerf-pop-panel-order");
  assert.match(opened[0].features, /^popup=yes,width=\d+,height=\d+$/);
  assert.match(await desk.text('[data-ws-popped="order"]'), /Order is in a window of its own/);
  assert.ok(await desk.exists('[data-ws-tab="order"] [aria-hidden]'), "the tab carries the mark");
  assert.ok(!(await desk.exists("[data-order-entry]")), "the order entry is not drawn here");
  await assertScreenHolds("a panel in a window");
  // the window is closed: the panel is back
  await desk.page.evaluate(() => { window.__opened[0].handle.closed = true; });
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="order"]') === null && document.querySelector("[data-order-entry]") !== null, { what: "the panel to come back", timeout: 8000 });
  // the chart goes out with its market and timeframe, and is brought back by hand: the window is closed
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame][data-panel-id="chart"] [data-ws-btn="pop"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="chart"]') !== null);
  assert.match(await desk.page.evaluate(() => window.__opened[1].url), /\?pop=chart&coin=HYPE&interval=1m(&from=[0-9a-z]+)?$/);
  await press("^Popped out - bring back$", '[data-ws-popped="chart"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="chart"]') === null);
  assert.equal(await desk.page.evaluate(() => window.__opened[1].handle.closed), true, "bringing it back closes the window");
  // the desk's own window opens windows and gives nothing back: the pop-out says it is there and that it leaves
  await lie({ sandbox: false, window: { shown: "native" } });
  await desk.page.evaluate(() => { window.open = (url, name) => { window.__native = name; return null; }; });
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]') !== null);
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="order"]') !== null);
  await desk.page.evaluate(() => {
    const channel = new BroadcastChannel(`kerf-pop-${location.port}`);
    channel.postMessage({ kind: "closed", name: window.__native });
    channel.close();
  });
  await desk.page.waitFor(() => document.querySelector('[data-ws-popped="order"]') === null, { what: "the window that says it is leaving" });
  assert.deepEqual(desk.page.errors, []);
});

test("every panel has a window of its own: a pop-out page shows the panel alone, with its name in the header, at three sizes", { skip }, async () => {
  const kinds = ["order", "xray", "footprint", "derivs", "pulse", "rules", "script", "radar", "pairs", "guard", "markets"];
  for (const kind of kinds) {
    await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=${kind}`);
    await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null, { what: `the ${kind} window` });
    await desk.run(4);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-popout]").dataset.popout), "panel");
    assert.ok(await desk.exists(`[data-ws-body-kind="${kind}"]`), `${kind}: its panel is the body`);
    const title = await desk.text("[data-pop-header] .panel-title");
    assert.ok(title.length > 3, `${kind}: named in the header (${title})`);
    assert.equal(await desk.count("[data-ws-frame]"), 0, `${kind}: no workspace around it`);
    await desk.probe(`${kind} window`);
  }
  for (const [width, height] of VIEWPORTS) {
    await desk.page.viewport(width, height);
    await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=order`);
    await desk.page.waitFor(() => document.querySelector("[data-pop-header]") !== null);
    await desk.run(4);
    await desk.probe(`order window at ${width}x${height}`);
  }
  // an address that names no panel of the workspace is not a pop-out: the desk opens
  await desk.page.viewport(1920, 1080);
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=hologram`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("header.hdr") !== null, { what: "the desk" });
  assert.equal(await desk.count("[data-popout]"), 0, "the desk, not a window of a panel");
  // a window of a panel tells the desk that it is there and leaves
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=rules`);
  await desk.page.evaluate(() => { window.__heard = []; const c = new BroadcastChannel(`kerf-pop-${location.port}`); c.onmessage = (e) => window.__heard.push(e.data); window.__listener = c; });
  await desk.page.waitFor(() => window.__heard.some((m) => m.kind === "alive" && m.name === "kerf-pop-panel-rules"), { what: "the window to say it is there", timeout: 6000 });
});

// add and close

test("Add Panel: the menu lists the fifteen kinds with a mark on the open ones; a kind that is open is shown where it is, a new one is added beside the biggest panel, the chart up to four; a panel is closed by its x and the last one stays", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the menu" });
  const kinds = await desk.page.evaluate(() => [...document.querySelectorAll("[data-add-kind]")].map((b) => [b.dataset.addKind, b.dataset.open ?? null]));
  assert.equal(kinds.length, 15);
  assert.deepEqual(kinds.filter(([, open]) => open).map(([kind]) => kind).sort(), ["chart", "dom", "markets", "order", "positions"], "the open ones are marked");
  await desk.probe("the Add Panel menu", "[data-add-panel-menu]");
  // a new kind
  await desk.page.click(() => document.querySelector('[data-add-kind="radar"]'));
  await waitFrames(6);
  assert.ok(await desk.exists('[data-ws-frame][data-panel-id="radar"]'));
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-add-panel-menu]")), null, "the menu closes");
  await assertScreenHolds("radar added", 6);
  // one that is open: shown, not added
  await addKind("radar");
  assert.equal((await frames()).length, 6, "no second radar");
  // the chart: up to four
  for (let i = 0; i < 4; i += 1) await addKind("chart");
  const charts = (await frames()).filter((f) => f.kind === "chart");
  assert.equal(charts.length, 4, "four charts and no more");
  assert.deepEqual(charts.map((f) => f.id).sort(), ["chart", "chart-2", "chart-3", "chart-4"]);
  assert.ok(await desk.exists("[data-chart-cell]"), "the further charts are charts of the dock");
  await desk.run(6);
  await assertScreenHolds("four charts");
  // closing
  const count = (await frames()).length;
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame][data-panel-id="chart-4"] [data-ws-btn="close"]');
  await desk.frame();
  assert.equal((await frames()).length, count - 1);
  assert.ok(!(await frameOf("chart-4")));
  await savedPanels(count - 1);
  assert.equal(Object.keys((await persisted()).current.panels).length, count - 1, "the closed panel is gone from the stored workspace");
  // down to the last panel: its close is disabled
  for (let guard = 0; guard < 20 && (await frames()).length > 1; guard += 1) {
    await desk.page.click((s) => document.querySelector(s), '[data-ws-frame] [data-ws-btn="close"]:not([disabled])');
    await desk.frame();
  }
  assert.equal((await frames()).length, 1, "one panel is left");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-ws-btn="close"]').disabled), true, "the last panel cannot be closed");
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-ws-btn="close"]').title), /last panel stays/);
  await assertScreenHolds("a single panel", 1);
});

test("Add Panel on CLASSIC turns the fixed page into a free workspace of its content as panels with the new one added", { skip }, async () => {
  await desk.open({});
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null);
  assert.match(await desk.text("[data-add-panel-menu]"), /CLASSIC is the fixed page/);
  await desk.page.click(() => document.querySelector('[data-add-kind="rules"]'));
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the free workspace" });
  const list = await frames();
  for (const kind of ["markets", "dom", "chart", "order", "positions", "rules"]) assert.ok(list.some((f) => f.kind === kind), `${kind} is a panel`);
  assert.equal(await desk.text("[data-workspace-name]"), "Custom");
  await desk.run(6);
  await assertScreenHolds("from CLASSIC");
});

// layouts

test("Save As keeps the screen under a name, and a reload brings the same tree back from the settings; the sandbox's saved layouts last for the visit", { skip }, async () => {
  await openTree(presetWorkspace("scalper"), { name: "Scalper" });
  // move a panel so that the screen is not a built-in one
  await dragFrom(await centerOf('[data-ws-tab="order"]'), await (async () => { const c = await frameOf("chart"); return { x: c.x + c.w / 2, y: c.y + c.h - 30 }; })());
  const mine = await frames();
  await press("^Layouts", "[data-workspace-bar]");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null);
  await press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null);
  await press("^Save As", '[data-ws-dialog="manager"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') !== null);
  // a name that is refused is said before it is sent
  await desk.typeInto("[data-ws-save-name]", "Clean");
  assert.match(await desk.text('[data-ws-dialog="save"]'), /Clean is a workspace that comes with the desk/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ws-save]").disabled), true);
  await desk.typeInto("[data-ws-save-name]", "x".repeat(41));
  assert.match(await desk.text('[data-ws-dialog="save"]'), /at most 40 characters/);
  await desk.typeInto("[data-ws-save-name]", "My desk");
  await press("^Save$", '[data-ws-dialog="save"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') === null, { what: "the dialog to close" });
  const saved = (await desk.requests("/api/layouts/save")).at(-1);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.body.name, "My desk");
  assert.equal(saved.body.layout.v, 2, "a layout as stored is version 2");
  assert.equal(Object.keys(saved.body.layout.workspace.panels).length, 6);
  assert.equal(saved.body.layout.workspace.panels.chart.layout, "1", "a panel's state is in it");
  await savedPanels(6);
  await settled();
  // reload: the same tree comes back without anything being asked for
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll("[data-ws-frame]").length === 5, { what: "the workspace after the reload" });
  await desk.run(6);
  const back = await frames();
  assert.deepEqual(back.map((f) => [f.id, f.x, f.y, f.w, f.h]).sort(), mine.map((f) => [f.id, f.x, f.y, f.w, f.h]).sort(), "the same tree, the same places");
  assert.equal(await desk.text("[data-workspace-name]"), "Custom", "it was changed from the built-in: the bar does not claim the name");
  await assertScreenHolds("after the reload");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length), 0, "the sandbox's saved layouts last for the visit");
});

test("an unreadable stored workspace opens CLASSIC and never an error: a damaged section, a newer format, an unknown panel", { skip }, async () => {
  const section = (value) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: value } }) });
  for (const [what, value] of [
    ["garbage", { v: 1, current: "nonsense", name: 5 }],
    ["a newer format", { v: 7, current: captureWorkspace(presetWorkspace("clean")), name: "Clean" }],
    ["no tree", { v: 1, current: { root: null, panels: {} }, name: null }],
    ["panels that are not known", { v: 1, current: { root: { type: "stack", id: "a", panels: ["hologram"], active: "hologram" }, panels: { hologram: { kind: "hologram" } } }, name: null }],
  ]) {
    await desk.open({ prefs: section(value) });
    assert.equal(await desk.count("[data-workspace]"), 0, `${what}: CLASSIC`);
    assert.deepEqual(desk.page.errors, [], what);
  }
  // a tree with one unknown panel among the known: repaired
  const ws = { root: { type: "split", id: "r", dir: "row", sizes: [0.5, 0.5], children: [{ type: "stack", id: "a", panels: ["chart", "hologram"], active: "hologram" }, { type: "stack", id: "b", panels: ["order"], active: "order" }] }, panels: { chart: { kind: "chart" }, hologram: { kind: "hologram" }, order: { kind: "order" } } };
  await desk.open({ workspace: true, prefs: section({ v: 1, current: ws, name: null }) });
  assert.deepEqual((await frames()).map((f) => f.id).sort(), ["chart", "order"]);
  await assertScreenHolds("repaired");
});

test("the layouts manager: rename (the core's refusals said as they are), duplicate, delete in two steps, apply", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  for (const name of ["Alpha", "Beta"]) await desk.post("/api/layouts/save", { name, layout: { v: 2, workspace: captureWorkspace(presetWorkspace("scalper")) } });
  await desk.clearRequests();
  await press("^Layouts", "[data-workspace-bar]");
  await press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 2, { what: "the saved layouts" });
  assert.match(await desk.text('[data-manager-row="Alpha"]'), /6 panels: dom, xray, markets, chart, positions, order/, "what a layout holds is told");
  await desk.probe("the manager", '[data-ws-dialog="manager"]');
  // rename
  await press("^Rename$", '[data-manager-row="Alpha"]');
  await desk.typeInto("[data-manager-rename-input]", "Beta");
  await desk.key("Enter");
  assert.match(await desk.text('[data-ws-dialog="manager"]'), /a layout is already called "Beta"/, "a name taken is said in the core's words");
  assert.equal((await desk.requests("/api/layouts/rename")).length, 0, "and not sent");
  await desk.typeInto("[data-manager-rename-input]", "x".repeat(41));
  await desk.key("Enter");
  assert.match(await desk.text('[data-ws-dialog="manager"]'), /a layout's name is 1-40 characters/);
  await desk.typeInto("[data-manager-rename-input]", "  Gamma  ");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-manager-row="Gamma"]') !== null, { what: "the renamed layout" });
  const renamed = (await desk.requests("/api/layouts/rename")).at(-1);
  assert.deepEqual(renamed.body, { name: "Alpha", to: "Gamma" });
  assert.equal(renamed.ok, true);
  assert.equal(await desk.count('[data-manager-row="Alpha"]'), 0);
  // Esc in the rename field closes the field, not the dialog
  await press("^Rename$", '[data-manager-row="Gamma"]');
  await desk.key("Escape");
  assert.ok(await desk.exists('[data-ws-dialog="manager"]'), "the dialog stays");
  assert.ok(!(await desk.exists("[data-manager-rename-input]")), "the field is gone");
  // duplicate
  await press("^Duplicate$", '[data-manager-row="Gamma"]');
  await desk.page.waitFor(() => document.querySelector('[data-manager-row="Gamma copy"]') !== null, { what: "the copy" });
  assert.equal((await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts)).length, 3);
  // delete: two steps
  await press("^Delete$", '[data-manager-row="Beta"]');
  assert.equal((await desk.requests("/api/layouts/remove")).length, 0, "the first press only asks");
  assert.ok(await desk.exists('[data-manager-row="Beta"]'));
  await press("^Delete it\\?$", '[data-manager-row="Beta"]');
  await desk.page.waitFor(() => document.querySelector('[data-manager-row="Beta"]') === null, { what: "the layout to go" });
  assert.deepEqual((await desk.requests("/api/layouts/remove")).at(-1).body, { name: "Beta" });
  // apply: the screen becomes the layout
  await press("^Apply$", '[data-manager-row="Gamma"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') === null && document.querySelector("[data-xray-panel]") !== null, { what: "the layout applied" });
  assert.equal(await desk.text("[data-workspace-name]"), "Gamma");
  await assertScreenHolds("after applying a saved layout", 5);
  assert.deepEqual(desk.page.errors, []);
});

test("export and import: a layout or all of them as a JSON file, a file picked or dropped is checked and the replacement of a layout of the same name is asked before it is made; a file that is not one is refused with the reason", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  await desk.post("/api/layouts/save", { name: "Flow", layout: { v: 2, workspace: captureWorkspace(presetWorkspace("orderflow")) } });
  await desk.post("/api/layouts/save", { name: "Old", layout: { v: 1, tab: "pairs" } });
  await desk.page.evaluate(() => {
    window.__files = [];
    const real = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      window.__files.push(blob);
      return real(blob);
    };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__downloads = [...(window.__downloads ?? []), this.download];
      return click.call(this);
    };
  });
  await press("^Layouts", "[data-workspace-bar]");
  await press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 2);
  // (an export asks first what goes into the file, and goes back to the manager when it is done)
  await press("^Export$", '[data-manager-row="Flow"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"]') !== null, { what: "the export dialog" });
  await press("^Export 1 layout$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => window.__files.length === 1, { what: "the file" });
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null, { what: "back in the manager" });
  const one = JSON.parse(await desk.page.evaluate(() => window.__files[0].text()));
  assert.equal(one.kerf_layouts, 1);
  assert.equal(typeof one.exported_ms, "number");
  assert.deepEqual(one.layouts.map((l) => l.name), ["Flow"]);
  assert.equal(one.layouts[0].layout.v, 2);
  assert.equal(await desk.page.evaluate(() => window.__downloads.at(-1)), "kerf-layout-flow.json");
  await press("^Export all$", '[data-ws-dialog="manager"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"]') !== null, { what: "the export dialog" });
  await press("^Export 2 layouts$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => window.__files.length === 2);
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null, { what: "back in the manager" });
  const all = JSON.parse(await desk.page.evaluate(() => window.__files[1].text()));
  assert.deepEqual(all.layouts.map((l) => l.name), ["Flow", "Old"]);
  assert.match(await desk.page.evaluate(() => window.__downloads.at(-1)), /^kerf-layouts-\d{4}-\d{2}-\d{2}\.json$/);
  // a file dropped: Flow is saved already, Fresh is new
  const file = JSON.stringify({ kerf_layouts: 1, exported_ms: 1, layouts: [{ name: "flow", layout: { v: 2, workspace: captureWorkspace(presetWorkspace("clean")) } }, { name: "Fresh", layout: { v: 1, tab: "guard" } }, { name: "From the future", layout: { v: 9 } }] });
  await desk.clearRequests();
  await desk.dropFile("[data-manager-drop]", "mine.json", file);
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review" });
  assert.match(await desk.text('[data-import-item="flow"]'), /replaces the saved layout Flow/);
  assert.match(await desk.text('[data-import-item="Fresh"]'), /new/);
  assert.match(await desk.text("[data-import-skipped]"), /"From the future": this layout was saved by a newer KERF/);
  assert.equal((await desk.requests("/api/layouts/save")).length, 0, "nothing is saved before it is asked for");
  assert.match(await desk.text("[data-manager-import-confirm]"), /^replace 1 and import 2$/i);
  await desk.probe("the import review", '[data-ws-dialog="manager"]');
  await press("^Replace 1 and import 2$", "[data-manager-import-review]");
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") === null, { what: "the import to finish" });
  const saves = await desk.requests("/api/layouts/save");
  assert.deepEqual(saves.map((s) => s.body.name), ["flow", "Fresh"]);
  const listed = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.map((l) => l.name));
  assert.deepEqual(listed, ["flow", "Old", "Fresh"], "the layout of the same name was replaced where it was, in the spelling of the file");
  // files that are not layouts files
  for (const [text, reason] of [["{ nope", /not JSON/], ["[1]", /not a JSON object/], ['{"layouts": []}', /no "kerf_layouts" mark/], ['{"kerf_layouts": 2, "layouts": []}', /newer KERF \(format 2\)/], ['{"kerf_layouts": 1, "layouts": []}', /holds no layouts/]]) {
    await desk.dropFile("[data-manager-drop]", "bad.json", text);
    await desk.page.waitFor(() => document.querySelector("[data-manager-import-error]") !== null, { what: "the refusal" });
    assert.match(await desk.text("[data-manager-import-error]"), reason);
    assert.match(await desk.text("[data-manager-import-error]"), /^bad\.json: /);
    await press("^Dismiss$", "[data-manager-import-error]");
  }
  assert.equal((await desk.requests("/api/layouts/save")).length, 2, "none of them saved anything");
  // the picker takes a file too
  assert.ok(await desk.exists('[data-manager-file][type="file"]'), "a file picker");
});

test("the factory reset asks first, goes back to CLASSIC, and keeps the saved layouts", { skip }, async () => {
  await openTree(presetWorkspace("scalper"), { name: "Scalper" });
  await desk.post("/api/layouts/save", { name: "Keep me", layout: { v: 1 } });
  await press("^Layouts", "[data-workspace-bar]");
  await press("^Reset to factory", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Reset to factory"]') !== null, { what: "the question" });
  assert.match(await desk.text('[role="dialog"][aria-label="Reset to factory"]'), /back to CLASSIC.*saved layouts are kept/i);
  // cancelled: nothing changes
  await press("^Cancel$", '[role="dialog"][aria-label="Reset to factory"]');
  assert.ok(await desk.exists("[data-workspace]"), "still on the workspace");
  await press("^Layouts", "[data-workspace-bar]");
  await press("^Reset to factory", "[data-layouts-menu]");
  await press("^Reset to CLASSIC$", '[role="dialog"][aria-label="Reset to factory"]');
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4 && document.querySelector("[data-workspace]") === null, { what: "CLASSIC" });
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length), 1, "the saved layout is kept");
  await desk.page.waitFor(() => { const w = JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.workspace; return w.current.root === null; }, { what: "CLASSIC stored" });
  assert.equal((await persisted()).name, "Classic");
  await desk.probe("after the factory reset");
});

test("a version 1 layout applies as CLASSIC with its tab, over a workspace; one with a tree puts the tree on screen; the menu lists the workspaces, the saved layouts and the built-in ones", { skip }, async () => {
  await openTree(presetWorkspace("scalper"), { name: "Scalper" });
  await desk.post("/api/layouts/save", { name: "Old pairs", layout: { v: 1, tab: "pairs", bottom: { tab: "orders" } } });
  await desk.post("/api/layouts/save", { name: "Odd tree", layout: { v: 2, workspace: { root: { type: "split", id: "r", dir: "row", sizes: [0.3, 0.7], children: [{ type: "stack", id: "a", panels: ["hologram", "markets"], active: "hologram" }, { type: "stack", id: "b", panels: ["chart"], active: "chart" }] }, panels: { hologram: { kind: "hologram" }, markets: { kind: "markets" }, chart: { kind: "chart" } } } } });
  await press("^Layouts", "[data-workspace-bar]");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null);
  assert.match(await desk.text("[data-layouts-menu]"), /Workspaces.*Classic.*Clean.*✓ Scalper.*Orderflow.*Saved · 2.*Old pairs.*Odd tree.*Built in Execution.*Pairs.*Review.*Manage layouts.*Reset to factory/i);
  await press("^Odd tree$", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-workspace-name="Odd tree"]') !== null, { what: "the tree" });
  assert.deepEqual((await frames()).map((f) => f.id).sort(), ["chart", "markets"], "the unknown panel was dropped");
  await assertScreenHolds("an odd tree repaired", 2);
  await press("^Layouts", "[data-workspace-bar]");
  await press("^Old pairs$", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "CLASSIC" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]').textContent.includes("Pairs")), true, "its tab");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [aria-selected='true']").textContent.trim().startsWith("Open orders")), true, "its bottom tab");
  // a layout of an older KERF that names a cockpit mode applies exactly as it did: the fixed page, in that mode
  await desk.post("/api/layouts/save", { name: "Old orderflow", layout: { v: 1, tab: "smart", cockpit: "orderflow", charts: { mode: "candles", layout: "1", flow: "cvd,footprint,vpvr" }, dom: { view: "dom" } } });
  await press("^Layouts", "main");
  await desk.page.waitFor(() => document.querySelector('[data-layout-row="Old orderflow"]') !== null);
  await press("^Old orderflow$", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === "orderflow", { what: "the mode" });
  assert.equal(await desk.count("[data-workspace]"), 0, "the fixed page, not panels");
  assert.equal(await desk.count('nav[aria-label="Main tabs"] [role="tab"]'), 4);
  assert.ok(await desk.exists('aside [data-dom-extra="xray"]'), "with the chrome of the mode: X-Ray under the ladder");
  assert.equal(await desk.stored("kerf.chart.flow"), "cvd,footprint,vpvr");
  // the built-in layouts that came before still set only what they name, on CLASSIC
  await press("^Layouts", "main");
  await press("Review", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.includes("Edge Radar"));
  await desk.probe("a version 1 layout on CLASSIC");
});

test("every kind of panel draws what it is, alone on the whole screen, at three sizes: nothing overflows, nothing is cut, no panel trips its Error Boundary", { skip }, async () => {
  const kinds = ["chart", "dom", "order", "positions", "xray", "footprint", "derivs", "pulse", "rules", "script", "radar", "pairs", "guard", "analytics", "markets"];
  const all = normalise({ root: stackJson("a", ...kinds, "chart-2"), panels: { ...entries(...kinds), "chart-2": { kind: "chart" } } });
  const marks = { chart: "[data-chart-panel]", dom: "[data-dom-card]", order: "[data-order-entry]", positions: "[data-bottom-panel]", xray: "[data-xray-panel]", footprint: "[data-chart-solo]", derivs: "[data-stats-card]", pulse: "[data-pulse-panel]", rules: "[data-rules-tab]", script: "[data-scripts-tab]", radar: "[data-ws-body-kind=radar] *", pairs: "[data-ws-body-kind=pairs] *", guard: "[data-ws-body-kind=guard] *", analytics: "[data-analytics-view]", markets: "[data-ws-body-kind=markets] .panel", "chart-2": "[data-chart-cell]" };
  for (const [width, height] of VIEWPORTS) {
    await openTree(all, { width, height });
    for (const id of [...kinds, "chart-2"]) {
      const at = `${width}x${height} · ${id}`;
      await desk.page.click((i) => document.querySelector(`[data-ws-tab="${i}"]`), id);
      await desk.page.waitFor((selector) => document.querySelector(selector) !== null, { args: [marks[id]], what: `the ${id} panel` });
      await desk.run(3);
      assert.equal((await frames()).length, 1, `${at}: one frame holds them all`);
      const title = await desk.text('[data-ws-tab][aria-selected="true"]');
      assert.ok(title.length > 2, `${at}: the tab says what it is`);
      await desk.probe(at);
    }
  }
});

// the menus and dialogs

test("the Layouts menu, the Add Panel menu, the layouts manager with an import under review, Save As and the factory reset each fit the window at three sizes: no overflow, nothing cut, nothing on top of anything", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openTree(presetWorkspace("scalper"), { width, height, name: "Scalper" });
    for (const name of ["Alpha", "Beta", "A layout with a rather long name of forty ch"]) await desk.post("/api/layouts/save", { name: name.slice(0, 40), layout: { v: 2, workspace: captureWorkspace(presetWorkspace("orderflow")) } });
    // the Layouts menu with saved layouts
    await press("^Layouts", "[data-workspace-bar]");
    await desk.page.waitFor(() => document.querySelectorAll("[data-layout-row]").length === 3, { what: "the saved layouts in the menu" });
    await desk.probe(`${at} · the Layouts menu`, "[data-layouts-menu]");
    const menu = await desk.page.evaluate(() => { const r = document.querySelector("[data-layouts-menu]").getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
    assert.ok(menu.bottom <= height + 1 && menu.top >= 0 && menu.left >= 0 && menu.right <= width + 1, `${at}: the menu is inside the window`);
    await desk.key("Escape");
    // the Add Panel menu
    await desk.page.click(() => document.querySelector("[data-add-panel]"));
    await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null);
    await desk.probe(`${at} · the Add Panel menu`, "[data-add-panel-menu]");
    const add = await desk.page.evaluate(() => { const r = document.querySelector("[data-add-panel-menu]").getBoundingClientRect(); return { bottom: r.bottom, right: r.right }; });
    assert.ok(add.bottom <= height + 1 && add.right <= width + 1, `${at}: the menu is inside the window`);
    await desk.key("Escape");
    // the manager, with a file dropped on it
    await press("^Layouts", "[data-workspace-bar]");
    await press("^Manage layouts", "[data-layouts-menu]");
    await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 3);
    await desk.probe(`${at} · the layouts manager`, '[data-ws-dialog="manager"]');
    await desk.dropFile("[data-manager-drop]", "mine.json", JSON.stringify({ kerf_layouts: 1, exported_ms: 1, layouts: [{ name: "alpha", layout: { v: 1 } }, { name: "Fresh", layout: { v: 1 } }, { name: "From the future", layout: { v: 9 } }] }));
    await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null);
    await desk.probe(`${at} · the import review`, '[data-ws-dialog="manager"]');
    await desk.dropFile("[data-manager-drop]", "bad.json", "{ nope");
    await desk.page.waitFor(() => document.querySelector("[data-manager-import-error]") !== null);
    await desk.probe(`${at} · a file that is refused`, '[data-ws-dialog="manager"]');
    const dialog = await desk.page.evaluate(() => { const r = document.querySelector('[data-ws-dialog="manager"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
    assert.ok(dialog.top >= 0 && dialog.bottom <= height + 1, `${at}: the dialog is inside the window`);
    // Save As, then the reset
    await press("^Save As", '[data-ws-dialog="manager"]');
    await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') !== null);
    await desk.typeInto("[data-ws-save-name]", "Alpha");
    await desk.probe(`${at} · Save As`, '[data-ws-dialog="save"]');
    await desk.key("Escape");
    await press("^Layouts", "[data-workspace-bar]");
    await press("^Reset to factory", "[data-layouts-menu]");
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Reset to factory"]') !== null);
    await desk.probe(`${at} · the factory reset`, '[role="dialog"][aria-label="Reset to factory"]');
    await desk.key("Escape");
    assert.ok(await desk.exists("[data-workspace]"), `${at}: still on the workspace`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

// the rest of the page's way into a panel

test("on a workspace the page's own ways into a panel open it: a palette command for the Rules tab shows the Rules panel, Alt+1..4 the main tabs as panels, a Smart Maker opened from elsewhere the order entry", { skip }, async () => {
  await openTree(presetWorkspace("clean"), { name: "Clean" });
  assert.ok(!(await frameOf("rules")) && !(await frameOf("radar")));
  await desk.palette("Open Rules");
  await desk.page.click((c) => document.querySelector(`[data-overlay] [data-command="${c}"]`), "bottom:rules");
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame][data-panel-id="rules"]') !== null, { what: "the Rules panel" });
  await desk.page.waitFor(() => document.querySelector("[data-rules-tab]") !== null);
  // Alt+1 is the Edge Radar tab: a panel of its own here
  await desk.chord("1", "Digit1", 1, 49);
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame][data-panel-id="radar"]') !== null, { what: "the Radar panel" });
  // the Order Entry panel hidden behind the chart's tab is shown again by Alt+3, the Smart Maker tab
  const chart = await frameOf("chart");
  await dragFrom(await centerOf('[data-ws-tab="order"]'), { x: chart.x + chart.w / 2, y: chart.y + chart.h / 2 });
  await desk.page.evaluate(() => document.querySelector('[data-ws-tab="chart"]').click());
  assert.equal((await frameOf("order")).active, "chart", "the chart is shown, the order entry is behind it");
  await desk.chord("3", "Digit3", 1, 51);
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame] [data-order-entry]') !== null, { what: "the order entry" });
  assert.equal((await frameOf("order")).active, "order");
  await assertScreenHolds("after the routes");
});

// a panel that throws

test("a panel that throws stays in its own box: the rest of the workspace works and the panel says what failed and can be tried again", { skip }, async () => {
  await openTree(sixPanels());
  desk.page.errors.length = 0;
  await desk.page.evaluate(() => { const d = window.__KERF_SANDBOX__.desk(); d.send({ t: "rules", rules: null, paused: false }); });
  await desk.page.waitFor(() => /Rules failed/.test(document.querySelector('[data-ws-frame][data-panel-id="rules"]')?.innerText ?? ""), { what: "the Rules panel to fail" });
  assert.match(await desk.text('[data-ws-frame][data-panel-id="rules"]'), /Rules failed: .*The rest of the desk works/);
  assert.ok(await desk.exists("[data-chart-panel] [data-axis-rows]") || (await desk.exists("[data-chart-panel]")), "the chart is there");
  assert.ok(await desk.exists("[data-order-entry]"), "the order entry too");
  assert.equal((await frames()).length, 6, "every frame is still on screen");
  assert.ok(await desk.exists("[data-ws-btn='close']"), "and the headers work");
  assert.ok(desk.page.errors.some((e) => /panel failed/.test(e)), "the boundary reports it in the console");
  await desk.page.evaluate(() => { const d = window.__KERF_SANDBOX__.desk(); d.send({ t: "rules", ...d.rules.list() }); });
  await press("^Try again$", '[data-ws-frame][data-panel-id="rules"]');
  await desk.page.waitFor(() => document.querySelector("[data-rules-tab]") !== null, { what: "the panel to come back" });
  desk.page.errors.length = 0;
  await assertScreenHolds("after the panel recovered");
});
