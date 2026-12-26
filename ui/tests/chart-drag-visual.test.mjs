// Drag-to-Modify on the chart, in headless Chrome on the sandbox: the cursor says which line can be taken, a line dragged with Ctrl
// held (or with the M magnet on) snaps to the open, high, low or close of the candle under the pointer, the plate says the move in
// bps and what a limit order would realize against the position after fees, Esc lets go, and with 1-click locked the drop asks
// first (the page's own confirmation, never confirm()) while with it unlocked it is sent as it is dropped. At 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, barAt, openChart, read } from "./chart-drive.mjs";
import { cursor } from "./chart-lab.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-drag");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];

const lineY = (name) =>
  desk.page.evaluate(
    (selector, label) => {
      const wrap = document.querySelector(selector);
      const row = JSON.parse(wrap.dataset.chartLineRows ?? "[]").find(([text]) => text === label || text.startsWith(label));
      return row ? wrap.getBoundingClientRect().top + row[1] : null;
    },
    CHART,
    name,
  );
const plate = () => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartPlate ?? "", CHART);
const requests = (route) => desk.requests(route);
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

async function openPosition(coin, usd) {
  await desk.post("/api/chase/start", { coin, is_buy: true, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === coin)) return;
  }
  assert.fail(`no position on ${coin}`);
}

/** The chart with a long on HYPE, its stop and take-profit, and a sell limit above the price (it would reduce the long). 1-click ends locked unless asked. */
async function openDesk(width, height, { oneClick = false } = {}) {
  await openChart(desk, { width, height });
  await openPosition("HYPE", 1000);
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.4, tp_pct: 0.4 });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: false, px: Number((mark * 1.0015).toFixed(3)), usd: 300 });
  await desk.post("/api/oneclick/arm", { on: oneClick });
  await desk.run(6);
  await sleep(150);
  return read(desk);
}

/** A press on a line's body, steps down by `by` px, the pointer's modifiers held (Ctrl 2). Resolves with what the plate said; the button stays down unless `release`. */
async function hold(s, name, by, { modifiers = 0, release = false } = {}) {
  const { page } = desk;
  const x = s.left + s.paneW * 0.45;
  const y0 = await lineY(name);
  assert.ok(y0 != null, `no line ${name}`);
  const y1 = y0 + by;
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0, modifiers }).catch(() => {});
  await sleep(50);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y: y0, button: "left", buttons: 1, clickCount: 1, modifiers });
  for (let k = 1; k <= 8; k += 1) {
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 + ((y1 - y0) * k) / 8, button: "left", buttons: 1, modifiers });
    await sleep(15);
  }
  await page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: `the plate of ${name}` });
  const readings = await plate();
  if (release) await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y1, button: "left", buttons: 0, clickCount: 1, modifiers });
  await desk.frame();
  return { readings, x, y0, y1, modifiers };
}

const letGo = async (held) => {
  await desk.key("Escape");
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate gone" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: held.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.run(2);
};

/** The open, high, low and close of the candle under pixel `x` of the pane and of its two neighbours (the bar position read off the published scale is good to a bar). */
async function candleAt(s, x) {
  const count = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().candlesOf("HYPE", "1m").length);
  return desk.page.evaluate(
    (index) => {
      const candles = window.__KERF_SANDBOX__.desk().candlesOf("HYPE", "1m");
      const near = [index - 1, index, index + 1].map((i) => candles[i]).filter(Boolean);
      return near.length ? { levels: near.flatMap((c) => [c.o, c.h, c.l, c.c]) } : null;
    },
    count - 1 + Math.round(barAt(s, x - s.left)),
  );
}

