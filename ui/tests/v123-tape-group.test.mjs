// v1.2.3, the tape grouped by aggressor (src/tape.ts): the prints of one account at one moment on one side are one row.
// Without a browser: the grouping rule, the sums of a row, the large mark and the whale filter on a row's notional, the delta that
// is the same in both views, the 200-print memory, and what the simulated core puts on the wire (an opaque key, never an address).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import {
  DEFAULT_GROUPING,
  TAPE_KEEP,
  autoLargeFrom,
  emptyTape,
  isTapeGrouping,
  sumDecimals,
  tapeAppend,
  tapeInit,
  tapeRows,
  tapeUnits,
  unitRows,
  unitsAtLeast,
} from "../src/tape.ts";

/** [time, price, size, side, taker key]; no key = the stream did not name the parties */
const fill = (t, px, sz, side = "B", key) => (key === undefined ? [t, String(px), String(sz), side] : [t, String(px), String(sz), side, key]);
const cvd = () => ({ m1: { buy: 0, sell: 0 }, m5: { buy: 0, sell: 0 } });
const rows = (prints, grouping, count = 50, large = Infinity, min = 0, first = 0) => tapeRows({ prints, first }, count, large, min, grouping);

test("the grouped view is the default and the setting only knows two values", () => {
  assert.equal(DEFAULT_GROUPING, "aggressor");
  assert.equal(isTapeGrouping("trade"), true);
  assert.equal(isTapeGrouping("aggressor"), true);
  for (const other of ["", "taker", "Trade", "grouped"]) assert.equal(isTapeGrouping(other), false, other);
});

test("same time, side and taker is one row; another taker, side or moment is another row", () => {
  const prints = [
    fill(1000, 100, 1, "B", 7), // a sweep of taker 7 ...
    fill(1000, 101, 2, "B", 7),
    fill(1000, 102, 3, "B", 7), // ... in three fills
    fill(1000, 100, 4, "B", 8), // same moment and side, another taker
    fill(1000, 100, 5, "A", 7), // same moment and taker, the other side
    fill(1001, 100, 6, "B", 7), // same taker and side, the next millisecond
  ];
  const grouped = rows(prints, "aggressor");
  assert.equal(grouped.length, 4);
  const sweep = grouped.find((row) => row.fills === 3);
  assert.deepEqual(
    { sz: sweep.sz, usd: sweep.usd, buy: sweep.buy, t_ms: sweep.t_ms, pxLo: sweep.pxLo, pxHi: sweep.pxHi, key: sweep.key },
    { sz: "6", usd: 100 + 202 + 306, buy: true, t_ms: 1000, pxLo: "100", pxHi: "102", key: 0 },
  );
  assert.equal(grouped.filter((row) => row.fills === 1).length, 3);
  assert.equal(rows(prints, "trade").length, 6, "by trade, one row for every print, as it always was");
});

test("the row of a sweep: the volume-weighted price, the sum of the sizes without float noise, the range only when there is one", () => {
  const sweep = [fill(5, 100, 0.1, "A", 1), fill(5, 99, 0.2, "A", 1)];
  const [row] = rows(sweep, "aggressor");
  assert.equal(row.sz, "0.3", "0.1 + 0.2 is 0.3");
  assert.equal(row.px, ((100 * 0.1 + 99 * 0.2) / 0.3).toFixed(0), "at the decimals the prints carry");
  assert.equal(row.fills, 2);
  assert.equal(row.buy, false);
  assert.deepEqual([row.pxLo, row.pxHi], ["99", "100"]);
  // several fills at one level: the price as written, no range
  const [flat] = rows([fill(5, "59830.5", 1, "B", 1), fill(5, "59830.5", 2.5, "B", 1)], "aggressor");
  assert.deepEqual({ px: flat.px, sz: flat.sz, fills: flat.fills, pxLo: flat.pxLo, pxHi: flat.pxHi }, { px: "59830.5", sz: "3.5", fills: 2, pxLo: undefined, pxHi: undefined });
  // decimals: the average carries the decimals of the prints
  const [avg] = rows([fill(5, "10.25", 1, "B", 1), fill(5, "10.50", 1, "B", 1)], "aggressor");
  assert.equal(avg.px, "10.38");
  // a print on its own says 1 fill and no range; by trade a row has no fills at all
  const [alone] = rows([fill(5, 100, 1, "B", 1)], "aggressor");
  assert.equal(alone.fills, 1);
  assert.equal(alone.pxLo, undefined);
  assert.equal("fills" in rows([fill(5, 100, 1, "B", 1)], "trade")[0], false);
});

