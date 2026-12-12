// Moving a chart like TradingView's, in headless Chrome on the sandbox: a drag on the pane pans time and
// price together under the pointer, the wheel zooms around the bar under it (Shift pans, Ctrl zooms the price),
// both axes can be dragged, a double click is Auto, the scale bar has Auto / Fit / Reset / Lock, Alt+R resets the
// chart under the pointer, the card of the four gestures comes once, and a range kept by hand survives the market
// moving. Every number is read from what the chart publishes of itself (`data-chart-*`), at three window sizes
// and with one and with four charts.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk, VIEWPORTS } from "./desk-page.mjs";
import { CHART, GUTTER, barAt, doubleClick, drag, openChart, parts, priceAt, read, wheel } from "./chart-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-nav");
});

after(async () => {
  await desk?.stop();
});

const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);
const press = (name) => desk.page.click((n) => document.querySelectorAll(`${"main [data-axis-rows]"} [data-chart-scale-button="${n}"]`)[0], name);
const waitScale = (value, index = 0) => desk.page.waitFor((v, n) => document.querySelectorAll("main [data-axis-rows]")[n]?.dataset.chartScale === v, { args: [value, index], what: `the scale to be ${value}` });

test("a chart that has never been moved is on Auto, with the scale bar in its corner and the numbers it publishes", { skip }, async () => {
  await openChart(desk);
  const s = await read(desk);
  assert.deepEqual([s.scale, s.lock, s.crosshair, s.magnet], ["auto", "off", "on", "off"]);
  assert.ok(s.to > s.from && s.spacing > 0 && s.paneW > 400 && s.paneH > 100, JSON.stringify(s));
  near(s.offset, 3, 1e-9, "the newest bar is three bars from the right edge");
  const bar = await desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const box = wrap.querySelector("[data-chart-scalebar]").getBoundingClientRect();
    const rect = wrap.getBoundingClientRect();
    const boxes = [...wrap.querySelectorAll("[data-chart-scale-button]")].map((b) => b.getBoundingClientRect());
    return { left: box.left - rect.left, right: rect.right - box.right, bottom: rect.bottom - box.bottom, top: box.top - rect.top, shape: wrap.querySelector("[data-chart-scalebar]").dataset.chartScalebar, heights: boxes.map((b) => Math.round(b.height * 10) / 10), widths: boxes.map((b) => Math.round(b.width * 10) / 10), buttons: [...wrap.querySelectorAll("[data-chart-scale-button]")].map((b) => `${b.getAttribute("aria-label")}:${b.getAttribute("aria-pressed")}`) };
  }, CHART);
  assert.deepEqual(bar.buttons, ["Auto:true", "Fit:null", "Reset:null", "Lock:false"]);
  // each of the four is a target of 24 px high at the least, whatever the shape (two rows of two had 12 px buttons in a bar of 24); in the grid 28 px wide, in the one row 13
  assert.ok(bar.heights.every((h) => h >= 23.99), `every scale button is 24 px high: ${bar.heights} (${bar.shape})`);
  if (bar.shape === "grid") assert.ok(bar.widths.every((w) => w >= 23.99), `and 24 px wide in the grid: ${bar.widths}`);
  // v1.1.3: the bar stands in the price axis column (right of the pane), under the price area where the axis carries no price: over neither the volume bars nor the time axis
  assert.ok(bar.left >= s.paneW - 0.5 && bar.right >= -0.5, `in the price axis column, right of the pane (pane ${s.paneW} px): left ${bar.left}, right ${bar.right}`);
  assert.ok(bar.bottom >= 20, `above the time axis: ${bar.bottom}`);
  assert.ok(bar.top >= s.paneH * 0.73 - 0.5, `under the price area, where the axis has no price tag: ${bar.top} (price area ends at ${s.paneH * 0.73})`);
  assert.deepEqual(desk.page.errors, []);
});

