// The labels of the chart do not stand on each other (v1.1.3), in headless Chrome on the sandbox, at 1280x720 and 1920x1080:
//  - in the public demo's start (?wow=1) with the key levels on, the tags of the right-hand rail (PDL, VAH, POC, VAL, the walls, the
//    ghost line's "Binance +x bps") keep a gap between them, and the name tags of the R:R box (ENTRY, STOP, TP) stand clear of them;
//  - the scale bar (Auto, Fit, Reset, Lock) stands in the price axis column under the price area: it covers none of the volume bars,
//    the time axis, the labels of the panes under the candles or a price tag (bounding boxes, with a CVD pane on);
//  - the markout labels of a series of fills keep clear of each other and of the rail's tags, and of the strip beside the scale.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-labels");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];

/** A rail tag is drawn 12 px tall, centred on its row (RAIL_TAG_H in src/chartOverlayLayer.ts); a markout label is 12 px tall too. */
const RAIL_H = 12;
const overlaps = (a, b) => a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 && a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;
const railRect = (item) => ({ x: item.x, y: item.labelY - RAIL_H / 2, w: item.w, h: RAIL_H });
const data = (name) => desk.page.evaluate((selector, key) => document.querySelector(selector)?.dataset[key] ?? null, CHART, name);
const summary = async () => JSON.parse((await data("chartOverlays")) ?? "null");
const boxes = async () => JSON.parse((await data("chartBoxes")) ?? "null");
/** What the overlays and the R:R boxes of the chart say, read in one turn of the page: the same frame (the demo's clock runs on, the tags move with the price). */
const both = () => desk.page.evaluate((selector) => ({ sum: JSON.parse(document.querySelector(selector)?.dataset.chartOverlays ?? "null"), box: JSON.parse(document.querySelector(selector)?.dataset.chartBoxes ?? "null") }), CHART);
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** Holds the page's clock at a UTC time of day (the sandbox's history, and so the session boxes and the previous day's range, follow the hour). */
async function holdClock(iso) {
  const source = `(() => { const off = ${Date.parse(iso)} - Date.now(); const R = Date; class F extends R { constructor(...a) { if (a.length === 0) super(R.now() + off); else super(...a); } static now() { return R.now() + off; } } window.Date = F; })();`;
  const { identifier } = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source });
  return () => desk.page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}