test("sizes add as decimals", () => {
  assert.equal(sumDecimals(["0.1", "0.2"]), "0.3");
  assert.equal(sumDecimals(["1", "2", "3"]), "6");
  assert.equal(sumDecimals(["0.00000001", "0.00000002"]), "0.00000003");
  assert.equal(sumDecimals(["1.50", "1.5"]), "3");
  assert.equal(sumDecimals(["100", "0.5"]), "100.5");
  assert.equal(sumDecimals(["1000", "1000"]), "2000");
  assert.equal(sumDecimals(["0.5", "0.5"]), "1");
  assert.equal(sumDecimals(["12345678.9", "0.1"]), "12345679");
  assert.equal(sumDecimals(["5"]), "5");
  // not a plain decimal: the float sum, never an exception
  assert.equal(sumDecimals(["1e-7", "1"]), String(1e-7 + 1));
});

test("a print the stream did not name is a row of its own, whatever else it shares", () => {
  const prints = [fill(1000, 100, 1, "B"), fill(1000, 100, 1, "B"), fill(1000, 100, 1, "B", 3), fill(1000, 100, 1, "B", 3)];
  const grouped = rows(prints, "aggressor");
  assert.equal(grouped.length, 3, "two unnamed prints, and the two of taker 3 as one");
  assert.deepEqual(grouped.map((row) => row.fills).sort(), [1, 1, 2]);
  // an older core sends four elements only: the same as by trade, row for row
  const legacy = [fill(1, 100, 1), fill(1, 100, 1), fill(1, 101, 2, "A")];
  assert.equal(rows(legacy, "aggressor").length, 3);
  assert.deepEqual(
    rows(legacy, "aggressor").map((row) => row.key),
    rows(legacy, "trade").map((row) => row.key),
  );
});

test("the row order is the order of the stream, newest first, and a group keeps its number while it grows and while newer rows arrive", () => {
  let tape = tapeInit("BTC", [fill(10, 100, 1, "B", 1), fill(11, 100, 1, "A", 2), fill(12, 100, 1, "B", 3)], cvd());
  assert.deepEqual(rows(tape.prints, "aggressor").map((row) => row.t_ms), [12, 11, 10]);
  // a second fill of the order of ms 10 cannot arrive later (the exchange's time is the key), but one of ms 12 can
  tape = tapeAppend(tape, "BTC", [fill(12, 101, 2, "B", 3)], cvd());
  const grown = rows(tape.prints, "aggressor", 50, Infinity, 0, tape.first);
  assert.deepEqual(
    grown.map((row) => [row.t_ms, row.fills]),
    [
      [12, 2],
      [11, 1],
      [10, 1],
    ],
  );
  const before = grown.find((row) => row.t_ms === 12).key;
  tape = tapeAppend(tape, "BTC", [fill(13, 100, 1, "B", 4), fill(13, 100, 1, "B", 4)], cvd());
  const after = rows(tape.prints, "aggressor", 50, Infinity, 0, tape.first);
  assert.equal(after.find((row) => row.t_ms === 12).key, before, "the same number: the row is not rebuilt");
  assert.deepEqual(after.map((row) => row.t_ms), [13, 12, 11, 10]);
  // interleaved fills of two takers in one moment: still one row each
  const mixed = rows([fill(20, 100, 1, "B", 1), fill(20, 100, 1, "B", 2), fill(20, 101, 1, "B", 1), fill(20, 101, 1, "B", 2)], "aggressor");
  assert.deepEqual(mixed.map((row) => row.fills), [2, 2]);
});

