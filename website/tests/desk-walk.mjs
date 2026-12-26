// The sandbox walked as a visitor walks it, over the site's own host (see site-audit.test.mjs): what the desk was rebuilt with, each on the
// simulated market and under the real policy. The chart moved like TradingView's (drag, wheel at the cursor, the axes, a double click for Auto,
// the scale bar, the card of the gestures) and traded on (Shift+Click, an order line dragged with its plate, a stop and a take-profit with their
// P&L after fees, a scaled grid shifted); the partial closes and Chase Exit; the order ticket (its groups, the summary above the one action in the colour of
// its side, the close buttons only where they belong, the 1-click chip, the CHASING tag of a working order); the Tilt Guard (set, its head-room a row of Desk
// Health and a chip of the top bar once it needs the eye, a simulated losing trade locks, the top bar counts down, a close still works); the command palette (a market, a timeframe, a workspace,
// a Setup tab, the rows that ask first or say why they cannot run); the free workspace (a panel dragged to split, a divider dragged, maximise,
// + Panel, a preset, Save Layout As and it is listed); Setup in its five tabs with the search, Basic and Advanced and the hotkey editor
// recording a key; Account & Mode as three steps on the preset Simulated account (no wallet), where every way to a wallet or to LIVE (Setup's own
// button, the header's LIVE, the palette) opens the one lockdown modal with the download and changes nothing; and the X-Ray tape (a badge and a size bar on each line) with the Whale Dossier
// that a line opens.
//
// The page's clock is held (`frozen=1`) and run by the walk, so a price does not move between a read and a click. Every request, policy
// violation and console error of the walk is counted by the audit that calls it. Not a test file itself.
import assert from "node:assert/strict";
import { CHART, doubleClick, drag, modClick, parts, priceAt, read, wheel } from "../../ui/tests/chart-drive.mjs";
import { Desk, sleep } from "../../ui/tests/desk-page.mjs";
import { press as pressKey } from "../../ui/tests/key-press.mjs";
// what the desk says in words, read from the desk's own modules: the walk checks the page against them, it does not copy them
import { ACTIONS } from "../../ui/src/hotkeyCatalog.ts";
import { mainLabel, STEP_TITLES } from "../../ui/src/setupSteps.ts";
import { ACTION_WORDS } from "../../ui/src/xrayTape.ts";

