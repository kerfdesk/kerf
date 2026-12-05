import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLevels } from "../src/chart.ts";

// what the core lists for an exchange trigger: an earlier session's stop is `earlier#N` and not
// movable until the desk adopts it, then `stop#N` (this session's id) and movable
const trigger = (fields) => ({ coin: "BTC", is_buy: false, px: "59000", sz: "0.5", orig_sz: "0.5", trigger_px: "59000", tpsl: "sl", ...fields });
const long = { coin: "BTC", szi: "0.5", entry_px: 60000 };

test("an earlier session's stop the desk adopted is dragged like its own: the line names that order and the size it closes", () => {
  const levels = chartLevels("BTC", [trigger({ oid: 111, owner: "stop#5", movable: true })], [long], []);
  assert.deepEqual(levels.map((l) => [l.label, l.px]), [["ENTRY LONG", 60000], ["SL", 59000]]);
  // the stop's own price rides along: the plate of a held line reads its R:R from it
  assert.deepEqual(levels[1].move, { kind: "sl", oid: 111, long: true, entry: 60000, szi: 0.5, stopPx: 59000 });
});

test("an adopted take-profit alone, on part of a short, closes only its own size", () => {
  const short = { coin: "ETH", szi: "-2", entry_px: 1700 };
  const tp = trigger({ oid: 222, coin: "ETH", is_buy: true, sz: "0.5", trigger_px: "1600", px: "1600", tpsl: "tp", owner: "stop#9", movable: true });
  const [, level] = chartLevels("ETH", [tp], [short], []);
  assert.equal(level.label, "TP");
  assert.deepEqual(level.move, { kind: "tp", oid: 222, long: false, entry: 1700, szi: -0.5, targetPx: 1600 });
});

test("an earlier session's stop with no position to guard is drawn but cannot be dragged", () => {
  const kept = chartLevels("BTC", [trigger({ oid: 333, owner: "earlier#7", movable: false })], [], []);
  assert.deepEqual(kept.map((l) => [l.label, l.px, l.move]), [["SL", 59000, undefined]]);
  // even one the core calls movable: without a position it has no stop to move
  const orphan = chartLevels("BTC", [trigger({ oid: 334, owner: "stop#8", movable: true })], [{ ...long, szi: "0" }], []);
  assert.equal(orphan[0].move, undefined);
});

test("the stops of another market, and of the same id on another market, stay off this chart", () => {
  const orders = [trigger({ oid: 1, owner: "stop#5", movable: true }), trigger({ oid: 2, coin: "xyz:BTC", owner: "stop#5", movable: true })];
  const levels = chartLevels("BTC", orders, [long, { coin: "xyz:BTC", szi: "1", entry_px: 61000 }], []);
  assert.deepEqual(levels.filter((l) => l.move).map((l) => l.move.oid), [1]);
});
