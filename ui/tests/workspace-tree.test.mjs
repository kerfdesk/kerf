import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLASSIC,
  MAX_CHART_PANELS,
  MIN_FRACTION,
  PANEL_KINDS,
  activate,
  addPanel,
  captureWorkspace,
  closePanel,
  evenPair,
  freeFromClassic,
  isClassic,
  maxOpen,
  movePanel,
  normalise,
  panelCount,
  panelIds,
  panelsOfKind,
  parseWorkspace,
  patchPanel,
  presetShapeOf,
  presetWorkspace,
  refitPreset,
  setSizes,
  viewportClass,
  restoreMaximised,
  setBoundary,
  splitById,
  stackOf,
  stacks,
  toggleMaximise,
  forEachNode,
  fixSizes,
} from "../src/workspaceTree.ts";

// what a valid workspace is, said once and asked after every step
function assertValid(ws, where = "") {
  const say = (text) => `${where} ${text}`.trim();
  if (ws.root === null) {
    assert.deepEqual(ws.panels, {}, say("CLASSIC holds no panels"));
    assert.equal(ws.maximised, undefined, say("CLASSIC has nothing to maximise"));
    return;
  }
  const ids = new Set();
  const nodeIds = new Set();
  const seen = [];
  forEachNode(ws.root, (node, parent) => {
    assert.ok(node.id && !nodeIds.has(node.id), say(`node id ${node.id} is unique`));
    nodeIds.add(node.id);
    if (node.type === "stack") {
      assert.ok(node.panels.length >= 1, say("no empty stack"));
      assert.ok(node.panels.includes(node.active), say("the active tab is one of the stack's"));
      for (const id of node.panels) {
        assert.ok(!ids.has(id), say(`panel ${id} is in the tree once`));
        ids.add(id);
        seen.push(id);
      }
    } else {
      assert.ok(node.children.length >= 2, say("a split has two children or more"));
      assert.equal(node.sizes.length, node.children.length, say("a size for each child"));
      let sum = 0;
      for (const size of node.sizes) {
        assert.ok(Number.isFinite(size) && size >= MIN_FRACTION - 1e-9, say(`size ${size} is not under the floor`));
        sum += size;
      }
      assert.ok(Math.abs(sum - 1) < 1e-6, say(`sizes sum to 1 (${sum})`));
      for (const child of node.children) assert.ok(!(child.type === "split" && child.dir === node.dir), say("no split inside a split of its direction"));
    }
    void parent;
  });
  assert.deepEqual([...ids].sort(), Object.keys(ws.panels).sort(), say("the panels are the ones in the tree"));
  for (const kind of PANEL_KINDS) assert.ok(panelsOfKind(ws, kind).length <= maxOpen(kind), say(`${kind} is open at most ${maxOpen(kind)} time(s)`));
  if (ws.maximised !== undefined) assert.ok(ws.panels[ws.maximised], say("the maximised panel is open"));
  assert.deepEqual(normalise(ws), ws, say("a valid workspace is its own normal form"));
  assert.deepEqual(parseWorkspace(JSON.parse(JSON.stringify(captureWorkspace(ws)))), ws, say("capture, JSON and parse give the workspace back"));
}

const shape = (ws) => {
  const walk = (node) => (node.type === "stack" ? node.panels.join("+") : `${node.dir}[${node.children.map(walk).join(" | ")}]`);
  return ws.root ? walk(ws.root) : "classic";
};

