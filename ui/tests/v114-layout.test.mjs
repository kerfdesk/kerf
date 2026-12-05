// v1.1.4 layout fixes, the parts that need no browser (the browser half is v114-layout-visual.test.mjs):
//  - a screen that is a built-in workspace by its tree goes by that name ("Custom" is for the person's own arrangement)
//  - the market list brings the open market into its window with the least scroll
//  - the market list asks for its height only when it has a column of its own
//  - a markout label wider than the pane is left out whole, never cut by the pane's edge
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { MARKOUT_EDGE_PX, placeMarkouts } from "../src/chartMarkers.ts";
import { shownName, workspaceCell } from "../src/workspace.ts";
import { MARKETS_ALONE_H, PANEL_MIN, panelMins, revealScrollTop } from "../src/workspaceLayout.ts";
import { CLASSIC, PRESET_IDS, PRESET_NAMES, captureWorkspace, closePanel, parseWorkspace, presetOfWorkspace, presetWorkspace, toggleMaximise } from "../src/workspaceTree.ts";

beforeEach(() => {
  workspaceCell.set({ ws: CLASSIC, name: "Classic", dirty: false });
});

// the name of the screen

test("a screen that is a built-in workspace by its tree is that workspace, whatever name was stored, at every window size", () => {
  for (const id of PRESET_IDS) {
    for (const size of ["large", "regular", "compact"]) {
      const ws = presetWorkspace(id, size);
      assert.equal(presetOfWorkspace(ws), id, `${id} ${size}`);
      assert.equal(shownName({ ws, name: null }), PRESET_NAMES[id], `${id} ${size}: stored without a name`);
      // what is stored and read back is the same screen: the comparison does not fail on a load
      const back = parseWorkspace(JSON.parse(JSON.stringify(captureWorkspace(ws))));
      assert.equal(presetOfWorkspace(back), id, `${id} ${size}: after a store and a load`);
    }
  }
});

test("the stored name stays what it is, and an arrangement of the person's own is Custom", () => {
  const clean = presetWorkspace("clean");
  assert.equal(shownName({ ws: clean, name: "My desk" }), "My desk", "a saved layout keeps its name");
  assert.equal(shownName({ ws: clean, name: "Clean" }), "Clean");
  // a panel closed: the tree is nobody's built-in any more
  const closed = closePanel(clean, "dom");
  assert.notEqual(closed, clean);
  assert.equal(presetOfWorkspace(closed), null);
  assert.equal(shownName({ ws: closed, name: null }), null, "null is the page's Custom");
  assert.equal(shownName({ ws: CLASSIC, name: null }), null, "the fixed page is no mode");
});

test("a panel maximised for the moment does not take the mode's name from the screen; a change of a panel's own state does not either", () => {
  const clean = presetWorkspace("clean");
  const full = toggleMaximise(clean, "chart");
  assert.equal(full.maximised, "chart");
  assert.equal(presetOfWorkspace(full), "clean");
  assert.equal(shownName({ ws: full, name: null }), "Clean");
  // the chart's tools, the DOM's view: state, not arrangement
  const states = { ...clean, panels: { ...clean.panels, dom: { ...clean.panels.dom, view: "dom" }, chart: { ...clean.panels.chart, tools: "on" } } };
  assert.equal(presetOfWorkspace(states), "clean");
});

test("the cell and the name agree: the workspace the page holds is named by its tree", () => {
  workspaceCell.set({ ws: presetWorkspace("scalper"), name: null, dirty: false });
  assert.equal(shownName(workspaceCell.get()), "Scalper");
  workspaceCell.set({ ws: presetWorkspace("orderflow", "compact"), name: null, dirty: true });
  assert.equal(shownName(workspaceCell.get()), "Orderflow");
});

// the market list in its window

test("the open market is brought into the list's window by the least scroll", () => {
  const view = (scrollTop) => ({ height: 120, scrollTop, scrollHeight: 600 });
  const row = (top) => ({ top, height: 36 });
  assert.equal(revealScrollTop(view(0), row(72)), 0, "in the window already: nothing moves");
  assert.equal(revealScrollTop(view(0), row(84)), 0, "a row that ends on the window's end is in");
  assert.equal(revealScrollTop(view(0), row(180)), 96, "below: the row's end meets the window's end");
  assert.equal(revealScrollTop(view(300), row(100)), 100, "above: the row's top meets the window's top");
  assert.equal(revealScrollTop(view(0), row(580)), 480, "never past the end of what scrolls");
  assert.equal(revealScrollTop(view(50), row(40)), 40);
  assert.equal(revealScrollTop({ height: 20, scrollTop: 0, scrollHeight: 600 }, row(100)), 100, "a row taller than the window shows its top");
  assert.equal(revealScrollTop({ height: 120, scrollTop: 0, scrollHeight: 100 }, row(60)), 0, "a list that does not scroll stays at the top");
});

test("the market list asks for its tall least height only when it has a column to itself", () => {
  const panels = { m: { kind: "markets" }, d: { kind: "dom" }, p: { kind: "positions" }, x: { kind: "xray" } };
  const alone = panelMins(panels)({ type: "stack", id: "s", panels: ["m"], active: "m" });
  assert.equal(alone.h, MARKETS_ALONE_H);
  assert.ok(MARKETS_ALONE_H >= PANEL_MIN.markets.h + 60, "room for three whole rows under the header and the search row");
  const tab = panelMins(panels)({ type: "stack", id: "s", panels: ["d", "m"], active: "d" });
  assert.equal(tab.h, PANEL_MIN.dom.h, "a tab takes the room of the panel it shares a box with");
  const tabs = panelMins(panels)({ type: "stack", id: "s", panels: ["x", "p", "m"], active: "x" });
  assert.equal(tabs.h, Math.max(PANEL_MIN.xray.h, PANEL_MIN.positions.h, PANEL_MIN.markets.h));
});

// a markout label that does not fit the pane

test("a markout label wider than the pane is left out whole: the pane's edge never cuts one", () => {
  const measure = (text) => text.length * 6;
  const label = "+5s +0.8 / +30s -1.3";
  const fill = { id: "a", x: 60, y: 100, buy: true, label };
  // 120 px of pane: the label (about 114 px) cannot stand inside it with the margin of the price scale
  assert.deepEqual(placeMarkouts([fill], 120, measure), []);
  // 150 px: it can, on the left of its arrow since the right would reach the scale
  const [box] = placeMarkouts([{ ...fill, x: 130 }], 150, measure);
  assert.ok(box, "a pane with the room for it draws it");
  assert.ok(box.x >= 2 - 0.001 && box.x + box.w <= 150 - MARKOUT_EDGE_PX + 0.001, JSON.stringify(box));
  assert.ok(box.x + box.w <= 130 + 0.001, "on the left of the arrow");
});