test("the delta is the same in both views: the rows add up to the prints, and the core's windows are not touched", () => {
  const stream = [];
  for (let i = 0; i < 120; i += 1) stream.push(fill(1000 + Math.floor(i / 3), 100 + (i % 3), 1 + (i % 4), i % 5 < 3 ? "B" : "A", i % 7 < 5 ? Math.floor(i / 3) % 6 : undefined));
  const window = { m1: { buy: 41_000, sell: 22_500 }, m5: { buy: 90_000, sell: 70_000 } };
  const fromTrade = tapeInit("BTC", stream, window);
  const fromAggressor = tapeInit("BTC", stream, window);
  // the same buffer and the same windows whichever view reads them
  assert.deepEqual(fromTrade.prints, fromAggressor.prints);
  assert.deepEqual(fromTrade.cvd, fromAggressor.cvd);
  const side = (list, buy) => list.filter((row) => row.buy === buy).reduce((sum, row) => sum + row.usd, 0);
  const byTrade = rows(fromTrade.prints, "trade", 1_000);
  const byAggressor = rows(fromAggressor.prints, "aggressor", 1_000);
  assert.ok(byAggressor.length < byTrade.length, "grouping did something");
  for (const buy of [true, false]) assert.ok(Math.abs(side(byTrade, buy) - side(byAggressor, buy)) < 1e-6, `${buy ? "buy" : "sell"} notional`);
  assert.equal(byAggressor.reduce((sum, row) => sum + row.fills, 0), stream.length, "every print is in exactly one row");
  const total = (list) => list.reduce((sum, row) => sum + row.usd, 0);
  assert.ok(Math.abs(total(byTrade) - total(byAggressor)) < 1e-6);
});

test("the 200-print memory holds in both views and nothing falls between them", () => {
  let tape = emptyTape("BTC");
  for (let i = 0; i < 5_000; i += 1) tape = tapeAppend(tape, "BTC", [fill(1_000 + Math.floor(i / 2), 100, 1, i % 4 < 2 ? "B" : "A", Math.floor(i / 2) % 3)], cvd());
  assert.equal(tape.prints.length, TAPE_KEEP);
  const grouped = rows(tape.prints, "aggressor", 1_000, Infinity, 0, tape.first);
  assert.equal(grouped.reduce((sum, row) => sum + row.fills, 0), TAPE_KEEP, "the buffer is what is grouped");
  assert.ok(grouped.length <= TAPE_KEEP && grouped.length >= TAPE_KEEP / 2);
  assert.equal(rows(tape.prints, "trade", 1_000, Infinity, 0, tape.first).length, TAPE_KEEP);
  // the oldest group may have lost a print to the bound: its row is the part still held
  assert.ok(grouped.every((row) => row.fills >= 1));
});

test("the large mark and the whale filter read the notional of the row", () => {
  // one aggressor in two fills of $600: $1,200 together
  const prints = [fill(1, 100, 6, "B", 1), fill(1, 100, 6, "B", 1), fill(2, 100, 5, "A", 2)];
  const grouped = rows(prints, "aggressor", 10, 1_000);
  assert.deepEqual(grouped.map((row) => [row.usd, row.large]), [[500, false], [1_200, true]]);
  assert.deepEqual(rows(prints, "trade", 10, 1_000).map((row) => [row.usd, row.large]), [[500, false], [600, false], [600, false]], "by trade neither print is large");
  assert.deepEqual(rows(prints, "aggressor", 10, 1_000, 1_000).map((row) => row.usd), [1_200], "the filter keeps the row of $1,200");
  assert.deepEqual(rows(prints, "trade", 10, 1_000, 1_000), [], "and by trade no print reaches it");
  const units = tapeUnits({ prints, first: 0 }, "aggressor");
  assert.equal(unitsAtLeast(units, 1_000), 1);
  assert.equal(unitsAtLeast(units, 0), 2);
  assert.equal(unitsAtLeast(tapeUnits({ prints, first: 0 }, "trade"), 1_000), 0);
  // a count of rows, not of prints, and the filter does not eat the count
  assert.equal(unitRows(units, 1, Infinity, 0).length, 1);
  assert.equal(unitRows(units, 5, Infinity, 100_000).length, 0);
});