test("the built-in workspaces are valid trees with the panels they promise", () => {
  for (const id of ["clean", "scalper", "orderflow"]) {
    const ws = presetWorkspace(id);
    assertValid(ws, id);
    assert.ok(panelsOfKind(ws, "chart").length === 1 && panelsOfKind(ws, "order").length === 1 && panelsOfKind(ws, "positions").length === 1, `${id} has a chart, the order entry and the positions`);
  }
  assert.ok(!panelsOfKind(presetWorkspace("clean"), "xray").length, "CLEAN has no tape");
  assert.equal(presetWorkspace("clean").panels.dom.strip, false, "and no flow strip or reference quotes on its book");
  assert.equal(presetWorkspace("clean").panels.dom.view, "book");
  assert.ok(presetWorkspace("scalper").panels.dom.strip !== false && presetWorkspace("orderflow").panels.dom.strip !== false, "the other two have the flow strip");
  const scalper = presetWorkspace("scalper");
  assert.equal(scalper.panels.dom.view, "dom", "SCALPER has the DOM ladder");
  assert.equal(scalper.panels.dom.quick, true, "and the 1-click size at hand");
  assert.equal(scalper.panels.xray.view, "tape", "with the tape under it");
  assert.equal(scalper.panels.chart.layout, "1");
  assert.equal(presetWorkspace("orderflow").panels.chart.flow, "cvd,footprint,vpvr", "ORDERFLOW has CVD, Footprint and VPVR on");
  assert.equal(presetWorkspace("orderflow").panels.xray.view, "xray");
  assertValid(freeFromClassic(), "classic as panels");
  assertValid(CLASSIC, "CLASSIC");
  assert.ok(isClassic(CLASSIC));
});

test("a stack of tabs: dropping on the centre of another panel joins it, and the panel it left does not stay behind empty", () => {
  let ws = presetWorkspace("clean");
  const before = panelCount(ws);
  ws = movePanel(ws, "markets", { target: "chart", zone: "center" });
  assertValid(ws, "after the join");
  assert.equal(panelCount(ws), before, "no panel lost");
  assert.deepEqual(stackOf(ws, "chart").panels, ["chart", "markets"], "joined at the end");
  assert.equal(stackOf(ws, "chart").active, "markets", "the joined tab shows");
  assert.equal(stackOf(ws, "dom").panels.length, 1, "the column it left kept its other panel");
});

test("dropping on an edge splits there: the new panel is alone in its half, on the side of the drop", () => {
  const start = presetWorkspace("clean");
  for (const [zone, dir, first] of [
    ["left", "row", true],
    ["right", "row", false],
    ["top", "column", true],
    ["bottom", "column", false],
  ]) {
    const ws = movePanel(start, "order", { target: "chart", zone });
    assertValid(ws, zone);
    const chart = stackOf(ws, "chart");
    const order = stackOf(ws, "order");
    assert.notEqual(chart.id, order.id, "its own stack");
    assert.deepEqual(order.panels, ["order"]);
    // the two share one split of the direction of the edge, the new panel first on left and top
    let found = null;
    forEachNode(ws.root, (node) => {
      if (node.type === "split" && node.dir === dir) {
        const a = node.children.findIndex((child) => child.id === order.id);
        const b = node.children.findIndex((child) => child.id === chart.id);
        if (a >= 0 && b >= 0) found = { a, b, node };
      }
    });
    assert.ok(found, `${zone}: they are neighbours in a ${dir}`);
    assert.equal(found.a < found.b, first, `${zone}: the order`);
    assert.ok(Math.abs(found.node.sizes[found.a] - found.node.sizes[found.b]) < 0.2 || found.node.children.length > 2, `${zone}: it took about half of the chart's room`);
  }
});

test("a drop on a panel's own place does nothing, and a drop that names nothing real does nothing", () => {
  const ws = presetWorkspace("scalper");
  assert.equal(movePanel(ws, "chart", { target: "chart", zone: "center" }), ws, "own centre");
  assert.equal(movePanel(ws, "chart", { target: "chart", zone: "left" }), ws, "own edge while alone in its stack");
  assert.equal(movePanel(ws, "chart", { target: "nope", zone: "left" }), ws, "a target that is not there");
  assert.equal(movePanel(ws, "nope", { target: "chart", zone: "left" }), ws, "a panel that is not there");
  assert.equal(movePanel(CLASSIC, "chart", { target: "dom", zone: "left" }), CLASSIC, "CLASSIC has nothing to move");
  // from a stack of two, the panel can leave on an edge of its own stack
  const split = movePanel(ws, "markets", { target: "xray", zone: "right" });
  assertValid(split, "out of its own stack");
  assert.notEqual(stackOf(split, "markets").id, stackOf(split, "xray").id);
  assert.equal(movePanel(split, "markets", { target: "markets", zone: "center" }), split);
});