const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} is not within ${eps} of ${b}`);
/** the page's y of a price (the inverse of `priceAt`), from what the chart published */
const yOfPrice = (s, px) => s.top + s.paneH * 0.07 + ((s.to - px) / (s.to - s.from)) * (s.paneH * 0.66 - 1);

/** Everything the walk shows, in order. `origin` is the host's address; the page is open on /demo with the clock held. */
export async function walkTheDesk(page, origin) {
  const desk = new Desk({ url: origin }, page, async () => {});
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await desk.run(8);
  const done = [];
  const step = async (name, fn) => {
    await fn(desk);
    // nothing the simulated core refused, nothing logged
    assert.deepEqual(page.errors, [], `${name}: no console error`);
    done.push(name);
  };
  await step("chart navigation", chartNavigation);
  await step("trading on the chart", tradingOnTheChart);
  await step("partial closes and Chase Exit", partialCloses);
  await step("the order ticket", orderTicket);
  await step("Tilt Guard", tiltGuard);
  await step("the command palette", commandPalette);
  await step("the workspace", workspace);
  await step("Setup", setup);
  await step("the Setup wizard", setupWizard);
  await step("the Whale Dossier", dossier);
  return done;
}

// ---------------------------------------------------------------------------------------------
// the chart

async function showChart(desk) {
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((n) => document.querySelectorAll("main [data-axis-rows]").length >= n && [...document.querySelectorAll("main [data-axis-rows]")].every((w) => w.dataset.chartPaneSize), { args: [1], what: "the chart" });
  await desk.run(4);
}

const scaleButton = (desk, name) => desk.page.click((n) => document.querySelectorAll(`main [data-axis-rows] [data-chart-scale-button="${n}"]`)[0], name);
const waitScale = (desk, value) => desk.page.waitFor((v) => document.querySelectorAll("main [data-axis-rows]")[0]?.dataset.chartScale === v, { args: [value], what: `the scale to be ${value}` });

async function chartNavigation(desk) {
  await showChart(desk);
  // the card of the four gestures comes the first time a chart is shown, and goes on Got it
  assert.ok(await desk.exists("[data-chart-hint]"), "the first-run card of the gestures");
  const hint = await desk.text("[data-chart-hint]");
  for (const gesture of ["Drag", "wheel", "axis", "double"]) assert.match(hint, new RegExp(gesture, "i"), `the card names ${gesture}`);
  await desk.press("^Got it$", "[data-chart-hint]");
  await desk.page.waitFor(() => !document.querySelector("[data-chart-hint]"), { what: "the card to go" });
  let s = await read(desk);
  assert.deepEqual([s.scale, s.lock], ["auto", "off"], "a chart never moved is on Auto");
  const where = parts(s);
  const start = s;
  // a drag sideways pans the time axis 1:1 and keeps Auto
  await drag(desk, where.pane, { x: where.pane.x + 120, y: where.pane.y });
  s = await read(desk);
  assert.equal(s.scale, "auto", "a horizontal drag keeps Auto");
  near(s.offset, start.offset - 120 / start.spacing, 0.05, "the chart follows the pointer by 120 px");
  // a drag up and down pans the price, and the scale turns manual
  const before = await read(desk);
  await drag(desk, where.pane, { x: where.pane.x - 40, y: where.pane.y + 36 });
  s = await read(desk);
  assert.equal(s.scale, "manual", "the first vertical move turns the scale manual");
  assert.ok(s.from > before.from, "a drag down shows higher prices");
  near(priceAt(s, where.pane.y + 36 - s.top), priceAt(before, where.pane.y - before.top), (before.to - before.from) * 0.03, "the price under the press stays under the pointer");
  // a double click on the empty pane is Auto at once
  await doubleClick(desk, where.pane.x, where.pane.y);
  await waitScale(desk, "auto");
  // the wheel zooms the time around the bar under the cursor
  s = await read(desk);
  const at = { x: s.left + s.paneW * 0.2, y: where.pane.y };
  const was = await read(desk);
  await wheel(desk, at.x, at.y, -120);
  const zoomed = await read(desk);
  assert.ok(zoomed.spacing > was.spacing * 1.05, `the bars grow: ${was.spacing} -> ${zoomed.spacing}`);
  const barAtX = (c, x) => c.offset - (c.paneW - 1 - (x - c.left)) / c.spacing;
  near(barAtX(zoomed, at.x), barAtX(was, at.x), 0.1, "the bar under the cursor stays under it");
  assert.equal(zoomed.scale, "auto", "a time zoom does not touch the price scale");
  // Ctrl+wheel zooms the price, and a drag on the price axis stretches the scale; a double click on the axis is Auto
  const priced = await read(desk);
  await wheel(desk, where.pane.x, priced.top + priced.paneH * 0.3, -120, { modifiers: 2 });
  s = await read(desk);
  assert.equal(s.scale, "manual");
  assert.ok(s.to - s.from < (priced.to - priced.from) * 0.95, "the range narrows");
  const stretched = await read(desk);
  await drag(desk, where.axis, { x: where.axis.x, y: where.axis.y + 50 });
  s = await read(desk);
  assert.notEqual(s.to - s.from, stretched.to - stretched.from, "a drag on the price axis changes the scale");
  await doubleClick(desk, where.axis.x, where.axis.y);
  await waitScale(desk, "auto");
  // the time axis is dragged too
  const timed = await read(desk);
  await drag(desk, where.time, { x: where.time.x - 80, y: where.time.y });
  s = await read(desk);
  assert.notEqual(s.spacing, timed.spacing, "a drag on the time axis zooms the time");
  // the scale bar: Fit, Lock, Reset, Auto
  await scaleButton(desk, "fit");
  await waitScale(desk, "manual");
  await scaleButton(desk, "auto");
  await waitScale(desk, "auto");
  await scaleButton(desk, "lock");
  await desk.page.waitFor(() => document.querySelectorAll("main [data-axis-rows]")[0]?.dataset.chartLock === "on", { what: "the lock" });
  await scaleButton(desk, "lock");
  await desk.page.waitFor(() => document.querySelectorAll("main [data-axis-rows]")[0]?.dataset.chartLock === "off", { what: "unlocked" });
  await wheel(desk, where.pane.x, where.pane.y, -120);
  await scaleButton(desk, "reset");
  await waitScale(desk, "auto");
  s = await read(desk);
  near(s.offset, 3, 0.2, "Reset puts the newest bar three bars from the right edge");
}

// ---------------------------------------------------------------------------------------------
// trading on the chart

const lineY = (desk, name) =>
  desk.page.evaluate(
    (selector, label) => {
      const wrap = document.querySelector(selector);
      const row = JSON.parse(wrap.dataset.chartLineRows ?? "[]").find(([text]) => text === label || text.startsWith(label));
      return row ? wrap.getBoundingClientRect().top + row[1] : null;
    },
    CHART,
    name,
  );
const lineNames = (desk) => desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartLineRows ?? "[]").map(([text]) => text), CHART);
const plateOf = (desk) => desk.page.evaluate((selector) => document.querySelector(selector).dataset.chartPlate ?? "", CHART);

/** A press on a line by its body, steps `by` pixels, and the readings of the plate while it is held (released when asked). */
async function holdLine(desk, name, { by, release = true }) {
  const s = await read(desk);
  const x = s.left + s.paneW * 0.45;
  const y0 = await lineY(desk, name);
  assert.ok(y0 != null, `no line ${name}: ${await lineNames(desk)}`);
  const y1 = y0 + by;
  const { page } = desk;
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 }).catch(() => {});
  await sleep(50);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y: y0, button: "left", buttons: 1, clickCount: 1 });
  for (let k = 1; k <= 8; k += 1) {
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 + ((y1 - y0) * k) / 8, button: "left", buttons: 1 });
    await sleep(15);
  }
  await page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: `the plate of ${name}` });
  const readings = await plateOf(desk);
  if (release) await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.frame();
  return { readings, x, y1 };
}

async function tradingOnTheChart(desk) {
  await showChart(desk);
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
  const last = (await desk.state()).selected.ctx.mark;
  let s = await read(desk);
  const where = parts(s);
  // Shift+Click places a limit on the passive side at the clicked price, with the Smart Maker form's size
  await desk.clearRequests();
  await modClick(desk, where.pane.x, yOfPrice(s, last * 0.9994), 8);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/order" && r.ok), { what: "the order of Shift+Click" });
  const [order] = await desk.requests("/api/oneclick/order");
  assert.equal(order.body.is_buy, true, "below the last price: a buy");
  assert.equal(order.body.usd, 1000, "the size of the Smart Maker form");
  near(order.body.px, last * 0.9994, 0.02 * last * 0.001 + 0.02, "the clicked price");
  await desk.run(2);
  // the order's line is dragged by its body: the plate says price, size, distance, for an opening order its notional and fee, and the move in bps (v1.1); Esc lets go; the release sends the move
  const name = (await lineNames(desk)).find((n) => n.startsWith("BUY $"));
  assert.ok(name, `the order has a line: ${await lineNames(desk)}`);
  await desk.clearRequests();
  let held = await holdLine(desk, name, { by: 14, release: false });
  assert.match(held.readings, /^BUY [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| -[\d.]+ bps \/ -[\d.]+% from last \| \$[\d.,]+ · fee \$[\d.]+ \| moved -[\d.]+ bps$/, held.readings);
  await desk.key("Escape");
  await desk.page.waitFor((selector) => !document.querySelector(selector).dataset.chartPlate, { args: [CHART], what: "the plate gone" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: held.x, y: held.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.run(2);
  assert.equal((await desk.requests("/api/orders/move")).length, 0, "Esc: nothing was sent");
  held = await holdLine(desk, name, { by: 14 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.ok), { what: "the move of the order" });
  assert.equal((await desk.requests("/api/orders/move"))[0].body.kind, "limit");
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  // a position with a stop and a take-profit: their lines say what they would realize after fees
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1000 });
  await desk.run(6);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.4, tp_pct: 0.4 });
  await desk.run(6);
  assert.ok((await lineNames(desk)).some((n) => n.startsWith("SL")) && (await lineNames(desk)).some((n) => n.startsWith("TP")), `the stop and the take-profit have lines: ${await lineNames(desk)}`);
  await desk.clearRequests();
  const stop = await holdLine(desk, "SL", { by: 12, release: false });
  // the plate of a stop or a take-profit ends with the trade's reward against its risk, with this line where it is held
  assert.match(stop.readings, /^SL [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| -[\d.]+ bps \/ -[\d.]+% from last \| PnL -\$[\d.,]+ after fees \| R:R (1:[\d.]+\+?|—|risk-free) \| moved [+-][\d.]+ bps$/, stop.readings);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: stop.x, y: stop.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.body.kind === "sl" && r.ok), { what: "the move of the stop" });
  await desk.run(4);
  const tp = await holdLine(desk, "TP", { by: -12, release: false });
  assert.match(tp.readings, /^TP [\d.,]+ \| [\d.,]+ · \$[\d.,]+ \| \+[\d.]+ bps \/ \+[\d.]+% from last \| PnL \+\$[\d.,]+ after fees \| R:R (1:[\d.]+\+?|—|risk-free) \| moved [+-][\d.]+ bps$/, tp.readings);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tp.x, y: tp.y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/orders/move" && r.body.kind === "tp" && r.ok), { what: "the move of the take-profit" });
  await desk.run(4);
  // a scaled grid: any level shifts the whole grid in parallel
  const mark = (await desk.state()).selected.ctx.mark;
  const started = await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 10, end_bps: 60, profile: "flat" });
  await desk.run(8);
  s = await read(desk);
  const levels = (await desk.state()).ladders.find((l) => l.id === started.id).levels.map((level) => Number(level.px));
  const middle = levels[2];
  const target = middle + (mark - levels[0]) * 0.35;
  // where the grid's levels are on the page is what the chart publishes (its line rows), not a guess from the pane's size: with the demo's R:R box on
  // the chart the pane is taller, and a guess nine pixels off would land on the stop 40 bps under the mark instead of on the grid
  const rows = await desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    return { top: wrap.getBoundingClientRect().top, rows: JSON.parse(wrap.dataset.chartLineRows ?? "[]") };
  }, CHART);
  const first = rows.rows.findIndex(([text]) => /^LADDER #\d+ START/.test(text));
  const end = rows.rows.findIndex(([text]) => /^LADDER #\d+ END/.test(text));
  assert.ok(first >= 0 && end === first + levels.length - 1, `the grid's lines: ${rows.rows.map(([text]) => text)}`);
  const yStart = rows.top + rows.rows[first][1];
  const yEnd = rows.top + rows.rows[end][1];
  const yOf = (px) => yStart + ((px - levels[0]) / (levels[levels.length - 1] - levels[0])) * (yEnd - yStart);
  const y0 = rows.top + rows.rows[first + 2][1];
  const y1 = yOf(target);
  const x = s.left + s.paneW * 0.4;
  await desk.clearRequests();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 }).catch(() => {});
  await sleep(50);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y: y0, button: "left", buttons: 1, clickCount: 1 });
  for (let k = 1; k <= 8; k += 1) {
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y0 + ((y1 - y0) * k) / 8, button: "left", buttons: 1 });
    await sleep(15);
  }
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector).dataset.chartPlate), { args: [CHART], what: "the plate of the grid" });
  assert.match(await plateOf(desk), /^GRID #\d+ [\d.,]+ - [\d.,]+ \| 5 levels \| total \$[\d.,]+ \| nearest -[\d.]+%$/);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y1, button: "left", buttons: 0, clickCount: 1 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ladder/move" && r.ok), { what: "the move of the grid" });
  const move = (await desk.requests("/api/ladder/move"))[0].body;
  near(move.end_px - levels[levels.length - 1], move.start_px - levels[0], 1e-6, "both bounds moved by the same delta");
  await desk.run(30);
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
}

// ---------------------------------------------------------------------------------------------
// positions: the partial closes and Chase Exit

