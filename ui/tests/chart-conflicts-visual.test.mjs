// Nothing the hand does on the chart is taken by something next to it, in headless Chrome on the sandbox. Each case
// starts a gesture on one thing and asserts that only that thing happened: a press on a line holds the line and never pans
// the chart, whichever way the pointer then goes; a press on the empty pane pans the chart and never takes a line or a
// drawing; a press on the handle of a drawing moves the drawing even where an order's line runs through it, and leaves the order
// where it is; a workspace divider is dragged without the chart under or beside it panning or a line moving; a panel moved
// by its tab leaves the chart's candles and lines alone; a press on the chart never starts a divider or a panel.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, drag } from "./chart-drive.mjs";
import { emptyY, hover, lineY, moveHeld, moves, openLevels, openWorkspaceLevels, plate, platesShown, press, read, recordFrames, release } from "./chart-lab.mjs";
import { presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-conflicts");
});

after(async () => {
  await desk?.stop();
});

const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);

/**
 * The chart is where it was: Auto, the same bars at the same width, the same distance from the right edge. While a line is held
 * (`held`) the price scale stands still instead (v1.1.3: a scale on Auto is kept at its range until the line is let go).
 */
async function chartStill(was, what, { held = false } = {}) {
  const now = await read(desk);
  assert.equal(now.scale, held ? "manual" : "auto", held ? `${what}: the scale is kept where it is while the line is held` : `${what}: still on Auto`);
  near(now.offset, was.offset, 1e-6, `${what}: the time did not move`);
  near(now.spacing, was.spacing, 1e-6, `${what}: the bars keep their width`);
}

const drawings = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE") ?? "[]"));
const handles = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartHandles ?? "[]"), CHART);

/** a click that the chart takes for one: the pointer arrives, is pressed and let go */
async function clickAt(x, y) {
  await hover(desk, x, y);
  await press(desk, x, y);
  await release(desk, x, y);
  await desk.frame();
}

test("a press on a line holds the line and never pans the chart, whichever way the pointer goes; a press on the empty pane pans the chart and never takes a line", { skip }, async () => {
  await openLevels(desk, { grid: false });
  await desk.clearRequests();
  const start = await read(desk);
  const x = start.left + start.paneW * 0.45;

  // the line: dragged far sideways and a little down, it follows the up and down of the pointer and nothing else
  const at = await lineY(desk, "BUY");
  await recordFrames(desk);
  await hover(desk, x, at);
  await press(desk, x, at);
  for (let k = 1; k <= 8; k += 1) {
    await moveHeld(desk, x + k * 20, at + k * 1.5);
    await desk.frame();
  }
  assert.ok((await platesShown(desk)).length > 0, "the line is held: its plate is up");
  await chartStill(start, "while the line is held", { held: true });
  await release(desk, x + 160, at + 12);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move of the order" });
  assert.equal((await moves(desk)).length, 1, "one line, one move");
  assert.equal((await moves(desk))[0].body.kind, "limit");
  await chartStill(start, "after the line is let go");

  // the empty pane: the same gesture pans the chart, and no line is held on the way
  const free = { x: start.left + start.paneW * 0.5, y: await emptyY(desk) };
  await recordFrames(desk);
  await drag(desk, free, { x: free.x - 120, y: free.y + 14 }, 10);
  const panned = await read(desk);
  assert.ok(Math.abs(panned.offset - start.offset) > 1, "the chart moved with the pointer");
  assert.deepEqual(await platesShown(desk), [], "no line was held: no plate was up");
  assert.equal((await moves(desk)).length, 1, "and no order was moved");
  assert.deepEqual(desk.page.errors, []);
});

