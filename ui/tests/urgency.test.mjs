// Urgency of the Smart Maker on the page (src/urgency.ts), and the strip of the new desk folded to its row of tabs (the layout's
// part: src/workspaceLayout.ts `layoutOf` with a fixed stack).
//
//   node --test tests/urgency.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { MAKER_URGENCIES, URGENCY_LABEL, URGENCY_WHAT, canTake, forecastText, forecastTitle, makerUrgency, takeTarget, takeText, waitText } from "../src/urgency.ts";
import { foldable, layoutOf } from "../src/workspaceLayout.ts";
import { deskWorkspace } from "../src/workspaceTree.ts";

const forecast = { ahead: 3, trade_rate: 1, cancel_rate: 0.1, expected_s: 20, median_s: 14, behind_bps: 0, vol_bps: 0.4, p10: 0.31, p30: 0.724, p60: 0.9 };

test("a Maker is sent with the desk's urgency; Now is the Taker's, so a desk set to Now sends its makers Urgent", () => {
  assert.deepEqual([...MAKER_URGENCIES], ["passive", "normal", "urgent"]);
  assert.equal(makerUrgency("passive"), "passive");
  assert.equal(makerUrgency("normal"), "normal");
  assert.equal(makerUrgency("urgent"), "urgent");
  assert.equal(makerUrgency("now"), "urgent");
  assert.equal(makerUrgency(undefined), "normal");
  assert.equal(makerUrgency("soon"), "normal");
  for (const value of ["passive", "normal", "urgent", "now"]) {
    assert.ok(URGENCY_LABEL[value]);
    assert.ok(URGENCY_WHAT[value].startsWith(`${URGENCY_LABEL[value]}:`), value);
  }
  assert.match(URGENCY_WHAT.passive, /never crosses/);
  assert.match(URGENCY_WHAT.normal, /60 s/);
  assert.match(URGENCY_WHAT.urgent, /15 s/);
});

test("a forecast is said as a chance within 30 s, and in full as an estimate", () => {
  assert.equal(forecastText(forecast), "72% in 30 s");
  assert.equal(forecastText(null), null);
  assert.equal(forecastText(undefined), null);
  assert.equal(forecastText({ ...forecast, p30: 1.4 }), "100% in 30 s");
  const title = forecastTitle(forecast);
  assert.match(title, /^An estimate/);
  assert.match(title, /10 s 31%, 30 s 72%, 60 s 90%/);
  assert.match(title, /within 15 s/);
  assert.doesNotMatch(title, /behind/);
  assert.match(forecastTitle({ ...forecast, behind_bps: 1.26, median_s: null }), /1\.3 bps behind the best price/);
  assert.match(forecastTitle(null), /No forecast yet/);
  assert.equal(waitText(0.4), "1 s");
  assert.equal(waitText(4.4), "4 s");
  assert.equal(waitText(23), "25 s");
  assert.equal(waitText(200), "3 min");
});

test("a working task says when it takes; a passive one never does", () => {
  const now = 1_000_000;
  assert.equal(takeText({ outcome: null, urgency: "normal", take_at_ms: now + 41_200 }, now), "takes in 42 s");
  assert.equal(takeText({ outcome: null, urgency: "normal", take_at_ms: now - 5 }, now), "taking");
  assert.equal(takeText({ outcome: null, urgency: "urgent", take_at_ms: now + 9_000, taking: "the price moved 2.3 bps away" }, now), "taking");
  assert.equal(takeText({ outcome: null, urgency: "passive", take_at_ms: null }, now), null);
  assert.equal(takeText({ outcome: null }, now), null, "a core of 1.2 sends no urgency");
  assert.equal(takeText({ outcome: "done", urgency: "normal", take_at_ms: now + 9_000 }, now), null);
});

test("Take acts on the newest working Smart Maker of the market that is not taking yet", () => {
  const tasks = [
    { id: 4, coin: "BTC", outcome: null },
    { id: 9, coin: "BTC", outcome: "done" },
    { id: 7, coin: "BTC", outcome: null },
    { id: 8, coin: "BTC", outcome: null, taking: "asked to take now" },
    { id: 12, coin: "ETH", outcome: null },
  ];
  assert.equal(takeTarget(tasks, "BTC").id, 7);
  assert.equal(takeTarget(tasks, "ETH").id, 12);
  assert.equal(takeTarget(tasks, "HYPE"), null);
  assert.equal(takeTarget(undefined, "BTC"), null);
  assert.equal(canTake(tasks[0]), true);
  assert.equal(canTake(tasks[1]), false);
  assert.equal(canTake(tasks[3]), false);
});

// a row of chart and ticket over the strip (the geometry of a fold; where the strip may fold is the next test's)
const stack = (id) => ({ type: "stack", id, panels: [id], active: id });
const tree = { type: "split", id: "root", dir: "column", sizes: [0.72, 0.28], children: [{ type: "split", id: "top", dir: "row", sizes: [0.7, 0.3], children: [stack("chart"), stack("order")] }, stack("positions")] };

