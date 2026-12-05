import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLevels } from "../src/chart.ts";

// a long of 1 BTC from 60,000 with its stop and a ladder of three rungs, as the core lists them
const long = { coin: "BTC", szi: "1", entry_px: 60000 };
const trigger = (fields) => ({ coin: "BTC", is_buy: false, orig_sz: "1", owner: "stop#4", movable: true, ...fields });
const orders = [
  trigger({ oid: 10, px: "58000", sz: "1", trigger_px: "58000", tpsl: "sl" }),
  trigger({ oid: 11, px: "61000", sz: "0.3", trigger_px: "61000", tpsl: "tp", rung: { index: 0, of: 3, share_pct: 30 } }),
  trigger({ oid: 12, px: "62000", sz: "0.3", trigger_px: "62000", tpsl: "tp", rung: { index: 1, of: 3, share_pct: 30 } }),
  trigger({ oid: 13, px: "63000", sz: "0.4", trigger_px: "63000", tpsl: "tp", rung: { index: 2, of: 3, share_pct: 40 } }),
];

test("every rung is a line of its own, named by its place and share", () => {
  const levels = chartLevels("BTC", orders, [long], []);
  assert.deepEqual(
    levels.map((l) => [l.label, l.px]),
    [
      ["ENTRY LONG", 60000],
      ["SL", 58000],
      ["TP 1/3 30%", 61000],
      ["TP 2/3 30%", 62000],
      ["TP 3/3 40%", 63000],
    ],
  );
});

test("a rung is dragged by its own order and closes only its own size", () => {
  const levels = chartLevels("BTC", orders, [long], []);
  // each carries where the other side of the trade stands, for the R:R on its plate: the stop, and the rungs' average by size
  const sides = { stopPx: 58000, targetPx: 62100 };
  assert.deepEqual(levels[3].move, { kind: "tp", oid: 12, long: true, entry: 60000, szi: 0.3, ...sides });
  assert.deepEqual(levels[4].move, { kind: "tp", oid: 13, long: true, entry: 60000, szi: 0.4, ...sides });
  // the stop keeps closing the whole position
  assert.equal(levels[1].move.szi, 1);
});

test("after the first rung only the rungs left are drawn", () => {
  const left = { ...long, szi: "0.7" };
  const levels = chartLevels("BTC", [{ ...orders[0], sz: "0.7" }, orders[2], orders[3]], [left], []);
  assert.deepEqual(levels.map((l) => l.label), ["ENTRY LONG", "SL", "TP 2/3 30%", "TP 3/3 40%"]);
  assert.equal(levels[1].move.szi, 0.7);
});

const protector = (badge, config, trigger_px = 60600) => ({ coin: "BTC", mode: "trail", badge, finished_ms: null, trigger_px, config });

test("a trail that waits for a price draws that price, one that trails at once draws none", () => {
  const atPx = { mode: "trail", activate_pct: 0, trail_pct: 0.5, min_step_bps: 20, activate_px: 61500, cooldown_ms: 3000 };
  const waiting = chartLevels("BTC", [], [long], [protector("TRAIL ARMED", atPx, 61500)]);
  assert.deepEqual(waiting.map((l) => [l.label, l.px]), [["ENTRY LONG", 60000], ["TRAIL ON", 61500]]);
  const atOnce = { mode: "trail", activate_pct: 0, trail_bps: 40, trail_pct: 0, min_step_bps: 20, cooldown_ms: 3000 };
  assert.deepEqual(chartLevels("BTC", [], [long], [protector("TRAILING", atOnce, 60000)]).map((l) => l.label), ["ENTRY LONG"]);
  // the profit trigger as before
  const atPct = { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 };
  assert.deepEqual(chartLevels("BTC", [], [long], [protector("TRAIL ARMED", atPct)]).map((l) => [l.label, l.px])[1], ["TRAIL ON", 60600]);
});

const autoBe = (extra) => ({ coin: "BTC", mode: "auto_be", badge: "BE ARMED", finished_ms: null, trigger: "profit", trigger_px: 60480, breakeven_px: 60125.5, config: { mode: "auto_be", trigger_pct: 0.8, offset_bps: null, cooldown_ms: 3000 }, ...extra });

test("an armed Auto-BE draws the mark it waits for and, dashed, the stop it will set", () => {
  const levels = chartLevels("BTC", [], [long], [autoBe()]);
  assert.deepEqual(levels.map((l) => [l.label, l.px, l.tone]), [["ENTRY LONG", 60000, "entry"], ["BE TRIG", 60480, "trigger"], ["BE", 60125.5, "be"]]);
  assert.equal(levels[2].move, undefined, "a level to watch, not an order to drag");
});

test("an Auto-BE that waits for the first take-profit alone has no trigger line, only its breakeven", () => {
  const tp1 = autoBe({ trigger: "tp1", trigger_px: null, config: { mode: "auto_be", trigger_pct: 0, offset_bps: 20, after_tp1: true, cooldown_ms: 3000 } });
  assert.deepEqual(chartLevels("BTC", [], [long], [tp1]).map((l) => l.label), ["ENTRY LONG", "BE"]);
  // with a profit trigger too, both lines
  const either = autoBe({ trigger: "profit_or_tp1" });
  assert.deepEqual(chartLevels("BTC", [], [long], [either]).map((l) => l.label), ["ENTRY LONG", "BE TRIG", "BE"]);
});

test("once the breakeven stop is set, or on a trail, the BE line is gone", () => {
  assert.deepEqual(chartLevels("BTC", [], [long], [autoBe({ badge: "BE DONE", finished_ms: 1 })]).map((l) => l.label), ["ENTRY LONG"]);
  const trail = protector("TRAIL ARMED", { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 });
  assert.deepEqual(chartLevels("BTC", [], [long], [{ ...trail, breakeven_px: null }]).map((l) => l.label), ["ENTRY LONG", "TRAIL ON"]);
});
