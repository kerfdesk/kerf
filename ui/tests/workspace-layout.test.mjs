import assert from "node:assert/strict";
import { test } from "node:test";
import { GAP, HEADER_PX, MIN_PANEL_H, MIN_PANEL_W, PANEL_MIN, TOO_SMALL_SHARE, boundaryRange, fitExtents, layoutOf, minExtent, panelFits, panelMins, previewRect, screenEdge, screenPreview, shareAt, stackAt, zoneOf } from "../src/workspaceLayout.ts";
import { addPanel, forEachNode, presetWorkspace, setBoundary, stackOf, stacks } from "../src/workspaceTree.ts";

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test("every stack gets a rectangle inside the area, none overlaps another, and the gaps between neighbours are the gap", () => {
  for (const id of ["clean", "scalper", "orderflow"]) {
    for (const [width, height] of [[1908, 940], [1524, 730], [1268, 600], [701, 333]]) {
      const ws = presetWorkspace(id);
      const geometry = layoutOf(ws.root, width, height);
      const rects = Object.entries(geometry.stacks);
      assert.equal(rects.length, stacks(ws).length, "one rect per stack");
      for (const [, rect] of rects) {
        assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= width && rect.y + rect.h <= height, `${id} ${width}x${height}: inside`);
        assert.ok(rect.w > 0 && rect.h > 0);
        assert.ok(Number.isInteger(rect.x) && Number.isInteger(rect.y) && Number.isInteger(rect.w) && Number.isInteger(rect.h), "whole pixels");
      }
      for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) assert.ok(!overlap(rects[i][1], rects[j][1]), `${id}: ${rects[i][0]} and ${rects[j][0]} do not overlap`);
      // the area is used to its edges
      assert.equal(Math.max(...rects.map(([, r]) => r.x + r.w)), width);
      assert.equal(Math.max(...rects.map(([, r]) => r.y + r.h)), height);
      for (const divider of geometry.dividers) {
        const length = divider.dir === "row" ? divider.rect.w : divider.rect.h;
        assert.equal(length, GAP, "the divider is the gap");
      }
    }
  }
});

test("the shares of a split become widths: they add up to the room less the gaps", () => {
  const ws = presetWorkspace("clean");
  const geometry = layoutOf(ws.root, 1200, 600);
  const root = geometry.splits[ws.root.id];
  assert.equal(root.dir, "row");
  const total = root.axisTotal;
  assert.equal(total, 1200 - 2 * GAP);
  ws.root.children.forEach((child, i) => {
    const width = root.ends[i] - root.starts[i];
    assert.ok(Math.abs(width - ws.root.sizes[i] * total) <= 1, `child ${i}`);
  });
  assert.equal(root.ends[ws.root.children.length - 1], 1200, "the last child ends where the room does");
  assert.equal(layoutOf(null, 100, 100).stacks && Object.keys(layoutOf(null, 100, 100).stacks).length, 0, "CLASSIC has no rectangles");
  assert.deepEqual(Object.keys(layoutOf(ws.root, 0, 100).stacks), [], "no room, no rectangles");
});

test("a divider moves where it is dragged and no further than the two panels' least sizes allow", () => {
  const ws = presetWorkspace("clean");
  const geometry = layoutOf(ws.root, 1268, 700);
  const split = geometry.splits[ws.root.id];
  const { lo, hi } = boundaryRange(split, ws.root, 0);
  assert.equal(lo, split.starts[0] + minExtent(ws.root.children[0], "x"));
  assert.equal(hi, split.ends[1] - GAP - minExtent(ws.root.children[1], "x"));
  assert.ok(lo < hi);
  // a boundary at `lo` makes the first child exactly its minimum
  const share = shareAt(split, 0, lo);
  const next = setBoundary(ws, ws.root.id, 0, share);
  const moved = layoutOf(next.root, 1268, 700);
  assert.ok(Math.abs(moved.splits[ws.root.id].ends[0] - lo) <= 1, "the first child ends at the boundary");
  assert.ok(moved.splits[ws.root.id].ends[0] - moved.splits[ws.root.id].starts[0] >= minExtent(ws.root.children[0], "x") - 1);
  // a room too small for both minimums: the divider stays put
  const tight = layoutOf(ws.root, 300, 700);
  const stuck = boundaryRange(tight.splits[ws.root.id], ws.root, 0);
  assert.equal(stuck.lo, stuck.hi);
});