test("a drop on the screen's edge wraps the whole tree; a lone panel has no edge to go to", () => {
  const ws = presetWorkspace("clean");
  const next = movePanel(ws, "positions", { target: "screen", zone: "bottom" });
  assertValid(next, "bottom of the screen");
  assert.equal(next.root.type, "split");
  assert.equal(next.root.dir, "column");
  assert.equal(next.root.children[1].type, "stack");
  assert.deepEqual(next.root.children[1].panels, ["positions"]);
  assert.ok(Math.abs(next.root.sizes[1] - 0.25) < 1e-6);
  const lone = closeAllButOne(ws, "chart");
  assert.equal(movePanel(lone, "chart", { target: "screen", zone: "left" }), lone);
});

function closeAllButOne(ws, keep) {
  let next = ws;
  for (const id of panelIds(ws)) if (id !== keep) next = closePanel(next, id);
  return next;
}

test("closing: the neighbour takes the room, the last panel cannot be closed, a tab that was shown hands over to its neighbour", () => {
  let ws = presetWorkspace("clean");
  const chart = stackOf(ws, "chart");
  ws = closePanel(ws, "positions");
  assertValid(ws, "closed positions");
  assert.ok(!ws.panels.positions);
  assert.equal(stackOf(ws, "chart").id, chart.id, "the chart's stack is the one that grew");
  // the whole column is the chart now: the split below it is gone
  assert.equal(panelCount(ws), 4);
  const lone = closeAllButOne(ws, "order");
  assertValid(lone, "alone");
  assert.equal(panelCount(lone), 1);
  assert.equal(closePanel(lone, "order"), lone, "the last panel stays");
  assert.equal(closePanel(ws, "nope"), ws, "a panel that is not there");
  // tabs
  let tabs = movePanel(presetWorkspace("scalper"), "markets", { target: "dom", zone: "center" });
  tabs = activate(tabs, "dom");
  tabs = closePanel(tabs, "dom");
  assertValid(tabs, "closed the shown tab");
  assert.equal(stackOf(tabs, "markets").active, "markets");
});

test("closing a panel gives its share to the neighbour before it (after it when it was first)", () => {
  const ws = parseWorkspace({
    root: { type: "split", id: "r", dir: "row", sizes: [0.2, 0.3, 0.5], children: [stackJson("a", "dom"), stackJson("b", "chart"), stackJson("c", "order")] },
    panels: { dom: { kind: "dom" }, chart: { kind: "chart" }, order: { kind: "order" } },
  });
  const middle = closePanel(ws, "chart");
  assert.deepEqual(middle.root.sizes, [0.5, 0.5], "the one before took 0.3");
  const first = closePanel(ws, "dom");
  assert.deepEqual(first.root.sizes, [0.5, 0.5], "the one after took 0.2");
});

function stackJson(id, ...panels) {
  return { type: "stack", id, panels, active: panels[0] };
}

test("resizing keeps the pair's room, never takes a panel under the floor, and evens on request", () => {
  const ws = presetWorkspace("clean");
  const top = ws.root;
  const moved = setBoundary(ws, top.id, 0, 0.3);
  assertValid(moved, "moved");
  const was = top.sizes[0] + top.sizes[1];
  assert.ok(Math.abs(moved.root.sizes[0] - 0.3) < 1e-9);
  assert.ok(Math.abs(moved.root.sizes[0] + moved.root.sizes[1] - was) < 1e-9, "the pair keeps its room");
  assert.equal(moved.root.sizes[2], top.sizes[2], "the others do not move");
  const crushed = setBoundary(ws, top.id, 0, 0);
  assert.ok(crushed.root.sizes[0] >= MIN_FRACTION - 1e-9, "the floor");
  const far = setBoundary(ws, top.id, 0, 5);
  assert.ok(far.root.sizes[1] >= MIN_FRACTION - 1e-9, "the other side too");
  assertValid(far);
  assert.equal(setBoundary(ws, top.id, 0, Number.NaN), ws);
  assert.equal(setBoundary(ws, "nope", 0, 0.3), ws);
  assert.equal(setBoundary(ws, top.id, 5, 0.3), ws);
  const even = evenPair(moved, top.id, 0);
  assertValid(even, "evened");
  assert.ok(Math.abs(even.root.sizes[0] - even.root.sizes[1]) < 1e-9, "the two sides are the same");
  assert.equal(splitById(even, top.id).sizes[2], top.sizes[2]);
});

