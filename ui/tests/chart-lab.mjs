// What the tests of trading on the chart share: the sandbox desk with a long position, its stop and take-profit, a
// resting buy and a scaled grid on the chart; the lines read from what the chart publishes (`data-chart-*`); a hand
// that holds a line; and a recorder that counts the frames the page draws, so a lag is measured in frames and not in
// the milliseconds of a busy machine. Not a test file itself.
import { sleep } from "./desk-page.mjs";
import { CHART, openChart, read, yOfPrice as scaleY } from "./chart-drive.mjs";
import { captureWorkspace } from "../src/workspaceTree.ts";

/** The page's y of a price (the inverse of `priceAt` in chart-drive): from the chart's own scale, whatever the chart's height. */
export const yOfPrice = (s, px) => scaleY(s, px);

/** The lines the chart has laid out: name and y in the box, the order they are drawn in. */
export const lineRows = (desk, index = 0) => desk.page.evaluate((selector, n) => JSON.parse(document.querySelectorAll(selector)[n].dataset.chartLineRows ?? "[]"), CHART, index);

/** Where a line is on the page (null when the chart has no line of that name; a name is matched at its start). */
export async function lineY(desk, name, index = 0) {
  const top = await desk.page.evaluate((selector, n) => document.querySelectorAll(selector)[n].getBoundingClientRect().top, CHART, index);
  const row = (await lineRows(desk, index)).find(([text]) => text === name || text.startsWith(name));
  return row ? top + row[1] : null;
}

/** The plates that were up while the recorder ran: every text the plate of a held line had, the gaps left out (a plate that goes out is recorded as a gap). */
export const platesShown = async (desk) => (await platesSeen(desk)).filter(([, text]) => text !== "");

export const plate = (desk, index = 0) => desk.page.evaluate((selector, n) => document.querySelectorAll(selector)[n].dataset.chartPlate ?? "", CHART, index);
export const cursor = (desk, index = 0) => desk.page.evaluate((selector, n) => document.querySelectorAll(selector)[n].dataset.chartCursor ?? "", CHART, index);

/**
 * A long on HYPE with its stop and take-profit, a resting buy under it and (`grid`) a scaled grid further down; resolves with what
 * the sandbox holds of them. `near`: the levels close in, for a chart tall enough to hold them apart (the chart of a workspace),
 * where the wide ones would be under the lowest of its candles and off the chart.
 */
export async function levelsOnChart(desk, { grid: withGrid = true, near = false } = {}) {
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === "HYPE")) break;
  }
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: near ? 0.3 : 0.4, tp_pct: near ? 0.45 : 0.6 });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * (near ? 0.9988 : 0.9985)).toFixed(3)), usd: 500 });
  const grid = withGrid ? await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: near ? 45 : 30, end_bps: near ? 105 : 90, profile: "flat" }) : null;
  await desk.run(8);
  const state = await desk.state();
  return { mark, grid: grid?.id ?? null, position: state.positions.find((p) => p.coin === "HYPE"), orders: state.orders };
}

/** The price each named line stands for, from what the sandbox holds. */
export function prices(facts) {
  const stop = facts.orders.find((o) => o.tpsl === "sl");
  const target = facts.orders.find((o) => o.tpsl === "tp");
  const limit = facts.orders.find((o) => !o.tpsl && o.owner === "manual");
  return { ENTRY: facts.position.entry_px, SL: Number(stop.trigger_px), TP: Number(target.trigger_px), BUY: Number(limit.px) };
}

/**
 * The scale the chart draws its lines on, read from two lines that nobody moves (the entry and the take-profit): the page's y of
 * a price and the price at a page's y. The lines are checked against it, so a line away from its price shows up as a line away
 * from the straight line the others make.
 */
export async function calibrate(desk, facts, index = 0) {
  const top = await desk.page.evaluate((selector, n) => document.querySelectorAll(selector)[n].getBoundingClientRect().top, CHART, index);
  const rows = await lineRows(desk, index);
  const want = prices(facts);
  const entry = rows.find(([text]) => text.startsWith("ENTRY"));
  const target = rows.find(([text]) => text === "TP" || text.startsWith("TP "));
  // a scale that has pushed one of them off the chart has no reading
  if (!entry || !target) return null;
  const slope = (target[1] - entry[1]) / (want.TP - want.ENTRY);
  return { yOf: (px) => top + entry[1] + (px - want.ENTRY) * slope, priceAt: (y) => want.ENTRY + (y - top - entry[1]) / slope, slope };
}

/** The chart with the levels on it, at a device pixel ratio, with the glue probe counting (see `glue`). */
export async function openLevels(desk, { width = 1920, height = 1080, scale = 1, grid = true } = {}) {
  await openChart(desk, { width, height });
  const facts = await levelsOnChart(desk, { grid });
  if (scale !== 1) {
    await desk.page.viewport(width, height, { scale });
    await desk.run(4);
  }
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartLines ?? "").includes("SL"), { args: [CHART], what: "the lines of the levels" });
  await startGlue(desk);
  return facts;
}