test("the pointer says what a drag does: up and down on the price axis, sideways on the time axis, and the grips of the lines next to the axis still win", { skip }, async () => {
  await openChart(desk);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number(((await desk.state()).selected.ctx.mark * 0.9995).toFixed(3)), usd: 200 });
  await desk.run(4);
  const s = await read(desk);
  const where = parts(s);
  const cursor = () => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartCursor ?? "", CHART);
  const at = async (point, want, what) => {
    await desk.page.mouse("mouseMoved", point.x, point.y);
    await desk.page.waitFor((selector, value) => (document.querySelector(selector).dataset.chartCursor ?? "") === value, { args: [CHART, want], what });
  };
  await at(where.axis, "ns-resize", "the price axis");
  await at(where.time, "ew-resize", "the time axis");
  await at({ x: where.pane.x, y: s.top + 6 }, "", "the empty pane");
  // a line's grip next to the axis is still the line's: the same cursor, and a drag of it moves the order, not the scale
  const row = await desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows).find(([name]) => name.startsWith("BUY $")), CHART);
  assert.ok(row, "the order's line");
  await at({ x: s.left + s.paneW - 8, y: s.top + row[1] }, "row-resize", "the grip of the line");
  const before = await read(desk);
  await drag(desk, { x: s.left + s.paneW - 8, y: s.top + row[1] }, { x: s.left + s.paneW - 8, y: s.top + row[1] + 12 }, 6);
  const after = await read(desk);
  assert.equal(after.scale, "auto", "the drag moved the line, not the price scale");
  near(after.offset, before.offset, 1e-6, "and not the time");
  assert.equal((await desk.requests("/api/orders/move")).length, 1, "the order was moved");
  assert.deepEqual(desk.page.errors, []);
});