test("Add Panel: a kind that may be open once is shown where it is; a new one splits the biggest stack; the chart may be four", () => {
  let ws = presetWorkspace("clean");
  const open = addPanel(ws, "order");
  assert.equal(open.added, false);
  assert.equal(open.id, "order");
  assert.equal(open.ws, ws, "already shown: nothing changes");
  const hidden = movePanel(ws, "order", { target: "chart", zone: "center" });
  const focus = addPanel(hidden, "order");
  assert.equal(focus.added, false);
  assert.equal(stackOf(focus.ws, "order").active, "order", "a hidden tab is shown");
  const maxed = toggleMaximise(ws, "chart");
  const shows = addPanel(maxed, "order");
  assert.equal(shows.ws.maximised, undefined, "the screen is given back to show it");
  // a new kind
  const added = addPanel(ws, "radar");
  assert.equal(added.added, true);
  assert.equal(added.id, "radar");
  assertValid(added.ws, "radar added");
  assert.equal(panelCount(added.ws), panelCount(ws) + 1);
  // near a panel: beside it
  const near = addPanel(ws, "guard", { near: "positions" });
  assert.ok(near.ws.panels.guard);
  assert.notEqual(stackOf(near.ws, "guard").id, stackOf(near.ws, "chart").id);
  // the chart panel: up to four
  let charts = ws;
  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    const done = addPanel(charts, "chart");
    charts = done.ws;
    ids.push(done.id);
    assertValid(charts, `chart ${i}`);
  }
  assert.equal(panelsOfKind(charts, "chart").length, MAX_CHART_PANELS);
  assert.deepEqual(ids.slice(0, 3), ["chart-2", "chart-3", "chart-4"]);
  assert.ok(["chart", "chart-2", "chart-3", "chart-4"].includes(ids[3]), "the fifth only shows one that is open");
  assert.equal(panelsOfKind(addPanel(charts, "chart").ws, "chart").length, MAX_CHART_PANELS, "and adds none");
  // every kind, one after the other, from CLASSIC
  let all = CLASSIC;
  for (const kind of PANEL_KINDS) {
    all = addPanel(all, kind).ws;
    assertValid(all, `added ${kind}`);
  }
  assert.equal(new Set(PANEL_KINDS.filter((kind) => panelsOfKind(all, kind).length === 1)).size, PANEL_KINDS.length, "all fifteen are open once");
});

test("Add Panel on CLASSIC starts a free workspace from the fixed page's content with the panel added", () => {
  const done = addPanel(CLASSIC, "radar");
  assert.equal(done.added, true);
  assertValid(done.ws);
  for (const kind of ["markets", "dom", "chart", "order", "positions", "radar"]) assert.equal(panelsOfKind(done.ws, kind).length, 1, kind);
  const shown = addPanel(CLASSIC, "chart");
  assert.equal(shown.added, false);
  assert.ok(!isClassic(shown.ws), "the chart is on screen: the fixed page's content as panels");
  // the room each stack has can steer where the panel goes: it is put beside the biggest
  const areas = {};
  forEachNode(freeFromClassic().root, (node) => node.type === "stack" && (areas[node.id] = node.panels[0] === "positions" ? { w: 1200, h: 200 } : { w: 100, h: 100 }));
  const steered = addPanel(freeFromClassic(), "rules", { areas });
  assert.equal(shape(steered.ws).includes("positions"), true);
  assertValid(steered.ws);
});

test("maximise: a panel fills the screen, again restores, a hidden tab is shown by it, and CLASSIC has nothing to maximise", () => {
  const ws = movePanel(presetWorkspace("scalper"), "markets", { target: "dom", zone: "center" });
  const full = toggleMaximise(ws, "dom");
  assert.equal(full.maximised, "dom");
  assertValid(full);
  assert.equal(toggleMaximise(full, "dom").maximised, undefined, "again restores");
  assert.equal(toggleMaximise(full, "chart").maximised, "chart", "another panel takes the screen");
  assert.equal(restoreMaximised(full).maximised, undefined);
  assert.equal(restoreMaximised(ws), ws);
  const tab = activate(ws, "dom");
  assert.equal(toggleMaximise(tab, "markets").maximised, "markets");
  assert.equal(stackOf(toggleMaximise(tab, "markets"), "markets").active, "markets");
  assert.equal(toggleMaximise(CLASSIC, "dom"), CLASSIC);
  assert.equal(toggleMaximise(ws, "nope"), ws);
  // closing the maximised panel gives the screen back
  assert.equal(closePanel(full, "dom").maximised, undefined);
});

