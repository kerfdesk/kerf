// The seven timeframes of the chart (1m, 5m, 15m, 30m, 1h, 4h, 1d), without a browser: the list and the tables built from it, what the sandbox
// answers for each width (candles on the grid of their width, the core's words for a width it does not serve), the MCP tool that
// names them, and the places that read a width from the address or from a saved layout. The page itself is in timeframes-visual.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { INTERVALS, DEFAULT_CELLS, parseCells, timeLabel, vwap } from "../src/chart.ts";
import { loadScriptEngineSync } from "../src/demo/scriptEngine.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { INTERVAL_MS as FLOW_MS } from "../src/flow.ts";
import { isInterval } from "../src/layouts.ts";
import { parsePop } from "../src/popout.ts";

const NOW = 1_795_800_000_000;
const WIDTHS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"];
const SPAN = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

function rig() {
  const sim = new DemoDesk({ seed: 42, now: NOW, warmupTicks: 200 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const watch = (body) => sim.request("POST", "/api/candles/watch", body);
  const lastInit = () => messages.filter((message) => message.t === "candles_init").at(-1);
  return { sim, messages, watch, lastInit };
}

test("the chart has the core's seven timeframes in the order of the keys 1 to 7, and every table of widths has all seven", () => {
  assert.deepEqual(INTERVALS, WIDTHS);
  assert.deepEqual(Object.keys(FLOW_MS), WIDTHS);
  for (const interval of WIDTHS) {
    assert.equal(FLOW_MS[interval], SPAN[interval], `flow ${interval}`);
    assert.equal(isInterval(interval), true, `a layout may name ${interval}`);
  }
  // the two other tables are in modules that import the page's own code (they cannot be loaded here): their lines are read as text
  for (const file of ["../src/scriptStore.ts", "../src/spread.ts"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    const line = text.split("\n").find((row) => /Record<CandleInterval, number>/.test(row));
    assert.ok(line, `${file} has a table of widths`);
    for (const interval of WIDTHS) assert.ok(line.includes(`"${interval}": ${String(SPAN[interval]).replace(/(\d)(?=(\d{3})+$)/g, "$1_")}`), `${file}: ${interval} in ${line.trim()}`);
  }
  for (const other of ["2m", "3h", "1D", "1w", "", "4H", 4, null, undefined]) assert.equal(isInterval(other), false, String(other));
});

test("the sandbox serves candles of each width on the grid of that width, up to the open one", () => {
  const { sim, watch, lastInit } = rig();
  for (const interval of WIDTHS) {
    const answer = watch({ coin: "BTC", interval });
    assert.equal(answer.status, 200, interval);
    const init = lastInit();
    assert.equal(init.interval, interval);
    assert.equal(init.coin, "BTC");
    assert.ok(init.candles.length >= 300, `${interval}: ${init.candles.length} candles`);
    assert.ok(init.candles.every((candle, i) => candle.t % SPAN[interval] === 0 && (i === 0 || candle.t - init.candles[i - 1].t === SPAN[interval])), `${interval}: one candle every ${SPAN[interval]} ms, on the grid`);
    const last = init.candles.at(-1);
    assert.equal(last.t, Math.floor(sim.now / SPAN[interval]) * SPAN[interval], `${interval}: the last candle is the one open now`);
    for (const candle of init.candles) assert.ok(candle.h >= Math.max(candle.o, candle.c) && candle.l <= Math.min(candle.o, candle.c) && candle.v >= 0, `${interval}: a sound candle at ${candle.t}`);
  }
});

test("a minute made live has the volume of a minute of the history: no market's old bars shrink to a strip after five minutes of the demo", () => {
  const mean = (candles) => candles.reduce((sum, candle) => sum + candle.v, 0) / candles.length;
  for (const coin of ["BTC", "ETH", "HYPE", "PURR"]) {
    const { sim, watch, lastInit } = rig();
    watch({ coin, interval: "1m" });
    const past = lastInit().candles.slice(0, -1);
    const from = lastInit().candles.at(-1).t;
    while (sim.now < from + 6 * 60_000) sim.tick();
    watch({ coin, interval: "1m" });
    const live = lastInit().candles.filter((candle) => candle.t > from && candle.t <= from + 5 * 60_000);
    assert.equal(live.length, 5, coin);
    const ratio = mean(live) / mean(past);
    assert.ok(ratio > 0.5 && ratio < 2, `${coin}: a live minute has ${ratio.toFixed(2)} of the volume of an old one`);
  }
});

test("a 4h chart moves with the market: the open candle's close is the mid, and its high and low keep the whole path", () => {
  const { sim, messages, watch, lastInit } = rig();
  watch({ coin: "ETH", interval: "4h" });
  const first = lastInit().candles.at(-1);
  for (let i = 0; i < 60; i += 1) sim.tick();
  // the live candle is pushed on every tick while the watch is open (the last two candles of the series): the last one seen is the open candle now
  const updates = messages.filter((message) => message.t === "candle" && message.interval === "4h");
  assert.ok(updates.length >= 10, `${updates.length} pushes`);
  const candle = updates.at(-1).cs.at(-1);
  assert.equal(candle.t, first.t, "the same 4 hour candle is still open");
  assert.ok(candle.h >= first.h && candle.l <= first.l, "its range only widens");
  assert.ok(candle.c > 0);
});

test("a width the core does not serve is refused in the core's words, a missing one is the core's default (1m), and a word that only looks like a width is not one", () => {
  const { watch, lastInit } = rig();
  for (const bad of ["x", "2m", "4H", "1D", "1w", "constructor", "toString", "__proto__", ""]) {
    const answer = watch({ coin: "BTC", interval: bad });
    assert.equal(answer.status, 400, JSON.stringify(bad));
    assert.equal(answer.body.ok, false);
    assert.equal(answer.body.error, `unknown variant ${JSON.stringify(bad)}, expected one of "1m", "5m", "15m", "30m", "1h", "4h", "1d"`);
  }
  assert.equal(watch({ coin: "BTC", interval: 4 }).status, 400);
  assert.match(watch({ coin: "BTC", interval: 4 }).body.error, /invalid type: .*expected a string/);
  // the body is read before the market: a bad width is refused whatever the coin
  assert.match(watch({ coin: "NOSUCH", interval: "9m" }).body.error, /^unknown variant "9m"/);
  assert.equal(watch({ coin: "BTC" }).status, 200);
  assert.equal(lastInit().interval, "1m", "none asked: the core's 1m");
  // no market stops the feed, and a bad width is refused even then
  assert.equal(watch({ coin: "" }).status, 200);
  assert.equal(watch({ coin: "", interval: "7m" }).status, 400);
});

test("the script bars and the backtest take the same seven widths, and refuse the rest in the same words", () => {
  loadScriptEngineSync();
  const { sim } = rig();
  const ask = (route, body) => sim.request("POST", route, body);
  for (const interval of WIDTHS) {
    const bars = ask("/api/script/bars", { coin: "HYPE", interval, bars: 60 });
    assert.equal(bars.status, 200, `${interval}: ${bars.body.error}`);
    assert.equal(bars.body.data.market.interval, interval);
    assert.ok(bars.body.data.time.every((t, i) => t % SPAN[interval] === 0 && (i === 0 || t - bars.body.data.time[i - 1] === SPAN[interval])), `${interval}: on its grid`);
  }
  const bad = ask("/api/script/bars", { coin: "HYPE", interval: "45m" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'unknown variant "45m", expected one of "1m", "5m", "15m", "30m", "1h", "4h", "1d"');
  const backtest = ask("/api/script/backtest", { source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))", coin: "HYPE", interval: "4h", bars: 200 });
  assert.equal(backtest.status, 200, backtest.body.error);
  assert.equal(backtest.body.data.output.market.interval, "4h");
});

test("the MCP backtest tool names all seven widths in its schema and in its refusal", () => {
  loadScriptEngineSync();
  const { sim } = rig();
  // the tool is offered with the panel's read-only switch off
  sim.request("POST", "/api/mcp/config", { read_only: false });
  let id = 0;
  const rpc = (method, params) => sim.mcpRpc({ jsonrpc: "2.0", id: (id += 1), method, ...(params === undefined ? {} : { params }) });
  const tools = rpc("tools/list").body.result.tools;
  const backtest = tools.find((tool) => tool.name === "run_script_backtest");
  assert.ok(backtest, "run_script_backtest is listed with read-only off");
  assert.deepEqual(backtest.inputSchema.properties.interval.enum, WIDTHS);
  const refused = rpc("tools/call", { name: "run_script_backtest", arguments: { source: "enter_long(close > 0)", coin: "BTC", interval: "2m" } }).body.result;
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, "interval is 1m, 5m, 15m, 30m, 1h, 4h or 1d, not 2m");
  const done = rpc("tools/call", { name: "run_script_backtest", arguments: { source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))", coin: "BTC", interval: "4h", bars: 200 } }).body.result;
  assert.equal(done.isError, false, done.content?.[0]?.text);
});

test("the axis writes the date on a 1h and a 4h chart and the time of day on the finer ones", () => {
  const t = new Date(2026, 10, 29, 3, 7).getTime();
  for (const interval of ["1h", "4h"]) assert.equal(timeLabel(t, interval, false), "29.11 03:07", interval);
  for (const interval of ["1m", "5m", "15m", "30m"]) assert.equal(timeLabel(t, interval, false), "03:07", interval);
  for (const interval of WIDTHS.filter((w) => w !== "1d")) assert.equal(timeLabel(t, interval, true), "29.11 03:07", `${interval} with the day asked for`);
});

test("a daily candle has the date of its own day of UTC wherever the desk runs", () => {
  const zone = process.env.TZ;
  try {
    for (const tz of ["America/New_York", "UTC", "Asia/Tokyo"]) {
      process.env.TZ = tz;
      for (const withDay of [false, true]) assert.equal(timeLabel(Date.UTC(2026, 11, 23), "1d", withDay), "23.12.2026", tz);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("the VWAP of the day is not drawn on daily candles, where the day is one of them", () => {
  const candles = (span) => Array.from({ length: 5 }, (_, i) => ({ t: Date.UTC(2026, 11, 20) + i * span, o: 100, h: 110, l: 90, c: 105, v: 3, n: 1 }));
  assert.deepEqual(vwap(candles(SPAN["1d"])), [null, null, null, null, null]);
  assert.ok(vwap(candles(SPAN["4h"])).every((v) => v !== null), "the day's 4h candles have it");
});

test("a saved layout, a stored set of charts and a pop-out address read the two new widths, and still drop one that is not a width", () => {
  const cells = parseCells(JSON.stringify([{ coin: "ETH", interval: "30m" }, { coin: "BTC", interval: "4h" }, { coin: "SOL", interval: "2h" }]));
  assert.deepEqual(cells, [{ coin: "ETH", interval: "30m" }, { coin: "BTC", interval: "4h" }, { coin: "SOL", interval: DEFAULT_CELLS[2].interval }]);
  assert.deepEqual(parsePop("?pop=chart&coin=ETH&interval=4h"), { panel: "chart", coin: "ETH", interval: "4h" });
  assert.deepEqual(parsePop("?pop=chart&coin=ETH&interval=30m"), { panel: "chart", coin: "ETH", interval: "30m" });
  assert.deepEqual(parsePop("?pop=chart&coin=ETH&interval=2h"), { panel: "chart", coin: "ETH" });
});
