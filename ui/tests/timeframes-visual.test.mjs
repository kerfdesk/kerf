// The seven timeframes in a real browser, on the desk's simulated core: the chart's switch offers 1m, 5m, 15m, 30m, 1h, 4h and 1d in that order, each with
// its name and the key that shows it, and each one asks the core for its candles; the keys 1 to 7 and the palette rows do the same; a chart of
// four, a pop-out window and Bar Replay take all seven; a width that is not one is refused in the core's words. At 1920x1080, 1536x864 and 1280x720.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openChart } from "./chart-drive.mjs";
import { chooseIn } from "./select-drive.mjs";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("timeframes");
});

after(async () => {
  await desk?.stop();
});

const WIDTHS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"];
const NAMES = ["1-minute", "5-minute", "15-minute", "30-minute", "1-hour", "4-hour", "1-day"];
const stored = () => desk.page.evaluate(() => localStorage.getItem("kerf.candleInterval"));
const watches = async () => (await desk.requests("/api/candles/watch")).filter((r) => r.ok && r.body.coin).map((r) => r.body.interval);

/** The buttons of the first timeframe switch of `scope`: the seven widths, in the order the page has them. */
const switchOf = (scope) =>
  desk.page.evaluate((s) => {
    const root = document.querySelector(s);
    const groups = [...root.querySelectorAll(".seg-group")].filter((g) => [...g.querySelectorAll("button")].some((b) => /^(1m|5m|15m|30m|1h|4h|1d)$/.test(b.textContent.trim())));
    const group = groups[0];
    return group ? [...group.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), title: b.title, pressed: b.getAttribute("aria-pressed") })) : null;
  }, scope);

test("the chart's switch has the seven timeframes in order, each with its name and its key, and each asks the core for its candles", { skip }, async () => {
  await openChart(desk);
  const buttons = await switchOf("main");
  assert.deepEqual(buttons.map((b) => b.text), WIDTHS);
  assert.deepEqual(buttons.map((b) => b.title), NAMES.map((name, i) => `${name} candles (${i + 1})`), "the name, and the key of the main chart");
  assert.equal(buttons.filter((b) => b.pressed === "true").length, 1);
  let before = buttons.findIndex((b) => b.pressed === "true");
  for (const [i, interval] of WIDTHS.entries()) {
    await desk.clearRequests();
    await desk.page.click((n) => {
      const group = [...document.querySelectorAll("main .seg-group")].find((g) => [...g.querySelectorAll("button")].some((b) => b.textContent.trim() === "30m"));
      return group.querySelectorAll("button")[n];
    }, i);
    await desk.page.waitFor((want) => localStorage.getItem("kerf.candleInterval") === want, { args: [interval], what: `the chart on ${interval}` });
    // a click on the width that is shown asks for nothing new
    if (i !== before) await desk.page.waitFor((want) => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/candles/watch" && r.ok && r.body.coin && r.body.interval === want), { args: [interval], what: `the candles of ${interval} asked for` });
    before = i;
    const now = await switchOf("main");
    assert.deepEqual(now.map((b) => b.pressed), WIDTHS.map((w) => String(w === interval)), `${interval} is the one pressed`);
    // the chart has the candles of that width: it was given a series on the grid of it
    await desk.page.waitFor(() => Number(document.querySelector("main [data-axis-rows]")?.dataset.chartBars) >= 100, { what: `${interval}: the candles on the chart` });
  }
  assert.deepEqual(desk.page.errors, []);
});

test("the keys 1 to 7 show the seven timeframes, and a digit typed in a field is the field's", { skip }, async () => {
  await openChart(desk, { prefs: { "kerf.candleInterval": "1h" } });
  for (const [i, interval] of WIDTHS.entries()) {
    await press(desk, String(i + 1));
    await desk.page.waitFor((want) => localStorage.getItem("kerf.candleInterval") === want, { args: [interval], what: `key ${i + 1}: ${interval}` });
  }
  assert.equal(await stored(), "1d");
  assert.deepEqual((await watches()).slice(-1), ["1d"]);
  await desk.page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "probe-field";
    document.body.appendChild(input);
    input.focus();
  });
  await press(desk, "4");
  assert.equal(await stored(), "1d", "a digit typed in a field is not a timeframe");
  assert.deepEqual(desk.page.errors, []);
});

