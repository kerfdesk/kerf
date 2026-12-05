// v1.2.0, finding 16 of the live session: "after the LIVE lock was closed the page asked once for HYPE's candles before the markets were loaded:
// HTTP 400 unknown market". A core that is switched (the LIVE lock closed or opened, another network or account) says hello first and lists its
// markets a moment later; the page used to re-ask for the chart at the hello. Now neither sender (store.ts, the desk's own chart; chartFeed.ts, the
// further charts) POSTs /api/candles/watch for a coin until the connected core lists that market, and each sends its ask once, when the markets
// arrive: no retry, a chart that waits shows its normal loading state, and the candles are there afterwards.
//
// The sandbox's core always lists its markets at once, so the test makes the real core's order: the hello of the switched core carries a new
// session, its `markets` message is held (rewritten to nothing on its way), and the answer a core gives to a candle watch before its markets are
// loaded (HTTP 400) is what the page's transport returns while they are held. The held message is then sent, as the core does a moment later.
//
// In headless Chrome at 1280x720 and 1920x1080, two charts (the desk's own and a further one on a connection of its own); every test fails on any
// pageerror / console.error. KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { openChart } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-candles");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const bars = () => desk.page.evaluate(() => [...document.querySelectorAll("main [data-axis-rows]")].map((w) => Number(w.dataset.chartBars)));

/** What the page asked for at /api/candles/watch and what answered: every answer's status, and the asks made while the markets are held (answered 400 here, as a core that has not loaded them does). */
async function watchLog() {
  await desk.page.evaluate(() => {
    window.__watch = { held: false, asks: [], statuses: [] };
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (path, init) => {
      if (path !== "/api/candles/watch") return real(path, init);
      let body = {};
      try {
        body = JSON.parse(init?.body ?? "{}");
      } catch {
        body = {};
      }
      // a stop (no coin) is no ask for a market
      if (body.coin) window.__watch.asks.push({ coin: body.coin, interval: body.interval, connection: body.connection ?? null, held: window.__watch.held });
      if (body.coin && window.__watch.held) {
        window.__watch.statuses.push(400);
        return Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: `unknown market ${body.coin}` }) });
      }
      return real(path, init).then((response) => {
        window.__watch.statuses.push(response.status);
        return response;
      });
    };
  });
}
const log = () => desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__watch)));
const asksSince = async (count) => (await log()).asks.slice(count);

/** A switched core that has said hello and not listed its markets yet: a new session, the `markets` message held. */
const holdMarkets = () =>
  desk.page.evaluate(() => {
    window.__watch.held = true;
    window.__KERF_SANDBOX__.mangle = (message) => {
      if (message.t === "hello") return { ...message, session: (message.session ?? 0) + 7 };
      if (message.t === "markets" && window.__watch.held) return { t: "noop" };
      return message;
    };
  });
/** The core lists its markets, a moment after its hello. */
const listMarkets = () =>
  desk.page.evaluate(() => {
    window.__watch.held = false;
    const core = window.__KERF_SANDBOX__.desk();
    core.send(core.marketsMessage());
  });

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the LIVE lock closes and the markets come a moment after the hello: no candle watch is sent (so none is answered 400) until the core lists them; then one for each chart, and the candles are back`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "2" });
    await desk.page.waitFor(() => {
      const found = [...document.querySelectorAll("main [data-axis-rows]")].map((w) => Number(w.dataset.chartBars));
      return found.length === 2 && found.every((n) => n >= 100);
    }, { what: "the candles of both charts" });
    await watchLog();
    // an account, a simulated LIVE session, the lock closed: the desk switches its core
    await desk.post("/api/onboarding/account", { address: ADDRESS, name: "Main" });
    await desk.run(4);
    await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ADDRESS, go_live: true });
    await desk.run(4);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().simulatedLive === true, { what: "a simulated LIVE desk" });
    const before = (await log()).asks.length;
    await holdMarkets();
    await desk.clearRequests();
    await desk.post("/api/live/lock");
    await desk.run(10);
    // the page has the new core's hello and no markets: it asks for nothing
    assert.deepEqual(await asksSince(before), [], "no candle watch for a market the core has not listed");
    // a further chart is asked to show another interval in the meantime: it waits too
    await desk.page.click(() => [...document.querySelectorAll('[data-chart-cell-header="1"] button')].find((b) => b.textContent.trim() === "4h"));
    await desk.run(4);
    assert.deepEqual(await asksSince(before), [], "nor does the further chart ask before the markets are there");
    assert.equal((await log()).statuses.filter((s) => s === 400).length, 0, "no answer with status 400");
    await shot(`e-${at}-12-candles-waiting`);
    // the core lists its markets: each chart is asked once
    await listMarkets();
    await desk.page.waitFor((n) => window.__watch.asks.length >= n + 2, { args: [before], what: "both charts asked after the markets arrived" });
    await desk.run(6);
    const asked = await asksSince(before);
    assert.equal(asked.length, 2, `one ask for each chart, no retry: ${JSON.stringify(asked)}`);
    assert.ok(asked.every((a) => a.held === false), JSON.stringify(asked));
    assert.deepEqual(asked.map((a) => `${a.coin} ${a.interval}`).sort(), ["BTC 4h", "HYPE 1m"], "the desk's own chart asks for the market it shows, the further chart (its cell is BTC) for the 4h it was given");
    // nothing more comes of it
    await desk.run(40);
    assert.equal((await asksSince(before)).length, 2, "no retry storm");
    const final = await log();
    assert.equal(final.statuses.filter((s) => s === 400).length, 0, "zero answers with status 400 over the whole test");
    assert.deepEqual(
      (await desk.requests("/api/candles/watch")).filter((r) => !r.ok),
      [],
      "and the core refused none",
    );
    await desk.page.waitFor(() => {
      const found = [...document.querySelectorAll("main [data-axis-rows]")].map((w) => Number(w.dataset.chartBars));
      return found.length === 2 && found.every((n) => n >= 100);
    }, { what: "the candles of both charts after the markets arrived" });
    assert.ok((await bars()).every((n) => n >= 100), "both charts have candles again");
    await shot(`e-${at}-13-candles-back`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a hello of the same core (its markets are known: another account) is asked for as it always was: at most once, at once, no 400`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await desk.page.waitFor(() => Number(document.querySelector("main [data-axis-rows]")?.dataset.chartBars) >= 100, { what: "the candles" });
    await watchLog();
    const before = (await log()).asks.length;
    // the same core says hello again with another account: it knows its markets, the page asks for the chart as it always did
    await desk.post("/api/onboarding/account", { address: ADDRESS, name: "Main" });
    await desk.run(6);
    const asked = await asksSince(before);
    assert.ok(asked.length <= 1, `at most the one ask of a fresh hello: ${JSON.stringify(asked)}`);
    assert.equal((await log()).statuses.filter((s) => s === 400).length, 0);
    assert.ok((await bars()).every((n) => n >= 100));
    assert.deepEqual(errors(), [], "no console error");
  });
}
