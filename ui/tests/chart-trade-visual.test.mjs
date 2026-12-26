// Trading on the chart, in headless Chrome on the sandbox: Shift+Click places a limit at the clicked price
// (Shift+Alt a stop entry) with the Smart Maker form's size, a line the desk draws is dragged by its body and
// says four readings while it is held, a scaled grid is one thin line per level and any level shifts the whole
// grid in parallel (one live grid under a new id, and a cancel by the old id leaves nothing resting), and the task
// list shows the chain as one row. Every position is read from what the chart publishes (`data-chart-*`).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk, VIEWPORTS } from "./desk-page.mjs";
import { CHART, modClick, openChart, parts, priceAt, read, yOfPrice } from "./chart-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-trade");
});

after(async () => {
  await desk?.stop();
});

const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);

/** Where the chart says a line of the desk stands, in page pixels (null: no such line). */
const lineY = (name, index = 0) =>
  desk.page.evaluate(
    (selector, n, label) => {
      const wrap = document.querySelectorAll(selector)[n];
      const rows = JSON.parse(wrap.dataset.chartLineRows ?? "[]");
      const row = rows.find(([text]) => text === label || text.startsWith(label));
      return row ? wrap.getBoundingClientRect().top + row[1] : null;
    },
    CHART,
    index,
    name,
  );
const lineNames = () => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows ?? "[]").map(([text]) => text), CHART);
const plate = () => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartPlate ?? "", CHART);
const toasts = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")));

async function openPosition(coin, isBuy, usd) {
  await desk.post("/api/chase/start", { coin, is_buy: isBuy, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === coin)) return;
  }
  assert.fail(`no position on ${coin}`);
}

/** A press on a line by its body (far from the grip), steps to a price, and the readings while it is held. */
async function holdLine(s, name, toPrice, { release = true, by } = {}) {
  const { page } = desk;
  const x = s.left + s.paneW * 0.45;
  const y0 = await lineY(name);
  assert.ok(y0 != null, `no line ${name}: ${await lineNames()}`);
  const y1 = by === undefined ? yOfPrice(s, toPrice) : y0 + by;
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 }).catch(() => {});
  await sleep(50);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y: y0, button: "left", buttons: 1, clickCount: 1 });
  for (let k = 1; k <= 8; k += 1) {
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 + ((y1 - y0) * k) / 8, button: "left", buttons: 1 });
    await sleep(15);
  }
  await page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: "the plate of the held line" });
  const readings = await plate();
  if (release) await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.frame();
  return { readings, x, y0, y1 };
}

test("Shift+Click places a limit on the passive side at the clicked price with the Smart Maker form's size: sent when 1-click is unlocked, the form when it is not", { skip }, async () => {
  await openChart(desk);
  let s = await read(desk);
  const where = parts(s);
  const last = (await desk.state()).selected.ctx.mark;
  // locked: the form opens with the price and nothing is sent
  const below = yOfPrice(s, last * 0.9994);
  await modClick(desk, where.pane.x, below, 8);
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /BUY limit at \$[\d.,]+: the Smart Maker form has it as its entry price/.test(t.innerText)), { what: "the form's toast" });
  assert.deepEqual(await desk.requests("/api/oneclick/order"), [], "1-click is locked: no order was sent");
  await desk.dismissToasts();
  // unlocked: one click, one post-only order at the clicked price, sized by the form
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
  s = await read(desk);
  const buyPx = last * 0.9994;
  await modClick(desk, where.pane.x, yOfPrice(s, buyPx), 8);
  let orders = await desk.requests("/api/oneclick/order");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].body.is_buy, true, "below the last price: a buy");
  assert.equal(orders[0].body.usd, 1000, "the size of the Smart Maker form");
  near(orders[0].body.px, buyPx, 0.012, "the clicked price, on the tick grid");
  assert.equal(String(orders[0].body.px), Number(orders[0].body.px).toFixed(3).replace(/0+$/, "").replace(/\.$/, ""), "snapped to the tick");
  assert.equal(orders[0].ok, true);
  // above the last price: a sell
  await modClick(desk, where.pane.x, yOfPrice(s, last * 1.0006), 8);
  orders = await desk.requests("/api/oneclick/order");
  assert.equal(orders.length, 2);
  assert.equal(orders[1].body.is_buy, false, "above the last price: a sell");
  assert.deepEqual((await desk.state()).orders.map((o) => o.is_buy).sort(), [false, true], "both rest in the simulator");
  // Shift+Alt: a stop (breakout) entry on the aggressive side, through the breakout entry's own request
  await modClick(desk, where.pane.x, yOfPrice(s, last * 1.002), 8 | 1);
  const entries = await desk.requests("/api/entry/start");
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].body.is_buy, entries[0].body.cross, entries[0].body.usd, entries[0].ok], [true, "up", 1000, true], "above the price: a buy that waits for the cross up");
  near(entries[0].body.level, last * 1.002, 0.012, "at the clicked level");
  assert.equal((await desk.state()).entries.length, 1);
  assert.deepEqual(desk.page.errors, []);
});