test("the least room of a split adds the children along it and takes the greatest across it", () => {
  const ws = presetWorkspace("clean");
  assert.equal(minExtent(ws.root, "x"), 3 * MIN_PANEL_W + 2 * GAP, "three columns side by side");
  const column = ws.root.children[1];
  assert.equal(column.type, "split");
  assert.equal(minExtent(column, "y"), 2 * MIN_PANEL_H + GAP, "two panels one above the other");
  assert.equal(minExtent(column, "x"), MIN_PANEL_W);
});

test("while a panel is dragged: the stack under the pointer, its header and middle join as a tab, near an edge splits on it", () => {
  const rect = { x: 100, y: 50, w: 400, h: 300 };
  assert.equal(zoneOf(rect, 300, 50 + HEADER_PX - 1), "center", "the header");
  assert.equal(zoneOf(rect, 101, 50 + 4), "center", "a corner of the header");
  assert.equal(zoneOf(rect, 300, 200), "center", "the middle");
  assert.equal(zoneOf(rect, 105, 200), "left");
  assert.equal(zoneOf(rect, 495, 200), "right");
  assert.equal(zoneOf(rect, 300, 50 + HEADER_PX + 6), "top");
  assert.equal(zoneOf(rect, 300, 345), "bottom");
  // near two edges: the nearer one in its share of the band
  assert.equal(zoneOf(rect, 110, 340), "left");
  // a very small stack still has a middle
  assert.equal(zoneOf({ x: 0, y: 0, w: 200, h: 120 }, 100, 80), "center");
  const geometry = layoutOf(presetWorkspace("clean").root, 1268, 700);
  const [id, box] = Object.entries(geometry.stacks)[0];
  assert.equal(stackAt(geometry, box.x + 5, box.y + 5), id);
  assert.equal(stackAt(geometry, -5, 5), null);
  assert.equal(stackAt(geometry, box.x + box.w + 1, box.y + 5) === id, false, "the gap and the next panel are not this stack");
});

test("what a drop would take: half of the stack beside the edge, all of it for a tab, a quarter of the screen on the screen's edge", () => {
  const rect = { x: 10, y: 20, w: 400, h: 200 };
  assert.deepEqual(previewRect(rect, "left"), { x: 10, y: 20, w: 200, h: 200 });
  assert.deepEqual(previewRect(rect, "right"), { x: 210, y: 20, w: 200, h: 200 });
  assert.deepEqual(previewRect(rect, "top"), { x: 10, y: 20, w: 400, h: 100 });
  assert.deepEqual(previewRect(rect, "bottom"), { x: 10, y: 120, w: 400, h: 100 });
  assert.deepEqual(previewRect(rect, "center"), rect);
  assert.equal(screenEdge(1000, 600, 5, 300), "left");
  assert.equal(screenEdge(1000, 600, 995, 300), "right");
  assert.equal(screenEdge(1000, 600, 500, 3), "top");
  assert.equal(screenEdge(1000, 600, 500, 597), "bottom");
  assert.equal(screenEdge(1000, 600, 500, 300), null);
  assert.equal(screenEdge(1000, 600, -5, 300), null, "outside the screen is not on its edge");
  assert.deepEqual(screenPreview(1000, 600, "left"), { x: 0, y: 0, w: 250, h: 600 });
  assert.deepEqual(screenPreview(1000, 600, "bottom"), { x: 0, y: 450, w: 1000, h: 150 });
});

