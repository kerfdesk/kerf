import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LARGE_FLOOR_USD,
  TAPE_KEEP,
  autoLargeUsd,
  columnDecimals,
  cvdSplit,
  emptyTape,
  fmtDelta,
  fmtPrintUsd,
  largeUsd,
  medianUsd,
  tapeAppend,
  tapeInit,
  tapeRowCount,
  tapeRows,
  userLargeUsd,
} from "../src/tape.ts";

const print = (t, px, sz, side = "B") => [t, String(px), String(sz), side];
const cvd = (b1 = 0, s1 = 0, b5 = 0, s5 = 0) => ({ m1: { buy: b1, sell: s1 }, m5: { buy: b5, sell: s5 } });
/** `count` prints of $100 * n each */
const flat = (count, usd = 100) => Array.from({ length: count }, (_, i) => print(1000 + i, 100, usd / 100));

test("the buffer never holds more than 200 prints", () => {
  let tape = emptyTape("BTC");
  for (let i = 0; i < 5000; i++) {
    tape = tapeAppend(tape, "BTC", [print(i, 100, 1)], cvd());
    assert.ok(tape.prints.length <= TAPE_KEEP);
  }
  assert.equal(tape.prints.length, TAPE_KEEP);
  // the oldest fell out, the newest is last
  assert.equal(tape.prints[0][0], 5000 - TAPE_KEEP);
  assert.equal(tape.prints[TAPE_KEEP - 1][0], 4999);
});

test("a burst larger than the buffer keeps its newest 200", () => {
  const burst = Array.from({ length: 750 }, (_, i) => print(i, 100, 1));
  const tape = tapeAppend(tapeAppend(emptyTape("BTC"), "BTC", burst, cvd()), "BTC", burst, cvd());
  assert.equal(tape.prints.length, TAPE_KEEP);
  assert.equal(tape.prints[0][0], 550);
  assert.equal(tapeInit("BTC", burst, cvd()).prints.length, TAPE_KEEP);
  assert.equal(tapeInit("BTC", burst, cvd()).prints[0][0], 550);
});

test("another market starts the buffer over", () => {
  let tape = tapeInit("BTC", flat(150), cvd(5, 1));
  tape = tapeAppend(tape, "BTC", flat(100), cvd(5, 1));
  assert.equal(tape.prints.length, TAPE_KEEP);
  assert.equal(tape.first, 50);
  tape = tapeAppend(tape, "xyz:NVDA", [print(9, 130.5, 2, "A")], cvd(0, 261));
  assert.equal(tape.coin, "xyz:NVDA");
  assert.deepEqual(tape.prints, [print(9, 130.5, 2, "A")]);
  assert.equal(tape.first, 0);
  assert.deepEqual(tape.cvd, cvd(0, 261));
  // and so does tape_init, for the same market too (a reconnect)
  assert.equal(tapeInit("xyz:NVDA", [], cvd()).prints.length, 0);
  assert.equal(tapeInit("xyz:NVDA", undefined, undefined).prints.length, 0);
});

test("a print keeps its number while newer ones push it down", () => {
  let tape = tapeInit("BTC", flat(199), cvd());
  tape = tapeAppend(tape, "BTC", [print(5000, 100, 1)], cvd());
  const before = tapeRows(tape, 3, Infinity);
  assert.deepEqual(before.map((r) => r.key), [199, 198, 197]);
  assert.equal(before[0].t_ms, 5000);
  tape = tapeAppend(tape, "BTC", [print(5001, 100, 1), print(5002, 100, 1)], cvd());
  const after = tapeRows(tape, 4, Infinity);
  assert.deepEqual(after.map((r) => r.key), [201, 200, 199, 198]);
  assert.equal(after.find((r) => r.key === 199).t_ms, 5000);
});

test("a message without prints only moves the CVD", () => {
  const tape = tapeInit("BTC", flat(10), cvd(1, 2, 3, 4));
  const next = tapeAppend(tape, "BTC", [], cvd(5, 6, 7, 8));
  assert.equal(next.prints, tape.prints);
  assert.deepEqual(next.cvd, cvd(5, 6, 7, 8));
  assert.equal(tapeAppend(tape, "BTC", undefined, undefined).cvd, tape.cvd);
});