test("the palette has a row for each timeframe, with its key; 30m and 4h are found by their names", { skip }, async () => {
  await openChart(desk);
  for (const [i, interval] of WIDTHS.entries()) {
    await desk.palette(interval);
    const rows = await desk.paletteRows();
    const row = rows.find((r) => r.id === `chart:tf:${interval}`);
    assert.ok(row, `${interval}: ${rows.map((r) => r.id).join(", ")}`);
    assert.match(row.text, new RegExp(`^›?Chart timeframe ${interval}${i + 1}\\b`), `the key ${i + 1} is on the row: ${row.text}`);
    if (interval === "30m" || interval === "4h") {
      assert.equal(rows[0].id, `chart:tf:${interval}`, `${interval}: the first row`);
      await desk.key("Enter");
      await desk.page.waitFor((want) => localStorage.getItem("kerf.candleInterval") === want, { args: [interval], what: `the chart on ${interval} from the palette` });
    } else {
      await desk.key("Escape");
    }
  }
  assert.deepEqual(desk.page.errors, []);
});

test("a chart of four has the seven in every cell's header, and the layout holds at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openChart(desk, { width, height, layout: "4" });
    const cells = await desk.page.evaluate(() => [...document.querySelectorAll("[data-chart-cell-header]")].map((h) => [...h.querySelectorAll(":scope > :not([data-cell-timeframe]) button")].map((b) => b.textContent.trim()).filter((t) => /^(1m|5m|15m|30m|1h|4h|1d)$/.test(t))));
    assert.equal(cells.length, 4, `${at}: four charts, a header over each`);
    for (const cell of cells) assert.deepEqual(cell, WIDTHS, `${at}: the seven in a cell's header`);
    await desk.probe(`${at} · four charts, the seven timeframes`);
    // a cell's own switch: 4h for the second chart, asked on its own connection
    await desk.clearRequests();
    // (a header with no room for seven buttons has them in one menu: tests/v131-narrow-columns-visual.test.mjs)
    if (await desk.page.evaluate(() => document.querySelector('[data-chart-cell-header="1"]').dataset.gives === "menu")) await chooseIn(desk.page, '[data-chart-cell-header="1"] [data-cell-timeframe] [data-select]', "4h");
    else await desk.page.click(() => [...document.querySelectorAll('[data-chart-cell-header="1"] button')].find((b) => b.textContent.trim() === "4h"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/candles/watch" && r.ok && r.body.interval === "4h" && r.body.connection != null), { what: `${at}: the 4h candles of the cell` });
  }
});

test("a pop-out window of a chart takes all seven, from its address and from its own switch", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=chart&coin=ETH&interval=4h`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null, { what: "the pop-out" });
  await desk.run(8);
  const buttons = await switchOf("[data-pop-header]");
  assert.deepEqual(buttons.map((b) => b.text), WIDTHS);
  assert.deepEqual(buttons.map((b) => b.pressed), ["false", "false", "false", "false", "false", "true", "false"], "the address chose 4h");
  assert.deepEqual(buttons.map((b) => b.title), NAMES.map((name, i) => `${name} candles (${i + 1})`));
  await desk.page.waitFor(() => /· 4h \| KERF$/.test(document.title), { what: "the title says 4h" });
  await desk.page.click(() => [...document.querySelectorAll("[data-pop-header] button")].find((b) => b.textContent.trim() === "30m"));
  await desk.page.waitFor(() => /· 30m \| KERF$/.test(document.title), { what: "the title says 30m" });
  assert.deepEqual(desk.page.errors, []);
});

test("Bar Replay on a 4h chart plays the 4h history of the core's bars route", { skip }, async () => {
  await openChart(desk);
  await press(desk, "6");
  await desk.page.waitFor(() => localStorage.getItem("kerf.candleInterval") === "4h", { what: "the chart on 4h" });
  await desk.clearRequests();
  if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
  await desk.press("^Replay$", "[data-chart-tools]");
  await desk.page.waitFor(() => /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { what: "the bars of the replay" });
  const asks = (await desk.requests("/api/script/bars")).filter((r) => r.ok);
  assert.ok(asks.length >= 1, "the replay asked for bars");
  assert.equal(asks[0].body.interval, "4h");
  assert.equal(asks[0].body.coin, "HYPE");
  await desk.press("^\\+1 bar$", "[data-replay-bar]");
  assert.deepEqual(desk.page.errors, []);
});

test("the core's own words come back for a width it does not serve", { skip }, async () => {
  await openChart(desk);
  const refusal = await desk.page.evaluate(() => {
    try {
      window.__KERF_SANDBOX__.post("/api/candles/watch", { coin: "HYPE", interval: "3m" });
      return null;
    } catch (error) {
      return error.message;
    }
  });
  assert.equal(refusal, 'unknown variant "3m", expected one of "1m", "5m", "15m", "30m", "1h", "4h", "1d"');
  assert.deepEqual(desk.page.errors.filter((e) => !/Failed to load resource|status of 400/.test(e)), []);
});