// Close (the whole position) and 50 % are on the row; the other shares and Chase Exit are in the row's More popover (v1.2.3)
const tableGroup = (coin) => `section.panel tbody [data-close-shares="${coin}"]`;
// a Chase Exit that works says so on the row's bar (Cancel chase), beside the Close and 50 % group
const barGroup = (coin) => `section.panel tbody [data-close-cell="${coin}"]`;
// the popover of the row's three dots stands over the page, not in the table (v1.3)
const moreGroup = (coin) => `[data-more-menu="${coin}"]`;
async function openMore(desk, coin) {
  if (await desk.exists(moreGroup(coin))) return;
  await desk.page.click((c) => document.querySelector(`[data-more="${c}"]`), coin);
  await desk.page.waitFor((c) => document.querySelector(`[data-more-menu="${c}"]`) !== null, { args: [coin], what: "the More popover" });
}

async function partialCloses(desk) {
  // the Smart Maker page and the Positions tab of the bottom panel hold the buttons
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.bottomTab("^Positions");
  const size = async () => Math.abs(Number((await desk.state()).positions.find((p) => p.coin === "HYPE")?.szi ?? 0));
  assert.ok((await size()) > 0, "the long on HYPE from the chart's walk");
  const buttons = await desk.page.evaluate((group) => [...document.querySelector(group).querySelectorAll("button")].map((b) => b.textContent.trim()), tableGroup("HYPE"));
  assert.deepEqual(buttons, ["Close", "50%"], "the row: Close and 50 %");
  await openMore(desk, "HYPE");
  const folded = await desk.page.evaluate((group) => [...document.querySelector(group).querySelectorAll("button")].map((b) => b.textContent.trim()), moreGroup("HYPE"));
  assert.deepEqual(folded.slice(0, 2), ["25%", "75%"], "the popover: the other shares");
  assert.ok(folded.some((b) => /^Chase Exit/.test(b)), `Chase Exit is there: ${folded.join(" | ")}`);
  assert.ok(![...buttons, ...folded].some((b) => /^(Maker|Mkt|Chase)$/.test(b)), "one set of close buttons: no second row of percentages");
  // 1-click is unlocked: a share goes at once, at market, reduce-only
  await desk.clearRequests();
  const held = await size();
  await desk.dismissToasts();
  await openMore(desk, "HYPE");
  await desk.page.click((g) => document.querySelector(`${g} [data-close-share="0.25"]`), moreGroup("HYPE"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.ok), { what: "the 25% close" });
  assert.deepEqual((await desk.requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 0.25, maker: false });
  await desk.run(6);
  assert.ok((await size()) < held * 0.8, "a quarter of the position went");
  for (const [share, word] of [[0.5, "50%"], [0.75, "75%"]]) {
    await desk.clearRequests();
    const before = await size();
    assert.ok(before > 0, `something left to close ${word} of`);
    await desk.dismissToasts();
    if (share === 0.75) await openMore(desk, "HYPE");
    await desk.page.click((g, f) => document.querySelector(`${g} [data-close-share="${f}"]`), share === 0.75 ? moreGroup("HYPE") : tableGroup("HYPE"), share);
    await desk.page.waitFor((f) => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.body.fraction === f && r.ok), { args: [share], what: `the ${word} close` });
    assert.deepEqual((await desk.requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: share, maker: false });
    await desk.run(6);
    assert.ok((await size()) < before, `${word} of the position went`);
  }
  // a fresh position: Chase Exit follows the touch, reduce-only, and a position row that says it works
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 1500 });
  await desk.run(8);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "ETH"), { what: "a short on ETH" });
  await desk.clearRequests();
  await desk.dismissToasts();
  // Chase Exit is in the row's More popover; while it works the row's bar says Cancel chase
  await openMore(desk, "ETH");
  await desk.page.click((g) => document.querySelector(`${g} [data-chase-exit]`), moreGroup("ETH"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit" && r.ok), { what: "the Chase Exit" }).catch(async (error) => {
    throw new Error(`${error.message}: ${JSON.stringify(await desk.page.evaluate(() => ({ asked: window.__KERF_SANDBOX__.requests.map((r) => [r.path, r.ok, r.error]), dialogs: [...document.querySelectorAll('[role="dialog"]')].map((d) => d.innerText.slice(0, 120)), oneClick: window.__KERF_SANDBOX__.desk().state().one_click })))}`);
  });
  assert.deepEqual((await desk.requests("/api/positions/chase-exit"))[0].body, { coin: "ETH", fraction: 0.75 }, "Chase Exit starts with the share chosen last");
  await desk.page.waitFor((g) => document.querySelector(`${g} [data-chase-exit-cancel]`) !== null, { args: [barGroup("ETH")], what: "the row to say Chase Exit works" });
  assert.match(await desk.text(`${barGroup("ETH")} [data-chase-exit-cancel]`), /Cancel chase/i);
  // its task has the CHASE EXIT badge, reduce-only, LOCAL
  // The toast that says the exit started comes a frame after the row has changed, in the corner where the last row's buttons are: a
  // click there would only dismiss it. A person waits for it or clicks it away; so does the walk, until the button is what a click meets.
  await desk.page.waitFor(() => document.querySelector('[role="status"][aria-live] > div') !== null, { what: "the toast of the started exit", timeout: 3_000 }).catch(() => {});
  await desk.page.waitFor(
    (g) => {
      document.querySelectorAll('[role="status"][aria-live] > div').forEach((toast) => toast.click());
      const button = document.querySelector(`${g} [data-chase-exit-cancel]`);
      if (!button) return false;
      button.scrollIntoView({ block: "center", inline: "center" });
      const r = button.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return at === button || button.contains(at);
    },
    { args: [barGroup("ETH")], what: "the cancel button free of the toast" },
  );
  await desk.page.click((g) => document.querySelector(`${g} [data-chase-exit-cancel]`), barGroup("ETH"));
  await desk.page.waitFor((g) => document.querySelector(`${g} [data-chase-exit-cancel]`) === null, { args: [barGroup("ETH")], what: "the cancel button gone after the cancel" }).catch(async (error) => {
    // what the click met, when the button does not come back
    const seen = await desk.page.evaluate((g) => {
      const el = document.querySelector(`${g} [data-chase-exit-cancel]`);
      const r = el?.getBoundingClientRect();
      const at = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      return { asked: window.__KERF_SANDBOX__.requests.map((q) => [q.path, q.ok, q.error]), rect: r && [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], hit: at && `${at.tagName} ${at.textContent.trim().slice(0, 60)}`, viewport: [innerWidth, innerHeight] };
    }, barGroup("ETH"));
    throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
  });
  // Chase Exit is back in the More popover, and the +IOC fallback is a switch next to it, off
  await openMore(desk, "ETH");
  await desk.page.waitFor((g) => document.querySelector(`${g} [data-chase-exit]`) !== null, { args: [moreGroup("ETH")], what: "Chase Exit back in More after the cancel" });
  assert.equal(await desk.page.evaluate((g) => document.querySelector(`${g} [data-chase-fallback]`).getAttribute("aria-pressed"), moreGroup("ETH")), "false");
}

// ---------------------------------------------------------------------------------------------
// the order ticket: four groups, the summary above the one action, the close buttons where they belong

const TICKET_GROUPS = ["type", "size", "protection", "execution"];
const TICKET_SIZE = '[data-ticket-group="size"] input';

// v1.2.1: the one action is the colour of its side (solid emerald on a buy, solid red with white text on a sell), never the lime
const BUY = "rgb(33, 195, 146)";
const SELL = "rgb(200, 54, 66)";
const WHITE = "rgb(255, 255, 255)";

