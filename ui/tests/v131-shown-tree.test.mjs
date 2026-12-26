// v1.3.1, windows: a panel in a window of its own leaves its place to its neighbours, and comes back to the same place at the same size.
// What the screen draws is the tree without such panels (shownTree); the tree itself keeps them. A divider dragged meanwhile changes the
// shares of what is drawn and leaves the share of what is away (liftSizes). No DOM in here: src/workspaceTree.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deskWorkspace, findNode, liftSizes, normalise, panelCount, panelIds, setBoundary, shownTree, stackOf, stacks } from "../src/workspaceTree.ts";

/**
 * What is drawn can be laid out: every split has two children or more and shares that sum to 1, every box has a tab and shows one of its own,
 * and the panels of the tree are the panels of the list. (A split left inside a split of the same direction is fine here: the two keep their
 * own ids, which is what writes a dragged divider back into the whole tree.)
 */
function sound(ws) {
  const seen = [];
  const walk = (node) => {
    if (node.type === "stack") {
      if (node.panels.length === 0 || !node.panels.includes(node.active)) return false;
      seen.push(...node.panels);
      return true;
    }
    if (node.children.length < 2 || node.sizes.length !== node.children.length) return false;
    if (Math.abs(node.sizes.reduce((a, b) => a + b, 0) - 1) > 1e-6 || node.sizes.some((size) => !(size > 0))) return false;
    return node.children.every(walk);
  };
  if (ws.root === null) return Object.keys(ws.panels).length === 0;
  return walk(ws.root) && JSON.stringify([...seen].sort()) === JSON.stringify(Object.keys(ws.panels).sort());
}
const valid = sound;

const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-5, `${what}: ${a} is not ${b}`);
const sum = (list) => list.reduce((a, b) => a + b, 0);

/** chart | book | ticket in a row, the strip under the chart and the book: the Standard desk. */
const standard = () => deskWorkspace("standard");

/** A row of four boxes with shares 0.4 / 0.3 / 0.2 / 0.1, the third a box of two tabs. */
const four = () =>
  normalise({
    root: {
      type: "split",
      id: "row",
      dir: "row",
      sizes: [0.4, 0.3, 0.2, 0.1],
      children: [
        { type: "stack", id: "a", panels: ["chart"], active: "chart" },
        { type: "stack", id: "b", panels: ["dom"], active: "dom" },
        { type: "stack", id: "c", panels: ["xray", "pulse"], active: "xray" },
        { type: "stack", id: "d", panels: ["order"], active: "order" },
      ],
    },
    panels: { chart: { kind: "chart" }, dom: { kind: "dom" }, xray: { kind: "xray" }, pulse: { kind: "pulse" }, order: { kind: "order" } },
  });

test("nothing away: the screen draws the tree itself, not a copy of it", () => {
  const ws = standard();
  assert.equal(shownTree(ws, []).ws, ws);
  assert.equal(shownTree(ws, ["not-a-panel"]).ws, ws, "an id that is no panel of this tree changes nothing");
  assert.deepEqual(shownTree(ws, []).kept, {});
});

test("a panel in a window is not drawn, its neighbours share its room in the proportion they had, and the tree itself is untouched", () => {
  const ws = four();
  const before = JSON.stringify(ws);
  const shown = shownTree(ws, ["dom"]);
  assert.equal(JSON.stringify(ws), before, "the tree keeps the panel where it was");
  assert.deepEqual(panelIds(shown.ws).sort(), ["chart", "order", "pulse", "xray"]);
  assert.ok(valid(shown.ws), "what is drawn is a valid tree");
  const row = findNode(shown.ws.root, "row");
  assert.equal(row.children.length, 3);
  assert.deepEqual(shown.kept.row, [0, 2, 3], "which children of the whole split are drawn");
  // 0.4 : 0.2 : 0.1 of 0.7
  near(row.sizes[0], 0.4 / 0.7, "the chart");
  near(row.sizes[1], 0.2 / 0.7, "the tape");
  near(row.sizes[2], 0.1 / 0.7, "the ticket");
  near(sum(row.sizes), 1, "the shares");
});

test("a tab in a window: the box stays with its other tab, and the tab that was next to it shows", () => {
  const ws = four();
  const shown = shownTree(ws, ["xray"]);
  const box = stackOf(shown.ws, "pulse");
  assert.deepEqual(box.panels, ["pulse"]);
  assert.equal(box.active, "pulse");
  assert.equal(findNode(shown.ws.root, "row").children.length, 4, "no box is gone");
  assert.deepEqual(shown.kept.row, [0, 1, 2, 3], "the split is drawn whole");
  // a tab that does not show goes away without the box noticing
  const quiet = shownTree(ws, ["pulse"]);
  assert.equal(stackOf(quiet.ws, "xray").active, "xray");
});