test("a folded strip is its row of tabs: the chart has the rest, the divider above it is gone, the tree's sizes are untouched", () => {
  const open = layoutOf(tree, 1600, 800, 1);
  assert.equal(open.stacks.positions.h, 224);
  assert.equal(open.dividers.filter((bar) => bar.splitId === "root").length, 1);
  const folded = layoutOf(tree, 1600, 800, 1, undefined, (node) => (node.id === "positions" ? 31 : null));
  assert.equal(folded.stacks.positions.h, 31);
  assert.equal(folded.stacks.positions.y + folded.stacks.positions.h, 800, "it ends where the room does");
  assert.equal(folded.stacks.chart.h, 800 - 31 - 1);
  assert.equal(folded.stacks.order.h, folded.stacks.chart.h);
  assert.equal(folded.dividers.filter((bar) => bar.splitId === "root").length, 0, "nothing to drag");
  assert.equal(folded.dividers.filter((bar) => bar.splitId === "top").length, 1, "the other dividers stay");
  assert.equal(folded.stacks.chart.w, open.stacks.chart.w, "a row is not touched");
  assert.deepEqual(tree.sizes, [0.72, 0.28]);
  // with a least height for every panel too: the fold wins over the strip's own minimum
  const mins = () => ({ w: 190, h: 96 });
  assert.equal(layoutOf(tree, 1600, 800, 1, mins, (node) => (node.id === "positions" ? 31 : null)).stacks.positions.h, 31);
  // a fold that names nothing, and a column where everything is folded, are the plain layout
  assert.deepEqual(layoutOf(tree, 1600, 800, 1, undefined, () => null).stacks, open.stacks);
  const both = { type: "split", id: "root", dir: "column", sizes: [0.5, 0.5], children: [stack("a"), stack("b")] };
  assert.equal(layoutOf(both, 800, 400, 0, undefined, () => 31).stacks.a.h, 200);
  // a row never folds: the strip beside the chart keeps its share
  const row = { type: "split", id: "root", dir: "row", sizes: [0.6, 0.4], children: [stack("chart"), stack("positions")] };
  assert.equal(layoutOf(row, 1000, 400, 0, undefined, (node) => (node.id === "positions" ? 31 : null)).stacks.positions.w, 400);
});

test("the strip folds only where the ticket keeps its height: the button of the ticket does not move when a position opens", () => {
  const kinds = { chart: { kind: "chart" }, order: { kind: "order" }, positions: { kind: "positions" }, dom: { kind: "dom" } };
  // the ticket above the strip, in its column: a fold would stretch the ticket
  assert.deepEqual([...foldable(tree, kinds, "positions", "order")], []);
  // the ticket beside the column of chart and strip: the strip folds
  const beside = { type: "split", id: "root", dir: "row", sizes: [0.75, 0.25], children: [{ type: "split", id: "left", dir: "column", sizes: [0.72, 0.28], children: [stack("chart"), stack("positions")] }, stack("order")] };
  assert.deepEqual([...foldable(beside, kinds, "positions", "order")], ["positions"]);
  // a strip that shares its stack with another panel, a strip in a row, an empty desk: nothing folds
  const shared = { ...beside, children: [{ ...beside.children[0], children: [stack("chart"), { type: "stack", id: "positions", panels: ["positions", "dom"], active: "positions" }] }, stack("order")] };
  assert.equal(foldable(shared, kinds, "positions", "order").size, 0);
  assert.equal(foldable({ type: "split", id: "root", dir: "row", sizes: [0.6, 0.4], children: [stack("chart"), stack("positions")] }, kinds, "positions", "order").size, 0);
  assert.equal(foldable(null, kinds, "positions", "order").size, 0);
  // every layout of the new desk, at every size: the ticket is a column of its own and the strip can fold, and with the fold the
  // ticket is exactly where it is without it
  for (const id of ["standard", "clean", "scalper", "orderflow"]) {
    for (const size of ["large", "regular", "compact"]) {
      const ws = deskWorkspace(id, size);
      const folds = foldable(ws.root, ws.panels, "positions", "order");
      const ticket = Object.keys(ws.panels).find((panel) => ws.panels[panel].kind === "order");
      const open = layoutOf(ws.root, 1600, 850, 1);
      const folded = layoutOf(ws.root, 1600, 850, 1, undefined, (node) => (folds.has(node.id) ? 31 : null));
      const stackOf = (node) => (node.type === "stack" ? (node.panels.includes(ticket) ? node.id : null) : node.children.map(stackOf).find(Boolean) ?? null);
      const box = (geometry) => geometry.stacks[stackOf(ws.root)];
      assert.ok(box(open), `${id} ${size}: the ticket has a box`);
      assert.deepEqual(box(folded), box(open), `${id} ${size}: the ticket does not move`);
      // Standard (it was called Trading when this was written) has the strip under the chart: it folds. Clean is the chart and the order alone
      // since v1.3.1: no strip, so nothing to fold
      if (id === "standard") assert.equal(folds.size, 1, `${id} ${size}: the strip folds`);
      if (id === "clean") {
        assert.equal(Object.values(ws.panels).some((panel) => panel.kind === "positions"), false, `${id} ${size}: no strip`);
        assert.equal(folds.size, 0, `${id} ${size}: nothing folds`);
      }
    }
  }
});