const priceOf = (readings, name) => Number(readings.match(new RegExp(`^${name} ([\\d.,]+)`))?.[1].replace(/,/g, ""));

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the pointer says which line can be taken; held with Ctrl, a stop snaps to a wick or a body of the candle under the pointer`, { skip }, async () => {
    const s = await openDesk(width, height);
    const x = s.left + s.paneW * 0.45;
    const y = await lineY("SL");
    // the cursor: the vertical-resize cursor over a line that can be dragged, the plain one elsewhere
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
    await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCursor === "row-resize", { args: [CHART], what: "the cursor over the stop" });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y + 60 }).catch(() => {});
    await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartCursor ?? "") === "", { args: [CHART], what: "the plain cursor away from every line" });
    assert.equal(await cursor(desk), "");
    // Ctrl held: the price the plate shows is one of the four of the candle under the pointer
    const held = await hold(s, "SL", 11, { modifiers: 2 });
    const candle = await candleAt(s, held.x);
    assert.ok(candle, "a candle under the pointer");
    const price = priceOf(held.readings, "SL");
    assert.ok(candle.levels.some((level) => Math.abs(level - price) < 1e-6), `${held.readings}: ${price} is none of ${candle.levels.join(", ")}`);
    assert.match(held.readings, /\| moved [-+][\d.]+ bps$/, "the plate says how far the line was carried");
    await letGo(held);
    assert.equal((await requests("/api/orders/move")).length, 0, "Esc: nothing was sent");
    // the M magnet does the same without the key held, and Ctrl then turns it over for a press
    await desk.chord("m", "KeyM", 0, 77);
    await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartMagnet === "on", { args: [CHART], what: "the magnet on" });
    const magnet = await hold(s, "SL", 11);
    const price2 = priceOf(magnet.readings, "SL");
    const candle2 = await candleAt(s, magnet.x);
    assert.ok(candle2.levels.some((level) => Math.abs(level - price2) < 1e-6), `${magnet.readings}: ${price2} is none of ${candle2.levels.join(", ")}`);
    await letGo(magnet);
    await desk.chord("m", "KeyM", 0, 77);
    await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartMagnet === "off", { args: [CHART], what: "the magnet off" });
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: a limit order that reduces the long says what it would realize after fees, a stop says its move in bps, and nothing overlaps`, { skip }, async () => {
    const s = await openDesk(width, height);
    const limit = (await desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows).map(([text]) => text), CHART)).find((name) => name.startsWith("SELL $"));
    assert.ok(limit, "the sell limit has its line");
    const held = await hold(s, limit, 10);
    // a narrow chart gives up the size first (and the caption), a wide one has all of it: the price, the P&L after fees and the move are always there
    assert.match(held.readings, /^SELL [\d.,]+ \| (?:[\d.,]+ · \$[\d.,]+ \| )?[-+][\d.]+ bps \/ [-+][\d.]+%(?: from last)? \| PnL [-+]\$[\d.,]+ after fees · (?:reduces \d+%|closes it|flips it) \| moved [-+][\d.]+ bps$/, held.readings);
    await letGo(held);
    // a stop: the move in bps, the P&L after fees and the R:R, all on one plate
    const stop = await hold(s, "SL", 10);
    assert.match(stop.readings, /^SL [\d.,]+ \| (?:[\d.,]+ · \$[\d.,]+ \| )?(?:-[\d.]+ bps \/ -[\d.]+%(?: from last)? \| )?PnL -\$[\d.,]+ after fees(?: \| R:R [\d.:—a-z-]+)? \| moved -[\d.]+ bps$/, stop.readings);
    await letGo(stop);
    // the plate is inside the chart: it is drawn in the pane, never wider than it
    const fits = await desk.page.evaluate((selector) => {
      const wrap = document.querySelector(selector);
      const [paneW] = (wrap.dataset.chartPaneSize || "0x0").split("x").map(Number);
      return paneW > 0 && wrap.clientWidth >= paneW;
    }, CHART);
    assert.equal(fits, true);
    await desk.probe(`${width}x${height}: after a drag`);
  });

  test(`${width}x${height}: with 1-click locked a dropped line asks first with the page's own dialog; No sends nothing, Yes sends the move`, { skip }, async () => {
    const s = await openDesk(width, height);
    const stopPx = () => desk.state().then((state) => Number(state.orders.find((order) => order.coin === "HYPE" && order.tpsl === "sl").trigger_px));
    const stopBefore = await stopPx();
    const gapBefore = (await lineY("SL")) - (await lineY("ENTRY"));
    const held = await hold(s, "SL", 14, { release: true });
    await desk.page.waitFor(() => document.querySelector("[data-move-ask]") !== null, { what: "the question of the move" });
    const asked = await desk.page.evaluate(() => ({ sentence: document.querySelector("[data-move-ask]").innerText, readings: document.querySelector("[data-move-readings]")?.innerText ?? "", title: document.querySelector('[role="dialog"]').getAttribute("aria-label"), note: document.querySelector('[role="dialog"]').innerText }));
    assert.equal(asked.title, "Move stop");
    assert.match(asked.sentence, /^Move the stop on HYPE from \$[\d.,]+ to \$[\d.,]+ \([-+][\d.]+ bps\)\.$/);
    assert.match(asked.readings, /PnL -\$[\d.,]+ after fees/);
    assert.match(asked.note, /1-click is locked, so a move asks first/);
    assert.equal((await requests("/api/orders/move")).length, 0, "asked, not sent");
    // No: the dialog goes, nothing is sent, the line is back where it was and nothing is said
    await desk.press("^Cancel$", '[role="dialog"]');
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the dialog gone" });
    await desk.run(4);
    assert.equal((await requests("/api/orders/move")).length, 0, "No sends nothing");
    assert.equal(await stopPx(), stopBefore, "the order did not move");
    const gapBack = (await lineY("SL")) - (await lineY("ENTRY"));
    assert.ok(Math.abs(gapBack - gapBefore) < 2, `the line is drawn at the order's price again: ${gapBack} from the entry, was ${gapBefore}`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).filter((text) => /not moved|cancel/i.test(text))), [], "a No is not an error");
    // Esc answers No too
    await hold(s, "SL", 14, { release: true });
    await desk.page.waitFor(() => document.querySelector("[data-move-ask]") !== null, { what: "the question again" });
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "Esc closes it" });
    assert.equal((await requests("/api/orders/move")).length, 0);
    // Yes: the move goes out as it would with 1-click unlocked
    await hold(s, "SL", 14, { release: true });
    await desk.page.waitFor(() => document.querySelector("[data-move-ask]") !== null, { what: "the question once more" });
    await desk.press("^Move$", '[role="dialog"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move sent" });
    const moves = await requests("/api/orders/move");
    assert.equal(moves.length, 1);
    assert.equal(moves[0].body.kind, "sl");
    assert.equal(moves[0].body.coin, "HYPE");
    assert.ok(moves[0].body.px > 0);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[role="dialog"]')), null, "the dialog went with the answer");
    await desk.probe(`${width}x${height}: after the move`);
    void held;
  });
}