test("the state of a panel: small plain values, patched in place, nothing else kept", () => {
  const ws = presetWorkspace("scalper");
  const next = patchPanel(ws, "dom", { view: "book", extra: { nested: 1 }, long: "x".repeat(200) });
  assert.equal(next.panels.dom.view, "book");
  assert.ok(!("extra" in next.panels.dom) && !("long" in next.panels.dom), "a value that is not small and plain is left out");
  assert.equal(patchPanel(ws, "dom", { view: "dom" }), ws, "nothing changed: the same workspace");
  assert.equal(patchPanel(ws, "nope", { view: "x" }), ws);
  assert.ok(!("quick" in patchPanel(ws, "dom", { quick: undefined }).panels.dom), "undefined removes a value");
  assertValid(next);
});

test("reading is lenient: garbage, unknown kinds, wrong sizes and an empty tree never throw and give a valid workspace", () => {
  for (const raw of [undefined, null, 0, "x", [], {}, { root: null }, { root: {}, panels: {} }, { root: { type: "stack", panels: ["a"], active: "a" }, panels: {} }, { root: 5, panels: { a: { kind: "chart" } } }]) {
    assert.deepEqual(parseWorkspace(raw), CLASSIC, JSON.stringify(raw));
  }
  // an unknown kind is dropped, its stack with it, the tree around it is repaired
  const raw = {
    root: { type: "split", dir: "row", sizes: [0.5, "x", 9], children: [stackJson("s1", "chart", "ghost"), stackJson("s2", "wat"), stackJson("s3", "order")] },
    panels: { chart: { kind: "chart", flow: "cvd", deep: { a: 1 } }, ghost: { kind: "nothing" }, wat: { kind: "hologram" }, order: { kind: "order" } },
    maximised: "gone",
  };
  const ws = parseWorkspace(raw);
  assertValid(ws, "repaired");
  assert.deepEqual(panelIds(ws).sort(), ["chart", "order"]);
  assert.equal(ws.maximised, undefined, "a maximised panel that is not there is dropped");
  assert.deepEqual(ws.panels.chart, { kind: "chart", flow: "cvd" }, "a state that is not plain is dropped");
  // sizes: not numbers, zero, negative, too many, too few
  for (const sizes of [[], [1], [0, 0], [-1, 5], [0.9999, 0.0001], [3, 3, 3], ["a", null], [Number.NaN, 1]]) {
    const damaged = parseWorkspace({ root: { type: "split", dir: "column", sizes, children: [stackJson("a", "chart"), stackJson("b", "dom")] }, panels: { chart: { kind: "chart" }, dom: { kind: "dom" } } });
    assertValid(damaged, `sizes ${JSON.stringify(sizes)}`);
  }
  // two of a kind that may be open once: the first stays; five charts: four stay
  const twice = parseWorkspace({ root: { type: "split", dir: "row", sizes: [0.5, 0.5], children: [stackJson("a", "dom"), stackJson("b", "dom2")] }, panels: { dom: { kind: "dom" }, dom2: { kind: "dom" } } });
  assert.deepEqual(panelIds(twice), ["dom"]);
  assertValid(twice);
  const five = parseWorkspace({
    root: { type: "split", dir: "row", sizes: [], children: ["chart", "chart-2", "chart-3", "chart-4", "chart-5"].map((id) => stackJson(`s-${id}`, id)) },
    panels: Object.fromEntries(["chart", "chart-2", "chart-3", "chart-4", "chart-5"].map((id) => [id, { kind: "chart" }])),
  });
  assert.equal(panelIds(five).length, 4);
  assertValid(five);
  // a tree that is nested too deep or too wide is cut, not followed
  let deep = stackJson("leaf", "chart");
  for (let i = 0; i < 40; i += 1) deep = { type: "split", dir: i % 2 ? "row" : "column", sizes: [0.5, 0.5], children: [deep, stackJson(`x${i}`, "dom")] };
  assertValid(parseWorkspace({ root: deep, panels: { chart: { kind: "chart" }, dom: { kind: "dom" } } }), "deep");
  // ids that collide are made unique
  const same = parseWorkspace({ root: { type: "split", id: "x", dir: "row", sizes: [0.5, 0.5], children: [stackJson("x", "chart"), stackJson("x", "dom")] }, panels: { chart: { kind: "chart" }, dom: { kind: "dom" } } });
  assertValid(same, "same ids");
});

