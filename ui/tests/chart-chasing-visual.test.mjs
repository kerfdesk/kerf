// The order a Smart Maker or a Chase Exit is moving, on the candle chart, in headless Chrome on the sandbox: its line says
// CHASING BID or CHASING ASK (the words of the task card and the book) with a dot that pulses (still for whoever asked for
// less motion), it is not drawn a second time as an ordinary resting order, it has no grip (the task moves it, not the hand),
// and it follows every re-quote of the task to the price the core says it rests at now.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { cursor, hover, lineRows, lineY } from "./chart-lab.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-chasing");
});

after(async () => {
  await desk?.stop();
});

const tags = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartChasingTags ?? "[]"), CHART);
const names = () => desk.page.evaluate((selector) => (document.querySelector(selector).dataset.chartLines ?? "").split("|"), CHART);
const rings = () =>
  desk.page.evaluate((selector) => [...document.querySelector(selector).querySelectorAll("[data-chart-chasing]")].map((ring) => ({ text: ring.dataset.chartChasing, side: ring.dataset.side, top: parseFloat(ring.style.top), left: parseFloat(ring.style.left), animation: getComputedStyle(ring).animationName })), CHART);
const chased = async () => (await desk.state()).chases.filter((chase) => !chase.outcome && chase.resting_px != null);

/** Waits until the tag of the chart says where the first working task rests now; resolves with the task. */
async function untilTagFollows(what) {
  const [chase] = await chased();
  await desk.page.waitFor((selector, px) => (JSON.parse(document.querySelector(selector).dataset.chartChasingTags ?? "[]")[0] ?? [])[2] === px, { args: [CHART, Number(chase.resting_px)], what, timeout: 5000 });
  return chase;
}

async function startOnChart() {
  await openChart(desk);
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/oneclick/arm", { on: true });
  // an ordinary resting buy, and a Smart Maker that follows the touch twelve ticks back
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * 0.9985).toFixed(3)), usd: 200 });
  const chase = await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
  await desk.run(6);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartChasingTags), { args: [CHART], what: "the tag of the chased order" });
  return { mark, chase };
}

test("the order a Smart Maker is moving says CHASING BID with its size and a pulsing dot, is not drawn twice, has no grip, and an ordinary resting order does not carry the tag", { skip }, async () => {
  await startOnChart();
  const [chase] = await chased();
  const found = await tags();
  assert.equal(found.length, 1, "one chased order, one tag");
  const [text, side, px] = found[0];
  assert.match(text, /^CHASING BID \$\d/, "the words of the book and the task card, with the order's size");
  assert.equal(side, "bid");
  assert.equal(px, Number(chase.resting_px), "at the price the task rests at");
  // the order list holds the task's order as well: it is the tag's line, not a second, plain one
  const lines = await names();
  assert.equal(lines.filter((name) => name.startsWith("CHASING")).length, 1);
  assert.equal(lines.filter((name) => name.startsWith("BUY $")).length, 1, `one plain line, the resting buy's: ${lines.join(" | ")}`);
  // the dot of the tag: one ring on the row of the tag
  const ring = await rings();
  assert.equal(ring.length, 1);
  assert.equal(ring[0].text, text);
  assert.equal(ring[0].side, "bid");
  assert.ok(Math.abs(ring[0].top - found[0][3]) <= 1, `the ring is on the row of the tag (${ring[0].top} and ${found[0][3]})`);
  assert.equal(ring[0].animation, "kerf-chasing", "it beats");
  // no grip: the task moves the order, the hand does not
  const s = await read(desk);
  const at = await lineY(desk, "CHASING");
  await hover(desk, s.left + s.paneW * 0.4, at);
  assert.notEqual(await cursor(desk), "row-resize", "the chased line cannot be taken");
  // an ordinary order is still taken
  const plain = await lineY(desk, "BUY $");
  await hover(desk, s.left + s.paneW * 0.4, plain);
  assert.equal(await cursor(desk), "row-resize", "the resting buy still can");
  // the task is cancelled: the tag goes, the dot goes, no stale line is left
  await desk.post("/api/chase/cancel", { id: chase.id });
  await desk.run(4);
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartChasingTags && document.querySelector(selector).querySelectorAll("[data-chart-chasing]").length === 0, { args: [CHART], what: "the tag to go with the task" });
  assert.ok(!(await names()).some((name) => name.startsWith("CHASING")));
  assert.deepEqual(desk.page.errors, []);
});

