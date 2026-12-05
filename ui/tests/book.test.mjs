import assert from "node:assert/strict";
import { test } from "node:test";
import { obiShare, rememberLevels } from "../src/book.ts";

const rows = (...pairs) => pairs.map(([px, sz]) => ({ px, sz }));

test("a level whose size jumped counts a jump, a small change does not", () => {
  const first = rememberLevels(null, "xyz:NVDA", rows([130.6, 10], [130.61, 10]), 10, 1000);
  assert.equal(first.levels.get(130.6).n, 0, "nothing to compare the first frame with");
  const next = rememberLevels(first, "xyz:NVDA", rows([130.6, 30], [130.61, 11]), 30, 1100);
  assert.deepEqual(next.levels.get(130.6), { sz: 30, n: 1, up: true, at: 1100 });
  assert.equal(next.levels.get(130.61).n, 0, "+10 % is no jump");
  const shrunk = rememberLevels(next, "xyz:NVDA", rows([130.6, 5]), 30, 1200);
  assert.deepEqual(shrunk.levels.get(130.6), { sz: 5, n: 2, up: false, at: 1200 });
});

test("the first frame of another market has nothing to jump from, even at the same prices", () => {
  // xyz:NVDA and io:NVDA trade the same asset: their books share prices
  const xyz = rememberLevels(null, "xyz:NVDA", rows([130.6, 2], [130.61, 3], [130.62, 2]), 3, 1000);
  const io = rememberLevels(xyz, "io:NVDA", rows([130.6, 40], [130.61, 1], [130.62, 25]), 40, 1033);
  for (const [px, memory] of io.levels) assert.equal(memory.n, 0, `${px} pulsed on the switch`);
  assert.equal(io.coin, "io:NVDA");
  // from its second frame on, the new market's jumps count again
  assert.equal(rememberLevels(io, "io:NVDA", rows([130.61, 30]), 40, 1066).levels.get(130.61).n, 1);
});

test("only the levels on screen are remembered", () => {
  const before = rememberLevels(null, "BTC", rows([97000, 1], [96999, 1]), 1, 0);
  const after = rememberLevels(before, "BTC", rows([96999, 1]), 1, 1);
  assert.deepEqual([...after.levels.keys()], [96999]);
});

// the imbalance bar

test("the imbalance as two shares of one bar: the bids' share is (1 + obi) / 2", () => {
  assert.deepEqual(obiShare(0), { bidPct: 50, askPct: 50, bidText: "50%", askText: "50%", side: "flat", known: true });
  assert.deepEqual(obiShare(0.24), { bidPct: 62, askPct: 38, bidText: "62%", askText: "38%", side: "bid", known: true });
  assert.deepEqual(obiShare(-0.5), { bidPct: 25, askPct: 75, bidText: "25%", askText: "75%", side: "ask", known: true });
  assert.equal(obiShare(1).bidPct, 100);
  assert.equal(obiShare(-1).askPct, 100);
});

test("the two shares always add up to 100, whatever the rounding does", () => {
  for (let i = -100; i <= 100; i += 1) {
    const share = obiShare(i / 100);
    assert.equal(share.bidPct + share.askPct, 100, `obi ${i / 100}`);
    assert.ok(share.bidPct >= 0 && share.bidPct <= 100);
  }
});

test("a reading outside the range is held to it, and no reading is an even, empty bar with a dash", () => {
  assert.equal(obiShare(3).bidPct, 100);
  assert.equal(obiShare(-3).bidPct, 0);
  for (const none of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(obiShare(none), { bidPct: 50, askPct: 50, bidText: "—", askText: "—", side: "flat", known: false });
  }
});