test("with 1-click unlocked a dropped line is sent as it is dropped, with no question", { skip }, async () => {
  const s = await openDesk(1920, 1080, { oneClick: true });
  await hold(s, "SL", 14, { release: true });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move sent at once" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-move-ask]")), null, "no question");
  assert.equal((await requests("/api/orders/move")).length, 1);
});

// v1.1.3: the price scale stands still while a line is held, the pointer leaving the chart gives the gesture up, and an order that is
// gone at the drop is not moved

const toasts = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText));
const scaleOf = () => read(desk).then((r) => r.scale);

test("while a line is held the price scale stands still (a scale on Auto is held at its range) and is on Auto again when the line is let go", { skip }, async () => {
  const s = await openDesk(1280, 720, { oneClick: true });
  assert.equal(s.scale, "auto", "the chart starts on Auto");
  const held = await hold(s, "SL", 11);
  const during = await read(desk);
  assert.equal(during.scale, "manual", "held: the scale is kept where it is");
  // the market moves on while the button is down: the range does not
  await desk.run(80);
  await sleep(150);
  const later = await read(desk);
  assert.equal(later.scale, "manual");
  assert.ok(Math.abs(later.from - during.from) < 1e-9 && Math.abs(later.to - during.to) < 1e-9, `the range held: ${during.from}-${during.to} then ${later.from}-${later.to}`);
  await letGo(held);
  await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartScale === "auto", { args: [CHART], what: "Auto again after the line was let go" });
  assert.equal((await requests("/api/orders/move")).length, 0, "Esc: nothing was sent");
  // a chart that was on a range of the user's own stays on it
  await desk.page.click((selector) => document.querySelector(`${selector} [data-chart-scale-button="auto"]`), CHART);
  await desk.frame();
  assert.equal(await scaleOf(), "manual", "the hand moved the scale");
  const again = await hold(await read(desk), "SL", 11);
  await letGo(again);
  assert.equal(await scaleOf(), "manual", "a range set by hand is not taken back to Auto by a held line");
  assert.deepEqual(errors(), []);
});