test("the tag follows each re-quote of the task: the line, the tag and the dot stand at the price the core says the order rests at now", { skip }, async () => {
  await startOnChart();
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < 24 && seen.size < 4; i += 1) {
    await desk.run(30);
    const [chase] = await chased();
    if (!chase) continue;
    await untilTagFollows(`the tag at the task's price ${chase.resting_px}`);
    const [text, , px, row] = (await tags())[0];
    assert.equal(px, Number(chase.resting_px));
    // the line is where the tag is, and the ring is on it
    const ring = (await rings())[0];
    assert.ok(Math.abs(ring.top - row) <= 1, `the dot follows the line: ${ring.top} and ${row}`);
    const lineRow = (await lineRows(desk)).find(([name]) => name === text);
    assert.ok(lineRow, `the line of ${text} is laid out`);
    // v1.2.0: the tag stands where the one layout of the chart's labels put its name: on its line, or, when another label is within a label's height of it, off the
    // line by the least distance that frees it, with a leader to the line, which is drawn at the true price all the same
    const label = (await desk.page.evaluate(() => window.__KERF_CHART_LABELS__())).find((l) => l.side === "left" && l.text.startsWith(text));
    assert.ok(label, `the layout has the name of ${text}`);
    assert.ok(Math.abs(label.y + label.h / 2 - row) <= 1.5, `the tag is on its laid-out name: ${label.y + label.h / 2} and ${row}`);
    assert.ok(Math.abs(label.trueY - lineRow[1]) <= 1.5, `the name knows its line: ${label.trueY} and ${lineRow[1]}`);
    // (a tag off its line says so: `moved`; with the resting buy and the chased order a few ticks apart it stands a label or two off, never farther than three labels' height)
    assert.equal(Math.abs(row - lineRow[1]) > 1.5, label.moved, `a tag that is off its line is flagged moved: ${lineRow[1]} and ${row}`);
    assert.ok(Math.abs(row - lineRow[1]) <= 48, `the tag is near its line: ${lineRow[1]} and ${row}`);
    seen.add(px);
    rows.push([px, lineRow[1]]);
  }
  assert.ok(seen.size >= 3, `the task re-quoted and the tag went with it: ${[...seen].join(", ")}`);
  // a higher price is a higher line
  const sorted = [...rows].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i][1] <= sorted[i - 1][1] + 1.5, "the dearer the price, the higher the line");
  assert.ok((await chased())[0].stats.requotes >= 2, "the sandbox re-quoted it");
  assert.deepEqual(desk.page.errors, []);
});

test("a Chase Exit of a long says CHASING ASK; and with less motion asked for the dot is still", { skip }, async () => {
  await openChart(desk);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === "HYPE")) break;
  }
  const exit = await desk.post("/api/positions/chase-exit", { coin: "HYPE", fraction: 1 });
  // the sandbox's exit rests at the touch and fills within a few ticks: the clock is held once the tag is up
  for (let i = 0; i < 4 && !(await desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartChasingTags, CHART)); i += 1) await desk.run(1);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartChasingTags), { args: [CHART], what: "the tag of the exit" });
  const [[text, side, px]] = await tags();
  assert.match(text, /^CHASING ASK \$\d/, "a long is closed by a sell on the ask");
  assert.equal(side, "ask");
  const chase = (await chased()).find((item) => item.id === exit.id);
  assert.equal(px, Number(chase.resting_px));
  assert.equal((await rings())[0].animation, "kerf-chasing");
  // less motion: the same dot, not beating
  await desk.page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    await desk.page.waitFor((selector) => getComputedStyle(document.querySelector(selector).querySelector("[data-chart-chasing]")).animationName === "none", { args: [CHART], what: "the dot to be still" });
    assert.ok((await rings())[0].top > 0, "and it is still there");
  } finally {
    await desk.page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  }
  assert.deepEqual(desk.page.errors, []);
});