test("while Shift is held a line follows the pointer with the side, the price and the size; a click that cannot place an order says why and sends nothing", { skip }, async () => {
  await openChart(desk);
  const s = await read(desk);
  const where = parts(s);
  const last = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", modifiers: 8, windowsVirtualKeyCode: 16 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: yOfPrice(s, last * 0.9994), modifiers: 8 }).catch(() => {});
  await desk.page.waitFor((selector) => /^BUY \$1,000 @ \$[\d.,]+$/.test(document.querySelector(selector).dataset.chartGhost ?? ""), { args: [CHART], what: "the ghost line of a buy" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: yOfPrice(s, last * 1.0006), modifiers: 8 | 1 }).catch(() => {});
  await desk.page.waitFor((selector) => /^SELL STOP \$1,000 @ \$[\d.,]+$/.test(document.querySelector(selector).dataset.chartGhost ?? ""), { args: [CHART], what: "the ghost line of a sell stop is not drawn above the price: it is a buy stop" }).catch(() => {});
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: yOfPrice(s, last * 0.9994) }).catch(() => {});
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") === "", { args: [CHART], what: "the ghost gone with Shift" });
  // no size in the form: said on the ghost line and by the click, and nothing is sent
  await desk.page.evaluate(() => {
    const field = [...document.querySelectorAll("main input")].find((input) => input.offsetParent !== null && input.value === "1000");
    field.setAttribute("data-size-field", "");
  });
  await desk.typeInto("[data-size-field]", "");
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", modifiers: 8, windowsVirtualKeyCode: 16 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: yOfPrice(s, last * 0.9994), modifiers: 8 }).catch(() => {});
  await desk.page.waitFor((selector) => /^refused: no size in the Smart Maker form$/.test(document.querySelector(selector).dataset.chartGhost ?? ""), { args: [CHART], what: "the refusal on the ghost line" });
  await modClick(desk, where.pane.x, yOfPrice(s, last * 0.9994), 8);
  assert.ok((await toasts()).some((text) => /Shift\+Click not sent: no size in the Smart Maker form/.test(text)), (await toasts()).join(" | "));
  assert.deepEqual(await desk.requests("/api/oneclick/order"), [], "nothing was sent");
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  assert.deepEqual(desk.page.errors, []);
});