for (const layout of ["1", "4"]) {
  for (const [width, height] of VIEWPORTS) {
    test(`drag, wheel, axes, double click and the scale bar move a chart as they should: ${layout} chart${layout === "1" ? "" : "s"} at ${width}x${height}`, { skip }, async () => {
      await openChart(desk, { width, height, layout });
      let s = await read(desk);
      const where = parts(s);
      const start = s;

      // a drag sideways pans the time axis 1:1 and keeps Auto
      await drag(desk, where.pane, { x: where.pane.x + 120, y: where.pane.y });
      s = await read(desk);
      assert.equal(s.scale, "auto", "a purely horizontal drag keeps Auto");
      near(s.offset, start.offset - 120 / start.spacing, 0.03, "the chart follows the pointer by 120 px");
      near(s.spacing, start.spacing, 1e-6, "the bars keep their width");

      // a drag up and down pans the price: the scale turns manual, at the range it showed, and the price under the pointer stays under it
      const before = await read(desk);
      const from = { x: where.pane.x, y: where.pane.y };
      await drag(desk, from, { x: from.x - 40, y: from.y + 36 });
      s = await read(desk);
      assert.equal(s.scale, "manual", "the first vertical move turns the scale manual");
      const heldPrice = priceAt(before, from.y - before.top);
      near(priceAt(s, from.y + 36 - s.top), heldPrice, (before.to - before.from) * 0.03, "the price that was under the press is under the pointer");
      near(s.offset, before.offset + 40 / before.spacing, 0.03, "and the time moved with it in the same drag");
      assert.ok(s.from > before.from, "a drag down shows higher prices");

      // a double click on the empty pane is Auto at once; nothing else moves
      const manual = await read(desk);
      await doubleClick(desk, where.pane.x, where.pane.y);
      await waitScale("auto");
      s = await read(desk);
      near(s.offset, manual.offset, 1e-6, "the time stays where it was");
      near(s.spacing, manual.spacing, 1e-6, "and so do the bars");

      // the wheel zooms the time around the bar under the cursor, whichever side of the pane it is on
      for (const fraction of [0.15, 0.85]) {
        const at = { x: s.left + s.paneW * fraction, y: where.pane.y };
        const was = await read(desk);
        await wheel(desk, at.x, at.y, -120);
        const zoomed = await read(desk);
        assert.ok(zoomed.spacing > was.spacing * 1.05, `the bars grow: ${was.spacing} -> ${zoomed.spacing}`);
        near(barAt(zoomed, at.x - zoomed.left), barAt(was, at.x - was.left), 0.06, `the bar under the cursor at ${fraction} stays under it`);
        assert.equal(zoomed.scale, "auto", "a time zoom does not touch the price scale");
        await wheel(desk, at.x, at.y, 120);
        near((await read(desk)).spacing, was.spacing, was.spacing * 0.02, "a step back is a step back");
      }

      // Shift+wheel pans in time, a sideways wheel too; the page does not scroll under the pointer
      await desk.page.evaluate(() => {
        window.__wheels = [];
        window.addEventListener("wheel", (event) => window.__wheels.push(event.defaultPrevented), { passive: true });
      });
      const panned = await read(desk);
      await wheel(desk, where.pane.x, where.pane.y, 120, { modifiers: 8 });
      s = await read(desk);
      assert.ok(s.offset > panned.offset + 1, `Shift+wheel pans toward the newest: ${panned.offset} -> ${s.offset}`);
      near(s.spacing, panned.spacing, 1e-6, "without a zoom");
      await wheel(desk, where.pane.x, where.pane.y, 0, { deltaX: -120 });
      near((await read(desk)).offset, s.offset - 60 / s.spacing, 0.5, "a sideways wheel pans the other way");
      assert.deepEqual(await desk.page.evaluate(() => [window.__wheels.every(Boolean), window.scrollY]), [true, 0], "the page never scrolls while the pointer is on a chart");

      // Ctrl+wheel zooms the price around the price under the cursor, and the scale turns manual
      const priced = await read(desk);
      const cursor = { x: where.pane.x, y: priced.top + priced.paneH * 0.3 };
      const anchor = priceAt(priced, cursor.y - priced.top);
      await wheel(desk, cursor.x, cursor.y, -120, { modifiers: 2 });
      s = await read(desk);
      assert.equal(s.scale, "manual");
      assert.ok(s.to - s.from < (priced.to - priced.from) * 0.95, "the range narrows: the candles are stretched");
      near(priceAt(s, cursor.y - s.top), anchor, (priced.to - priced.from) * 0.02, "the price under the cursor stays under it");
      near(s.spacing, priced.spacing, 1e-6, "and the bars are not touched");

      // a drag on the price axis stretches the scale around its middle, and a double click on it is Auto
      const axisFrom = await read(desk);
      await drag(desk, where.axis, { x: where.axis.x, y: where.axis.y + 50 });
      s = await read(desk);
      assert.equal(s.scale, "manual");
      assert.ok(s.to - s.from > (axisFrom.to - axisFrom.from) * 1.2, "down squeezes the candles");
      near((s.from + s.to) / 2, (axisFrom.from + axisFrom.to) / 2, (axisFrom.to - axisFrom.from) * 0.01, "around the middle of the range");
      await doubleClick(desk, where.axis.x, where.axis.y);
      await waitScale("auto");

      // a drag on the time axis stretches the bars around the right edge, and a double click resets them and scrolls to the newest
      const timed = await read(desk);
      await drag(desk, where.time, { x: where.time.x - 90, y: where.time.y });
      s = await read(desk);
      assert.ok(s.spacing > timed.spacing * 1.1, `the pointer going left makes the bars wider: ${timed.spacing} -> ${s.spacing}`);
      near(s.offset, timed.offset, 1e-3, "the right edge stays where it is");
      assert.equal(s.scale, "auto");
      await drag(desk, where.pane, { x: where.pane.x + 200, y: where.pane.y });
      await doubleClick(desk, where.time.x, where.time.y);
      await desk.page.waitFor((n) => Number(document.querySelectorAll("main [data-axis-rows]")[0].dataset.chartOffset) === n, { args: [3], what: "the newest bar back at the right" });
      s = await read(desk);
      near(s.spacing, start.spacing, 0.01, "the bar width the chart started with");

      assert.deepEqual(desk.page.errors, []);
      await desk.probe(`${layout} chart(s) at ${width}x${height}`);
    });
  }
}

test("the drag goes on outside the chart's rectangle until the button is released", { skip }, async () => {
  await openChart(desk);
  const s = await read(desk);
  const where = parts(s);
  const before = await read(desk);
  // out over the top of the chart and far past its right edge, then released there
  await drag(desk, where.pane, { x: s.left + s.width + 300, y: s.top - 140 }, 14);
  const after = await read(desk);
  assert.equal(after.scale, "manual");
  near(after.offset, before.offset - (s.left + s.width + 300 - where.pane.x) / before.spacing, 0.1, "the time followed to where the pointer went");
  const ppp = (before.to - before.from) / (before.paneH * 0.66 - 1);
  near(after.from, before.from + (s.top - 140 - where.pane.y) * ppp, (before.to - before.from) * 0.03, "and so did the price");
  // no button held any more: a move over the chart changes nothing
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: where.pane.y }).catch(() => {});
  await sleep(100);
  near((await read(desk)).offset, after.offset, 1e-9, "the drag ended with the button");
});