test("auto threshold: five times the median of the rows listed, never below $1,000", () => {
  // eleven takers, two fills of $400 each: by trade the median print is $400, by aggressor the median row is $800
  const prints = [];
  for (let taker = 0; taker < 11; taker += 1) for (let i = 0; i < 2; i += 1) prints.push(fill(100 + taker, 100, 4, "B", taker));
  const byTrade = tapeUnits({ prints, first: 0 }, "trade");
  const byAggressor = tapeUnits({ prints, first: 0 }, "aggressor");
  assert.equal(byTrade.length, 22);
  assert.equal(byAggressor.length, 11);
  assert.equal(autoLargeFrom(byTrade.map((unit) => unit.usd)), 2_000);
  assert.equal(autoLargeFrom(byAggressor.map((unit) => unit.usd)), 4_000);
  assert.equal(autoLargeFrom([]), 1_000);
  assert.equal(autoLargeFrom([10, 20, 30]), 1_000, "the floor");
});

test("the buffer's first number keeps the rows' numbers: a group is numbered by its first print", () => {
  const prints = [fill(1, 100, 1, "B", 1), fill(2, 100, 1, "B", 2), fill(2, 101, 1, "B", 2)];
  assert.deepEqual(rows(prints, "aggressor", 50, Infinity, 0, 40).map((row) => row.key), [41, 40]);
  assert.deepEqual(rows(prints, "trade", 50, Infinity, 0, 40).map((row) => row.key), [42, 41, 40]);
});

// ---- what the simulated core streams (the /demo sandbox shows the grouped tape) ----

const NOW = 1_795_800_000_000;
function simDesk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 600 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  return { sim, messages, last: (type) => messages.findLast((message) => message.t === type) };
}

test("the simulated core names each print's taker with an opaque number, and its sweeps are rows of several fills", () => {
  const { sim, messages, last } = simDesk();
  for (let i = 0; i < 1_500; i += 1) sim.tick();
  const init = last("tape_init");
  assert.ok(init.prints.length > 20);
  for (const print of init.prints) {
    assert.equal(print.length, 5, "time, price, size, side, key");
    assert.equal(typeof print[4], "number");
    assert.ok(Number.isInteger(print[4]) && print[4] >= 0);
  }
  // nothing that looks like an address is on the wire of the tape
  const wire = JSON.stringify(messages.filter((message) => message.t === "tape" || message.t === "tape_init"));
  assert.equal(/0x[0-9a-f]{6,}/i.test(wire), false);
  const grouped = rows(init.prints, "aggressor", 1_000);
  assert.ok(grouped.length < init.prints.length, `${grouped.length} rows of ${init.prints.length} prints`);
  assert.ok(grouped.some((row) => row.fills >= 2 && row.pxLo !== undefined), "a sweep with a range");
});

test("the simulated core's tape messages and its tape_init name the same taker for the same print", () => {
  const { sim, messages, last } = simDesk(11);
  for (let i = 0; i < 400; i += 1) sim.tick();
  const live = messages.filter((message) => message.t === "tape").flatMap((message) => message.prints);
  assert.ok(live.length > 5);
  const init = last("tape_init");
  // a tape_init of the same market again (a page that connects now) agrees with the live messages on every print they share
  sim.request("POST", "/api/select", { coin: "ETH" });
  sim.request("POST", "/api/select", { coin: "HYPE" });
  const again = last("tape_init");
  assert.ok(again.prints.length > 0 && init.prints.length > 0);
  const known = new Map(live.map((print) => [`${print[0]}|${print[3]}|${print[1]}|${print[2]}`, print[4]]));
  let shared = 0;
  for (const print of again.prints) {
    const key = `${print[0]}|${print[3]}|${print[1]}|${print[2]}`;
    if (known.has(key)) {
      shared += 1;
      assert.equal(known.get(key), print[4]);
    }
  }
  assert.ok(shared > 0, "the live prints are in the new tape_init");
});