/** The public demo's first visit (?wow=1: Walls, the ghost line and Whales on, a Live R:R box on the chart), the chart's tips already seen. */
async function visitDemo(width, height) {
  const { page } = desk;
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } } }));
  });
  await page.goto(`${desk.server.url}/?seed=42&wow=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  if (!(await desk.exists(CHART))) await desk.press("^Candles$");
  await page.waitFor((s) => Boolean(document.querySelector(s)?.dataset.chartPaneSize), { args: [CHART], what: "the chart" });
}

/** Where things of the chart are, in page pixels. */
const geometry = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    };
    const [paneW, paneH] = (wrap.dataset.chartPaneSize || "0x0").split("x").map(Number);
    return { wrap: rect(wrap), paneW, paneH, bar: rect(wrap.querySelector("[data-chart-scalebar]")), buttons: [...wrap.querySelectorAll("[data-chart-scale-button]")].map(rect), panes: [...wrap.querySelectorAll("[data-chart-pane]")].map((el) => ({ id: el.dataset.chartPane, ...rect(el) })) };
  }, CHART);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: in the demo with the key levels on, the rail's tags keep a gap and the R:R box's name tags stand clear of them`, { skip }, async () => {
    const release = await holdClock("2026-12-02T12:00:00Z");
    try {
      await visitDemo(width, height);
      await desk.press("^Levels$", "[data-chart-tools]");
      await desk.page.waitFor(
        (selector) => {
          const sum = JSON.parse(document.querySelector(selector)?.dataset.chartOverlays ?? "null");
          return Boolean(sum && sum.rail.length >= 4 && sum.rail.some((item) => item.kind === "ghost") && document.querySelector(selector)?.dataset.chartBoxes);
        },
        { args: [CHART], what: "the rail and the R:R box drawn", timeout: 30_000 },
      );
      await desk.run(20);
      await sleep(300);
      const { sum, box } = await both();
      assert.ok(sum.rail.some((item) => /^(VAH|POC|VAL) /.test(item.text)), `levels on the rail: ${sum.rail.map((item) => item.text).join(" | ")}`);
      assert.ok(sum.rail.some((item) => item.kind === "ghost" && /^(Binance|Coinbase) /.test(item.text)), "the ghost line's tag is on the rail");
      // no two tags of the rail touch: a gap of 2 px stands between neighbouring rows (the tags are 12 px tall in rows of 14)
      const rects = sum.rail.map((item) => ({ item, rect: railRect(item) }));
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i].rect;
          const b = rects[j].rect;
          const gapY = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
          const apartX = a.x + a.w <= b.x || b.x + b.w <= a.x;
          assert.ok(apartX || gapY >= 1.99, `"${rects[i].item.text}" and "${rects[j].item.text}" touch: ${JSON.stringify(a)} ${JSON.stringify(b)}`);
        }
      }
      // the R:R box's ENTRY / STOP / TP tags are drawn where no tag of the rail stands, and so is its panel
      assert.ok(box && Array.isArray(box.tags) && box.tags.length >= 1, "the box published where its name tags stand");
      const { paneW } = await read(desk);
      for (const tag of box.tags) {
        // a tag whose line is on the chart is wholly inside the pane (one off the price range is drawn out of sight)
        if (tag.y >= 0 && tag.y + tag.h <= sum.priceH) assert.ok(tag.x >= 0 && tag.x + tag.w <= paneW + 0.5, `the tag ${tag.text} is inside the pane: ${JSON.stringify(tag)}`);
        for (const { item, rect } of rects) assert.ok(!overlaps(tag, rect), `the box's "${tag.text}" stands on the rail's "${item.text}": ${JSON.stringify(tag)} on ${JSON.stringify(rect)}`);
      }
      for (const panel of Object.values(box.rects)) for (const { item, rect } of rects) assert.ok(!overlaps(panel, rect), `the box's panel stands on the rail's "${item.text}"`);
      assert.deepEqual(errors(), []);
      await desk.probe(`demo labels at ${width}x${height}`);
    } finally {
      await release();
    }
  });

  test(`${width}x${height}: the scale bar stands in the price axis column and covers neither the volume bars, the time axis, the panes' labels nor a price tag`, { skip }, async () => {
    const release = await holdClock("2026-12-02T12:00:00Z");
    try {
      await visitDemo(width, height);
      await desk.press("^Levels$", "[data-chart-tools]");
      // a pane under the candles (its label is the "volume pane" label of the chart: CVD)
      await desk.press("^CVD$", "[data-chart-tools]");
      await desk.page.waitFor(() => document.querySelector('[data-chart-pane="cvd"]') !== null, { what: "the CVD pane" });
      await desk.run(20);
      await sleep(300);
      const g = await geometry();
      const sum = await summary();
      const wrap = g.wrap;
      assert.ok(g.paneW > 300 && g.paneH > 100, JSON.stringify([g.paneW, g.paneH]));
      const bar = g.bar;
      // the areas of the chart that must stay free of the bar
      const volume = { x: wrap.x, y: wrap.y + sum.priceH, w: g.paneW, h: g.paneH - sum.priceH };
      const priceArea = { x: wrap.x, y: wrap.y, w: wrap.w, h: sum.priceH };
      const timeAxis = { x: wrap.x, y: wrap.y + wrap.h - 26, w: g.paneW, h: 26 };
      const belowPane = { x: wrap.x, y: wrap.y + g.paneH, w: wrap.w, h: wrap.h - g.paneH };
      assert.ok(!overlaps(bar, volume), `the bar covers the volume bars: ${JSON.stringify(bar)} on ${JSON.stringify(volume)}`);
      assert.ok(!overlaps(bar, priceArea), `the bar covers the price area (and its price tags on the axis): ${JSON.stringify(bar)} on ${JSON.stringify(priceArea)}`);
      assert.ok(!overlaps(bar, timeAxis), `the bar covers the time axis: ${JSON.stringify(bar)} on ${JSON.stringify(timeAxis)}`);
      assert.ok(!overlaps(bar, belowPane), `the bar reaches the panes under the candles or the time axis: ${JSON.stringify(bar)}`);
      for (const pane of g.panes) assert.ok(!overlaps(bar, pane), `the bar covers the label of the pane ${pane.id}: ${JSON.stringify(pane)}`);
      // it is in the price axis column (right of the pane), inside the chart, and its four buttons are inside it
      assert.ok(bar.x >= wrap.x + g.paneW - 0.5 && bar.x + bar.w <= wrap.x + wrap.w + 0.5, `in the price axis column: ${JSON.stringify(bar)} (pane ${g.paneW} px wide in a chart ${wrap.w} px wide)`);
      assert.equal(g.buttons.length, 4, "Auto, Fit, Reset and Lock");
      for (const button of g.buttons) assert.ok(button.x >= bar.x - 0.5 && button.x + button.w <= bar.x + bar.w + 0.5 && button.y >= bar.y - 0.5 && button.y + button.h <= bar.y + bar.h + 0.5, "every button is inside the bar");
      for (let i = 0; i < g.buttons.length; i += 1) for (let j = i + 1; j < g.buttons.length; j += 1) assert.ok(!overlaps(g.buttons[i], g.buttons[j]), `buttons ${i} and ${j} overlap`);
      // and they still work: Fit takes the scale off Auto
      await desk.page.click((selector) => document.querySelector(`${selector} [data-chart-scale-button="fit"]`), CHART);
      await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartScale === "manual", { args: [CHART], what: "Fit pressed in the axis column" });
      assert.deepEqual(errors(), []);
      await desk.probe(`scale bar at ${width}x${height}`);
    } finally {
      await release();
    }
  });

  test(`${width}x${height}: the markout labels of your fills keep clear of each other, of the rail's tags and of the strip beside the price scale`, { skip }, async () => {
    const all = { v: 1, walls: { on: true, mode: "median", usd: 250000, median: 5 }, liq: { on: true, minUsd: 1000, count: 8 }, ghost: { on: true, venue: "auto" }, bubbles: { on: true, minUsd: 5000 }, fills: { on: true }, levels: { on: true } };
    const release = await holdClock("2026-12-02T12:00:00Z");
    try {
      await openChart(desk, { width, height, prefs: { "kerf.demo.feeds": "on", "kerf.chart.overlays": JSON.stringify(all) } });
      // a position, and then a run of fills on it: each market order is a fill with its own arrow and markout
      await desk.post("/api/oneclick/arm", { on: true });
      await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
      for (let i = 0; i < 40 && !(await desk.state()).positions.some((p) => p.coin === "HYPE"); i += 1) await desk.run(60);
      for (let i = 0; i < 8; i += 1) {
        await desk.post("/api/order/market", { coin: "HYPE", is_buy: i % 2 === 0, usd: 60 }).catch(() => {});
        await desk.run(30);
      }
      await desk.run(300);
      await sleep(300);
      // the chart is carried to the left by hand (a drag in the volume area, where no line runs): the fills leave the right edge, where the rail's tags stand
      const at = await read(desk);
      await desk.page.drag(at.left + at.paneW * 0.75, at.top + at.paneH * 0.9, at.left + at.paneW * 0.4, at.top + at.paneH * 0.9, 8);
      await desk.frame();
      await sleep(300);
    } finally {
      await release();
    }
    const sum = await summary();
    const s = await read(desk);
    assert.ok(sum.fills.length >= 2, `a series of fills: ${sum.fills.length}`);
    assert.ok(sum.markouts.length >= 1, `some of the labels are drawn: ${JSON.stringify(sum.fills)} ${JSON.stringify(sum.rail.map((r) => [r.text, r.x, r.labelY]))}`);
    const drawn = sum.markouts.map((box) => ({ id: box.id, x: box.x, y: box.y - 6, w: box.w, h: 12 }));
    const rail = sum.rail.map(railRect);
    for (let i = 0; i < drawn.length; i += 1) {
      const a = drawn[i];
      assert.ok(a.x >= 1.9 && a.x + a.w <= s.paneW - 9.9, `label ${a.id} stays 10 px clear of the scale (pane ${s.paneW} px wide): ${JSON.stringify(a)}`);
      for (const tag of rail) assert.ok(!overlaps(a, tag), `label ${a.id} stands on a tag of the rail: ${JSON.stringify(a)} on ${JSON.stringify(tag)}`);
      for (let j = i + 1; j < drawn.length; j += 1) assert.ok(!overlaps(a, drawn[j]), `labels ${a.id} and ${drawn[j].id} overlap`);
    }
    assert.deepEqual(errors(), []);
  });
}