test("a panel added by the Add Panel button is placed beside the stack that has the most room, on the longer side", () => {
  const ws = presetWorkspace("clean");
  const geometry = layoutOf(ws.root, 1908, 900);
  const areas = Object.fromEntries(Object.entries(geometry.stacks).map(([id, rect]) => [id, { w: rect.w, h: rect.h }]));
  const biggest = Object.entries(areas).reduce((best, entry) => (entry[1].w * entry[1].h > best[1].w * best[1].h ? entry : best));
  const done = addPanel(ws, "radar", { areas });
  const chartStack = stackOf(done.ws, "chart");
  assert.equal(chartStack.id, biggest[0], "the chart's stack is the biggest, as it was");
  const radarStack = stackOf(done.ws, "radar");
  assert.notEqual(radarStack.id, chartStack.id);
  let neighbours = false;
  forEachNode(done.ws.root, (node) => {
    if (node.type === "split" && node.children.some((c) => c.id === radarStack.id) && node.children.some((c) => c.id === chartStack.id)) neighbours = true;
  });
  assert.ok(neighbours, "beside the biggest");
});

// the least room of each kind of panel

const kinds = (ws) => panelMins(ws.panels);

test("every panel has the least room of its kind before the shares are given out: a layout made on a large window still draws on a small one", () => {
  const ws = presetWorkspace("scalper");
  const plain = layoutOf(ws.root, 1268, 597);
  const fitted = layoutOf(ws.root, 1268, 597, GAP, kinds(ws));
  const rectOf = (geometry, id) => geometry.stacks[stackOf(ws, id).id];
  // by its share the chart of SCALPER is 272 px tall there: under the 330 px a chart is given
  assert.ok(rectOf(plain, "chart").h < PANEL_MIN.chart.h);
  assert.ok(rectOf(fitted, "chart").h >= PANEL_MIN.chart.h - 1, `the chart has its least height: ${rectOf(fitted, "chart").h}`);
  assert.ok(rectOf(fitted, "positions").h >= PANEL_MIN.positions.h - 1, "taken from the positions, which keep theirs");
  assert.equal(rectOf(fitted, "chart").h + GAP + rectOf(fitted, "positions").h, 597, "the column is still the area's");
  for (const [id, rect] of Object.entries(fitted.stacks)) {
    const want = kinds(ws)(stacks(ws).find((s) => s.id === id));
    assert.ok(rect.w >= want.w - 1 && rect.h >= want.h - 1, `${id}: ${rect.w}x${rect.h} is at least ${want.w}x${want.h}`);
    assert.ok(Number.isInteger(rect.x) && Number.isInteger(rect.y) && Number.isInteger(rect.w) && Number.isInteger(rect.h), "whole pixels");
  }
  // a window with room for the shares is laid out by them alone
  assert.deepEqual(layoutOf(ws.root, 1908, 957, GAP, kinds(ws)).stacks, layoutOf(ws.root, 1908, 957).stacks);
  assert.ok(Object.values(layoutOf(ws.root, 1908, 957, GAP, kinds(ws)).splits).every((split) => !split.fitted));
  assert.ok(Object.values(fitted.splits).some((split) => split.fitted), "the split that was moved says so");
});

test("the three modes at the three window sizes they come in: every panel has its least room, none overlaps, the area is used to its edges", () => {
  for (const id of ["clean", "scalper", "orderflow"]) {
    for (const [size, width, height] of [["compact", 1268, 597], ["regular", 1428, 777], ["large", 1908, 957]]) {
      const ws = presetWorkspace(id, size);
      const geometry = layoutOf(ws.root, width, height, GAP, kinds(ws));
      const rects = Object.entries(geometry.stacks);
      assert.equal(rects.length, stacks(ws).length);
      for (const [stackId, rect] of rects) {
        const want = kinds(ws)(stacks(ws).find((s) => s.id === stackId));
        assert.ok(rect.w >= want.w - 1 && rect.h >= want.h - 1, `${id} ${size}: ${stackId} ${rect.w}x${rect.h} is at least ${want.w}x${want.h}`);
      }
      for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) assert.ok(!overlap(rects[i][1], rects[j][1]), `${id} ${size}: no overlap`);
      assert.equal(Math.max(...rects.map(([, r]) => r.x + r.w)), width);
      assert.equal(Math.max(...rects.map(([, r]) => r.y + r.h)), height);
      assert.ok(Object.values(geometry.splits).every((split) => !split.fitted), `${id} ${size}: the tree of a size needs no refit at that size`);
    }
  }
});