test("a press on the handle of a drawing moves the drawing even where an order's line runs through it, and the order stays; a press on the line away from the drawing moves the order", { skip }, async () => {
  await openLevels(desk, { grid: false });
  await desk.clearRequests();
  const start = await read(desk);
  const by = await lineY(desk, "BUY");
  const x1 = start.left + start.paneW * 0.2;
  const x2 = start.left + start.paneW * 0.4;
  // a trend line whose first end is on the resting buy's line
  await desk.press("^╱ Trendline$");
  await clickAt(x1, by);
  await clickAt(x2, by - 60);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartHandles), { args: [CHART], what: "the handles of the drawing" });
  const before = (await drawings())[0];
  assert.equal(before.kind, "trend");
  assert.equal((await moves(desk)).length, 0, "placing a drawing sends no order");
  const handle = (await handles()).find((item) => item.id === "a");
  const box = await read(desk);
  // the panel of the new drawing floats over the chart's lower edge (v1.2.1): the candles keep their room, so the order's line is where it was
  const lineNow = await lineY(desk, "BUY");
  assert.ok(Math.abs(lineNow - by) <= 1.5, `the chart keeps its room: the order's line stayed (${by} -> ${lineNow})`);
  assert.ok(Math.abs(box.top + handle.y - lineNow) < 1.5, `its first end is on the order's line (${box.top + handle.y} against ${lineNow})`);
  // the handle is taken, not the order
  await recordFrames(desk);
  await drag(desk, { x: box.left + handle.x, y: box.top + handle.y }, { x: box.left + handle.x + 10, y: box.top + handle.y - 36 }, 8);
  const after = (await drawings())[0];
  assert.ok(after.a.px > before.a.px, `the drawing's end follows the pointer up (${before.a.px} -> ${after.a.px})`);
  assert.deepEqual(after.b, before.b, "the other end stays");
  assert.deepEqual(await platesShown(desk), [], "the order's line was not held");
  assert.equal((await moves(desk)).length, 0, "and the order was not moved");
  await chartStill(start, "after a handle was dragged");
  // the line far from the drawing is the line's: the order moves, the drawing does not
  const line = { x: start.left + start.paneW * 0.8, y: await lineY(desk, "BUY") };
  await drag(desk, line, { x: line.x, y: line.y + 12 }, 6);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move of the order" });
  assert.equal((await moves(desk)).length, 1);
  assert.deepEqual((await drawings())[0], after, "the drawing is as it was");
  // the body of a drawing is not a handle: a press on it pans the chart
  const free = { x: start.left + start.paneW * 0.6, y: await emptyY(desk) };
  await drag(desk, free, { x: free.x - 100, y: free.y }, 8);
  assert.deepEqual((await drawings())[0], after, "a drag of the empty pane leaves the drawing alone");
  assert.equal((await moves(desk)).length, 1);
  assert.deepEqual(desk.page.errors, []);
});

// the workspace

const frames = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-frame]")].map((f) => {
      const r = f.getBoundingClientRect();
      return { id: f.dataset.panelId, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), tabs: [...f.querySelectorAll("[data-ws-tab]")].map((t) => t.dataset.wsTab) };
    }),
  );
const centerOf = (selector) =>
  desk.page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }, selector);

test("a line held on the chart of a workspace stays the line's while the pointer is on the chart, and the pointer leaving it gives the gesture up: no divider moves, no panel is picked up, the chart does not pan, nothing is sent", { skip }, async () => {
  await openWorkspaceLevels(desk, presetWorkspace("clean"));
  await desk.clearRequests();
  const start = await read(desk);
  const layout = await frames();
  const at = await lineY(desk, "BUY");
  const x = start.left + start.paneW * 0.5;
  await recordFrames(desk);
  await hover(desk, x, at);
  await press(desk, x, at);
  const chart = layout.find((f) => f.tabs.includes("chart"));
  const moving = () => desk.page.evaluate(() => document.body.classList.contains("ws-resizing") || document.body.classList.contains("ws-dragging") || document.querySelector("[data-ws-drag-layer]") !== null);
  // across the chart: the line is held and no divider or panel moves
  for (const [dx, dy] of [[100, 4], [Math.min(300, chart.x + chart.w - x - 40), 8]]) {
    await moveHeld(desk, x + dx, at + dy);
    await desk.frame();
    assert.equal(await moving(), false, "no divider or panel is moving");
  }
  assert.ok((await platesShown(desk)).length > 0, "the line is held");
  // out over the divider and into the order entry beside it, and back (v1.1.3): the pointer leaving the chart gives the gesture up, and nothing under it is taken up
  for (const [dx, dy] of [[chart.x + chart.w - x + 80, 10], [chart.x + chart.w - x + 200, 12], [200, 12]]) {
    await moveHeld(desk, x + dx, at + dy);
    await desk.frame();
    assert.equal(await moving(), false, "no divider or panel is moving");
  }
  assert.equal(await plate(desk), "", "the gesture was given up when the pointer left the chart: no plate is up");
  await release(desk, x + 200, at + 12);
  await desk.run(4);
  assert.deepEqual(await moves(desk), [], "nothing was sent: not at the leaving, not at the release");
  assert.deepEqual(await frames(), layout, "every panel is where it was");
  await chartStill(start, "after the line was let go");
  assert.deepEqual(desk.page.errors, []);
});