test("a range kept by hand holds through 200 simulator ticks, a study and another pane; a new market or timeframe takes the chart back to Auto", { skip }, async () => {
  await openChart(desk);
  let s = await read(desk);
  const where = parts(s);
  await drag(desk, where.pane, { x: where.pane.x, y: where.pane.y + 30 });
  const held = await read(desk);
  assert.equal(held.scale, "manual");
  await desk.run(200);
  s = await read(desk);
  assert.equal(s.scale, "manual", "200 ticks of the market did not take the range back");
  near(s.from, held.from, 1e-9, "the low of the range");
  near(s.to, held.to, 1e-9, "the high of the range");
  // a study and a pane under the candles
  await desk.press("^SMA 20$");
  await desk.press("^RSI 14$");
  await desk.page.waitFor(() => document.querySelector('[data-chart-pane="rsi"]') !== null, { what: "the RSI pane" });
  await desk.run(4);
  s = await read(desk);
  assert.equal(s.scale, "manual", "a study and a pane did not either");
  near(s.from, held.from, 1e-9, "the low of the range with a pane under the candles");
  await desk.press("^RSI 14$");
  await desk.press("^SMA 20$");
  // a new timeframe: the old range means nothing there
  await desk.press("^5m$");
  await waitScale("auto");
  // and so does a new market
  await drag(desk, where.pane, { x: where.pane.x, y: where.pane.y - 30 });
  await waitScale("manual");
  await desk.post("/api/select", { coin: "ETH" });
  await waitScale("auto");
  await desk.run(2);
  assert.equal((await read(desk)).scale, "auto");
  assert.deepEqual(desk.page.errors, []);
});

test("the scale bar: Auto toggles, Fit fits the candles in view and then every loaded one, Reset goes back to the start, Lock keeps the ratio", { skip }, async () => {
  await openChart(desk);
  let s = await read(desk);
  const start = s;
  const where = parts(s);
  // Auto is lit while the scale is auto; a click keeps the range you have, another brings Auto back
  await press("auto");
  await waitScale("manual");
  s = await read(desk);
  near(s.from, start.from, 1e-9, "the range it had");
  assert.equal(await desk.page.evaluate((selector) => document.querySelector(`${selector} [data-chart-scale-button="auto"]`).getAttribute("aria-pressed"), CHART), "false");
  await press("auto");
  await waitScale("auto");
  // Fit: the candles in view (manual), pressed again every loaded candle in both directions
  await drag(desk, where.pane, { x: where.pane.x + 400, y: where.pane.y });
  await press("fit");
  await waitScale("manual");
  const fitted = await read(desk);
  assert.ok(fitted.to > fitted.from);
  await press("fit");
  await desk.page.waitFor((n) => Number(document.querySelectorAll("main [data-axis-rows]")[0].dataset.chartSpacing) < n, { args: [fitted.spacing * 0.8], what: "every loaded candle in view" });
  s = await read(desk);
  near(s.spacing, s.paneW / (s.bars + 3), s.spacing * 0.03, "the bar width that holds every loaded candle");
  near(s.offset, 3, 1e-3, "with the newest at the right");
  // Reset: Auto, the width and the place the chart started with
  await press("reset");
  await waitScale("auto");
  s = await read(desk);
  near(s.spacing, start.spacing, 0.01, "the starting bar width");
  near(s.offset, 3, 1e-3, "the newest bar at the right");
  // Lock: a time zoom scales the price range by the same factor; turning it on makes the scale manual
  await press("lock");
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]").dataset.chartLock === "on", { what: "the lock" });
  s = await read(desk);
  assert.equal(s.scale, "manual");
  const locked = s;
  await wheel(desk, where.pane.x, where.pane.y, -120);
  s = await read(desk);
  assert.ok(s.spacing > locked.spacing * 1.05);
  near((s.to - s.from) * s.spacing, (locked.to - locked.from) * locked.spacing, (locked.to - locked.from) * locked.spacing * 0.01, "the price span times the bar width does not change");
  await press("lock");
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]").dataset.chartLock === "off", { what: "the lock off" });
  await desk.page.waitFor(() => (localStorage.getItem("kerf.sandbox.prefs") ?? "").includes('"lock":false'), { what: "the choice saved" });
  // every button says what it does
  const titles = await desk.page.evaluate((selector) => Object.fromEntries([...document.querySelectorAll(`${selector} [data-chart-scale-button]`)].map((b) => [b.dataset.chartScaleButton, b.title])), CHART);
  assert.equal(titles.reset, "Reset the chart (Alt+R)");
  assert.equal(titles.lock, "Lock the price-to-bar ratio");
  assert.match(titles.fit, /candles in view.*every loaded candle/);
  assert.deepEqual(desk.page.errors, []);
});