/** What the ticket's foot shows: the summary's three lines, the action's two, its colour, and where they stand. */
const ticketFoot = (desk) =>
  desk.page.evaluate(() => {
    const button = document.getElementById("maker-start");
    const summary = document.querySelector("[data-ticket-summary]");
    const panel = button.closest("section[data-ticket]").getBoundingClientRect();
    const b = button.getBoundingClientRect();
    const s = summary.getBoundingClientRect();
    const lines = Object.fromEntries([...summary.querySelectorAll("[data-summary]")].map((line) => [line.dataset.summary, line.innerText.replace(/\s+/g, " ").trim()]));
    return {
      lines,
      feesTitle: summary.querySelector('[data-summary="fees"]')?.title ?? "",
      order: button.querySelector("[data-action-order]")?.textContent.trim() ?? "",
      engine: button.querySelector("[data-action-engine]")?.textContent.trim() ?? "",
      together: Boolean(summary.closest("[data-ticket-foot]") && button.closest("[data-ticket-foot]")),
      summary: { top: s.top, bottom: s.bottom, height: s.height },
      button: { top: b.top, bottom: b.bottom, height: b.height },
      inside: b.top >= panel.top && b.bottom <= panel.bottom + 0.5 && b.bottom <= innerHeight,
      lime: button.closest("section[data-ticket]").querySelectorAll(".btn-lime").length,
      // the buttons of the ticket that wear a side's solid colour: the action alone
      // a sale wears the side token of its own since 1.3 (btn-side-sell: the same red in the KERF theme)
      sided: button.closest("section[data-ticket]").querySelectorAll(".btn-buy, .btn-sell, .btn-side-sell").length,
      side: button.classList.contains("btn-buy") ? "buy" : button.classList.contains("btn-sell") || button.classList.contains("btn-side-sell") ? "sell" : "",
      bg: getComputedStyle(button).backgroundColor,
      ink: getComputedStyle(button).color,
    };
  });

async function orderTicket(desk) {
  const { page } = desk;
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-summary]") !== null, { what: "the ticket" });
  await desk.dismissToasts();
  // the form reads top to bottom: what, how much, protection, how it is worked
  const groups = await page.evaluate(() => [...document.querySelectorAll("[data-ticket-group]")].map((group) => [group.dataset.ticketGroup, group.getBoundingClientRect().top]));
  assert.deepEqual(groups.map(([name]) => name), TICKET_GROUPS, "the groups of the ticket, in reading order");
  assert.ok(groups.every(([, top], i) => i === 0 || top > groups[i - 1][1]), "each group is under the one before it");
  // the summary is directly above the one action, both in the foot of the panel; the action is the ticket's one button in the colour of its side
  const rest = await ticketFoot(desk);
  assert.ok(rest.together, "the summary and the action are the same foot");
  assert.ok(rest.summary.bottom <= rest.button.top + 1, "the summary is above the action");
  assert.ok(rest.inside, "the action is fully on screen, inside its panel");
  assert.deepEqual([rest.side, rest.bg, rest.sided, rest.lime], ["buy", BUY, 1, 0], "the action is emerald on a buy, the ticket's one button of a side's colour, and none is lime");
  // v1.2.1: the action names the size, so the summary does not say it a second time: its lines are the margin, the risk and the fees
  assert.deepEqual(Object.keys(rest.lines).sort(), ["fees", "margin", "risk"], "the summary has its three lines: the size is the action's");
  assert.match(rest.lines.margin, /^\$[\d,.]+ at \d+x (cross|isolated)$/i);
  assert.match(rest.lines.fees, /^fees maker [\d.]+ bps, no KERF fee vs taker [\d.]+ bps → save \$[\d.,]+ \([\d.]+ bps\)$/i);
  assert.match(rest.feesTitle, /the fees are simulated in paper mode/, "the fee line says its fees are simulated");
  assert.match(rest.order, /^Buy [\d.,]+ [A-Z]+ · \$[\d,]+$/, "the action names what it sends");
  assert.equal(rest.engine, "Smart Maker");
  assert.equal(await desk.exists("[data-error-line]"), false, "no refusal at rest");
  // a new size and the other side: the margin and the action follow them, and neither the summary nor the action moves
  await desk.typeInto(TICKET_SIZE, "2500");
  await desk.run(2);
  let now = await ticketFoot(desk);
  assert.match(now.lines.margin, /^\$[\d,.]+ at \d+x (cross|isolated)$/i);
  assert.notEqual(now.lines.margin, rest.lines.margin, "the summary's margin follows the size");
  assert.match(now.order, /^Buy [\d.,]+ [A-Z]+ · \$2,500$/);
  await desk.press("^Sell / Short$", '[data-ticket-group="type"]');
  await desk.run(2);
  await desk.settled();
  now = await ticketFoot(desk);
  assert.deepEqual([now.side, now.bg, now.ink, now.sided, now.lime], ["sell", SELL, WHITE, 1, 0], "and red with white text on a sell");
  assert.match(now.order, /^Sell [\d.,]+ [A-Z]+ · \$2,500$/, "the action follows the side");
  assert.deepEqual([now.summary.height, now.button.top, now.button.height], [rest.summary.height, rest.button.top, rest.button.height], "the summary and the action stand where they stood");
  await desk.press("^Buy / Long$", '[data-ticket-group="type"]');
  // the action sends one request, with the size of the summary
  await desk.clearRequests();
  await page.click(() => document.getElementById("maker-start"));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start" && r.ok), { what: "the Smart Maker the action starts" });
  const started = await desk.requests("/api/chase/start");
  assert.equal(started.length, 1, "one press, one request");
  assert.deepEqual([started[0].body.coin, started[0].body.is_buy, started[0].body.usd], ["HYPE", true, 2500]);
  await page.waitFor(() => /Smart Maker #\d+ started: buy \$2,500 of HYPE/.test(document.body.innerText), { what: "a toast that says what started" });
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  await desk.typeInto(TICKET_SIZE, "1000");
  // the closes live in the order book card and the positions table, not in the ticket
  await desk.bottomTab("^Positions");
  const closes = await page.evaluate(() => ({
    ticket: document.querySelectorAll("section[data-ticket] [data-close-share]").length,
    book: document.querySelectorAll("[data-position-slot] [data-close-share]").length,
    table: document.querySelectorAll("section.panel tbody [data-close-share]").length,
  }));
  assert.equal(closes.ticket, 0, "the ticket has no close buttons");
  assert.ok(closes.book >= 1, `the order book card has the close of the position: ${closes.book}`);
  assert.ok(closes.table >= 2, `the positions table has Close and 50 %: ${closes.table}`);
  // the order book card: the imbalance bar with both shares, and the 1-click chip, which says what it does and takes a press
  const book = await page.evaluate(() => ({
    bar: document.querySelector("[data-obi-bar]")?.getAttribute("aria-label") ?? "",
    bid: document.querySelector("[data-obi-bid-text]")?.textContent ?? "",
    ask: document.querySelector("[data-obi-ask-text]")?.textContent ?? "",
    chip: document.querySelector("[data-one-click-chip]")?.textContent.trim() ?? "",
  }));
  assert.match(book.bar, /^Order book imbalance: bids \d+%, asks \d+%$/, "the imbalance bar reads both shares");
  assert.match(book.bid, /^\d+%$/);
  assert.match(book.ask, /^\d+%$/);
  assert.match(book.chip, /^1-CLICK ARMED · \$[\d.,]+[KM]?$/, "armed by the chart's walk: the chip says so and the size it sends");
  await page.click(() => document.querySelector("[data-one-click-chip]"));
  await page.waitFor(() => document.querySelector("[data-one-click-chip]")?.textContent.trim() === "1-CLICK OFF" && document.querySelector("[data-one-click-strip]")?.dataset.oneClickStrip === "off", { what: "1-click locked" });
  await page.click(() => document.querySelector("[data-one-click-chip]"));
  // the first press asks, and names the size the chip has said
  await page.waitFor(() => document.querySelector("[data-one-click-question]") !== null, { what: "the question before 1-click" });
  assert.ok((await desk.text("[data-one-click-question]")).includes(`will send ${book.chip.split(" · ")[1]}.`), await desk.text("[data-one-click-question]"));
  await page.click(() => [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.trim() === "Turn on"));
  await page.waitFor(() => /^1-CLICK ARMED/.test(document.querySelector("[data-one-click-chip]")?.textContent.trim() ?? ""), { what: "1-click armed again" });
  // an order that is moving with the touch says which side of the book it follows, in the task's card
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
  for (let i = 0; i < 20 && !(await desk.exists('[data-chasing-tag="bid"]')); i += 1) await desk.run(4);
  assert.equal(await desk.text('[data-chasing-tag="bid"]'), "CHASING BID", "the working Smart Maker says which side it follows");
  // the strip names the price once the order is on the book: it takes a few ticks after the card appears
  const placed = '[data-chase-strip]:not([data-chasing-px=""])';
  for (let i = 0; i < 20 && !(await desk.exists(placed)); i += 1) await desk.run(4);
  assert.match(await desk.text(placed), /^CHASING BID [\d.,]+ · re-quoted \d+x /, "with where it rests and how often it moved");
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
}

