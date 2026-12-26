// v1.2.3, the arrow tags at the edges of the chart ("▲ TP 66.68", "▼ SL 62.83": a level that is off the range on show). The chart's readout (its legend: OHLC, the
// Pro metrics' OBI and VPIN, the info line) is page text over the top of the canvas and runs to three rows once the Pro metrics are on and the chart is not wide: the tags
// of the top edge used to start at a fixed row and stood under it. They start under the readout as it is measured now, and the tags of the foot stand above the credit
// (and so above the time axis, which is under the pane). In headless Chrome on the sandbox desk, a long with a stop at 2 % and a take-profit at 4 % and an alert far above
// (the desk of the audit's `trade()`): the top edge holds the take-profit and the alert, the foot the stop, at three window sizes, in the classic page and in two workspaces,
// the Pro metrics on and off. No tag's box meets the readout, the credit or a tag beside it, and every tag is inside the price area. The numbers come from the chart's own
// test hook (`__KERF_CHART_LABELS__.edges()`, src/chartView.ts): where the canvas drew each tag, which the page cannot see in the DOM.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openChart } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { Context } from "./v123-audit-run.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-chart-edge-tags");
});
after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1366, 768],
  [1920, 1080],
];
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const hit = (a, b) => a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 && a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;
const box = (t) => `${t.text} @ ${t.x},${t.y} ${t.w}x${t.h}`;

/** the settings of the folder: the Pro switch, the chart's tip seen, and a workspace if one is named */
const sections = (pro, workspace) => ({
  pro: { v: 1, on: pro },
  chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false },
  ...(workspace ? { workspace: { v: 1, current: captureWorkspace(presetWorkspace(workspace)), name: null } } : {}),
});

/** the desk with its long, stop, take-profit and far alert, in the classic page (`kind` "classic") or in a workspace */
async function scene(size, kind, pro) {
  const settings = JSON.stringify({ schema_version: 1, sections: sections(pro, kind === "classic" ? null : kind) });
  if (kind === "classic") await openChart(desk, { width: size[0], height: size[1], prefs: { "kerf.sandbox.prefs": settings } });
  else await desk.open({ width: size[0], height: size[1], labs: true, workspace: true, prefs: { "kerf.pulseChart": "candles", "kerf.sandbox.prefs": settings } });
  const c = new Context(desk, { id: "edges" }, size, 1, [], null);
  await c.gotIt();
  await desk.asRealDesk();
  await c.trade();
  await c.dismissHints();
  await desk.dismissToasts();
  await arrived();
}

/** waits for the three tags the desk's trade makes (a take-profit and an alert over the range, a stop under it) and lets the chart settle on its layout */
async function arrived() {
  await desk.page.waitFor(() => (window.__KERF_CHART_LABELS__?.edges()?.tags.length ?? 0) >= 3, { what: "the arrow tags at the edges", timeout: 20_000 });
  await desk.run(6);
  await sleep(250);
}

/** the chart's tags and the room they stand in, with the readout's rows and the credit as the page has them (CSS px on the chart) */
const read = () =>
  desk.page.evaluate(() => {
    const wraps = [...document.querySelectorAll("[data-axis-rows]")].filter((w) => w.offsetParent !== null);
    wraps.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    const wrap = wraps[0];
    const outer = wrap.getBoundingClientRect();
    const rel = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left - outer.left, y: r.top - outer.top, w: r.width, h: r.height };
    };
    const report = window.__KERF_CHART_LABELS__.edges(wrap);
    return {
      report,
      head: [...wrap.querySelectorAll("[data-chart-head] > *")].map(rel),
      credit: rel(wrap.querySelector("[data-chart-credit]")),
      // the rows of the readout and the info line over the top of the pane: 14 px lines, 1 px apart, 2 px under the top
      rows: Math.round((Math.max(0, ...[...wrap.querySelectorAll("[data-chart-head] > *")].map((el) => rel(el).y + rel(el).h)) - 2) / 15),
      pane: (wrap.dataset.chartPaneSize || "0x0").split("x").map(Number),
    };
  });