test("Alt+R resets the chart under the pointer, and is silent in a text field and behind a dialog; Shift+R does not reset it", { skip }, async () => {
  await openChart(desk, { layout: "2" });
  const s = await read(desk, 1);
  const where = parts(s);
  const start = s;
  // the pointer is on the second chart: it is the one that is reset
  await drag(desk, where.pane, { x: where.pane.x + 150, y: where.pane.y + 30 });
  const first = await read(desk, 0);
  await drag(desk, parts(first).pane, { x: parts(first).pane.x + 80, y: parts(first).pane.y + 30 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: where.pane.y }).catch(() => {});
  await sleep(120);
  const moved = await read(desk, 1);
  assert.equal(moved.scale, "manual");
  // in a text field it does nothing
  await desk.page.evaluate(() => {
    const field = [...document.querySelectorAll('main input:not([type="checkbox"]):not([type="radio"])')].find((input) => input.offsetParent !== null);
    field.focus();
  });
  await desk.chord("r", "KeyR", 1, 82);
  assert.equal((await read(desk, 1)).scale, "manual", "silent while typing");
  await desk.page.evaluate(() => document.activeElement.blur());
  // Shift+R is not the chart's (it was the reverse hotkey's until v1.1.3)
  await desk.chord("R", "KeyR", 8, 82);
  assert.equal((await read(desk, 1)).scale, "manual", "Shift+R does not reset");
  // behind a dialog it does nothing
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay]")), { what: "the Setup dialog" });
  await desk.chord("r", "KeyR", 1, 82);
  assert.equal((await read(desk, 1)).scale, "manual", "silent behind a dialog");
  await desk.press("^Close$", "[data-overlay]");
  await desk.page.waitFor(() => !document.querySelector("[data-overlay]"), { what: "the dialog closed" });
  // on the chart it resets that chart only
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: where.pane.y }).catch(() => {});
  await sleep(120);
  await desk.chord("r", "KeyR", 1, 82);
  await waitScale("auto", 1);
  const reset = await read(desk, 1);
  near(reset.offset, 3, 1e-3, "the newest bar at the right");
  near(reset.spacing, start.spacing, 0.01, "the starting bar width");
  assert.equal((await read(desk, 0)).scale, "manual", "the other chart was not touched");
  assert.deepEqual(desk.page.errors, []);
});