// ---------------------------------------------------------------------------------------------
// Tilt Guard

async function openSetup(desk) {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
}
async function closeSetup(desk) {
  await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
}
const goTab = async (desk, id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.frame();
};

async function tiltGuard(desk) {
  await openSetup(desk);
  await goTab(desk, "risk");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-tilt-mode]").dataset.tiltMode), "off", "off is where it starts");
  // Hard, a lock after one losing trade
  await desk.page.click(() => document.querySelector('[data-tilt-choice="hard"]'));
  await desk.page.click(() => document.querySelector('[data-tilt-limit="streak"] [role="switch"]'));
  await desk.typeInto('[data-tilt-limit="streak"] input[type="number"]', "1");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-tilt-save]"));
  // Setup is itself a modal dialog now (role="dialog", data-setup-panel): the question is the one dialog that is not Setup's own panel
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]:not([data-setup-panel])').length === 1, { what: "Hard asks once" });
  assert.match(await desk.page.evaluate(() => document.querySelector('[role="dialog"]:not([data-setup-panel])').innerText.replace(/\s+/g, " ")), /A hard lock cannot be lifted from the desk until it ends/i);
  await desk.press("^Turn on Hard$", '[role="dialog"]:not([data-setup-panel])');
  await desk.page.waitFor(() => document.querySelector("[data-tilt-mode]")?.dataset.tiltMode === "hard", { what: "Hard" });
  assert.equal((await desk.requests("/api/tilt/config"))[0].body.max_consecutive_losses, 1);
  await closeSetup(desk);
  // v1.2.1: before a lock the head-room the guard has left is a row of Desk Health & Guardrails (always: the losing streak against its limit, calm at none) and comes
  // into the top bar as a chip only while it needs the eye (amber from 60 % of a limit, red from 85 %): at 0 of 1 it is calm, so there is no chip yet, and no lock chip
  assert.equal(await desk.exists("[data-tilt-chip]"), false, "no lock yet");
  assert.equal(await desk.exists("header [data-tilt-room]"), false, "a calm head-room is not a chip of the bar");
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="tilt"]') !== null, { what: "the head-room of the Tilt Guard in Desk Health" });
  const room = await desk.page.evaluate(() => {
    const row = document.querySelector('[data-health-row="tilt"]');
    return { text: row.querySelector("[data-health-value]").textContent.replace(/\s+/g, " ").trim(), title: row.title, popover: row.closest('[role="dialog"]')?.getAttribute("aria-label") ?? null, button: row.querySelector("button") !== null };
  });
  assert.deepEqual([room.popover, room.button], ["Desk Health & Guardrails", true], "a row of Desk Health, with the button of its setting");
  // the long form, or the short one when the bar is at a compact level
  assert.match(room.text, /^(L )?0\/1$/, "the streak against its limit");
  assert.match(room.title, /^Tilt Guard \(hard\): the head-room before a lock\./);
  // the row's button opens the guard's settings, and a lock chip appears in the bar later
  await desk.page.click(() => document.querySelector('[data-health-row="tilt"] button'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && document.querySelector('[data-setup-tab-button="risk"]')?.getAttribute("aria-selected") === "true", { what: "Setup on Risk & Execution" });
  await closeSetup(desk);
  // the page's own control (it is no control of the desk): a simulated losing trade, and the guard counts it
  await desk.page.click(() => document.querySelector("[data-simulate-loss]"));
  await desk.run(4);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-tilt-chip]")), { what: "the lock on the top bar" });
  assert.equal(await desk.exists("[data-tilt-room]"), false, "the lock chip takes the head-room's place");
  const chip = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-tilt-chip]");
    return { kind: el.dataset.tiltChip, text: [...el.querySelectorAll("span")].find((x) => getComputedStyle(x).display !== "none")?.textContent.trim() ?? "", title: el.title };
  });
  assert.equal(chip.kind, "lock");
  assert.match(chip.text, /^(Tilt lock|Lock) (29:5\d|30:00)$/);
  assert.match(chip.title, /1 losing trade in a row/);
  assert.match(chip.title, /Closing stays available/);
  // it counts down by itself, from the lock's own end time
  const seconds = (text) => { const m = /(\d+):(\d\d)/.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
  await desk.page.waitFor((s) => { const m = /(\d+):(\d\d)/.exec(document.querySelector("[data-tilt-chip]")?.textContent ?? ""); return m && Number(m[1]) * 60 + Number(m[2]) < s; }, { args: [seconds(chip.text)], what: "the countdown to tick", timeout: 8000 });
  // the order forms say Locked with the reason; a close still works
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  const start = await desk.page.evaluate(() => { const b = document.getElementById("maker-start"); return b ? { text: b.textContent.trim(), disabled: b.disabled, title: b.title } : null; });
  assert.match(start.text, /^Locked \d+:\d\d$/);
  assert.equal(start.disabled, true);
  assert.match(start.title, /^Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)\. Closing positions, reduce-only orders and FLATTEN ALL stay available$/);
  await desk.bottomTab("^Positions");
  const refused = await desk.page.evaluate(() => {
    try {
      window.__KERF_SANDBOX__.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 500 });
      return null;
    } catch (error) {
      return error.message;
    }
  });
  assert.match(refused ?? "", /^Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)/, "a new entry is refused in the guard's words");
  assert.ok((await desk.state()).positions.some((p) => p.coin === "ETH" || p.coin === "HYPE"), "a position is still held");
  const coin = (await desk.state()).positions.find((p) => Number(p.szi) !== 0)?.coin;
  assert.ok(coin, "something to close");
  await desk.clearRequests();
  await desk.dismissToasts();
  await desk.page.click((g) => document.querySelector(`${g} [data-close-share="1"]`), tableGroup(coin));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.ok), { what: "a close while locked" });
  assert.equal((await desk.requests("/api/positions/close"))[0].body.fraction, 1, "closing goes through while the lock runs");
  await desk.run(6);
}

// ---------------------------------------------------------------------------------------------
// the command palette