/** Switches the chart's probe on: from here every frame it draws is counted and the distance of each line from where its price is on the candles' own scale is kept (the worst one). */
export async function startGlue(desk, index = 0) {
  await desk.page.evaluate((selector, n) => {
    document.querySelectorAll(selector)[n].dataset.chartGlue = "0|0";
  }, CHART, index);
  await desk.frame();
  await desk.frame();
}

/** The frames drawn since the probe went on, and the worst distance of a line from its price among them, px. */
export async function glue(desk, index = 0) {
  const [frames, worst] = (await desk.page.evaluate((selector, n) => document.querySelectorAll(selector)[n].dataset.chartGlue ?? "0|0", CHART, index)).split("|").map(Number);
  return { frames, worst };
}

/**
 * Counts the frames the page draws (`window.__frame`) and keeps every change of the plate of a held line with the frame it was seen in,
 * and the frame in which each move of the held pointer reached the page (`window.__movesIn`): a lag counted from there is the page's own,
 * with nothing in it of the time the test took to send the move.
 */
export async function recordFrames(desk, index = 0) {
  await desk.page.evaluate(
    (selector, n) => {
      if (!window.__tick) {
        window.__frame = 0;
        window.__tick = () => {
          window.__frame += 1;
          requestAnimationFrame(window.__tick);
        };
        requestAnimationFrame(window.__tick);
      }
      window.__plates = [];
      window.__movesIn = [];
      if (!window.__moveWatch) {
        window.__moveWatch = (event) => {
          if (event.buttons & 1) window.__movesIn.push(window.__frame);
        };
        window.addEventListener("pointermove", window.__moveWatch, true);
      }
      window.__plateWatch?.disconnect();
      const wrap = document.querySelectorAll(selector)[n];
      window.__plateWatch = new MutationObserver(() => window.__plates.push([window.__frame, wrap.dataset.chartPlate ?? ""]));
      window.__plateWatch.observe(wrap, { attributes: true, attributeFilter: ["data-chart-plate"] });
    },
    CHART,
    index,
  );
}

export const frameNow = (desk) => desk.page.evaluate(() => window.__frame);
export const platesSeen = (desk) => desk.page.evaluate(() => window.__plates);
/** The frame each move of the held pointer reached the page in, since `recordFrames`. */
export const movesIn = (desk) => desk.page.evaluate(() => window.__movesIn);

/** The mouse, moved to a point of the page with no button down (the answer of a bare move is not waited for: see browser.mjs). */
export async function hover(desk, x, y) {
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
  await sleep(40);
}

export const press = (desk, x, y, modifiers = 0) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, modifiers });
export const moveHeld = (desk, x, y) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
export const release = (desk, x, y) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });

/** What the sandbox was asked to move since the log was last cleared. */
export const moves = (desk) => desk.requests("/api/orders/move");

export { read };
export { CHART };

/** A y of the page's pane that is at least `clear` px from every line of the chart (a press there is the chart's, never a line's). */
export async function emptyY(desk, clear = 16, index = 0) {
  const s = await read(desk, index);
  const rows = (await lineRows(desk, index)).map(([, y]) => y);
  let best = { y: s.paneH * 0.5, gap: -1 };
  // not the top 40 px, where the readout of the bar is; not the stretch under the candles, where the scale bar and the legends are
  for (let y = 40; y < s.paneH * 0.7; y += 2) {
    const gap = Math.min(...rows.map((row) => Math.abs(row - y)), 1e9);
    if (gap > best.gap) best = { y, gap };
  }
  if (best.gap < clear) throw new Error(`no empty stretch of the pane: ${JSON.stringify(rows)}`);
  return s.top + best.y;
}

/** The settings of the sandbox for a desk that opens on a workspace of the pass (a mode of the switch, at the size of its window) with the chart's first-time card already seen. */
export function workspacePrefs(ws, name, magnet = false) {
  return { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(ws), name }, chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet } } }) };
}

/** The desk opened on a workspace with the chart of HYPE in it and the levels of `levelsOnChart` on it. */
export async function openWorkspaceLevels(desk, ws, { name = "Clean", width = 1920, height = 1080, grid = false, magnet = false } = {}) {
  await desk.open({ width, height, workspace: true, prefs: workspacePrefs(ws, name, magnet) });
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.chartPaneSize), { args: [CHART], what: "the chart of the workspace" });
  await desk.run(4);
  const facts = await levelsOnChart(desk, { grid, near: true });
  await desk.page.waitFor((selector) => (document.querySelector(selector).dataset.chartLines ?? "").includes("SL"), { args: [CHART], what: "the lines of the levels" });
  return facts;
}