test("a split with one box left is that box; with none, it is gone; every panel away leaves an empty desk and a whole tree", () => {
  const ws = standard();
  const ids = panelIds(ws);
  assert.deepEqual([...ids].sort(), ["chart", "dom", "order", "positions"]);
  for (const away of [["chart"], ["dom"], ["order"], ["positions"], ["chart", "dom"], ["chart", "positions"], ["dom", "order", "positions"]]) {
    const shown = shownTree(ws, away);
    assert.ok(valid(shown.ws), `${away.join("+")} away: a valid tree`);
    assert.deepEqual(panelIds(shown.ws).sort(), ids.filter((id) => !away.includes(id)).sort());
  }
  const none = shownTree(ws, ids);
  assert.equal(none.ws.root, null, "nothing to draw");
  assert.equal(panelCount(ws), 4, "the tree has its four panels");
});

test("the panel that fills the screen is not the one that is away", () => {
  const ws = { ...standard(), maximised: "chart" };
  assert.equal(shownTree(ws, ["dom"]).ws.maximised, "chart");
  assert.equal(shownTree(ws, ["chart"]).ws.maximised, undefined, "the others are drawn in their places");
});

test("a divider dragged while a panel is away: the drawn panels get the new proportion, the one that is away keeps its share, and it comes back to it", () => {
  const ws = four();
  const shown = shownTree(ws, ["dom"]);
  // the chart is made wider at the tape's cost, on the drawn tree
  const dragged = setBoundary(shown.ws, "row", 0, 0.7);
  const sizes = findNode(dragged.root, "row").sizes;
  const lifted = liftSizes(ws, shown, "row", sizes);
  const whole = findNode(lifted.root, "row");
  assert.equal(whole.children.length, 4, "the whole tree has its four boxes");
  near(whole.sizes[1], 0.3, "the book, in its window, keeps its share");
  near(whole.sizes[0], 0.7 * 0.7, "the chart");
  near(whole.sizes[0] + whole.sizes[2] + whole.sizes[3], 0.7, "the three that are drawn share what they had");
  near(sum(whole.sizes), 1, "the shares");
  // drawn again from the whole tree, the screen is what the drag left
  const again = findNode(shownTree(lifted, ["dom"]).ws.root, "row").sizes;
  sizes.forEach((size, index) => near(again[index], size, `box ${index} on screen`));
  // the panel comes back: every box where it was, the book at its 30%
  assert.equal(shownTree(lifted, []).ws, lifted);
});

test("a split that is drawn whole is sized as it always was", () => {
  const ws = four();
  const shown = shownTree(ws, []);
  const lifted = liftSizes(ws, shown, "row", [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(findNode(lifted.root, "row").sizes, [0.25, 0.25, 0.25, 0.25]);
  assert.equal(liftSizes(ws, shownTree(ws, ["dom"]), "row", [0.5, 0.5]), ws, "shares that are not the drawn split's change nothing");
  assert.equal(liftSizes(ws, shown, "no-such-split", [0.5, 0.5]), ws);
});

test("pop out, drag nothing, put back: the tree is the same object all along, so place and size are the same to the pixel", () => {
  const ws = standard();
  const out = shownTree(ws, ["dom"]);
  assert.notEqual(out.ws, ws);
  const back = shownTree(ws, []);
  assert.equal(back.ws, ws);
});

test("the strip in a window: the row above it stands inside the desk's row, each with its own divider, and each is written back to its own split", () => {
  const ws = standard();
  const shown = shownTree(ws, ["positions"]);
  assert.deepEqual(stacks(shown.ws).map((box) => box.active).sort(), ["chart", "dom", "order"]);
  // every split that is drawn is a split of the whole tree, under the same id
  const ids = [];
  const walk = (node) => {
    if (node.type !== "split") return;
    ids.push(node.id);
    node.children.forEach(walk);
  };
  walk(shown.ws.root);
  assert.ok(ids.length >= 1);
  for (const id of ids) {
    const whole = findNode(ws.root, id);
    assert.equal(whole?.type, "split", `${id} is a split of the whole tree`);
    const drawn = findNode(shown.ws.root, id);
    // evening the drawn split out changes that split of the whole tree and no other
    const even = drawn.sizes.map(() => 1 / drawn.sizes.length);
    const lifted = liftSizes(ws, shown, id, even);
    for (const other of ids.filter((x) => x !== id)) assert.deepEqual(findNode(lifted.root, other).sizes, findNode(ws.root, other).sizes, `${other} is untouched by ${id}`);
    const again = findNode(shownTree(lifted, ["positions"]).ws.root, id).sizes;
    again.forEach((size, index) => near(size, even[index], `${id}: box ${index} on screen`));
  }
});