test("the card of the four gestures comes the first time a chart is shown, closes on Got it or by itself, never comes back, and Show chart tips brings it back once", { skip }, async () => {
  await openChart(desk, { hintSeen: false });
  await desk.page.waitFor((selector) => document.querySelector(`${selector} [data-chart-hint]`) !== null, { args: [CHART], what: "the card" });
  const card = await desk.page.evaluate((selector) => {
    const hint = document.querySelector(`${selector} [data-chart-hint]`);
    return { text: hint.innerText.replace(/\s+/g, " ").trim(), svgs: hint.querySelectorAll("svg").length, images: hint.querySelectorAll("img").length };
  }, CHART);
  assert.match(card.text, /Drag to pan/);
  assert.match(card.text, /Wheel to zoom/);
  assert.match(card.text, /Drag an axis to scale - double click for Auto/);
  assert.match(card.text, /Shift\+Click a price to place an order/);
  assert.deepEqual([card.svgs, card.images], [4, 0], "four pictures drawn in SVG, no image file");
  // saved as seen the moment it comes up (the settings go to the core 300 ms after the last change)
  await desk.page.waitFor(() => (localStorage.getItem("kerf.sandbox.prefs") ?? "").includes('"hint_seen":true'), { what: "the card saved as seen" });
  // the card does not take a click that is meant for the chart: only its own button does
  const pointer = await desk.page.evaluate((selector) => {
    const box = document.querySelector(`${selector} [data-chart-hint] > div`).getBoundingClientRect();
    const button = document.querySelector(`${selector} [data-chart-hint-ok]`).getBoundingClientRect();
    return {
      body: document.elementFromPoint(box.left + 20, box.top + 8)?.closest("[data-chart-hint]") !== null,
      button: document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2)?.closest("[data-chart-hint-ok]") !== null,
    };
  }, CHART);
  assert.deepEqual(pointer, { body: false, button: true }, "a click on the words goes to the chart under them; only the button is the card's");
  await desk.page.click((selector) => document.querySelector(`${selector} [data-chart-hint-ok]`), CHART);
  await desk.page.waitFor((selector) => document.querySelector(`${selector} [data-chart-hint]`) === null, { args: [CHART], what: "the card gone" });
  // reloaded: it does not come back
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((selector) => document.querySelector(selector)?.dataset.chartPaneSize, { args: [CHART], what: "the chart" });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.method === "GET" && r.path === "/api/prefs" && r.ok), { what: "the settings read" });
  await desk.frame();
  await desk.frame();
  assert.equal((await read(desk)).hint, false, "never again");
  // "Show chart tips" from the palette: once
  await desk.palette("chart tips");
  assert.ok((await desk.paletteRows()).some((row) => row.id === "chart:tips" && /Show chart tips/.test(row.text)));
  await desk.key("Enter");
  await desk.page.waitFor((selector) => document.querySelector(`${selector} [data-chart-hint]`) !== null, { args: [CHART], what: "the card again" });
  // by itself after five seconds
  await desk.page.waitFor((selector) => document.querySelector(`${selector} [data-chart-hint]`) === null, { args: [CHART], timeout: 9000, what: "the card gone by itself" });
  const gone = await desk.page.evaluate((selector) => document.querySelectorAll(`${selector} [data-chart-hint]`).length, CHART);
  assert.equal(gone, 0, "nothing of it is left to cover a click");
  assert.deepEqual(desk.page.errors, []);
});

test("the chart's menu has the crosshair, the magnet and the tips, and they are remembered", { skip }, async () => {
  await openChart(desk);
  const s = await read(desk);
  const where = parts(s);
  const menu = async () => {
    await desk.page.evaluate(
      (x, y, selector) => {
        document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2 }));
      },
      where.pane.x,
      where.pane.y + 10,
      CHART,
    );
    await desk.page.waitFor(() => document.querySelector("[data-chart-menu]") !== null, { what: "the menu" });
  };
  await menu();
  const items = await desk.page.evaluate(() => [...document.querySelectorAll("[data-chart-menu] [data-menu-action]")].map((item) => `${item.dataset.menuAction}: ${item.innerText.split("\n")[0]}`));
  assert.ok(items.includes("crosshair: Crosshair: on"), items.join(" | "));
  assert.ok(items.includes("magnet: Magnet: off"));
  assert.ok(items.includes("tips: Show chart tips"));
  await desk.page.click(() => document.querySelector('[data-chart-menu] [data-menu-action="magnet"]'));
  await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartMagnet === "on", { args: [CHART], what: "the magnet on" });
  await menu();
  await desk.page.click(() => document.querySelector('[data-chart-menu] [data-menu-action="crosshair"]'));
  await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCrosshair === "off", { args: [CHART], what: "the crosshair off" });
  await desk.page.waitFor(() => (localStorage.getItem("kerf.sandbox.prefs") ?? "").includes('"crosshair":false'), { what: "the choices saved" });
  const saved = JSON.parse(await desk.stored("kerf.sandbox.prefs")).sections.chart;
  assert.deepEqual([saved.v, saved.crosshair, saved.magnet], [1, false, true]);
  // the palette has the same switches
  await desk.palette("crosshair");
  await desk.key("Enter");
  await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCrosshair === "on", { args: [CHART], what: "the crosshair back on" });
  assert.deepEqual(desk.page.errors, []);
});