/** what must hold of one frame: every tag inside the price area, none on the readout, the credit or a tag beside it, the top ones under the readout, the foot ones above the credit */
function judge(seen, where) {
  const { report, head, credit, pane } = seen;
  assert.ok(report, `${where}: the chart reports its edge tags`);
  const ups = report.tags.filter((t) => t.up);
  const downs = report.tags.filter((t) => !t.up);
  assert.ok(ups.length >= 2 && downs.length >= 1, `${where}: a take-profit and an alert over the range, a stop under it: ${report.tags.map(box).join(" | ")}`);
  assert.ok(ups.some((t) => /TP/.test(t.text)), `${where}: the take-profit is a tag at the top: ${ups.map((t) => t.text).join(" | ")}`);
  assert.ok(downs.some((t) => /SL/.test(t.text)), `${where}: the stop is a tag at the foot: ${downs.map((t) => t.text).join(" | ")}`);
  assert.ok(ups.some((t) => /ALERT/.test(t.text)), `${where}: the alert is a tag at the top: ${ups.map((t) => t.text).join(" | ")}`);
  assert.ok(report.tags.every((t) => !t.text.includes("×")), `${where}: no tag carries the cross that removes an alert, which only its line has: ${report.tags.map((t) => t.text).join(" | ")}`);
  assert.ok(report.priceH < pane[1], `${where}: the price area (${report.priceH}) ends above the pane's foot (${pane[1]}), and the time axis is under the pane`);
  const taken = [...head.map((r, i) => [r, `the readout's box ${i + 1}`]), [credit, "the credit"]];
  for (const t of report.tags) {
    assert.ok(t.x >= 0 && t.x + t.w <= report.width + 0.5 && t.y >= 0 && t.y + t.h <= report.priceH + 0.5, `${where}: the tag is inside the price area (0..${report.width} x 0..${report.priceH}): ${box(t)}`);
    for (const [r, name] of taken) assert.ok(!hit(t, r), `${where}: ${box(t)} stands on ${name} ${JSON.stringify(r)}`);
    if (t.up) assert.ok(t.y >= report.head - 0.5, `${where}: a top tag starts under the readout (it ends at ${report.head}): ${box(t)}`);
    else assert.ok(t.y + t.h <= report.foot + 0.5, `${where}: a foot tag ends above the credit (it begins at ${report.foot}): ${box(t)}`);
  }
  for (let i = 0; i < report.tags.length; i += 1) for (let j = i + 1; j < report.tags.length; j += 1) assert.ok(!hit(report.tags[i], report.tags[j]), `${where}: ${box(report.tags[i])} stands on ${box(report.tags[j])}`);
}

/** the most rows of legend (readout and info line) any scene had, so the test says that it did meet the three-row case the fix is for */
let mostRows = 0;

for (const size of SIZES) {
  for (const kind of ["classic", "clean", "scalper"]) {
    for (const pro of [true, false]) {
      test(`${size[0]}x${size[1]}, ${kind}, Pro ${pro ? "on" : "off"}: the tags at the edges stand clear of the readout, the credit and each other, inside the price area`, { skip, timeout: 180_000 }, async () => {
        await scene(size, kind, pro);
        const seen = await read();
        mostRows = Math.max(mostRows, seen.rows);
        judge(seen, `${size[0]}x${size[1]} ${kind} Pro ${pro ? "on" : "off"} (${seen.rows} legend rows, the legend ends at ${seen.report?.head})`);
        assert.deepEqual(errors(), []);
      });
    }
  }
}

test("the Pro metrics switched on while the tags are on screen: the readout grows and the tags move under it, switched off they come back up", { skip, timeout: 180_000 }, async () => {
  await scene([1366, 768], "clean", false);
  const before = await read();
  judge(before, "Pro off");
  await desk.palette("toggle pro");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => el.dataset.command === "pro:toggle"), { what: "the palette's row" });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, { what: "the palette closed" });
  await desk.page.waitFor(() => document.querySelector("[data-chart-flow]") !== null, { what: "the metrics in the chart's legend" });
  await desk.run(6);
  await sleep(300);
  const on = await read();
  assert.ok(on.report.head > before.report.head + 4, `the readout grew with the metrics (${before.report.head} -> ${on.report.head})`);
  judge(on, "Pro switched on");
  const tops = (seen) => Math.min(...seen.report.tags.filter((t) => t.up).map((t) => t.y));
  assert.ok(tops(on) > tops(before) + 4, `the top tags moved down with it (${tops(before)} -> ${tops(on)})`);
  await desk.palette("toggle pro");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => el.dataset.command === "pro:toggle"), { what: "the palette's row" });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-chart-flow]") === null, { what: "the metrics gone from the legend" });
  await desk.run(6);
  await sleep(300);
  const off = await read();
  judge(off, "Pro switched off again");
  assert.ok(Math.abs(tops(off) - tops(before)) < 2, `the top tags are back where they were (${tops(before)} -> ${tops(off)})`);
  assert.deepEqual(errors(), []);
});

test("a tag's box is as wide as its words are drawn: measured with the page's tabular digits, not with a canvas off the page", { skip, timeout: 180_000 }, async () => {
  await scene([1280, 720], "clean", false);
  const { report } = await read();
  const drawn = await desk.page.evaluate((texts) => {
    // in the page, as the chart's own canvas is: it takes the digits' style from there
    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    const on = canvas.getContext("2d");
    const off = document.createElement("canvas").getContext("2d");
    on.font = off.font = '10px Inter, "Segoe UI", system-ui, sans-serif';
    const out = texts.map((t) => ({ on: on.measureText(t).width, off: off.measureText(t).width }));
    canvas.remove();
    return out;
  }, report.tags.map((t) => t.text));
  assert.ok(drawn.some((w) => Math.abs(w.on - w.off) > 0.5), `the two do differ, so the check says something: ${JSON.stringify(drawn)}`);
  report.tags.forEach((t, i) => assert.ok(Math.abs(t.w - 4 - drawn[i].on) < 0.1, `${box(t)}: its words are ${drawn[i].on.toFixed(2)} px wide`));
});

test("a legend of three rows was met (the case the fix is for): the scenes above are not all too wide for the metrics to wrap", { skip }, () => {
  assert.ok(mostRows >= 3, `the most rows of legend seen: ${mostRows}`);
});
