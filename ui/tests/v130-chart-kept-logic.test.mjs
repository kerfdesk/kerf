// The chart over a restart of the core (src/chartLoad.ts). Reported on 1.3.0: a wallet was connected and LIVE switched on, the core started four
// times in a minute, its history waited in the desk's own queue, and the chart stood with one candle. The candles of the same market and
// interval stay until the new history is there; the few that printed since the start wait for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askedAgain, chartLoad, chartNote, ENOUGH_ALONE, retryPause, shown, takeInit } from "../src/chartLoad.ts";

const T0 = 1_000_000;
const MIN = 60_000;
const bar = (n, c = 100) => ({ t: n * 60_000, o: c, h: c, l: c, c, v: 1, n: 1 });
const bars = (from, to) => Array.from({ length: to - from }, (_, i) => bar(from + i));
const init = (candles, history, more = {}) => ({ t: "candles_init", candles, history, error: null, ...more });

test("a core that started and has no history yet leaves the candles on the chart; its history replaces them", () => {
  let held = takeInit({ items: [], asked: T0 }, init(bars(0, 200), "ready"), T0, MIN);
  assert.equal(shown(held).length, 200);
  for (let start = 0; start < 4; start += 1) {
    held = takeInit({ ...held, ...askedAgain(T0 + start) }, init([], "loading"), T0 + start, MIN);
    assert.equal(shown(held).length, 200, `start ${start + 1}`);
    assert.equal(held.history, "loading");
  }
  held = takeInit(held, init([bar(200, 7)], "failed", { error: "HTTP 429" }), T0, MIN);
  assert.equal(shown(held).length, 201, "a failed history keeps them too, with the candle that printed");
  assert.equal(shown(held).at(-1).c, 7);
  assert.equal(held.why, "HTTP 429");
  held = takeInit(held, init(bars(150, 210), "ready"), T0, MIN);
  assert.equal(held.history, "ready");
  assert.equal(shown(held).length, 210, "a history cut short does not shorten the chart");
  assert.equal(shown(held)[200].c, 100, "the candles of the history win");
});

test("no hole: a history fills the minutes the core was away, and one that starts after a break replaces what was there", () => {
  const steps = (candles) => candles.slice(1).filter((c, i) => c.t - candles[i].t !== MIN).length;
  const calm = shown(takeInit({ items: [] }, init(bars(40, 400), "ready"), T0, MIN));
  // the core was away for minutes 390 to 396: only 397 printed since
  let held = takeInit({ items: bars(30, 390), whole: true, asked: T0 }, init([bar(397)], "loading"), T0, MIN);
  assert.equal(steps(shown(held)), 1, "the hole of the restart, until the history is there");
  held = takeInit(held, init(bars(40, 400), "ready"), T0, MIN);
  assert.deepEqual(shown(held), calm, "the same candles as after a calm start");
  const slept = takeInit({ items: bars(0, 100), whole: true }, init(bars(500, 520), "ready"), T0, MIN);
  assert.equal(shown(slept).length, 20, "time is missing between the two: the history alone");
  assert.equal(steps(shown(slept)), 0);
});

test("one live candle without a history is not a chart; enough of them are, and so is a short history", () => {
  const alone = takeInit({ items: [], asked: T0 }, init([bar(1)], "loading"), T0, MIN);
  assert.equal(shown(alone).length, 0);
  assert.equal(chartLoad({ ...alone, count: 0, now: T0 + 1 }).state, "loading");
  assert.equal(shown({ ...alone, items: bars(0, ENOUGH_ALONE) }).length, ENOUGH_ALONE);
  assert.equal(shown(takeInit({ items: [] }, init([bar(1)], "ready"), T0, MIN)).length, 1, "a market that is one candle old");
  assert.equal(shown(takeInit({ items: [] }, { candles: [bar(1)] }, T0, MIN)).length, 1, "an older core says no history: its candles are the answer");
  assert.equal(takeInit({ items: [] }, { candles: [] }, T0, MIN).history, undefined);
});

test("an ask that waits in the desk's own queue has its time from when it goes out, and the chart says when", () => {
  const held = takeInit({ items: [], asked: T0 }, init([], "loading", { wait_ms: 18_000 }), T0, MIN);
  assert.equal(held.goes, T0 + 18_000);
  assert.equal(chartLoad({ ...held, count: 0, now: T0 + 27_999 }).state, "loading");
  assert.equal(chartLoad({ ...held, count: 0, now: T0 + 28_000 }).state, "error");
  assert.equal(chartNote({ state: "loading" }, { name: "BTC", goes: held.goes }).at, T0 + 18_000);
  for (const wait_ms of [null, 0, -5, "18", undefined]) assert.equal(takeInit({ items: [] }, init([], "loading", { wait_ms }), T0, MIN).goes, undefined, String(wait_ms));
});

test("the chart asks again by itself after 2, 4 and 8 s, then every 15 s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 50].map(retryPause), [2000, 4000, 8000, 15_000, 15_000, 15_000]);
});

test("two histories in a row: the second one's candles go into the middle of the row", () => {
  // the core says its candles of before at once, then the ones it has read since
  let held = takeInit({ items: bars(30, 390), whole: true, asked: T0 }, init([...bars(35, 390), bar(397)], "ready"), T0, MIN);
  assert.equal(held.history, "ready");
  held = takeInit(held, init(bars(38, 398), "ready"), T0, MIN);
  assert.deepEqual(shown(held).map((c) => c.t), bars(38, 398).map((c) => c.t));
});

test("the time to answer starts with the core's start, not with the ask of the core before", () => {
  const old = { items: [], asked: T0, history: "failed", why: "HTTP 429", goes: T0 + 5 };
  const now = T0 + 60_000;
  const held = takeInit({ ...old, ...askedAgain(now) }, init([bar(1)], "loading"), now + 300, MIN);
  assert.deepEqual(chartLoad({ ...held, count: shown(held).length, now: now + 300 }), { state: "loading" });
  assert.equal(chartLoad({ ...held, count: 0, now: now + 10_000 }).state, "error");
});
