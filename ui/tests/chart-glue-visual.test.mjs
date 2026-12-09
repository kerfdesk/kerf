// Trading on the chart without a hitch, measured in headless Chrome on the sandbox. The lines of the desk (the position's
// entry, its stop and take-profit, a resting buy, a scaled grid) stay glued to their prices through every frame of a pan, a
// wheel zoom, an axis drag, a double click and a held line, at device pixel ratios 1, 1.25 and 1.5: the chart counts the frames
// it draws and keeps the worst distance of a line from where the candles' own scale puts its price. A line is taken hold of
// within 6 px of its body and 8 px at its grip, exactly where it is drawn, at every ratio; the cursor says what a press will
// do; the plate of a held line says its price, its P&L after fees and its R:R at every move of the pointer, one frame later
// and without a gap; Esc puts the line back and sends nothing, and the release sends exactly one move.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { CHART, barAt, doubleClick, drag, parts, wheel } from "./chart-drive.mjs";
import { calibrate, cursor, emptyY, frameNow, glue, hover, lineRows, lineY, moveHeld, moves, movesIn, openLevels, platesSeen, press, prices, read, recordFrames, release } from "./chart-lab.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-glue");
});

after(async () => {
  await desk?.stop();
});

const RATIOS = [1, 1.25, 1.5];
const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);

/** At rest every line the desk drew is on the straight line its price makes with the entry and the take-profit (a scale read from the lines themselves). */
async function linesStand(facts, what, { loose = false } = {}) {
  const scale = await calibrate(desk, facts);
  // a scale set by hand may have pushed a line off the chart (it is an arrow tag at the edge then): only what is on the chart is read
  if (!scale && loose) return;
  assert.ok(scale, `${what}: the entry and the take-profit are on the chart`);
  const want = prices(facts);
  for (const name of ["SL", "BUY"]) {
    const y = await lineY(desk, name);
    if (y == null && loose) continue;
    assert.ok(y != null, `${what}: the chart has a ${name} line`);
    near(y, scale.yOf(want[name]), 1.6, `${what}: the ${name} line stands at its price`);
  }
  if (facts.grid && (await lineY(desk, "LADDER #" + facts.grid + " START")) != null) {
    const levels = (await desk.state()).ladders.find((l) => l.id === facts.grid).levels.map((level) => Number(level.px));
    const y = await lineY(desk, "LADDER #" + facts.grid + " START");
    near(y, scale.yOf(Math.max(...levels)), 1.6, `${what}: the grid's near end stands at its price`);
  }
}

/** After a gesture: it drew frames, and no line of any of them was away from its price. */
async function stayedGlued(before, what, frames = 6) {
  const now = await glue(desk);
  assert.ok(now.frames >= before.frames + frames, `${what}: the chart drew frames (${before.frames} -> ${now.frames})`);
  assert.equal(now.worst, 0, `${what}: no line was drawn away from its price in any of ${now.frames} frames (worst ${now.worst}px)`);
  return now;
}