async function commandPalette(desk) {
  // a market
  await desk.palette("sol");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => /^(market|select):?.*SOL|SOL/i.test(el.getAttribute("data-command") ?? "")), { what: "a market row" }).catch(() => {});
  let rows = await desk.paletteRows();
  const market = rows.find((r) => /^market:/i.test(r.id) && /SOL/.test(r.text));
  assert.ok(market, `a row for the market: ${rows.map((r) => r.id).join(", ")}`);
  await desk.key("Enter");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin === "SOL", { what: "SOL selected from the palette" });
  // a timeframe
  await desk.palette("4h");
  rows = await desk.paletteRows();
  assert.equal(rows[0].id, "chart:tf:4h", `the timeframe row first: ${rows.map((r) => r.id).join(", ")}`);
  await desk.key("Enter");
  await desk.page.waitFor(() => localStorage.getItem("kerf.candleInterval") === "4h", { what: "the chart on 4h" });
  await desk.palette("1m");
  await desk.key("Enter");
  await desk.page.waitFor(() => localStorage.getItem("kerf.candleInterval") === "1m", { what: "the chart back on 1m" });
  // a Setup tab
  await desk.palette("setup: hotkeys");
  rows = await desk.paletteRows();
  assert.ok(rows.some((r) => r.id === "setup:tab:hotkeys"), `a row for the Hotkeys tab: ${rows.map((r) => r.id).join(", ")}`);
  await desk.page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-command]")].find((el) => el.getAttribute("data-command") === "setup:tab:hotkeys").click());
  await desk.page.waitFor(() => document.querySelector('[data-setup-tab-button="hotkeys"]')?.getAttribute("aria-selected") === "true", { what: "Setup on the Hotkeys tab" });
  await closeSetup(desk);
  // a row that cannot run says why instead of vanishing: a Hard guard is not turned off from the palette
  await desk.palette("toggle tilt");
  rows = await desk.paletteRows();
  const toggle = rows.find((r) => r.id === "tilt-toggle");
  assert.ok(toggle, `a row for Toggle Tilt Guard: ${rows.map((r) => r.id).join(", ")}`);
  assert.equal(toggle.off, true, "it is off while the guard is Hard");
  assert.match(toggle.text, /Toggle Tilt Guard.*Tilt Guard is locked for \d+:\d\d more: the mode can be tightened, not loosened, until the lock ends/, "and the row says why");
  // a row that asks first: Flatten All opens its question and sends nothing until it is confirmed
  await desk.palette("flatten all");
  rows = await desk.paletteRows();
  assert.equal(rows[0].id, "flatten-all", `the Flatten All row first: ${rows.map((r) => r.id).join(", ")}`);
  assert.match(rows[0].text, /Flatten All.*asks first/, "the row says it asks first");
  await desk.clearRequests();
  await desk.key("Enter");
  await desk.page.waitFor(() => /Cancel the resting orders, then close (?:1 position|[2-9]\d* positions|1\d+ positions) with reduce-only orders\./.test(document.querySelector("[aria-modal=true]")?.innerText ?? ""), { what: "Flatten All's question" });
  await desk.press("^Cancel$", "[aria-modal=true]");
  await desk.page.waitFor(() => document.querySelector("[aria-modal=true]") === null, { what: "the question closed" });
  assert.deepEqual(await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /flatten/i.test(r.path)).map((r) => r.path)), [], "Cancel sent nothing");
  // a workspace: applying one is a command
  await desk.palette("clean");
  rows = await desk.paletteRows();
  assert.ok(rows.some((r) => r.id === "workspace:apply:Clean"), `a row for the Clean workspace: ${rows.map((r) => r.id).join(", ")}`);
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-workspace-name]")?.textContent.includes("Clean"), { what: "the Clean workspace" }).catch(() => {});
  assert.ok(await desk.exists("[data-workspace]"), "a free workspace of panels is on screen");
}

// ---------------------------------------------------------------------------------------------
// the free workspace (the Clean preset is on screen from the palette's walk)

const frames = (desk) =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-frame]")].map((f) => {
      const r = f.getBoundingClientRect();
      return { id: f.dataset.panelId, kind: f.dataset.panelKind, shown: getComputedStyle(f).display !== "none", maximised: f.hasAttribute("data-ws-maximised"), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    }),
  );
const centerOf = (desk, selector) =>
  desk.page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }, selector);
async function dragFrom(desk, from, to) {
  const { page } = desk;
  await page.mouse("mouseMoved", from.x, from.y);
  await page.mouse("mousePressed", from.x, from.y);
  for (let i = 1; i <= 8; i += 1) {
    await page.mouse("mouseMoved", from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8, 1);
    await sleep(20);
  }
  await page.mouse("mouseReleased", to.x, to.y);
  await desk.frame();
}

async function workspace(desk) {
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length >= 4, { what: "the panels of the preset" });
  const kinds = (await frames(desk)).map((f) => f.id);
  assert.ok(kinds.includes("chart") && kinds.includes("order"), `the preset has a chart and an order entry: ${kinds}`);
  // a panel dragged by its tab to the left edge of the chart splits the screen there
  const before = await frames(desk);
  const chart = before.find((f) => f.id === "chart");
  await dragFrom(desk, await centerOf(desk, '[data-ws-tab="order"]'), { x: chart.x + 40, y: chart.y + chart.h / 2 });
  await sleep(450);
  const after = await frames(desk);
  assert.equal(after.length, before.length, "no panel lost");
  const order = after.find((f) => f.id === "order");
  const moved = after.find((f) => f.id === "chart");
  assert.ok(order.x + order.w <= moved.x + 1, "the order entry is left of the chart");
  // a divider is dragged: the two panels follow, the rest do not move
  const widths = async () => (await frames(desk)).map((f) => [f.id, f.w]);
  const bar = await desk.page.evaluate(() => {
    const d = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')][0];
    const r = d.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const w0 = await widths();
  await dragFrom(desk, bar, { x: bar.x + 60, y: bar.y });
  await sleep(450);
  assert.notDeepEqual(await widths(), w0, "a divider moved two panels");
  // maximise by the button and back
  const box = await desk.page.evaluate(() => { const r = document.querySelector("[data-workspace]").getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
  await desk.page.click((s) => document.querySelector(s), '[data-ws-frame] [data-ws-btn="maximise"][aria-label="Maximise Chart"]');
  await desk.frame();
  const full = (await frames(desk)).find((f) => f.maximised);
  assert.equal(full.id, "chart");
  assert.ok(Math.abs(full.w - box.w) <= 2 && Math.abs(full.h - box.h) <= 2, "it fills the workspace");
  await desk.page.click((s) => document.querySelector(s), '[data-ws-btn="maximise"][aria-label="Restore Chart"]');
  await desk.frame();
  assert.equal((await frames(desk)).filter((f) => f.maximised).length, 0, "restored");
  // + Panel adds one that is not there
  const count = (await frames(desk)).length;
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the Add Panel menu" });
  await desk.page.click(() => document.querySelector('[data-add-kind="radar"]'));
  await desk.page.waitFor((n) => document.querySelectorAll("[data-ws-frame]").length === n + 1, { args: [count], what: "the new panel" });
  assert.ok(await desk.exists('[data-ws-frame][data-panel-id="radar"]'));
  // a preset by its name in the bar's switch is another screen; the saved layout is listed
  await desk.press("^Layouts", "[data-workspace-bar]");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null, { what: "the Layouts menu" });
  await desk.press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null, { what: "the manager" });
  await desk.press("^Save As", '[data-ws-dialog="manager"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') !== null, { what: "the Save As dialog" });
  await desk.typeInto("[data-ws-save-name]", "My desk");
  await desk.press("^Save$", '[data-ws-dialog="save"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') === null, { what: "the dialog to close" });
  const saved = (await desk.requests("/api/layouts/save")).at(-1);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.body.name, "My desk");
  // the manager is left, and the layout is in the menu: listed under its name
  if (await desk.exists('[data-ws-dialog="manager"]')) await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-ws-dialog]") === null, { what: "the dialogs closed" });
  await desk.press("^Layouts", "[data-workspace-bar]");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null, { what: "the Layouts menu again" });
  assert.match(await desk.text("[data-layouts-menu]"), /My desk/, "and in the Layouts menu");
  await desk.key("Escape");
}

// ---------------------------------------------------------------------------------------------
// Setup

async function setup(desk) {
  await openSetup(desk);
  // the five tabs
  for (const tab of ["account", "risk", "hotkeys", "workspace", "feeds"]) {
    await goTab(desk, tab);
    assert.ok(await desk.page.evaluate((t) => document.querySelector(`[data-setup-tab=${t}], [data-hotkey-editor]`) !== null, tab), `the ${tab} tab has its content`);
  }
  // Basic and All settings: the Toxicity Guard is in All settings
  await goTab(desk, "risk");
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="basic"]'));
  await desk.page.waitFor(() => document.querySelector("[data-setup-level]")?.dataset.setupLevel === "basic", { what: "Basic" });
  assert.equal(await desk.exists('[data-setup-control="toxicity"]'), false, "Basic hides it");
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => document.querySelector("[data-setup-level]")?.dataset.setupLevel === "advanced", { what: "Advanced" });
  assert.equal(await desk.exists('[data-setup-control="toxicity"]'), true, "Advanced shows it");
  // the search finds a control and takes you to it
  await goTab(desk, "account");
  await desk.typeInto("[data-setup-search]", "cooldown");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="tilt-guard"]')), { what: "the Tilt Guard hit" });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="tilt-guard"]')?.classList.contains("setup-hit"), { what: "the block lit" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-tab-button][aria-selected="true"]').dataset.setupTabButton), "risk");
  // the hotkey editor records a key: 9, which is free, for the timeframe of the key 3
  await goTab(desk, "hotkeys");
  await desk.page.click(() => document.querySelector('[data-hotkey-row="tf_3"] [data-hotkey-record]'));
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.hasAttribute("data-recording"), { what: "tf_3 waiting for a key" });
  await pressKey(desk, "9");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.dataset.hotkeyKey === "9", { what: "the key recorded" });
  // and put back: Backspace clears, Reset puts the default
  await desk.page.click(() => document.querySelector('[data-hotkey-row="tf_3"] [data-hotkey-reset]'));
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.dataset.hotkeyKey === "3", { what: "the default back" });
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-hotkey-row]").length), ACTIONS.length, "every action of the catalogue is a row");
  await closeSetup(desk);
}

