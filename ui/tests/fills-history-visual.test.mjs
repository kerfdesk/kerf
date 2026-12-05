// My Fills from the exchange's history in headless Chrome on the sandbox (src/fillsHistory.ts, GET /api/fills/history): with the
// Fills overlay on, the chart asks the history of its market once and draws the fills of the last days on the candles, each once,
// with what the exchange booked (direction, closed P&L, fee) in the tooltip; a fill of this session joins them without a double.
// At 1280x720 and 1920x1080 on the 1h chart (the history spans days).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("fills-history");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const FILLS_ON = JSON.stringify({ v: 1, fills: { on: true } });

const summary = () => desk.page.evaluate((s) => JSON.parse(document.querySelector(s)?.dataset.chartOverlays ?? "null"), CHART);
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the fills of the exchange's history stand on the candles, each once, with what the exchange booked`, { skip }, async () => {
    await openChart(desk, { width, height, prefs: { "kerf.chart.overlays": FILLS_ON, "kerf.candleInterval": "1h" } });
    await desk.page.waitFor((s) => (JSON.parse(document.querySelector(s)?.dataset.chartOverlays ?? "null")?.fills.length ?? 0) >= 3, { args: [CHART], what: "fills of the history on the chart", timeout: 15_000 });
    const asked = (await desk.requests("/api/fills/history")).filter((r) => r.ok);
    assert.ok(asked.length >= 1 && asked.length <= 2, `the history is asked once for the market, not in a loop: ${asked.length}`);
    const sum = await summary();
    const ids = sum.fills.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, "each fill once");
    const s = await read(desk);
    // the oldest fills may lie just left of the candles on screen (the canvas cuts them off); nothing to the right of the pane,
    // above or under it, and the fills on screen are most of them
    const outside = sum.fills.filter((f) => f.x > s.paneW + 8 || f.y < 0 || f.y > s.paneH || f.x < -40);
    assert.deepEqual(outside, [], "inside the pane");
    assert.ok(sum.fills.filter((f) => f.x >= 0).length >= 3, "fills on screen");
    // the label of a fill from the history is the P&L it closed (nothing when it opened)
    assert.ok(sum.fills.every((f) => f.label === "" || /^[+\-−]\$[\d.,]+[kM]?$/.test(f.label)), `labels: ${sum.fills.map((f) => f.label).join(" | ")}`);
    assert.ok(sum.fills.some((f) => f.label !== ""), "a close says its P&L");
    // the pointer on one: the tooltip says it comes from the exchange's history
    const fill = sum.fills.find((f) => f.x > 20 && f.x < s.paneW - 20 && f.y > 20) ?? sum.fills[0];
    await desk.page.mouse("mouseMoved", s.left + fill.x, s.top + fill.y);
    await desk.page.waitFor((sel) => (JSON.parse(document.querySelector(sel)?.dataset.chartOverlays ?? "null")?.tip ?? []).join(" ").includes("from the exchange's history"), { args: [CHART], what: "the tooltip of a fill of the history" });
    const tip = (await summary()).tip.join(" · ");
    assert.match(tip, /fee \$[\d.]+/, `the fee in the tooltip: ${tip}`);
    await desk.page.mouse("mouseMoved", s.left + 5, s.top + 5);
    await desk.probe(`fills history at ${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

test("a fill of this session joins the history once, and the chart does not ask the history again within the minute", { skip }, async () => {
  await openChart(desk, { width: 1920, height: 1080, prefs: { "kerf.chart.overlays": FILLS_ON, "kerf.candleInterval": "1m" } });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40 && !(await desk.state()).positions.some((p) => p.coin === "HYPE"); i += 1) await desk.run(60);
  await desk.run(200);
  await sleep(300);
  // the session's fill: the history the sandbox answers lists it too (session: true) - on the chart it is one arrow, with markouts
  const log = (await desk.state()).exec_log ?? [];
  assert.ok(log.length > 0, "the session has a fill");
  await desk.page.waitFor((s) => (JSON.parse(document.querySelector(s)?.dataset.chartOverlays ?? "null")?.fills ?? []).some((f) => /^\+5s /.test(f.label)), { args: [CHART], what: "the session's fill with its markouts" });
  const sum = await summary();
  const ids = sum.fills.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, "no fill twice");
  const asked = (await desk.requests("/api/fills/history")).filter((r) => r.ok);
  assert.ok(asked.length <= 3, `asked ${asked.length} times in the simulated minutes: never in a tight loop`);
  assert.deepEqual(errors(), []);
});
