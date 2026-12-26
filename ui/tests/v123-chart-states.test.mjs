// v1.2.3, the chart's three states in a real browser (src/chartLoad.ts, CandleChart, ChartDock). Reported on v1.2.2: PAPER on TESTNET
// data, market xyz:NVDA, the chart said "loading candles from Hyperliquid…" for ever, because the testnet's `candleSnapshot` for it
// answers `[]` (HTTP 200) and the chart took an empty answer for no answer.
//
// The simulated core always has its candles at once, so the test gives the chart what the real core sends for such a market: the
// `candles_init` of the watched market is rewritten on its way (`__KERF_SANDBOX__.mangle` for the desk's own chart; the same rewrite on
// the output of the further connections, which the sandbox does not mangle), and the live `candle` messages of that market are held
// back, as a market nobody trades has none. The real core says where the history stands with `history` on `candles_init` ("loading",
// "ready", "failed" + `error`, crates/kerf/src/core.rs `candle_history`): an empty `candles` alone is all three.
//   - answer `[]` (history ready): "loading" is NOT shown, "No trades on <market> in this window (<network>)." is; the first candle that
//     prints takes the chart out of it by itself
//   - changing the interval goes back to loading, never the previous interval's state
//   - no answer: after the time for an answer (the test names 2 s on `__KERF_SANDBOX__.candleAnswerMs`; the real desk's is 10 s) the
//     error with its reason and Retry; a late answer replaces the error; Retry asks again and a good answer draws the candles
//   - a download the core says failed: its reason and Retry; a refused ask (HTTP 400): the same
//   - the same on a further chart (its own connection)
// At 1366x768 and 1920x1080; every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots of the three
// states. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { openChart, pickTimeframe } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { valueIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-chart-states");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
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
const CHART = "main [data-axis-rows]";

/** What chart `index` says in its middle: the state (null: candles are on show), its words, whether it offers Retry, and its candle count. */
const note = (index = 0) =>
  desk.page.evaluate(
    (selector, n) => {
      const wrap = document.querySelectorAll(selector)[n];
      const found = wrap?.querySelector("[data-chart-note]");
      return {
        kind: found ? found.dataset.chartNote : null,
        text: found ? (found.querySelector("[data-chart-note-text]")?.textContent ?? "") : "",
        retry: found ? found.querySelector("[data-chart-retry]")?.textContent.trim() ?? null : null,
        bars: Number(wrap?.dataset.chartBars),
      };
    },
    CHART,
    index,
  );
const waitNote = (index, kind, what) =>
  desk.page.waitFor((n, want) => {
    const wrap = document.querySelectorAll("main [data-axis-rows]")[n];
    const found = wrap?.querySelector("[data-chart-note]");
    return (found ? found.dataset.chartNote : null) === want;
  }, { args: [index, kind], what, timeout: 15_000 });
const waitBars = (index, count, what) =>
  desk.page.waitFor((n, least) => Number(document.querySelectorAll("main [data-axis-rows]")[n]?.dataset.chartBars) >= least && !document.querySelectorAll("main [data-axis-rows]")[n].querySelector("[data-chart-note]"), { args: [index, count], what, timeout: 15_000 });

/**
 * What the core sends for the market under test, by mode: `pass` (as the sandbox does), `empty` (history ready, no candle, no live
 * candle), `silent` (nothing: the core does not answer), `failed` (history failed, with its reason), `loading` (history loading).
 * The same rewrite on the desk's own socket (the sandbox's `mangle`) and on the output of the further connections.
 */
const install = () =>
  desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const hold = (window.__hold = { mode: "pass", coin: "", network: null, why: "candles for HYPE 1m are not available right now: HTTP 429" });
    const rewrite = (m) => {
      if (hold.mode === "pass" || !hold.coin) return m;
      if (m.t === "candle" && m.coin === hold.coin) return { t: "noop" };
      if (m.t !== "candles_init" || m.coin !== hold.coin) return m;
      if (hold.mode === "empty") return { ...m, candles: [], history: "ready", error: null };
      if (hold.mode === "failed") return { ...m, candles: [], history: "failed", error: hold.why };
      if (hold.mode === "loading") return { ...m, candles: [], history: "loading", error: null };
      return { t: "noop" };
    };
    const was = box.mangle;
    box.mangle = (m) => {
      const out = rewrite(was ? was(m) : m);
      return out.t === "hello" && hold.network ? { ...out, network: hold.network } : out;
    };
    // the further connections of the sandbox are not mangled: what they send is rewritten at the source
    window.__patchSides = () => {
      for (const side of box.desk().sides.values()) {
        if (side.held) continue;
        side.held = true;
        const out = side.out;
        side.out = (m) => out(rewrite(m));
      }
    };
  });
const mode = (name, coin, extra = {}) =>
  desk.page.evaluate(
    (m, c, more) => {
      Object.assign(window.__hold, { mode: m, coin: c }, more);
    },
    name,
    coin,
    extra,
  );