// ---------------------------------------------------------------------------------------------
// Setup, Account & Mode: Wallet, Trade-only agent, Go live

const WALK_ACCOUNT = "0x00000000000000000000000000000000000000c9";
const MAINNET = { network: "mainnet" };

/** The tab as its own attributes say it: the current step, the main action, each step's status and the lime buttons on view (v1.2.1: the step's main button is the lime one; the wizard card's own button is the graphite one). */
const wizardNow = (desk) =>
  desk.page.evaluate(() => {
    const tab = document.querySelector("[data-setup-tab=account]");
    return {
      current: tab.dataset.wizardCurrent,
      action: tab.dataset.wizardAction,
      // the rail has every step with its status (only the open step is a section below it since v1.1)
      steps: [...tab.querySelectorAll("[data-rail-step]")].map((s) => [s.dataset.railStep, s.dataset.status]),
      strong: [...tab.querySelectorAll(".btn-lime")].filter((b) => b.offsetParent !== null).map((b) => ({ text: b.textContent.trim(), disabled: b.disabled })),
      wizardButton: { text: tab.querySelector("[data-open-wizard]")?.textContent.trim() ?? "", lime: tab.querySelector("[data-open-wizard]")?.classList.contains("btn-lime") ?? null },
    };
  });
/** What the desk says its mode is, in the header and in step 3. */
const modeNow = (desk) =>
  desk.page.evaluate(() => ({
    chip: document.querySelector("[data-mode-chip]")?.textContent.trim() ?? "",
    badge: document.querySelector("[data-mode-badge]")?.textContent.trim() ?? "",
    kind: document.querySelector("[data-live-kind]")?.dataset.liveKind ?? "",
    exec: window.__KERF_SANDBOX__.desk().hello().exec_mode,
    unlocked: window.__KERF_SANDBOX__.desk().hello().allow_mainnet_live,
  }));

/** What the lockdown modal says and offers, or null while it is not there (src/demoLock.ts). */
const lockModal = (desk) =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-demo-lock]");
    if (!el) return null;
    const link = el.querySelector("[data-external-link]");
    return { why: el.dataset.demoLock, text: el.querySelector("[data-demo-lock-text]").textContent.trim(), buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.replace(/\s+/g, " ").trim()), url: link?.dataset.externalLink ?? null };
  });
const LOCK_TEXT = "This is an isolated browser simulation with no way out to the network. To connect a wallet and trade on Hyperliquid Mainnet, download the local KERF.";

/**
 * The public demo is an isolated simulation: it starts with the preset Simulated account (no wallet is ever needed to walk Setup), and every
 * control that would connect a wallet or go LIVE opens one modal that says so and offers the download. The walk checks that, from Setup's own
 * button, the header's LIVE and the palette, and that the mode, the lock and the core's requests stay as they were.
 */
async function setupWizard(desk) {
  const { page } = desk;
  // a switch of mode replaces the core, as on the desk: nothing may be running
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  await openSetup(desk);
  await goTab(desk, "account");
  // the preset account: steps 1 and 2 are done, the third is the one that is left, with the one main button
  let state = await wizardNow(desk);
  assert.deepEqual(state.steps, [["wallet", "ready"], ["agent", "ready"], ["live", "action"]]);
  assert.deepEqual([state.current, state.action], ["live", "unlock"]);
  assert.deepEqual(state.strong, [{ text: mainLabel("unlock", MAINNET, "none"), disabled: false }], "one main button");
  assert.deepEqual(state.wizardButton, { text: "Open the Connect wallet wizard", lime: false }, "the wizard's button on top of the tab is not a second one");
  assert.deepEqual(await modeNow(desk), { chip: "Paper", badge: "Paper", kind: "locked", exec: "paper", unlocked: false });
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().sandbox), true);
  // step 1 is a profile of the Simulated account (its tile shows its card), and the address form still looks an address up, labelled simulated
  // (the steps by hand are in a fold under the wizard)
  if ((await page.evaluate(() => document.querySelector("[data-manual-way]")?.dataset.manualOpen)) === "0") await page.click(() => document.querySelector("[data-manual-toggle]"));
  await page.click(() => document.querySelector('[data-rail-step="wallet"]'));
  await page.waitFor(() => document.querySelector("[data-account-name]") !== null, { what: "the account profile" });
  assert.equal(await desk.text("[data-account-name]"), "Simulated account");
  await desk.press("^Add account$", "[data-setup-tab=account]");
  await desk.typeInto("[data-address-field]", "0x12");
  assert.equal(await desk.text("[data-address-line]"), "2 of 40 hex digits so far");
  await desk.clearRequests();
  await desk.typeInto("[data-address-field]", WALK_ACCOUNT);
  await page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  assert.match(await desk.text("[data-address-line]"), /^✓ Master account · \$[\d,]+\.\d\d available \(simulated\)$/);
  assert.equal((await desk.requests("/api/onboarding/account")).length, 0, "nothing is saved: the address was only looked up");
  await desk.press("^Add account$", "[data-setup-tab=account]");
  // the VIP Fee Tier card is there without a wallet: Standard, 0.5 bps, and what the code KERF does
  await page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the VIP Fee Tier card" });
  assert.match(await desk.text("[data-fee-tier-card]"), /^VIP Fee Tier KERF's fee is 0\.5 bps, and 0\.2 bps on HIP-3 growth-mode markets\./);
  assert.match(await page.evaluate(() => document.querySelector("[data-fee-rules]").textContent), /bound to the code KERF pays KERF nothing/, "0.5 bps, and nothing with the code KERF");
  // the same page, to prove nothing reloads
  await page.evaluate(() => {
    window.__WALK_MARK__ = [Math.random(), performance.timeOrigin];
  });
  const mark = await page.evaluate(() => window.__WALK_MARK__);
  const session = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().session);
  const started = await session();
  // step 3's main button opens the lockdown modal: not the unlock dialog, and nothing is sent
  const unlock = `^${mainLabel("unlock", MAINNET, "none")}$`;
  await page.click(() => document.querySelector('[data-rail-step="live"]'));
  await desk.clearRequests();
  await desk.press(unlock, "[data-setup-tab=account]");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") !== null, { what: "the lockdown modal" });
  assert.equal(await desk.exists("[data-unlock-dialog]"), false, "the unlock dialog is not what the sandbox opens");
  // v1.2.1: a dialog has the drawn close cross in its header (a button with no text), then its own Close and the download
  assert.deepEqual(await lockModal(desk), { why: "unlock", text: LOCK_TEXT, buttons: ["", "Close", "Download KERF"], url: "https://github.com/kerfdesk/kerf/releases/latest" });
  // Download KERF is a button that opens the releases page in a tab of its own (the walk records the call: it opens no tab)
  await page.evaluate(() => {
    window.__WALK_OPENED__ = [];
    window.open = (...args) => (window.__WALK_OPENED__.push(args), null);
  });
  await desk.press("^Download KERF", "[data-demo-lock]");
  assert.deepEqual(await page.evaluate(() => window.__WALK_OPENED__), [["https://github.com/kerfdesk/kerf/releases/latest", "_blank", "noopener,noreferrer"]]);
  // Esc shuts the modal and leaves Setup where it was
  await desk.key("Escape");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed by Esc" });
  assert.equal(await desk.exists("[data-setup]"), true, "Esc closed the modal only");
  assert.equal((await desk.requests("/api/live/unlock")).length + (await desk.requests("/api/session")).length, 0, "nothing was sent");
  assert.equal((await modeNow(desk)).kind, "locked", "and nothing changed");
  await closeSetup(desk);
  // the header's LIVE is the same modal
  await desk.press("^Live$", "header");
  await page.waitFor(() => document.querySelector('[data-demo-lock="live"]') !== null, { what: "the modal from the header's LIVE" });
  assert.equal((await lockModal(desk)).text, LOCK_TEXT);
  await desk.key("Escape");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed" });
  // the command palette's Unlock Live Mode too: it opens the modal, not Setup
  await desk.palette("unlock live");
  let rows = await desk.paletteRows();
  assert.equal(rows[0].id, "go-live", `the first row of the search: ${rows.map((r) => r.id).join(", ")}`);
  assert.match(rows[0].text, /Unlock Live Mode.*opens the last check in Connect wallet · asks first/, "the row says what the desk does; the sandbox's answer is its modal");
  assert.equal(rows[0].off, false);
  await desk.clearRequests();
  await desk.key("Enter");
  await page.waitFor(() => document.querySelector('[data-demo-lock="live"]') !== null, { what: "the modal from the palette" });
  assert.equal(await desk.exists("[data-setup]"), false, "the palette did not open Setup");
  assert.equal((await desk.requests("/api/live/unlock")).length, 0, "the row sent nothing");
  await desk.key("Escape");
  await page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed" });
  // the sandbox is still the sandbox, in PAPER, with the lock closed, on the same page and the same session of the core
  assert.deepEqual(await modeNow(desk), { chip: "Paper", badge: "", kind: "", exec: "paper", unlocked: false });
  assert.equal(await page.evaluate(() => /LIVE (\(|· )SIMULATED/i.test(document.querySelector("header").innerText)), false, "the top bar never says LIVE");
  assert.deepEqual([await page.evaluate(() => window.__WALK_MARK__), await session()], [mark, started], "the same page and the same session of the core: nothing was reloaded or restarted");
  // there is nothing to lock: that row is off
  await desk.palette("lock to paper");
  rows = await desk.paletteRows();
  assert.equal(rows.find((r) => r.id === "lock-paper")?.off, true, "already in PAPER with the lock closed");
  await desk.key("Escape");
}

