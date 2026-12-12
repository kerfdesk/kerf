// v1.2.3, the latency badges (src/rttLevel.ts). 250-400 ms to Hyperliquid is a normal link outside Asia, and the badges used to turn amber
// at about 300 ms ("Slow · 301 ms" yellow, "229 ms" green): every screenshot a user posted made the desk look slow. Now: neutral below
// 600 ms, "High RTT" (amber) from 600 ms, "Slow" (amber) from 1000 ms. It is display only; the sandbox's link (src/demo/link.ts) says the
// same as the core (crates/kerf/src/core_v120.rs, tested there).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SimLink } from "../src/demo/link.ts";
import { RTT_HIGH_MS, RTT_SLOW_MS, rttLevel, rttLevelOfMs, rttWord } from "../src/rttLevel.ts";

test("the thresholds: 599 is neutral, 600 is High RTT, 999 is High RTT, 1000 is Slow", () => {
  assert.equal(RTT_HIGH_MS, 600);
  assert.equal(RTT_SLOW_MS, 1000);
  const levels = [0, 40, 229, 250, 301, 400, 599, 599.9, 600, 640, 999, 999.4, 1000, 1250, 5000].map((ms) => [ms, rttLevelOfMs(ms)]);
  assert.deepEqual(levels, [
    [0, "ok"],
    [40, "ok"],
    [229, "ok"],
    [250, "ok"],
    [301, "ok"],
    [400, "ok"],
    [599, "ok"],
    [599.9, "ok"],
    [600, "high"],
    [640, "high"],
    [999, "high"],
    [999.4, "high"],
    [1000, "slow"],
    [1250, "slow"],
    [5000, "slow"],
  ]);
  for (const nothing of [null, undefined, NaN, Infinity * 0]) assert.equal(rttLevelOfMs(nothing), "ok");
});

test("the words of the levels", () => {
  assert.equal(rttWord("ok"), "");
  assert.equal(rttWord("high"), "High RTT");
  assert.equal(rttWord("slow"), "Slow");
});

const view = (over) => ({ ack_p50_ms: null, ack_samples: 0, ws_p50_ms: null, ws_samples: 0, high: false, shown_ms: null, text: null, ...over });

test("the level of the core's state.rtt: its `high` gates it, its figure decides the word", () => {
  assert.equal(rttLevel(undefined), "ok", "an older core sends no rtt");
  assert.equal(rttLevel(null), "ok");
  assert.equal(rttLevel(view({ high: false, shown_ms: 229 })), "ok");
  // the core does not call the link high: neutral, whatever the figure says
  assert.equal(rttLevel(view({ high: false, shown_ms: 1500 })), "ok");
  assert.equal(rttLevel(view({ high: true, shown_ms: 600 })), "high");
  assert.equal(rttLevel(view({ high: true, shown_ms: 980 })), "high");
  assert.equal(rttLevel(view({ high: true, shown_ms: 1000 })), "slow");
  assert.equal(rttLevel(view({ high: true, shown_ms: 1500 })), "slow");
  // an older core flagged 300 ms: below 600 it is neutral now
  assert.equal(rttLevel(view({ high: true, shown_ms: 301 })), "ok");
  assert.equal(rttLevel(view({ high: true, shown_ms: 599 })), "ok");
  // flagged with no figure to count: the core said so
  assert.equal(rttLevel(view({ high: true, shown_ms: null })), "high");
});

test("the sandbox's simulated link says what the core says: 599 neutral, 600 High RTT, 999 High RTT, 1000 Slow, by the acknowledgement or by five pings", () => {
  const link = new SimLink(42);
  const at = (options) => {
    link.set(options, 42, 0);
    const v = link.view();
    return [v.high, v.text === null ? null : v.text.split(" (")[0], v.shown_ms];
  };
  const fast = at(null);
  assert.deepEqual(fast.slice(0, 2), [false, null], "the simulated link is fast");
  assert.ok(fast[2] > 50 && fast[2] < 200, `about 110 ms: ${fast[2]}`);
  assert.deepEqual(at({ ack_ms: 301 }), [false, null, 301], "301 ms is a normal link outside Asia");
  assert.deepEqual(at({ ack_ms: 599 }), [false, null, 599]);
  assert.deepEqual(at({ ack_ms: 600 }), [true, "High RTT", 600]);
  assert.deepEqual(at({ ack_ms: 999 }), [true, "High RTT", 999]);
  assert.deepEqual(at({ ack_ms: 1000 }), [true, "Slow", 1000]);
  link.set(null, 42, 0);
  // the socket: the last five pings, all from 600 ms
  assert.deepEqual(at({ ws_ms: 599 }).slice(0, 2), [false, null]);
  assert.deepEqual(at({ ws_ms: 250 }).slice(0, 2), [false, null], "250 ms pings are normal");
  assert.deepEqual(at({ ws_ms: 600 }), [true, "High RTT", 600]);
  assert.deepEqual(at({ ws_ms: 1000 }), [true, "Slow", 1000]);
});
