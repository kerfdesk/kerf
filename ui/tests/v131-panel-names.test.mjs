// v1.3.1 (look-131, N2): one thing has one name. On the desk of modes the journal's results and the replay of a recorded market are pages of
// Review, called Results and Replay; the Panels menu offered the same two as panels under their names of v1.2.3, "Analytics" and "Replay Lab"
// (a newcomer's second pass, finding 27). A panel that is a page of Review is called as the page, wherever a panel is named: the Panels menu, the
// Add Panel list, the gallery, the search, the head of the panel and of its window, its help card. The classic desk has no Review and keeps its names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_PAGES } from "../src/deskShell.ts";
import { HELP_CARDS, helpOfKind } from "../src/helpCards.ts";
import { panelHintFor } from "../src/labs.ts";
import { popName, popTitle } from "../src/popout.ts";
import { MODES_PANEL_NAMES, PANEL_KINDS, PANEL_TITLES, panelName, panelTitle } from "../src/workspaceTree.ts";

const page = (id) => REVIEW_PAGES.find((entry) => entry.id === id).label;

test("on the desk of modes the panels that are pages of Review are called as the pages: Results and Replay", () => {
  assert.deepEqual({ ...MODES_PANEL_NAMES }, { analytics: page("analytics"), replay: page("replay") }, "the names are Review's own");
  assert.equal(panelName("analytics", true, true), "Results");
  assert.equal(panelName("analytics", false, true), "Results");
  assert.equal(panelName("script", false, true), "Replay", "with Labs off the Script panel is the replay alone");
  assert.equal(panelName("script", true, true), "Script / Backtest", "with Labs on it is KERF Script, which Review has no page of");
  // nothing else changes its name with the desk
  for (const kind of PANEL_KINDS) {
    if (kind === "analytics") continue;
    assert.equal(panelName(kind, true, true), PANEL_TITLES[kind], kind);
    assert.equal(panelName(kind, true, false), PANEL_TITLES[kind], kind);
  }
  // the classic desk: the names of v1.2.3
  assert.equal(panelName("analytics"), "Analytics");
  assert.equal(panelName("analytics", false, false), "Analytics");
  assert.equal(panelName("script", false, false), "Replay Lab");
  assert.equal(panelName("script"), "Script / Backtest");
});

test("the head of a panel, its window and its help card say the same name", () => {
  const ws = { root: null, panels: { analytics: { kind: "analytics" }, script: { kind: "script" }, "chart-2": { kind: "chart" } } };
  assert.equal(panelTitle(ws, "analytics", true, true), "Results");
  assert.equal(panelTitle(ws, "script", false, true), "Replay");
  assert.equal(panelTitle(ws, "chart-2", false, true), "Chart 2");
  assert.equal(panelTitle(ws, "analytics"), "Analytics");
  assert.equal(panelTitle(ws, "script", false), "Replay Lab");
  // the window of a panel
  const results = { panel: "panel", kind: "analytics" };
  assert.equal(popName(results, { modes: true }), "Results");
  assert.equal(popTitle(results, "", "", undefined, { modes: true }), "Results | KERF");
  assert.equal(popName({ panel: "panel", kind: "script" }, { labs: false, modes: true }), "Replay");
  assert.equal(popName(results), "Analytics");
  assert.equal(popName({ panel: "panel", kind: "script" }, { labs: false }), "Replay Lab");
  assert.equal(popName({ panel: "panel", kind: "order" }, { modes: true }), "Order");
  // the help card: the page's own
  assert.equal(HELP_CARDS[helpOfKind("analytics", true, true)].title, "Results");
  assert.equal(HELP_CARDS[helpOfKind("script", false, true)].title, "Replay");
  assert.equal(HELP_CARDS[helpOfKind("analytics", true)].title, "Analytics");
  assert.equal(HELP_CARDS[helpOfKind("script", false)].title, "Replay Lab");
  assert.equal(helpOfKind("script", true, true), "script");
  // the line under the name
  assert.match(panelHintFor("script", "x", false), /^Replay: record the real book/);
  assert.equal(panelHintFor("script", "x", true), "x");
});