test("the pointer leaving the chart gives the gesture up on the spot: no move is sent, the line goes back to its order, and coming back with the button down does not take it up again", { skip }, async () => {
  const s = await openDesk(1280, 720, { oneClick: true });
  const y0 = await lineY("SL");
  const held = await hold(s, "SL", 10);
  assert.ok(held.readings.startsWith("SL "), "the plate is up while the line is carried");
  // out over the top of the chart, the button still down
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: held.x, y: s.top - 300, button: "left", buttons: 1 });
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate gone: the gesture was given up" });
  // back over the chart with the button still down: the line is not held again
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: held.x, y: y0 + 20, button: "left", buttons: 1 });
  await desk.frame();
  assert.equal(await plate(), "", "no plate: nothing is carried");
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: y0 + 20, button: "left", buttons: 0, clickCount: 1 });
  await desk.run(4);
  await sleep(100);
  assert.equal((await requests("/api/orders/move")).length, 0, "nothing was sent, not at the leaving and not at the release");
  assert.ok(Math.abs((await lineY("SL")) - y0) < 2, "the line is drawn at its order again");
  assert.equal(await scaleOf(), "auto", "the scale went back to Auto");
  assert.deepEqual(await toasts(), [], "giving a gesture up says nothing");
  assert.deepEqual(errors(), []);
});

test("an order that was filled or canceled while its line was carried is not moved: nothing is sent and the notice says why", { skip }, async () => {
  const s = await openDesk(1280, 720, { oneClick: true });
  const oid = (await desk.state()).orders.find((order) => order.coin === "HYPE" && order.tpsl === "sl").oid;
  const held = await hold(s, "SL", 12);
  // the order goes at the same instant the button comes up: in one turn of the page, so the chart's own copy of the list cannot have caught up
  await desk.page.evaluate(
    (id, x, y) => {
      window.__KERF_SANDBOX__.post("/api/orders/cancel", { coin: "HYPE", oid: id });
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, buttons: 0, clientX: x, clientY: y, bubbles: true }));
    },
    oid,
    held.x,
    held.y1,
  );
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: held.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /was filled or canceled while you were moving it - nothing sent/.test(t.innerText)), { what: "the notice of the move that was not sent" });
  await desk.run(4);
  assert.equal((await requests("/api/orders/move")).length, 0, "no move was sent for an order that is gone");
  assert.ok((await toasts()).some((text) => /^HYPE: SL was filled or canceled while you were moving it - nothing sent$/.test(text.trim())), (await toasts()).join(" | "));
  assert.equal(await plate(), "", "the chart let go of the line");
  assert.equal(await scaleOf(), "auto");
  assert.deepEqual(errors(), []);
});