test("where the least rooms do not fit together the panels share the room in proportion to them, and nothing is lost or negative", () => {
  assert.deepEqual(fitExtents([0.5, 0.5], [100, 100], 400), { extents: [200, 200], fitted: false });
  // one child under its least: it gets it, from the one with room to spare
  assert.deepEqual(fitExtents([0.2, 0.8], [150, 100], 400), { extents: [150, 250], fitted: true });
  // two with room to spare give in proportion to what they have over their least
  const three = fitExtents([0.1, 0.45, 0.45], [100, 100, 150], 600);
  assert.deepEqual(three.extents.map(Math.round), [100, 247, 253]);
  assert.equal(Math.round(three.extents.reduce((a, b) => a + b, 0)), 600);
  // no room for the least lengths: in proportion to them
  assert.deepEqual(fitExtents([0.5, 0.5], [300, 100], 200), { extents: [150, 50], fitted: true });
  assert.deepEqual(fitExtents([0.5, 0.5], [300, 100], 0).fitted, false);
  const ws = presetWorkspace("orderflow");
  const tiny = layoutOf(ws.root, 640, 360, GAP, kinds(ws));
  for (const rect of Object.values(tiny.stacks)) assert.ok(rect.w > 0 && rect.h > 0 && rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 640 && rect.y + rect.h <= 360);
});

test("a stack of tabs wants the most any of its panels does; a divider stops at the least rooms of the kinds on its two sides", () => {
  const ws = presetWorkspace("scalper", "compact");
  const tabs = stackOf(ws, "positions");
  assert.deepEqual(tabs.panels, ["xray", "positions", "markets"]);
  assert.deepEqual(kinds(ws)(tabs), { w: Math.max(PANEL_MIN.positions.w, PANEL_MIN.xray.w, PANEL_MIN.markets.w), h: Math.max(PANEL_MIN.positions.h, PANEL_MIN.xray.h, PANEL_MIN.markets.h) });
  const geometry = layoutOf(ws.root, 1268, 597, GAP, kinds(ws));
  const root = geometry.splits[ws.root.id];
  const { lo, hi } = boundaryRange(root, ws.root, 0, GAP, kinds(ws));
  assert.equal(lo, root.starts[0] + PANEL_MIN.dom.w, "the ladder keeps its least width");
  assert.equal(hi, root.ends[1] - GAP - PANEL_MIN.chart.w, "and the chart beside it keeps its own");
  // a pair with no room for both kinds' least is held by the plain minimum of a panel: a small window can still be arranged
  const narrow = layoutOf(ws.root, 700, 597, GAP, kinds(ws));
  const held = boundaryRange(narrow.splits[ws.root.id], ws.root, 0, GAP, kinds(ws));
  assert.ok(held.lo <= held.hi);
  assert.equal(held.lo, narrow.splits[ws.root.id].starts[0] + MIN_PANEL_W);
});

test("a panel says it has no room only when its frame is well under what its kind needs", () => {
  assert.equal(panelFits("chart", PANEL_MIN.chart.w, PANEL_MIN.chart.h), true);
  assert.equal(panelFits("chart", 502, 272), true, "the chart of the old SCALPER at 1280x720 still drew");
  assert.equal(panelFits("chart", 502, Math.floor(PANEL_MIN.chart.h * TOO_SMALL_SHARE) - 2), false);
  assert.equal(panelFits("chart", MIN_PANEL_W, 400), false, "a chart 190 px wide");
  assert.equal(panelFits("markets", MIN_PANEL_W, MIN_PANEL_H), true, "the plain minimum of a panel is enough for a list");
  assert.equal(panelFits("order", 300, 150), false);
  assert.equal(panelFits("order", 300, 260), true);
});