for (const scale of RATIOS) {
  test(`no frame of a pan, a wheel zoom, an axis drag, a double click or a held line draws a line away from its price: device pixel ratio ${scale}`, { skip }, async () => {
    const facts = await openLevels(desk, { scale });
    assert.equal(await desk.page.evaluate(() => window.devicePixelRatio), scale);
    await linesStand(facts, "at rest");
    let s = await read(desk);
    let where = parts(s);
    // the pane is short: a press for the chart is made where no line is within reach
    const free = { x: where.pane.x, y: await emptyY(desk) };
    let mark = await glue(desk);

    // a drag of the empty pane: sideways and up and down at once
    await drag(desk, free, { x: free.x + 140, y: free.y + 20 }, 14);
    const panned = await read(desk);
    assert.ok(Math.abs(panned.offset - s.offset) > 1, "the candles moved with the drag");
    mark = await stayedGlued(mark, "a pan");
    await linesStand(facts, "after the pan");

    // the wheel zooms the time around the pointer: at the left, at the right, in and out
    s = await read(desk);
    for (const [fraction, delta] of [[0.2, -120], [0.2, -120], [0.8, 120], [0.8, 240]]) await wheel(desk, s.left + s.paneW * fraction, free.y, delta);
    assert.ok(Math.abs((await read(desk)).spacing - s.spacing) > 0.2, "the bars changed width");
    mark = await stayedGlued(mark, "a wheel zoom");
    await linesStand(facts, "after the zoom");

    // the price axis scales, the time axis scales sideways
    s = await read(desk);
    where = parts(s);
    await drag(desk, where.axis, { x: where.axis.x, y: where.axis.y - 70 }, 14);
    assert.equal((await read(desk)).scale, "manual", "the price scale is manual after an axis drag");
    mark = await stayedGlued(mark, "a price axis drag");
    await linesStand(facts, "after the axis drag", { loose: true });
    s = await read(desk);
    await drag(desk, parts(s).time, { x: parts(s).time.x - 90, y: parts(s).time.y }, 14);
    mark = await stayedGlued(mark, "a time axis drag");

    // a double click is Auto at once
    s = await read(desk);
    await doubleClick(desk, parts(s).pane.x, await emptyY(desk));
    await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartScale === "auto", { args: [CHART], what: "Auto" });
    mark = await stayedGlued(mark, "a double click to Auto", 1);
    await linesStand(facts, "after Auto");

    // a held line follows the pointer; the other lines do not leave their prices while it is held
    s = await read(desk);
    const x = s.left + s.paneW * 0.45;
    const y0 = await lineY(desk, "SL");
    await hover(desk, x, y0);
    await press(desk, x, y0);
    for (let k = 1; k <= 12; k += 1) {
      await moveHeld(desk, x, y0 + k * 3);
      await desk.frame();
    }
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: "the plate of the held line" });
    mark = await stayedGlued(mark, "a held line");
    const ruler = await calibrate(desk, facts);
    near(await lineY(desk, "BUY"), ruler.yOf(prices(facts).BUY), 1.6, "the resting buy stays where its price is while the stop is held");
    await desk.key("Escape");
    await release(desk, x, y0 + 36);
    assert.deepEqual(await moves(desk), [], "Esc: nothing was sent");
    assert.deepEqual(desk.page.errors, []);
  });
}

for (const scale of RATIOS) {
  test(`a line is taken hold of within 6 px of its body and 8 px at its grip, exactly where it is drawn, and the cursor says so: device pixel ratio ${scale}`, { skip }, async () => {
    const facts = await openLevels(desk, { scale, grid: false });
    const s = await read(desk);
    const body = s.left + s.paneW * 0.4;
    const grip = s.left + s.paneW - 12;
    // each of these stands more than 20 px from any other line, so the reach of one is not the reach of two
    for (const name of ["TP", "SL", "BUY"]) {
      const at = await lineY(desk, name);
      // on the line, and at the reach of its body: the cursor is the line's
      for (const off of [0, -5.5, 5.5]) {
        await hover(desk, body, at + off);
        await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCursor === "row-resize", { args: [CHART], what: `${name} taken ${off}px from its body` });
      }
      // past it, the pane is the chart's: no cursor of a line
      for (const off of [-8, 8, -14]) {
        await hover(desk, body, at + off);
        await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartCursor ?? "") !== "row-resize", { args: [CHART], what: `${name} left alone ${off}px from its body` });
      }
      // at the grip next to the axis the reach is wider
      for (const off of [-7.5, 7.5]) {
        await hover(desk, grip, at + off);
        await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCursor === "row-resize", { args: [CHART], what: `${name} taken ${off}px from its grip` });
      }
      await hover(desk, grip, at + 11);
      await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartCursor ?? "") !== "row-resize", { args: [CHART], what: `${name} left alone 11px from its grip` });
    }
    // the line is drawn where the hit is: the press at the price of the stop, on the scale the other lines make, takes it
    const aim = (await calibrate(desk, facts)).yOf(prices(facts).SL);
    await hover(desk, body, aim);
    assert.equal(await cursor(desk), "row-resize", "the stop is taken at the y its price has on the scale of the other lines");
    // the empty pane has the plain cursor
    await hover(desk, body, s.top + 6);
    assert.equal(await cursor(desk), "", "the empty chart: no cursor of a line");
    // zoomed: the price axis dragged narrows the range, the lines go to other places, and the hit goes with them
    const axis = parts(await read(desk)).axis;
    await drag(desk, axis, { x: axis.x, y: axis.y - 40 }, 10);
    const zoomed = await read(desk);
    assert.equal(zoomed.scale, "manual");
    const onChart = [];
    for (const name of ["TP", "SL", "BUY"]) {
      const at = await lineY(desk, name);
      if (at == null || at < zoomed.top + 8 || at > zoomed.top + zoomed.paneH * 0.7) continue;
      // a line within 20 px of another is not asked about: the reach of one would be the reach of two
      const others = (await lineRows(desk)).filter(([text]) => !(text === name || text.startsWith(name))).map(([, y]) => zoomed.top + y);
      if (others.some((y) => Math.abs(y - at) < 20)) continue;
      onChart.push(name);
      for (const off of [0, -5.5, 5.5]) {
        await hover(desk, body, at + off);
        await desk.page.waitFor((selector) => document.querySelector(selector).dataset.chartCursor === "row-resize", { args: [CHART], what: `${name} taken ${off}px from its body after the zoom` });
      }
      await hover(desk, body, at + 9);
      await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartCursor ?? "") !== "row-resize", { args: [CHART], what: `${name} left alone 9px from its body after the zoom` });
    }
    assert.ok(onChart.length >= 1, "a line is still on the zoomed chart");
    assert.deepEqual(desk.page.errors, []);
  });
}

