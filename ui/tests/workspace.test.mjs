import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  BUILT_IN,
  PANEL_KINDS,
  PANEL_TITLES,
  addPanel,
  applyWorkspace,
  builtInName,
  factoryReset,
  focusedPanel,
  leaveMaximise,
  listWorkspaces,
  openLayoutsManager,
  poppedPanels,
  reservedProblem,
  resetWorkspace,
  saveWorkspaceAs,
  savedLayouts,
  setPanelState,
  setWorkspace,
  setWorkspaceHost,
  stackAreas,
  targetPanel,
  toggleMaximise,
  workspaceByIndex,
  workspaceCell,
  workspaceDialog,
} from "../src/workspace.ts";
import { CLASSIC, panelsOfKind, presetWorkspace, stackOf } from "../src/workspaceTree.ts";

let calls;
beforeEach(() => {
  calls = [];
  setWorkspaceHost({ apply: (name) => void calls.push(["apply", name]), opened: (kind, id) => calls.push(["opened", kind, id]) });
  workspaceCell.set({ ws: CLASSIC, name: "Classic", dirty: false });
  focusedPanel.set(null);
  poppedPanels.set([]);
  workspaceDialog.set(null);
  savedLayouts.set({ loaded: true, items: [] });
  stackAreas.current = {};
});

const saved = (...names) => savedLayouts.set({ loaded: true, items: names.map((name, i) => ({ name, layout: { v: 2 }, saved_ms: i })) });

test("the API the rest of the page calls is all there: the kinds with their titles, the lists, the actions", () => {
  assert.equal(PANEL_KINDS.length, 15);
  for (const kind of PANEL_KINDS) assert.ok(PANEL_TITLES[kind].length > 2, kind);
  for (const name of ["listWorkspaces", "applyWorkspace", "saveWorkspaceAs", "addPanel", "resetWorkspace", "openLayoutsManager", "toggleMaximise", "workspaceByIndex"]) assert.equal(typeof { listWorkspaces, applyWorkspace, saveWorkspaceAs, addPanel, resetWorkspace, openLayoutsManager, toggleMaximise, workspaceByIndex }[name], "function", name);
});

test("the workspaces one can choose: the built-in ones first, the saved layouts after them in the order the core keeps them", () => {
  assert.deepEqual(listWorkspaces().map((w) => w.name), ["Classic", "Clean", "Scalper", "Orderflow", "Execution", "Pairs", "Review"]);
  assert.ok(listWorkspaces().every((w) => w.kind === "preset"));
  saved("Zeta", "Alpha");
  const list = listWorkspaces();
  assert.deepEqual(list.slice(7), [{ name: "Zeta", kind: "saved" }, { name: "Alpha", kind: "saved" }]);
  assert.equal(BUILT_IN.length, 7);
  assert.ok(BUILT_IN.every((entry) => entry.hint.length > 10));
});

test("applying a workspace is the host's business: the name goes to it as it is, and a page with no host does nothing and throws nothing", async () => {
  await applyWorkspace("Scalper");
  await applyWorkspace("Weekend desk");
  assert.deepEqual(calls, [["apply", "Scalper"], ["apply", "Weekend desk"]]);
  setWorkspaceHost(null);
  assert.equal(await applyWorkspace("Clean"), undefined);
  assert.equal(await factoryReset(), undefined);
});

test("the n-th saved layout for Alt+1..9: counted from 1, null where there is none", () => {
  saved("One", "Two", "Three");
  assert.equal(workspaceByIndex(1), "One");
  assert.equal(workspaceByIndex(3), "Three");
  assert.equal(workspaceByIndex(4), null);
  for (const bad of [0, -1, 1.5, Number.NaN, "2", undefined, null]) assert.equal(workspaceByIndex(bad), null, String(bad));
  saved();
  assert.equal(workspaceByIndex(1), null);
});

test("the dialogs open by the functions the palette calls; the factory reset asks first and then applies CLASSIC by the host", async () => {
  saveWorkspaceAs();
  assert.equal(workspaceDialog.get(), "save");
  openLayoutsManager();
  assert.equal(workspaceDialog.get(), "manager");
  resetWorkspace();
  assert.equal(workspaceDialog.get(), "reset");
  assert.deepEqual(calls, [], "asking changes nothing");
  await factoryReset();
  assert.deepEqual(calls, [["apply", "Classic"]]);
});

test("Add Panel: shows a kind that is open, adds one that is not beside the focused panel, tells the host about the new one, and focuses it", () => {
  workspaceCell.set({ ws: presetWorkspace("clean"), name: "Clean", dirty: false });
  focusedPanel.set("positions");
  assert.equal(addPanel("order"), "order");
  assert.deepEqual(calls, [], "it was open: nothing was added");
  assert.equal(focusedPanel.get(), "order");
  assert.equal(workspaceCell.get().dirty, false, "showing a panel that is open is not a change");
  const id = addPanel("radar");
  assert.equal(id, "radar");
  assert.deepEqual(calls, [["opened", "radar", "radar"]]);
  assert.equal(focusedPanel.get(), "radar");
  const now = workspaceCell.get();
  assert.equal(now.dirty, true);
  assert.equal(now.name, "Clean", "it began as CLEAN, and says it was changed");
  assert.ok(now.ws.panels.radar);
  assert.equal(addPanel("hologram"), null, "a kind that does not exist is no panel");
  // near the focused panel: it was asked to be beside "positions"
  assert.notEqual(stackOf(now.ws, "radar").id, stackOf(now.ws, "chart").id);
});