test("a split inside a split of the same direction is merged, and a split of one child is its child", () => {
  const ws = normalise({
    root: { type: "split", id: "a", dir: "row", sizes: [0.5, 0.5], children: [{ type: "split", id: "b", dir: "row", sizes: [0.5, 0.5], children: [stackJson("s1", "chart"), stackJson("s2", "dom")] }, stackJson("s3", "order")] },
    panels: { chart: { kind: "chart" }, dom: { kind: "dom" }, order: { kind: "order" } },
  });
  assertValid(ws);
  assert.equal(ws.root.children.length, 3);
  assert.deepEqual(ws.root.sizes, [0.25, 0.25, 0.5]);
  const one = normalise({ root: { type: "split", id: "a", dir: "row", sizes: [1], children: [stackJson("s1", "chart")] }, panels: { chart: { kind: "chart" } } });
  assert.equal(one.root.type, "stack");
});

test("sizes: repaired to sum to 1 and kept above the floor; sizes that are fine are not touched", () => {
  for (const sizes of [[0.5, 0.5], [0.2, 0.3, 0.5], [0.04, 0.96]]) assert.deepEqual(fixSizes(sizes, sizes.length), sizes);
  const crushed = fixSizes([0.001, 0.5, 0.5], 3);
  assert.ok(crushed.every((v) => v >= MIN_FRACTION - 1e-9));
  assert.ok(Math.abs(crushed.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.deepEqual(fixSizes([], 2), [0.5, 0.5]);
  assert.deepEqual(fixSizes([1, 1, 1, 1], 4), [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(fixSizes([], 0), []);
});

test("capture, JSON and parse give back the same workspace, for every built-in and a hand-built six-panel one", () => {
  let six = presetWorkspace("scalper");
  six = addPanel(six, "radar").ws;
  six = addPanel(six, "pulse").ws;
  six = movePanel(six, "radar", { target: "pulse", zone: "center" });
  six = patchPanel(six, "chart", { flow: "cvd,vpvr" });
  six = toggleMaximise(six, "chart");
  for (const ws of [CLASSIC, presetWorkspace("clean"), presetWorkspace("scalper"), presetWorkspace("orderflow"), freeFromClassic(), six]) {
    assertValid(ws);
    const text = JSON.stringify(captureWorkspace(ws));
    assert.deepEqual(parseWorkspace(JSON.parse(text)), ws);
    assert.ok(new TextEncoder().encode(text).length < 8000, "a workspace is small");
  }
});

// a small deterministic generator, so a failure can be repeated
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test("a fuzz of 5,000 random operations keeps every invariant, and an operation that cannot be done leaves the workspace as it was", () => {
  const next = random(20261130);
  const pick = (list) => list[Math.floor(next() * list.length)];
  let ws = presetWorkspace(pick(["clean", "scalper", "orderflow"]));
  const zones = ["left", "right", "top", "bottom", "center"];
  const counts = { add: 0, close: 0, move: 0, resize: 0, even: 0, max: 0, activate: 0, patch: 0, reset: 0, noop: 0 };
  for (let step = 0; step < 5000; step += 1) {
    const ids = panelIds(ws);
    const roll = next();
    let result = ws;
    if (roll < 0.2) {
      result = addPanel(ws, pick(PANEL_KINDS), next() < 0.5 ? { near: ids.length ? pick(ids) : null } : {}).ws;
      counts.add += 1;
    } else if (roll < 0.35) {
      result = closePanel(ws, ids.length ? pick(ids) : "none");
      counts.close += 1;
    } else if (roll < 0.65) {
      const zone = pick(zones);
      const target = next() < 0.08 && zone !== "center" ? "screen" : ids.length ? pick(ids) : "none";
      result = movePanel(ws, ids.length ? pick(ids) : "none", { target, zone: target === "screen" ? pick(["left", "right", "top", "bottom"]) : zone });
      counts.move += 1;
    } else if (roll < 0.78) {
      const splits = [];
      if (ws.root) forEachNode(ws.root, (node) => node.type === "split" && splits.push(node));
      if (splits.length) {
        const split = pick(splits);
        result = setBoundary(ws, split.id, Math.floor(next() * (split.children.length - 1)), next() * 1.2 - 0.1);
      }
      counts.resize += 1;
    } else if (roll < 0.82) {
      const splits = [];
      if (ws.root) forEachNode(ws.root, (node) => node.type === "split" && splits.push(node));
      if (splits.length) result = evenPair(ws, pick(splits).id, 0);
      counts.even += 1;
    } else if (roll < 0.88) {
      result = toggleMaximise(ws, next() < 0.2 ? null : ids.length ? pick(ids) : "none");
      counts.max += 1;
    } else if (roll < 0.94) {
      result = activate(ws, ids.length ? pick(ids) : "none");
      counts.activate += 1;
    } else if (roll < 0.98) {
      result = patchPanel(ws, ids.length ? pick(ids) : "none", { view: pick(["book", "dom", "tape", undefined]), n: Math.floor(next() * 5) });
      counts.patch += 1;
    } else {
      result = pick([CLASSIC, presetWorkspace("clean"), presetWorkspace("scalper"), presetWorkspace("orderflow"), parseWorkspace(JSON.parse(JSON.stringify(captureWorkspace(ws))))]);
      counts.reset += 1;
    }
    if (result === ws) counts.noop += 1;
    assertValid(result, `step ${step} (${roll.toFixed(3)})`);
    ws = result;
  }
  assert.ok(counts.add > 500 && counts.close > 400 && counts.move > 1000 && counts.resize > 400, JSON.stringify(counts));
  assert.ok(counts.noop > 50, "a good share of operations had nothing to do");
});

test("every stack of any tree has a way to its panels: the shape helpers agree with each other", () => {
  const ws = presetWorkspace("orderflow");
  assert.equal(stacks(ws).reduce((n, s) => n + s.panels.length, 0), panelCount(ws));
  for (const id of panelIds(ws)) assert.ok(stackOf(ws, id).panels.includes(id));
  assert.equal(stackOf(ws, "nope"), null);
});

// the modes at the three window sizes

test("a mode comes in a tree for each window size: the same panels with the same state, the chart and the ladder given their room on a short one", () => {
  assert.equal(viewportClass(720), "compact");
  assert.equal(viewportClass(768), "compact");
  assert.equal(viewportClass(864), "compact", "a 1536x864 window is a short one: a ladder of a dozen rows is 520 px of a column");
  assert.equal(viewportClass(879), "compact");
  assert.equal(viewportClass(880), "regular");
  assert.equal(viewportClass(900), "regular");
  assert.equal(viewportClass(1080), "large");
  assert.equal(viewportClass(1440), "large");
  assert.equal(viewportClass(0), "large", "a window not measured yet: the tree as it always was");
  for (const id of ["clean", "scalper", "orderflow"]) {
    const large = presetWorkspace(id, "large");
    assert.deepEqual(presetWorkspace(id), large, "the tree with no size named is the large one");
    for (const size of ["compact", "regular", "large"]) {
      const ws = presetWorkspace(id, size);
      assertValid(ws, `${id} ${size}`);
      assert.deepEqual(ws.panels, large.panels, `${id} ${size}: the panels and their state are the mode's`);
      assert.deepEqual(panelIds(ws).sort(), panelIds(large).sort());
    }
  }
  // a short window has no room for anything under a ladder of a dozen rows: the ladder is a column of its own, the tape and X-Ray are tabs
  assert.equal(shape(presetWorkspace("scalper", "large")), "row[column[dom | xray+markets] | column[chart | positions] | order]");
  assert.equal(shape(presetWorkspace("scalper", "regular")), shape(presetWorkspace("scalper", "large")));
  assert.equal(shape(presetWorkspace("scalper", "compact")), "row[dom | column[chart | xray+positions+markets] | order]");
  assert.equal(stackOf(presetWorkspace("scalper", "compact"), "xray").active, "xray", "SCALPER shows the tape");
  assert.equal(shape(presetWorkspace("orderflow", "large")), "row[column[chart | positions] | order | column[dom | xray+markets]]");
  assert.equal(shape(presetWorkspace("orderflow", "regular")), shape(presetWorkspace("orderflow", "large")));
  assert.equal(shape(presetWorkspace("orderflow", "compact")), "row[column[chart | positions+xray+markets] | order | dom]");
  assert.equal(stackOf(presetWorkspace("orderflow", "compact"), "xray").active, "positions", "ORDERFLOW shows the positions, X-Ray a tab beside them: the chart needs the room of the footprint");
  // CLEAN: the market list over the book while there is room for both; where there is not, the book has the column and the list is its tab
  for (const size of ["regular", "large"]) assert.equal(shape(presetWorkspace("clean", size)), "row[column[markets | dom] | column[chart | positions] | order]");
  assert.equal(shape(presetWorkspace("clean", "compact")), "row[dom+markets | column[chart | positions] | order]");
  assert.equal(stackOf(presetWorkspace("clean", "compact"), "dom").active, "dom", "CLEAN shows the book");
});

test("a mode nobody rearranged follows the window to the tree of its size, its panels keeping their state; anything the user moved stays as it is", () => {
  const large = presetWorkspace("scalper");
  assert.deepEqual(presetShapeOf(large), { id: "scalper", size: "large" });
  assert.deepEqual(presetShapeOf(presetWorkspace("orderflow", "compact")), { id: "orderflow", size: "compact" });
  assert.equal(presetShapeOf(CLASSIC), null);
  assert.equal(presetShapeOf(freeFromClassic()), null);
  // the same size: the same object
  assert.equal(refitPreset(large, "large"), large);
  // a view changed in a panel is the panel's own state: the tree is still the mode's, and the state goes with it
  const viewed = patchPanel(large, "xray", { view: "xray" });
  assert.deepEqual(presetShapeOf(viewed), { id: "scalper", size: "large" });
  const small = refitPreset(viewed, "compact");
  assert.equal(shape(small), shape(presetWorkspace("scalper", "compact")));
  assert.equal(small.panels.xray.view, "xray", "the panel kept its view");
  assert.deepEqual(refitPreset(small, "large").root, large.root, "and back again on the large window");
  assertValid(small, "refitted");
  // a divider moved, a panel moved or closed, a panel maximised: the screen is the user's, and stays
  const resized = setBoundary(large, large.root.id, 0, 0.35);
  assert.equal(presetShapeOf(resized), null);
  assert.equal(refitPreset(resized, "compact"), resized);
  const moved = movePanel(large, "markets", { target: "order", zone: "center" });
  assert.equal(refitPreset(moved, "compact"), moved);
  const closed = closePanel(large, "markets");
  assert.equal(refitPreset(closed, "compact"), closed);
  const full = toggleMaximise(large, "chart");
  assert.equal(refitPreset(full, "compact"), full);
});

test("the shares of a split are set whole, repaired like any others, and the same shares change nothing", () => {
  const ws = presetWorkspace("clean");
  assert.equal(setSizes(ws, ws.root.id, ws.root.sizes), ws);
  assert.equal(setSizes(ws, ws.root.id, [0.5, 0.5]), ws, "not as many shares as children");
  assert.equal(setSizes(ws, "nope", [0.3, 0.3, 0.4]), ws);
  const next = setSizes(ws, ws.root.id, [0.3, 0.3, 0.4]);
  assert.deepEqual(splitById(next, ws.root.id).sizes, [0.3, 0.3, 0.4]);
  assertValid(next, "set sizes");
  const repaired = setSizes(ws, ws.root.id, [0.9, 0.09, 0.001]);
  assert.ok(splitById(repaired, ws.root.id).sizes.every((size) => size >= MIN_FRACTION - 1e-9));
  assertValid(repaired, "repaired sizes");
});
