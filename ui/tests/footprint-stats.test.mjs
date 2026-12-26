import assert from "node:assert/strict";
import { test } from "node:test";
import { footprint, IMBALANCE_RATIO, tradesUrl } from "../src/flow.ts";
import { deltaSwings, footprintTable, stackedRuns, STACK_MIN, tableTotals } from "../src/footprintStats.ts";

const MIN = 60_000;
const flowBar = (t_ms, levels) => {
  const buy = levels.reduce((sum, [, b]) => sum + b, 0);
  const sell = levels.reduce((sum, [, , s]) => sum + s, 0);
  return { t_ms, buy, sell, buy_usd: buy, sell_usd: sell, trades: 1, levels };
};

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

test("a diagonal imbalance is the ask at a row against the bid one row below it, and the reverse, at 300% or more", () => {
  assert.equal(IMBALANCE_RATIO, 3);
  // rows 100..104 (buy = the ask side hit, sell = the bid side hit)
  const bar = footprint(
    flowBar(0, [
      [100, 0, 2],
      [101, 7, 1],
      [102, 9, 2],
      [103, 12, 3],
      [104, 5, 20],
    ]),
    1,
  );
  const flags = bar.cells.map((cell) => [cell.level, cell.buyImbalance, cell.sellImbalance]);
  assert.deepEqual(flags, [
    [100, false, false],
    [101, true, false], // 7 >= 3 x 2 (the sells one row below)
    [102, true, false], // 9 >= 3 x 1
    [103, true, false], // 12 >= 3 x 2
    [104, false, true], // sells 20 >= 3 x (the buys one row above: none); buys 5 < 3 x 3
  ]);
  // just under 300% is none
  const under = footprint(
    flowBar(0, [
      [100, 0, 4],
      [101, 11, 1],
    ]),
    1,
  );
  assert.equal(under.cells[1].buyImbalance, false, "11 against 4 is 275%");
  const exact = footprint(
    flowBar(0, [
      [100, 0, 4],
      [101, 12, 1],
    ]),
    1,
  );
  assert.equal(exact.cells[1].buyImbalance, true, "12 against 4 is 300%");
  // the row with the most volume is the point of control, once
  assert.deepEqual(
    bar.cells.map((cell) => cell.poc),
    [false, false, false, false, true],
  );
});

test("stacked imbalances: three rows in a row with an imbalance the same way, with no row missing between", () => {
  assert.equal(STACK_MIN, 3);
  const bar = footprint(
    flowBar(0, [
      [100, 0, 2],
      [101, 7, 1],
      [102, 9, 2],
      [103, 12, 3],
      [104, 5, 20],
    ]),
    1,
  );
  assert.deepEqual(stackedRuns(bar.cells, 1), [{ side: "buy", low: 101, high: 104, rows: 3 }]);
  assert.deepEqual(stackedRuns(bar.cells, 1, 4), [], "three are not four");
  // a row that is missing breaks the run
  const cell = (level, buyImbalance, sellImbalance = false) => ({ level, buy: 1, sell: 1, total: 2, delta: 0, buyImbalance, sellImbalance, poc: false });
  const gap = [cell(101, true), cell(102, true), cell(104, true)];
  assert.deepEqual(stackedRuns(gap, 1), []);
  assert.deepEqual(stackedRuns(gap, 1, 2), [{ side: "buy", low: 101, high: 103, rows: 2 }]);
  // buying and selling stacks may share rows; each is its own, lowest first
  const both = [cell(10, true, true), cell(11, true, true), cell(12, true, true), cell(13, false, true), cell(14, false, false)];
  assert.deepEqual(stackedRuns(both, 1), [
    { side: "buy", low: 10, high: 13, rows: 3 },
    { side: "sell", low: 10, high: 14, rows: 4 },
  ]);
  // two stacks of one side in the same candle
  const two = [cell(1, true), cell(2, true), cell(3, true), cell(4, false), cell(5, true), cell(6, true), cell(7, true)];
  assert.deepEqual(
    stackedRuns(two, 1).map((run) => [run.low, run.high]),
    [
      [1, 4],
      [5, 8],
    ],
  );
  assert.deepEqual(stackedRuns([], 1), []);
  assert.deepEqual(stackedRuns(bar.cells, 0), []);
});