test("Add Panel from CLASSIC starts a workspace of its own with no name; the stacks' room steers where a panel goes", () => {
  addPanel("rules");
  const now = workspaceCell.get();
  assert.equal(now.name, null);
  assert.equal(now.dirty, true);
  assert.ok(panelsOfKind(now.ws, "rules").length === 1 && panelsOfKind(now.ws, "chart").length === 1);
  // too little room anywhere: the panel is a tab of the largest stack
  const tiny = {};
  const walk = (node) => (node.type === "stack" ? (tiny[node.id] = { w: 300, h: 150 }) : node.children.forEach(walk));
  walk(now.ws.root);
  stackAreas.current = tiny;
  const count = Object.keys(tiny).length;
  addPanel("script");
  const next = workspaceCell.get().ws;
  const stacks = [];
  const collect = (node) => (node.type === "stack" ? stacks.push(node) : node.children.forEach(collect));
  collect(next.root);
  assert.equal(stacks.length, count, "no new stack: there was no room for one");
  assert.ok(stacks.some((s) => s.panels.includes("script") && s.panels.length > 1), "it is a tab");
});

test("maximise: the focused panel with no id, the one named with one, CLASSIC nothing; again restores, and the page can give the screen back", () => {
  toggleMaximise("chart");
  assert.equal(workspaceCell.get().ws.maximised, undefined, "CLASSIC has no panels");
  workspaceCell.set({ ws: presetWorkspace("scalper"), name: "Scalper", dirty: false });
  assert.equal(targetPanel(), "dom", "with nothing focused: the first panel");
  focusedPanel.set("chart");
  toggleMaximise();
  assert.equal(workspaceCell.get().ws.maximised, "chart", "the focused one");
  toggleMaximise();
  assert.equal(workspaceCell.get().ws.maximised, undefined, "again restores");
  toggleMaximise("order");
  assert.equal(workspaceCell.get().ws.maximised, "order");
  assert.equal(focusedPanel.get(), "order");
  assert.equal(leaveMaximise(), true);
  assert.equal(leaveMaximise(), false, "nothing to give back");
  assert.equal(workspaceCell.get().ws.maximised, undefined);
  // a panel that is not open is nothing to maximise
  toggleMaximise("hologram");
  assert.equal(workspaceCell.get().ws.maximised, undefined);
  // the focus on a panel that is gone is not a target
  focusedPanel.set("gone");
  assert.equal(targetPanel(), "dom");
});

test("a panel's own state is changed by the panel and marks the workspace changed; an applied workspace is not changed", () => {
  workspaceCell.set({ ws: presetWorkspace("scalper"), name: "Scalper", dirty: false });
  setPanelState("xray", { view: "xray" });
  assert.equal(workspaceCell.get().ws.panels.xray.view, "xray");
  assert.equal(workspaceCell.get().dirty, true);
  setWorkspace(presetWorkspace("clean"), { name: "Clean" });
  assert.deepEqual([workspaceCell.get().name, workspaceCell.get().dirty], ["Clean", false]);
  // a value that is the one it has is no change
  setPanelState("dom", { view: "book" });
  assert.equal(workspaceCell.get().dirty, false);
  const before = workspaceCell.get();
  setPanelState("dom", { view: "dom" });
  assert.equal(workspaceCell.get().ws.panels.dom.view, "dom");
  assert.deepEqual([workspaceCell.get().name, workspaceCell.get().dirty], ["Clean", true], "it began as CLEAN and says it was changed");
  assert.notEqual(workspaceCell.get(), before);
  const changed = workspaceCell.get();
  setPanelState("dom", { view: "dom" });
  assert.equal(workspaceCell.get(), changed, "the same again changes nothing");
  setPanelState("hologram", { view: "x" });
  assert.equal(workspaceCell.get().ws.panels.hologram, undefined);
});

test("the four workspaces that come with the desk keep their names to themselves: a layout cannot be saved under one", () => {
  for (const name of ["Classic", "classic", " CLEAN ", "Scalper", "orderflow"]) assert.match(reservedProblem(name), /workspace that comes with the desk: give the layout another name/, name);
  assert.equal(reservedProblem("My desk"), null);
  // the three layouts that came before are layouts of the user's to name: someone may have saved one called Pairs
  assert.equal(reservedProblem("Pairs"), null);
  assert.equal(builtInName("pairs"), "Pairs");
  assert.equal(builtInName("nothing"), null);
});