test("the plate of a held line says price, P&L after fees and R:R at every move of the pointer, one frame later and without a gap; the release sends exactly one move", { skip }, async () => {
  const facts = await openLevels(desk, { grid: false });
  await desk.clearRequests();
  const want = prices(facts);
  const { position } = facts;
  const szi = Number(position.szi);
  await recordFrames(desk);
  const s = await read(desk);
  const x = s.left + s.paneW * 0.45;
  const y0 = await lineY(desk, "SL");
  await hover(desk, x, y0);
  await press(desk, x, y0);
  const scale = await calibrate(desk, facts);
  const lag = [];
  const sending = [];
  const seen = [];
  // the stop is near the bottom of the price area on this chart: it is taken up toward the entry, and back a little
  for (let k = 1; k <= 10; k += 1) {
    const y = y0 - (k <= 6 ? k * 4 : (12 - k) * 4);
    const before = await frameNow(desk);
    const count = (await platesSeen(desk)).length;
    const arrived = (await movesIn(desk)).length;
    await moveHeld(desk, x, y);
    await desk.page.waitFor((n) => window.__plates.length > n, { args: [count], what: `the plate to change at move ${k}`, timeout: 4000 });
    const [frame, text] = (await platesSeen(desk))[count];
    const at = (await movesIn(desk))[arrived];
    assert.equal(typeof at, "number", `move ${k} reached the page`);
    // from the frame the move reached the page in, not from the one the test asked in: the frames that pass while the test sends
    // the move are the machine's (0 to 2 of them, more on a slow one), and on a loaded machine they made a fourth frame of the old
    // limit of three, once in a whole run (v1.2.2). The page's own lag is one frame at any speed (measured with its processor
    // slowed 1, 3 and 5 times), so the limit on it is two: tighter than the three that had the sending inside.
    lag.push(frame - at);
    sending.push(at - before);
    seen.push({ y, text });
  }
  assert.ok(Math.max(...lag) <= 2, `the plate follows each move within 2 frames of the page: ${lag.join(",")} (the test took ${sending.join(",")} frames to send each)`);
  const all = await platesSeen(desk);
  assert.ok(all.every(([, text]) => text !== ""), "the plate never goes out while the line is held: no flicker");
  // the numbers of every plate are the pointer's: price on the tick grid, P&L after fees, the trade's R:R with the stop there
  const rr = (px) => {
    const risk = position.entry_px - px;
    const reward = want.TP - position.entry_px;
    if (!(reward > 0)) return "—";
    if (!(risk > 1e-9)) return "risk-free";
    const ratio = reward / risk;
    return `1:${ratio >= 100 ? "99+" : ratio >= 10 ? ratio.toFixed(0) : ratio >= 1 ? ratio.toFixed(1) : ratio.toFixed(2)}`;
  };
  for (const { y, text } of seen) {
    const parts = text.split(" | ");
    assert.match(parts[0], /^SL [\d.,]+$/, text);
    const px = Number(parts[0].slice(3).replace(/,/g, ""));
    // the stop was grabbed on its line, so the pointer's y is the stop's own: the price at it, on the scale of the lines nobody holds
    near(px, scale.priceAt(y), 0.012, `the price on the plate is the pointer's (y ${y})`);
    const pnl = Number(/PnL ([+-])\$([\d.,]+) after fees/.exec(parts[3])?.slice(1).join("").replace(/,/g, ""));
    near(pnl, (px - position.entry_px) * szi, Math.abs(px * szi) * 0.001 + 0.02, `the P&L on the plate is the move of the stop against the entry, less fees (y ${y})`);
    assert.equal(parts[4], `R:R ${rr(px)}`, `the R:R on the plate (y ${y})`);
  }
  assert.equal((await moves(desk)).length, 0, "held: nothing sent");
  await release(desk, x, seen.at(-1).y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move of the stop" });
  const sent = await moves(desk);
  assert.equal(sent.length, 1, "the release sends exactly one move");
  assert.equal(sent[0].body.kind, "sl");
  near(sent[0].body.px, Number(seen.at(-1).text.split(" | ")[0].slice(3).replace(/,/g, "")), 0.0021, "to the price the plate said");
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate to go once the line is let go" });
  assert.deepEqual(desk.page.errors, []);
});

test("a held line of a scaled grid, a take-profit and a resting buy says its own readings at every move, and Esc puts each back where it was and sends nothing", { skip }, async () => {
  const facts = await openLevels(desk);
  await desk.clearRequests();
  const kinds = [
    ["LADDER", /^LADDER #\d+ START [\d.,]+ - [\d.,]+ \| 5 levels \| total \$[\d.,]+ \| nearest -[\d.]+%$/],
    ["TP", /^TP [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| \+[\d.]+ bps \/ \+[\d.]+% from last \| PnL \+\$[\d.,]+ after fees \| R:R 1:[\d.]+ \| moved [-+][\d.]+ bps$/],
    ["BUY $", /^BUY [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| -[\d.]+ bps \/ -[\d.]+% from last \| \$[\d.,]+ · fee \$[\d.,]+ · avg [\d.,]+ · pos [\d.]+ \| moved [-+][\d.]+ bps$/],
  ];
  void facts;
  for (const [name, shape] of kinds) {
    const s = await read(desk);
    const x = s.left + s.paneW * 0.4;
    const y0 = await lineY(desk, name);
    assert.ok(y0 != null, `the chart has a ${name} line`);
    await recordFrames(desk);
    await hover(desk, x, y0);
    await press(desk, x, y0);
    const texts = new Set();
    for (let k = 1; k <= 6; k += 1) {
      const count = (await platesSeen(desk)).length;
      await moveHeld(desk, x, y0 + k * 5);
      await desk.page.waitFor((n) => window.__plates.length > n, { args: [count], what: `the plate of ${name} at move ${k}`, timeout: 4000 });
      const text = (await platesSeen(desk))[count][1];
      assert.match(text, shape, `${name}: ${text}`);
      texts.add(text);
    }
    assert.equal(texts.size, 6, `${name}: every move has readings of its own`);
    await desk.key("Escape");
    await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate to go" });
    await release(desk, x, y0 + 30);
    await desk.run(2);
    near(await lineY(desk, name), y0, 1.2, `${name} is back where it was`);
  }
  assert.deepEqual(await moves(desk), [], "Esc sent nothing");
  assert.deepEqual(await desk.requests("/api/ladder/move"), [], "nor did it move a grid");
  assert.deepEqual(desk.page.errors, []);
});

test("a sideways wheel and a Shift wheel pan the time and leave every line at its price", { skip }, async () => {
  const facts = await openLevels(desk);
  const s = await read(desk);
  const where = parts(s);
  // a sideways wheel and a shift wheel pan in time; the lines hold their prices
  await wheel(desk, where.pane.x, where.pane.y, 0, { deltaX: 120 });
  await wheel(desk, where.pane.x, where.pane.y, 120, { modifiers: 8 });
  const after = await read(desk);
  assert.ok(Math.abs(barAt(after, after.paneW / 2) - barAt(s, s.paneW / 2)) > 0.5, "the time moved");
  await linesStand(facts, "after the sideways wheel");
  assert.deepEqual(desk.page.errors, []);
});