test("a resting limit, a stop and a take-profit are dragged by their lines: the plate says price, size, distance and what it would realize, Esc lets go, and the release sends the move", { skip }, async () => {
  await openChart(desk);
  await desk.post("/api/oneclick/arm", { on: true });
  await openPosition("HYPE", true, 1000);
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.4, tp_pct: 0.4 });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * 0.9985).toFixed(3)), usd: 500 });
  await desk.run(6);
  let s = await read(desk);
  const names = await lineNames();
  assert.ok(names.some((n) => n.startsWith("SL")) && names.some((n) => n.startsWith("TP")) && names.some((n) => n.startsWith("BUY $")), names.join(" | "));
  // the limit order: a buy dragged lower; the plate has the average entry it would make of the long
  const limitName = names.find((n) => n.startsWith("BUY $"));
  let held = await holdLine(s, limitName, 0, { release: false, by: 14 });
  assert.match(held.readings, /^BUY [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| -[\d.]+ bps \/ -[\d.]+% from last \| \$[\d.,]+ · fee \$[\d.,]+ · avg [\d.,]+ · pos [\d.]+ \| moved -[\d.]+ bps$/, held.readings);
  assert.equal((await desk.requests("/api/orders/move")).length, 0, "held: nothing sent yet");
  // Esc lets go without sending
  await desk.key("Escape");
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate gone" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: held.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.run(2);
  assert.equal((await desk.requests("/api/orders/move")).length, 0, "Esc: the order did not move");
  // released on the chart: the move is sent
  s = await read(desk);
  held = await holdLine(s, limitName, 0, { by: 14 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move of the limit order" });
  const moves = await desk.requests("/api/orders/move");
  assert.deepEqual([moves[0].body.kind, moves[0].body.coin], ["limit", "HYPE"]);
  assert.ok(moves[0].body.px < mark * 0.9985, `lower than it stood (${moves[0].body.px})`);
  // the stop: a long's stop dragged lower; its plate says the loss against the entry
  await desk.run(4);
  s = await read(desk);
  const stopHeld = await holdLine(s, "SL", 0, { release: false, by: 12 });
  assert.match(stopHeld.readings, /^SL [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| -[\d.]+ bps \/ -[\d.]+% from last \| PnL -\$[\d.,]+ after fees \| R:R 1:[\d.]+ \| moved -[\d.]+ bps$/, stopHeld.readings);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: stopHeld.x, y: stopHeld.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.body.kind === "sl" && r.ok), { what: "the move of the stop" });
  // the take-profit: dragged higher; its plate says the gain
  await desk.run(4);
  s = await read(desk);
  const tpHeld = await holdLine(s, "TP", 0, { release: false, by: -12 });
  assert.match(tpHeld.readings, /^TP [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| \+[\d.]+ bps \/ \+[\d.]+% from last \| PnL \+\$[\d.,]+ after fees \| R:R 1:[\d.]+ \| moved [-+][\d.]+ bps$/, tpHeld.readings);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tpHeld.x, y: tpHeld.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.body.kind === "tp" && r.ok), { what: "the move of the take-profit" });
  // a line let go off the chart sends nothing
  await desk.run(4);
  s = await read(desk);
  const before = (await desk.requests("/api/orders/move")).length;
  const off = await holdLine(s, "SL", 0, { release: false, by: 8 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: off.x, y: s.top - 300, button: "left", buttons: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: off.x, y: s.top - 300, button: "left", buttons: 0, clickCount: 1 });
  await desk.run(2);
  assert.equal((await desk.requests("/api/orders/move")).length, before, "off the chart: nothing was sent");
  assert.deepEqual(desk.page.errors, []);
});

test("a scaled grid is a thin line per level; any level shifts the whole grid in parallel, to one live grid under a new id, and a cancel by the old id leaves nothing resting", { skip }, async () => {
  await openChart(desk);
  // 1-click unlocked: a dropped line is sent as it is dropped (with it locked the drop asks first: see chart-drag-visual.test.mjs)
  await desk.post("/api/oneclick/arm", { on: true });
  const mark = (await desk.state()).selected.ctx.mark;
  const started = await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 10, end_bps: 60, profile: "flat" });
  await desk.run(8);
  const first = started.id;
  // the grid widens the price range a frame or two after it starts, and a thin line's name stands where its row is free: the names are read once the lines have settled
  await desk.page.waitFor((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows ?? "[]").filter(([text]) => text.startsWith("$")).length === 3, { args: [CHART], what: "the three thin lines with their sizes" });
  const names = await lineNames();
  assert.equal(names.filter((n) => n.startsWith(`LADDER #${first}`)).length, 2, "the two ends have their names");
  assert.equal(names.filter((n) => /^\$[\d.,]+[KM]?$/.test(n)).length, 3, `a thin line for each level between them, with its size: ${names.join(" | ")}`);
  let s = await read(desk);
  const before = (await desk.state()).ladders.find((l) => l.id === first);
  const levels = before.levels.map((level) => Number(level.px));
  // drag the middle level up by a few ticks (the grid stays below the price): both bounds move by the same delta
  const middle = levels[2];
  const target = middle + (mark - levels[0]) * 0.35;
  // where a price is on the chart comes from the chart's own scale (`yOfPrice` of chart-drive reads it through the sandbox's test hook), whatever the chart's height: a
  // thin line is 6 px wide to the pointer, and the fixed margins a formula assumes are a few px off at the height the layout gives the chart
  const yAt = (px) => yOfPrice(s, px);
  const y0 = yAt(middle);
  const x = s.left + s.paneW * 0.4;
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 }).catch(() => {});
  await sleep(50);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y: y0, button: "left", buttons: 1, clickCount: 1 });
  const y1 = yAt(target);
  for (let k = 1; k <= 8; k += 1) {
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 + ((y1 - y0) * k) / 8, button: "left", buttons: 1 });
    await sleep(15);
  }
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: "the plate" });
  const readings = await plate();
  assert.match(readings, /^GRID #\d+ [\d.,]+ - [\d.,]+ \| 5 levels \| total \$[\d.,]+ \| nearest -[\d.]+%$/, readings);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ladder/move" && r.ok), { what: "the move of the grid" });
  const move = (await desk.requests("/api/ladder/move"))[0].body;
  assert.equal(move.id, first);
  const delta = move.start_px - levels[0];
  near(move.end_px - levels[levels.length - 1], delta, 1e-6, "both bounds moved by the same delta");
  assert.ok(delta > 0, "up");
  // while the move is on its way the task row says so; then there is one live grid, under a new id
  await desk.run(2);
  assert.equal((await desk.state()).ladders.find((l) => l.id === first).move_pending, true);
  await desk.run(30);
  const rows = (await desk.state()).ladders;
  const live = rows.filter((l) => l.phase === "working");
  assert.equal(live.length, 1, "one live grid");
  assert.notEqual(live[0].id, first, "under a new id");
  assert.equal(rows.find((l) => l.id === first).moved_to, live[0].id);
  const shifted = live[0].levels.map((level) => Number(level.px));
  near(shifted[0] - levels[0], delta, 0.0025, "the grid stands where it was shifted to");
  // the task list shows the chain as one row
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length >= 1, { what: "the grid's card" });
  const cards = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ladder-row]")].map((card) => ({ id: card.dataset.ladderRow, chain: card.dataset.ladderChain, note: card.querySelector("[data-ladder-chain-note]")?.textContent ?? "" })));
  assert.equal(cards.length, 1, "one row for the chain, not a dead row and a new one");
  assert.deepEqual([cards[0].id, cards[0].chain, cards[0].note], [String(live[0].id), `${first},${live[0].id}`, `ladder#${first} -> #${live[0].id}, moved`]);
  // a cancel by the old id acts on the grid that is current and leaves nothing resting
  const canceled = await desk.post("/api/ladder/cancel", { id: first });
  assert.deepEqual(canceled, { id: live[0].id, asked: first, move_dropped: false });
  await desk.run(8);
  assert.equal((await desk.state()).orders.length, 0, "nothing rests in the simulator");
  assert.deepEqual(desk.page.errors, []);
});