test("rows are the newest prints, newest first, with the aggressor and the notional", () => {
  const tape = tapeInit("BTC", [print(1, 100, 2, "B"), print(2, 101, 3, "A"), print(3, 102, 50, "B")], cvd());
  const rows = tapeRows(tape, 2, 5000);
  assert.deepEqual(rows, [
    { key: 2, t_ms: 3, px: "102", sz: "50", usd: 5100, buy: true, large: true },
    { key: 1, t_ms: 2, px: "101", sz: "3", usd: 303, buy: false, large: false },
  ]);
  assert.equal(tapeRows(tape, 10, 5000).length, 3);
  assert.equal(tapeRows(tape, 0, 5000).length, 0);
});

test("auto threshold: 5 x the median notional, never below $1,000", () => {
  assert.equal(medianUsd([]), 0);
  assert.equal(autoLargeUsd([]), LARGE_FLOOR_USD);
  // median $100 -> 5 x = $500, under the floor
  assert.equal(autoLargeUsd(flat(21)), 1000);
  // odd count: the middle one
  const odd = [print(1, 100, 1), print(2, 100, 80), print(3, 100, 9)];
  assert.equal(medianUsd(odd), 900);
  assert.equal(autoLargeUsd(odd), 4500);
  // even count: the mean of the two in the middle
  const even = [...odd, print(4, 100, 11)];
  assert.equal(medianUsd(even), 1000);
  assert.equal(autoLargeUsd(even), 5000);
  // one whale does not move the median
  assert.equal(autoLargeUsd([...flat(20, 400), print(99, 100, 100000)]), 2000);
});

test("the user's threshold wins over auto, an empty field is auto", () => {
  const prints = flat(21, 400);
  assert.equal(largeUsd("", prints), 2000);
  assert.equal(largeUsd("   ", prints), 2000);
  assert.equal(largeUsd("250", prints), 250);
  assert.equal(largeUsd("50000", prints), 50000);
  assert.equal(userLargeUsd("2500.5"), 2500.5);
  for (const text of ["0", "-5", "abc", "1e999"]) assert.equal(userLargeUsd(text), null, `"${text}"`);
  assert.equal(largeUsd("0", prints), 2000);
});

test("CVD: the buy share and the net delta of a window", () => {
  assert.deepEqual(cvdSplit({ buy: 7500, sell: 2500 }), { buyShare: 0.75, net: 5000, total: 10000 });
  assert.deepEqual(cvdSplit({ buy: 0, sell: 400 }), { buyShare: 0, net: -400, total: 400 });
  assert.deepEqual(cvdSplit({ buy: 400, sell: 0 }), { buyShare: 1, net: 400, total: 400 });
});

test("CVD: no volume is no split, not a division by zero", () => {
  assert.deepEqual(cvdSplit({ buy: 0, sell: 0 }), { buyShare: null, net: 0, total: 0 });
  assert.deepEqual(cvdSplit(undefined), { buyShare: null, net: 0, total: 0 });
  assert.deepEqual(cvdSplit({ buy: NaN, sell: -3 }), { buyShare: null, net: 0, total: 0 });
});

test("the net delta is signed and compact", () => {
  assert.equal(fmtDelta(12400), "+$12.4K");
  assert.equal(fmtDelta(-950), "-$950");
  assert.equal(fmtDelta(-2_500_000), "-$2.5M");
  assert.equal(fmtDelta(0), "$0");
  assert.equal(fmtDelta(-0.3), "$0");
  assert.equal(fmtDelta(NaN), "$0");
});

test("a print's notional is compact, and never a false zero", () => {
  assert.equal(fmtPrintUsd(950), "$950");
  assert.equal(fmtPrintUsd(1234), "$1.2K");
  assert.equal(fmtPrintUsd(3_400_000), "$3.4M");
  assert.equal(fmtPrintUsd(0.2), "<$1");
  assert.equal(fmtPrintUsd(0), "$0");
});

test("a column shows the most decimals any of its numbers carries", () => {
  assert.equal(columnDecimals(["130.45", "130.5", "131"]), 2);
  assert.equal(columnDecimals(["67000", "67001"]), 0);
  assert.equal(columnDecimals([]), 0);
});

test("as many rows as fit the list, none before it is measured", () => {
  assert.equal(tapeRowCount(141), 8);
  assert.equal(tapeRowCount(16), 1);
  assert.equal(tapeRowCount(15.9), 0);
  assert.equal(tapeRowCount(0), 0);
});
