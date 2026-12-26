// The chart over a restart of the core, on the page: the candles stay while the new core has no history, a lone live candle is not drawn over the
// whole chart, and the chart asks again by itself. The first chart and a further one. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { openChart, pickTimeframe } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { valueIn } from "./select-drive.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("v130-chart-kept");
});
after(async () => {
  await desk?.stop();
});
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const look = (n) =>
  desk.page.evaluate((i) => {
    const wrap = document.querySelectorAll("main [data-axis-rows]")[i];
    const text = (s) => wrap.querySelector(s)?.textContent ?? null;
    return { bars: Number(wrap.dataset.chartBars), kind: wrap.querySelector("[data-chart-note]")?.dataset.chartNote ?? null, text: text("[data-chart-note-text]"), clock: text("[data-chart-note-clock]") };
  }, n);
const until = (n, kind, least, what) =>
  desk.page.waitFor(
    (i, k, b) => {
      const wrap = document.querySelectorAll("main [data-axis-rows]")[i];
      return (wrap?.querySelector("[data-chart-note]")?.dataset.chartNote ?? null) === k && Number(wrap.dataset.chartBars) >= b;
    },
    { args: [n, kind, least], what, timeout: 15_000 },
  );
/** What the core says of the history of `coin`: `pass`, or its live candle alone with `history` and more. */
const install = () =>
  desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const say = (window.__say = { mode: "pass", coin: "", more: {} });
    const rewrite = (m) => (say.mode === "pass" || m.t !== "candles_init" || m.coin !== say.coin ? m : { ...m, candles: m.candles.slice(-1), history: say.mode, error: null, ...say.more });
    const was = box.mangle;
    box.mangle = (m) => rewrite(was ? was(m) : m);
    for (const side of box.desk().sides.values()) {
      const out = side.out;
      side.out = (m) => out(rewrite(m));
    }
  });
const say = (mode, coin, more = {}) => desk.page.evaluate((m, c, x) => void Object.assign(window.__say, { mode: m, coin: c, more: x }), mode, coin, more);
/** A new core on every connection of the page: another session, the same network. */
const restart = (session) =>
  desk.page.evaluate((s) => {
    const core = window.__KERF_SANDBOX__.desk();
    core.started = s;
    const hello = core.hello();
    core.send(hello);
    core.send(core.marketsMessage());
    for (const side of core.sides.values()) side.out(hello);
  }, session);
const clock = (n) => desk.page.waitFor((i) => document.querySelectorAll("main [data-axis-rows]")[i].querySelector("[data-chart-note-clock]") !== null, { args: [n], what: "the seconds" });
/** The first chart follows the market of the desk. */
const marketOf = (n) => (n === 0 ? "HYPE" : valueIn(desk.page, `[data-chart-cell-header="${n}"] [data-select]`));
/** The asks of one chart for its history (a further chart asks on a connection of its own). */
const asks = async (n) => {
  const coin = await marketOf(n);
  return (await desk.requests("/api/candles/watch")).filter((r) => r.body.coin === coin).length;
};
const asked = async (n, times) => {
  for (let i = 0; i < 50 && (await asks(n)) < times; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok((await asks(n)) >= times, `core ${times} was asked for the history`);
};

for (const chart of [0, 1]) {
  test(`chart ${chart + 1}: four restarts of the core leave the candles, a failed history is asked for again without a press`, { skip }, async () => {
    await openChart(desk, { width: 1920, height: 1080, layout: "2" });
    await until(0, null, 100, "the candles of the first chart");
    await until(1, null, 100, "the candles of the second chart");
    await install();
    const coin = await marketOf(chart);
    await say("loading", coin);
    const before = (await look(chart)).bars;
    // a further chart's connection hears the core it is on first, as with the real one
    await desk.page.evaluate(() => {
      const core = window.__KERF_SANDBOX__.desk();
      for (const side of core.sides.values()) side.out(core.hello());
    });
    await desk.clearRequests();
    for (let n = 1; n <= 4; n += 1) {
      await restart(5000 + n);
      await asked(chart, n);
      await desk.settled();
      const now = await look(chart);
      assert.equal(now.kind, null, `restart ${n}: no note over the candles`);
      assert.ok(now.bars >= before, `restart ${n}: ${now.bars} bars of ${before}`);
    }
    await shot(`chart${chart + 1}-kept`);
    // the history fails: the candles stay, and the chart asks again by itself
    await say("failed", coin, { error: "candles are not available right now: HTTP 429" });
    await desk.clearRequests();
    await restart(5010);
    await asked(chart, 1);
    await desk.settled();
    assert.equal((await look(chart)).kind, null);
    assert.ok((await look(chart)).bars >= before);
    await desk.clearRequests();
    await new Promise((r) => setTimeout(r, 2600));
    assert.ok((await asks(chart)) >= 1, "asked again after 2 s without a press");
  });

  test(`chart ${chart + 1}: a live candle without its history is "Loading history…", with the seconds when they are known, and the chart gets out of a failure by itself`, { skip }, async () => {
    await openChart(desk, { width: 1920, height: 1080, layout: "2" });
    await until(0, null, 100, "the candles of the first chart");
    await until(1, null, 100, "the candles of the second chart");
    await install();
    const coin = await marketOf(chart);
    await say("loading", coin, { wait_ms: 18_000 });
    await pickTimeframe(desk.page, chart, "30m");
    await until(chart, "loading", 0, "the loading words");
    await clock(chart);
    const now = await look(chart);
    assert.equal(now.bars, 0, "the lone candle is not drawn");
    assert.equal(now.text, "Loading history…");
    assert.match(now.clock, /^KERF's request goes out in 1[5-8] s$/);
    await shot(`chart${chart + 1}-loading`);
    await say("failed", coin, { error: "candles are not available right now: HTTP 429" });
    await pickTimeframe(desk.page, chart, "4h");
    await until(chart, "error", 0, "the reason");
    await clock(chart);
    assert.match((await look(chart)).clock ?? "", /^Trying again in [12] s$/);
    await shot(`chart${chart + 1}-failed`);
    await say("pass", coin);
    await until(chart, null, 100, "the candles, without a press");
    assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
  });
}