test("the swing of the delta: the running total of a candle's trades, its highest and lowest point, where it ends", () => {
  const trades = [
    [1000, 10, 1, "B"],
    [2000, 10, 3, "A"],
    [3000, 10, 5, "B"],
    [4000, 10, 1, "A"],
    [MIN + 500, 10, 2, "A"],
  ];
  const swings = deltaSwings(trades, MIN);
  // +1, -2, +3, +2
  assert.deepEqual(swings.get(0), { max: 3, min: -2, end: 2 });
  // a candle that only sells: the start (zero) is its highest point
  assert.deepEqual(swings.get(MIN), { max: 0, min: -2, end: -2 });
  // the end is the candle's delta: its buys minus its sells
  const bar = footprint(flowBar(0, [[10, 6, 4]]), 1);
  assert.equal(swings.get(0).end, bar.delta);
  // trades out of order are put in order first
  assert.deepEqual(deltaSwings([...trades].reverse(), MIN).get(0), { max: 3, min: -2, end: 2 });
  assert.equal(deltaSwings([], MIN).size, 0);
  assert.equal(deltaSwings(trades, 0).size, 0);
  // a trade of no size or no time is no trade
  assert.equal(deltaSwings([[1000, 10, 0, "B"]], MIN).size, 0);
});

test("a read that gave the newest trades only leaves out the candle it begins in and every older one", () => {
  const trades = [
    [30_000, 10, 1, "B"],
    [90_000, 10, 2, "A"],
    [150_000, 10, 4, "B"],
  ];
  const all = deltaSwings(trades, MIN, false);
  assert.deepEqual([...all.keys()], [0, MIN, 2 * MIN]);
  const cut = deltaSwings(trades, MIN, true);
  assert.deepEqual([...cut.keys()], [MIN, 2 * MIN], "the candle of the first trade given may have lost trades before it");
  assert.deepEqual(cut.get(2 * MIN), { max: 4, min: 0, end: 4 });
});

test("the footprint as a table: candles as columns, prices as rows from the highest, the totals", () => {
  const a = footprint(
    flowBar(0, [
      [100, 0, 2],
      [101, 7, 1],
      [102, 9, 2],
      [103, 12, 3],
      [104, 5, 20],
    ]),
    1,
  );
  const b = footprint(
    flowBar(MIN, [
      [102, 4, 4],
      [103, 1, 6],
    ]),
    1,
  );
  const swings = deltaSwings(
    [
      [1000, 100, 1, "B"],
      [2000, 100, 3, "A"],
    ],
    MIN,
  );
  const table = footprintTable([a, b], swings, 1);
  assert.deepEqual(table.levels, [104, 103, 102, 101, 100]);
  assert.equal(table.cut, false);
  assert.deepEqual(
    table.columns.map((column) => column.t),
    [0, MIN],
  );
  near(table.columns[0].volume, a.buy + a.sell, "volume");
  near(table.columns[0].delta, a.delta, "delta");
  assert.deepEqual([table.columns[0].maxDelta, table.columns[0].minDelta], [1, -2]);
  assert.deepEqual([table.columns[1].maxDelta, table.columns[1].minDelta], [null, null], "the trades of this candle were not read: no swing is made up");
  // row 102 is index 2 from the top
  assert.equal(table.cells[2][0].buy, 9);
  assert.equal(table.cells[2][0].sell, 2);
  assert.equal(table.cells[2][0].buyImbalance, true);
  assert.equal(table.cells[0][1], null, "the second candle did not trade at 104");
  assert.equal(table.cells[4][1], null);
  assert.equal(table.cells[1][1].sell, 6);
  // the stack of the first candle marks its rows
  assert.deepEqual(
    table.cells.map((row) => row[0]?.stackBuy ?? false),
    [false, true, true, true, false],
  );
  assert.equal(table.cells[0][0].poc, true);
  const totals = tableTotals(table.columns);
  near(totals.volume, a.buy + a.sell + b.buy + b.sell, "total volume");
  near(totals.delta, a.delta + b.delta, "total delta");
  assert.equal(footprintTable([], new Map(), 1), null);
  // candles the recording has empty: in range, and with no price row (the panel of the Footprint stopped on the first column of such a table)
  const empty = footprint(flowBar(0, []), 1);
  assert.equal(footprintTable([empty, footprint(flowBar(MIN, []), 1)], new Map(), 1), null);
  assert.equal(footprintTable([empty, a], new Map(), 1).columns.length, 2);
  assert.equal(footprintTable([a], new Map(), 0), null);
});

test("a table of more rows than it holds keeps those nearest the newest candle's point of control", () => {
  const wide = footprint(
    flowBar(
      0,
      Array.from({ length: 50 }, (_, i) => [100 + i, i === 30 ? 50 : 1, 1]),
    ),
    1,
  );
  const table = footprintTable([wide], new Map(), 1, 10);
  assert.equal(table.cut, true);
  assert.equal(table.levels.length, 10);
  assert.ok(table.levels.includes(130), "the point of control is in it");
  assert.equal(table.cells.length, 10);
});

test("the recorded trades of a window are asked for by market, time and the most to give", () => {
  assert.equal(tradesUrl("xyz:NVDA", 1000.4, 2000.6, 5000), "/api/record/trades?coin=xyz%3ANVDA&from=1000&to=2001&limit=5000");
});