/** The answer a good core gives for the market: its candles, history ready. */
const goodAnswer = (coin, interval) =>
  desk.page.evaluate(
    (c, i) => {
      window.__hold.mode = "pass";
      const core = window.__KERF_SANDBOX__.desk();
      core.send({ t: "candles_init", coin: c, interval: i, candles: core.candlesOf(c, i), history: "ready", error: null });
    },
    coin,
    interval,
  );
const limit = (ms) => desk.page.evaluate((v) => (window.__KERF_SANDBOX__.candleAnswerMs = v), ms);
// the timeframe of a chart: in its own header when the dock shows more than one chart, else the one switch of the page
const interval = async (label, cell = 0) => {
  if (await desk.page.evaluate((c) => document.querySelector(`[data-chart-cell-header="${c}"]`) !== null, cell)) return pickTimeframe(desk.page, cell, label);
  return desk.page.click((l) => [...document.querySelector("main").querySelectorAll("button[aria-pressed]")].find((b) => b.offsetParent !== null && b.textContent.trim() === l && /candles/.test(b.title)), label);
};
const asks = async () => (await desk.requests("/api/candles/watch")).map((r) => ({ coin: r.body.coin, interval: r.body.interval, connection: r.body.connection ?? null }));


for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: an empty answer is "no trades", not loading; the first candle that prints takes the chart out of it; a new interval is loading, never the state before`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(0, 100, "the candles of the market");
    await install();
    // the desk says TESTNET, as in the owner's report
    await mode("pass", "", { network: "testnet" });
    await desk.page.evaluate(() => {
      const core = window.__KERF_SANDBOX__.desk();
      core.send(core.hello());
    });
    await desk.run(4);
    await waitBars(0, 100, "the candles after the hello of a testnet desk");
    const name = await desk.page.evaluate((c) => window.__KERF_SANDBOX__.desk().market(c).name || c, "HYPE");
    assert.ok(name !== "" && name !== "—", `the chart names its market: ${name}`);
    await limit(60_000);
    await mode("empty", "HYPE");
    await interval("5m");
    await waitNote(0, "empty", "the empty state after an answer of no candles");
    const empty = await note();
    assert.equal(empty.kind, "empty");
    assert.equal(empty.text, `No trades on ${name} in this window (TESTNET).`);
    assert.equal(empty.bars, 0);
    assert.equal(empty.retry, null, "no Retry: the answer is the answer");
    assert.equal(await desk.count(`${CHART} [data-chart-note="loading"]`), 0, "loading is not shown after the answer");
    assert.doesNotMatch(await desk.text(CHART), /loading candles/i);
    await desk.probe(`${at} empty state`, "main");
    await shot(`${at}-empty`);
    // it stays so: nothing makes the empty answer an error
    await desk.run(40);
    assert.equal((await note()).kind, "empty");
    // the first trade prints: the chart leaves the empty state by itself
    await mode("pass", "HYPE");
    await desk.run(8);
    await waitBars(0, 1, "the chart with the candle that printed");
    assert.equal((await note()).kind, null);
    // the answer is empty again, then the interval changes while the core is silent: loading, not the empty state of the interval before
    await mode("empty", "HYPE");
    await interval("15m");
    await waitNote(0, "empty", "the empty state of the next interval");
    await mode("silent", "HYPE");
    await interval("1h");
    await waitNote(0, "loading", "loading after the interval changed");
    const loading = await note();
    assert.equal(loading.text, "Loading history…");
    assert.equal(loading.bars, 0);
    assert.ok(!/No trades/.test(loading.text));
    await desk.run(10);
    assert.equal((await note()).kind, "loading", "and it waits: no answer is not an answer");
    await shot(`${at}-loading`);
    // the answer comes with candles: they are drawn
    await goodAnswer("HYPE", "1h");
    await waitBars(0, 50, "the candles of the answer");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: no answer within the time is an error with Retry; a late answer replaces it; Retry asks again and a good answer draws the candles`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(0, 100, "the candles of the market");
    await install();
    await limit(2000);
    await mode("silent", "HYPE");
    await interval("5m");
    await waitNote(0, "loading", "loading while the core is silent");
    await waitNote(0, "error", "the error when no answer came in time");
    const err = await note();
    assert.equal(err.text, "No candles for HYPE within 2 s.", `${at}: the reason names the market and the time`);
    assert.equal(err.retry, "Retry");
    assert.equal(err.bars, 0);
    await desk.probe(`${at} error state`, "main");
    await shot(`${at}-error`);
    // the answer comes late: it replaces the error
    await goodAnswer("HYPE", "5m");
    await waitBars(0, 100, "the late answer to replace the error");
    // silent again, an error again: Retry asks again, and the answer that follows draws the candles
    await mode("silent", "HYPE");
    await interval("15m");
    await waitNote(0, "error", "the error of the second silence");
    await mode("pass", "HYPE");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("main [data-axis-rows] [data-chart-retry]"));
    await waitBars(0, 100, "the candles after Retry");
    const again = await asks();
    assert.deepEqual(again.map((a) => [a.coin, a.interval]), [["HYPE", "15m"]], "Retry asked the core again for the same market and interval, once");
    assert.equal((await note()).kind, null);
    // Retry that is not answered either: loading again for a new wait, then the error again
    await mode("silent", "HYPE");
    await interval("30m");
    await waitNote(0, "error", "the error of the third silence");
    await desk.page.click(() => document.querySelector("main [data-axis-rows] [data-chart-retry]"));
    await waitNote(0, "loading", "loading again after Retry");
    await waitNote(0, "error", "the error again when Retry is not answered");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a download the core says failed is an error in its words; a refused ask is one too; Retry asks again`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await waitBars(0, 100, "the candles of the market");
    await install();
    await limit(60_000);
    await mode("failed", "HYPE", { why: "candles for HYPE 4h are not available right now: HTTP 429" });
    await interval("4h");
    await waitNote(0, "error", "the error of a failed download");
    const failed = await note();
    assert.equal(failed.text, "Candles for HYPE 4h are not available right now: HTTP 429.");
    assert.equal(failed.retry, "Retry");
    // Retry, and the core answers well this time
    await mode("pass", "HYPE");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("main [data-axis-rows] [data-chart-retry]"));
    await waitBars(0, 100, "the candles after Retry");
    assert.equal((await asks()).length, 1, "one ask");
    // the core refuses the ask (HTTP 400): the same state, with the core's reason
    await desk.page.evaluate(() => {
      const transport = window.__KERF_SANDBOX__.transport;
      const real = transport.fetch.bind(transport);
      window.__refuse = true;
      transport.fetch = (path, init) => {
        if (window.__refuse && path === "/api/candles/watch" && JSON.parse(init?.body ?? "{}").coin) return Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "candles are not served for this market" }) });
        return real(path, init);
      };
    });
    await interval("1h");
    await waitNote(0, "error", "the error of a refused ask");
    const refused = await note();
    assert.equal(refused.text, "Candles are not served for this market.");
    assert.equal(refused.retry, "Retry");
    await desk.page.evaluate(() => (window.__refuse = false));
    await desk.page.click(() => document.querySelector("main [data-axis-rows] [data-chart-retry]"));
    await waitBars(0, 100, "the candles after Retry of a refused ask");
    assert.deepEqual(errors().filter((e) => !/candles are not served|400/i.test(e)), [], "no console error");
  });

  test(`${at}: a further chart has the same three states on its own connection, and the first chart is not touched`, { skip }, async () => {
    await openChart(desk, { width, height, layout: "2" });
    await desk.page.waitFor(() => {
      const found = [...document.querySelectorAll("main [data-axis-rows]")].map((w) => Number(w.dataset.chartBars));
      return found.length === 2 && found.every((n) => n >= 100);
    }, { what: "the candles of both charts" });
    await install();
    await desk.page.evaluate(() => window.__patchSides());
    const other = await valueIn(desk.page, '[data-chart-cell-header="1"] [data-select]');
    const otherName = await desk.page.evaluate(() => document.querySelector('[data-chart-cell-header="1"] [data-select]').innerText.trim());
    await limit(2000);
    // an answer of no candles
    await mode("empty", other);
    await interval("4h", 1);
    await waitNote(1, "empty", "the empty state of the further chart");
    const empty = await note(1);
    assert.equal(empty.text, `No trades on ${otherName} in this window (MAINNET).`);
    assert.equal(await desk.count(`${CHART} [data-chart-note="loading"]`), 0);
    assert.deepEqual((await note(0)).kind, null, "the first chart keeps its candles and says nothing");
    await shot(`${at}-side-empty`);
    // silence: loading, then the error, Retry, the good answer
    await mode("silent", other);
    await interval("1h", 1);
    await waitNote(1, "loading", "loading on the further chart");
    await waitNote(1, "error", "the error of the further chart");
    const err = await note(1);
    assert.equal(err.text, `No candles for ${otherName} within 2 s.`);
    assert.equal(err.retry, "Retry");
    await mode("pass", other);
    await desk.clearRequests();
    await desk.page.click(() => document.querySelectorAll("main [data-axis-rows]")[1].querySelector("[data-chart-retry]"));
    await waitBars(1, 100, "the candles of the further chart after Retry");
    const further = await asks();
    assert.deepEqual(further.map((a) => [a.coin, a.interval]), [[other, "1h"]], "the further chart asked again, once");
    assert.ok(await desk.page.evaluate((id) => [...window.__KERF_SANDBOX__.desk().sides.keys()].includes(id), further[0].connection), "on a connection of its own");
    assert.ok((await note(0)).bars >= 100, "the first chart is untouched");
    assert.deepEqual(errors(), [], "no console error");
  });
}