test("a divider dragged beside the chart moves the panels and nothing on the chart: no pan, no held line, no order moved; a press on the chart never moves a divider or picks up a panel", { skip }, async () => {
  await openWorkspaceLevels(desk, presetWorkspace("clean"));
  await desk.clearRequests();
  const start = await read(desk);
  const layout = await frames();
  const chart = layout.find((f) => f.tabs.includes("chart"));
  // the divider between the chart and the order entry
  const bar = await desk.page.evaluate((right) => {
    const bars = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')].map((d) => ({ x: d.getBoundingClientRect().left + d.getBoundingClientRect().width / 2, y: d.getBoundingClientRect().top + d.getBoundingClientRect().height / 2 }));
    return bars.sort((a, b) => Math.abs(a.x - right) - Math.abs(b.x - right))[0];
  }, chart.x + chart.w + 3);
  await recordFrames(desk);
  await drag(desk, bar, { x: bar.x - 90, y: bar.y + 10 }, 8);
  const narrower = (await frames()).find((f) => f.tabs.includes("chart"));
  assert.ok(chart.w - narrower.w >= 80, `the divider took the chart's room: ${chart.w} -> ${narrower.w}`);
  assert.deepEqual(await platesShown(desk), [], "no line was held");
  assert.deepEqual(await moves(desk), [], "no order moved");
  assert.equal((await read(desk)).scale, "auto", "the chart's scale was not touched");

  // a press on the empty chart that goes out over the divider and the next panel pans the chart and leaves the layout alone
  const now = await frames();
  const was = await read(desk);
  const free = { x: was.left + was.paneW * 0.5, y: await emptyY(desk, 18) };
  const chartNow = now.find((f) => f.tabs.includes("chart"));
  await drag(desk, free, { x: chartNow.x + chartNow.w + 120, y: free.y + 20 }, 10);
  assert.ok(Math.abs((await read(desk)).offset - was.offset) > 1, "the chart panned");
  assert.deepEqual(await frames(), now, "no panel and no divider moved");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ws-drag-layer]") !== null), false);
  assert.deepEqual(await moves(desk), []);
  assert.deepEqual(desk.page.errors, []);
});

test("a panel moved by its tab over the chart does not pan the chart or move a line; the chart is the same after it as before it", { skip }, async () => {
  await openWorkspaceLevels(desk, presetWorkspace("clean"));
  await desk.clearRequests();
  const start = await read(desk);
  const layout = await frames();
  const chart = layout.find((f) => f.tabs.includes("chart"));
  const tab = await centerOf('[data-ws-tab="order"]');
  const to = { x: chart.x + chart.w * 0.5, y: chart.y + chart.h * 0.5 };
  await recordFrames(desk);
  await hover(desk, tab.x, tab.y);
  await press(desk, tab.x, tab.y);
  for (let i = 1; i <= 8; i += 1) {
    await moveHeld(desk, tab.x + ((to.x - tab.x) * i) / 8, tab.y + ((to.y - tab.y) * i) / 8);
    await sleep(16);
  }
  await desk.page.waitFor(() => document.querySelector("[data-ws-drop]") !== null, { what: "the drop zone over the chart" });
  assert.deepEqual(await platesShown(desk), [], "no line is held while a panel is");
  await desk.key("Escape");
  await release(desk, to.x, to.y);
  await desk.page.waitFor(() => document.querySelector("[data-ws-drag-layer]") === null, { what: "the drag to end" });
  assert.deepEqual(await frames(), layout, "Esc: nothing moved");
  await chartStill(start, "after the panel's drag was cancelled");
  assert.deepEqual(await moves(desk), []);
  assert.deepEqual(desk.page.errors, []);
});

test("the handle of a drawing dragged out over the divider and the panel beside the chart moves the drawing alone: no divider, no panel and no order moves", { skip }, async () => {
  await openWorkspaceLevels(desk, presetWorkspace("clean"));
  await desk.clearRequests();
  const start = await read(desk);
  const layout = await frames();
  const chart = layout.find((f) => f.tabs.includes("chart"));
  // a trend line is drawn on the empty part of the pane: its tool is in the chart's Draw menu, which stands over the page and moves nothing
  const moved = layout;
  const top = (await read(desk)).top;
  await desk.page.click(() => document.querySelector("[data-chart-draw-wrap] button"));
  await desk.page.waitFor(() => document.querySelector('[data-strip-menu-list="draw"]') !== null, { what: "the Draw menu" });
  await desk.page.click(() => document.querySelector('[data-strip-menu-list="draw"] [data-draw-tool="trend"]'));
  await desk.page.waitFor(() => document.querySelector("[data-strip-menu-list]") === null && document.querySelector("[data-strip-armed]") !== null, { what: "the trend line tool to be armed" });
  const free = await emptyY(desk, 18);
  await clickAt(start.left + start.paneW * 0.3, free);
  await clickAt(start.left + start.paneW * 0.5, free - 40);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartHandles), { args: [CHART], what: "the handles of the drawing" });
  const before = (await drawings())[0];
  const handle = (await handles()).find((item) => item.id === "b");
  const box = await read(desk);
  assert.ok(top > 0 && box.top > 0);
  await recordFrames(desk);
  await drag(desk, { x: box.left + handle.x, y: box.top + handle.y }, { x: chart.x + chart.w + 160, y: box.top + handle.y + 30 }, 10);
  const after = (await drawings())[0];
  assert.ok(after.b.t > before.b.t || after.b.px !== before.b.px, "the end of the drawing followed the pointer");
  assert.deepEqual(after.a, before.a, "the other end stayed");
  assert.deepEqual(await frames(), moved, "no divider and no panel moved");
  assert.deepEqual(await platesShown(desk), [], "no line was held");
  assert.deepEqual(await moves(desk), [], "no order moved");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ws-drag-layer]") !== null), false);
  assert.deepEqual(desk.page.errors, []);
});