// ---------------------------------------------------------------------------------------------
// X-Ray and the Whale Dossier

async function dossier(desk) {
  // the X-Ray tape is a panel of the workspace: added by + Panel
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the Add Panel menu" });
  await desk.page.click(() => document.querySelector('[data-add-kind="xray"]'));
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame][data-panel-id="xray"]') !== null, { what: "the X-Ray panel" });
  await desk.run(2400);
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 2, { what: "rows on the X-Ray tape" });
  // one line per print: a badge for what the account did (a word of the desk's own table, or three dots while the account is not read),
  // the side and the size, and a bar behind the line that is as long as the print is large next to the largest in view
  const tape = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-xray-row]")].map((row) => {
      const heat = row.querySelector("[data-xray-heat]");
      const size = row.querySelector("[data-xray-size]");
      return {
        action: row.dataset.xrayAction,
        word: row.querySelector("[data-xray-intent]")?.textContent.trim() ?? null,
        side: heat?.dataset.xrayHeat ?? null,
        arrow: /^Buy|▲/.test(size?.textContent ?? "") ? "buy" : /^Sell|▼/.test(size?.textContent ?? "") ? "sell" : null,
        size: size?.textContent.replace(/\s+/g, " ").trim() ?? "",
        width: Number.parseFloat(heat?.style.width ?? "NaN"),
        height: Math.round(row.getBoundingClientRect().height),
      };
    }),
  );
  assert.ok(tape.length >= 2, "rows on the tape");
  for (const line of tape) {
    assert.ok(line.word === "···" || ACTION_WORDS.includes(line.word), `a badge word of the desk's own table: ${line.word}`);
    assert.ok(line.side === "buy" || line.side === "sell", "the bar has a side");
    assert.equal(line.side, line.arrow, `the bar and the size are on the same side: ${line.size}`);
    assert.match(line.size, /^(Buy |Sell |▲ |▼ )?\$?[\d.,]+[KM]?$/, `a size: ${line.size}`);
    assert.ok(line.width > 0 && line.width <= 100, `a bar of ${line.width}%`);
  }
  assert.equal(Math.max(...tape.map((line) => line.width)), 100, "the largest print on view fills its line");
  assert.equal(new Set(tape.map((line) => line.height)).size, 1, "every line has the same height");
  // the whales-only switch and the size chips are the tape's own filters, and they take a press and give it back
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-whales]")?.getAttribute("aria-pressed")), "false", "whales only is off until it is chosen");
  await desk.page.click(() => document.querySelector("[data-xray-whales]"));
  await desk.page.waitFor(() => document.querySelector("[data-xray-whales]")?.getAttribute("aria-pressed") === "true", { what: "whales only" });
  await desk.page.click(() => document.querySelector("[data-xray-whales]"));
  await desk.page.waitFor(() => document.querySelector("[data-xray-whales]")?.getAttribute("aria-pressed") === "false" && document.querySelectorAll("[data-xray-row]").length >= 2, { what: "all prints again" });
  // a press on the line itself (its edge: no button of it, no account name) opens the dossier of the account behind it
  const edge = await desk.page.evaluate(() => {
    const row = document.querySelector("[data-xray-row]");
    row.scrollIntoView({ block: "nearest" });
    const r = row.getBoundingClientRect();
    return { x: r.left + 3, y: r.top + r.height / 2 };
  });
  await desk.page.mouse("mouseMoved", edge.x, edge.y);
  await desk.page.mouse("mousePressed", edge.x, edge.y);
  await desk.page.mouse("mouseReleased", edge.x, edge.y);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: "the dossier card" });
  for (let i = 0; i < 60 && !(await desk.page.evaluate(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0)); i += 1) {
    await desk.run(8);
    await sleep(30);
  }
  const card = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-dossier]");
    return {
      state: el.dataset.dossierState,
      simulated: el.querySelector("[data-dossier-simulated]")?.textContent.trim() ?? "",
      positions: [...el.querySelectorAll("[data-dossier-position]")].map((row) => ({
        liq: row.querySelector("[data-dossier-liq]")?.innerText.trim() ?? "",
        distance: row.querySelector("[data-dossier-distance]")?.innerText.trim() ?? null,
        // the scale from the liquidation price to the entry: its colour, where the mark and the entry stand on it, and that both ticks are drawn
        scale: row.querySelector("[data-liq-scale]")?.dataset.liqScale ?? null,
        mark: Number.parseFloat(row.querySelector("[data-liq-scale]")?.dataset.liqMark ?? "NaN"),
        entry: Number.parseFloat(row.querySelector("[data-liq-scale]")?.dataset.liqEntry ?? "NaN"),
        ticks: [row.querySelector("[data-liq-entry-tick]") !== null, row.querySelector("[data-liq-mark-tick]") !== null],
      })),
      fills: el.querySelectorAll("[data-dossier-fill]").length,
    };
  });
  assert.equal(card.state, "ready");
  assert.equal(card.simulated, "simulated account", "the card says the account is simulated");
  assert.ok(card.positions.length >= 2, `positions with their exact liquidation price: ${card.positions.length}`);
  assert.ok(card.positions.some((p) => /\d/.test(p.liq) && p.distance && /^\d+(\.\d)?% to liq\b/.test(p.distance)), `a liquidation price and how far it is from the mark: ${JSON.stringify(card.positions)}`);
  const scaled = card.positions.filter((p) => p.scale !== null);
  assert.ok(scaled.length >= 1, `a position with a liquidation scale: ${JSON.stringify(card.positions)}`);
  for (const p of scaled) {
    assert.ok(["ok", "amber", "red"].includes(p.scale), `the scale's colour: ${p.scale}`);
    assert.ok(p.mark >= 0 && p.mark <= 1 && p.entry >= 0 && p.entry <= 1, `the mark and the entry stand on the scale: ${p.mark}, ${p.entry}`);
    assert.equal(Math.max(p.mark, p.entry), 1, "the end of the scale is the further of the two");
    assert.deepEqual(p.ticks, [true, true], "the entry and the mark are ticks of the scale");
  }
  assert.ok(card.fills > 0, "the trades after the positions");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "Esc closes the card" });
}
