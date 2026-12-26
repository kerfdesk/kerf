// node --test scripts/measure/fills.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimFills } from "./fills.mjs";

const T0 = Date.parse("2026-12-15T19:46:50Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const row = (s, side, size, liquidity = "taker", owner = "manual", market = "BTC") => ({ time_utc: at(s), market, owner, side, size: String(size), liquidity });
const order = (method, s, e, side, size, owner = null) => ({ method, coin: "BTC", side, size, sent: T0 + s * 1000, ended: T0 + e * 1000, owner });

test("the next market order of the same side keeps its own fill", () => {
  const rows = [row(0.6, "SELL", 0.00026), row(11.5, "SELL", 0.00026)];
  const [a, b] = [order("taker", 0, 2.6, "sell", 0.00026), order("taker", 10.9, 14, "sell", 0.00026)];
  const got = claimFills(rows, [a, b]);
  assert.deepEqual([got.get(a), got.get(b)], [[rows[0]], [rows[1]]]);
});

test("the close of a leftover belongs to no order", () => {
  const rows = [row(0.8, "SELL", 0.00026), row(13.6, "SELL", 0.00026)];
  const a = order("taker", 0, 1.1, "sell", 0.00026);
  assert.deepEqual(claimFills(rows, [a]).get(a), [rows[0]]);
});

test("a market order keeps every part of its fill", () => {
  const rows = [row(0.8, "BUY", 0.0001), row(0.8, "BUY", 0.00016), row(1.5, "BUY", 0.00026)];
  const a = order("taker", 0, 1.1, "buy", 0.00026);
  assert.deepEqual(claimFills(rows, [a]).get(a), rows.slice(0, 2));
});

test("an overfill of a Chase order stays its own, a task goes by its name", () => {
  const rows = [row(7, "SELL", 0.18, "maker"), row(8, "SELL", 0.19, "maker"), row(8, "SELL", 0.19, "maker", "engine#7")];
  const [a, b] = [order("chase_hl", 0, 9, "sell", 0.19), order("smart_maker", 0, 9, "sell", 0.19, "engine#7")];
  const got = claimFills(rows, [a, b]);
  assert.deepEqual([got.get(a), got.get(b)], [rows.slice(0, 2), [rows[2]]]);
});