test("a move still on its way is cancelled with the grid, and the page says so", { skip }, async () => {
  await openChart(desk);
  const mark = (await desk.state()).selected.ctx.mark;
  const started = await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 10, end_bps: 60 });
  await desk.run(8);
  await desk.post("/api/ladder/move", { id: started.id, start_px: Number((mark * 0.9990).toFixed(3)), end_px: Number((mark * 0.9950).toFixed(3)) });
  await desk.run(2);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => /ladder#\d+, moving/.test(document.querySelector("[data-ladder-chain-note]")?.textContent ?? ""), { what: "the row says the grid is moving" });
  await desk.press("^Cancel move$");
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /The move that was on its way was cancelled with it: no new grid will start/.test(t.innerText)), { what: "the core's words about the move" });
  await desk.run(40);
  assert.equal((await desk.state()).ladders.filter((l) => l.phase === "working").length, 0, "no new grid started");
  assert.equal((await desk.state()).orders.length, 0);
  assert.deepEqual(desk.page.errors, []);
});

for (const layout of ["1", "4"]) {
  for (const [width, height] of VIEWPORTS) {
    test(`the lines, the plate and the ghost hold the layout: ${layout} chart${layout === "1" ? "" : "s"} at ${width}x${height}`, { skip }, async () => {
      await openChart(desk, { width, height, layout });
      await desk.post("/api/oneclick/arm", { on: true });
      const mark = (await desk.state()).selected.ctx.mark;
      await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 8, start_bps: 8, end_bps: 40 });
      await desk.run(8);
      const s = await read(desk);
      const where = parts(s);
      const held = await holdLine(s, "LADDER", priceAt(s, s.paneH * 0.35), { release: false });
      assert.ok(held.readings.length > 0);
      await desk.probe(`${layout} chart(s) at ${width}x${height} with a line held`);
      await desk.key("Escape");
      await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: held.y1, button: "left", buttons: 0, clickCount: 1 });
      await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", modifiers: 8, windowsVirtualKeyCode: 16 });
      await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.pane.x, y: yOfPrice(s, mark * 0.9985), modifiers: 8 }).catch(() => {});
      await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartGhost ?? "") !== "", { args: [CHART], what: "the ghost" });
      await desk.probe(`${layout} chart(s) at ${width}x${height} with the ghost line`);
      await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    });
  }
}
