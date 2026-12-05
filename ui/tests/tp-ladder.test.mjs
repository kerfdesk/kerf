import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LADDER, ladderDetail, ladderProblem, ladderRows, ladderRungs, ladderSizes, ladderState, ladderSummary, MAX_RUNGS, nextRow, openRows, restingLadder, rungLabel, rungLevel } from "../src/tpLadder.ts";

const rows = (...pairs) => pairs.map(([distance, share]) => ({ distance, share }));

test("the default ladder closes thirds at 1, 2 and 3 percent", () => {
  assert.deepEqual(ladderRungs(DEFAULT_LADDER, true), [
    { pct: 1, share_pct: 30 },
    { pct: 2, share_pct: 30 },
    { pct: 3, share_pct: 40 },
  ]);
  assert.equal(ladderSummary(ladderRungs(DEFAULT_LADDER, true)), "TP 1% 30 · 2% 30 · 3% 40");
});

test("rungs that do not add up to 100 leave the rest to the stop", () => {
  assert.deepEqual(ladderRungs(rows(["1.5", "25"], ["4", "25"]), false), [
    { pct: 1.5, share_pct: 25 },
    { pct: 4, share_pct: 25 },
  ]);
  // blank rows are no rungs; none at all is no take-profit
  assert.deepEqual(ladderRungs(rows(["", ""], ["2", "50"], [" ", ""]), true), [{ pct: 2, share_pct: 50 }]);
  assert.deepEqual(ladderRungs([], true), []);
});

test("what the core refuses is named before anything is sent", () => {
  assert.equal(ladderRungs(rows(["1", "20"], ["2", "20"], ["3", "20"], ["4", "20"], ["5", "20"]), true), `a take-profit ladder has at most ${MAX_RUNGS} rungs (5 given)`);
  assert.equal(ladderRungs(rows(["1", "0"]), true), "rung 1: the share must be above 0 and at most 100% of the position");
  assert.equal(ladderRungs(rows(["1", "50"], ["2", "101"]), true), "rung 2: the share must be above 0 and at most 100% of the position");
  assert.equal(ladderRungs(rows(["1", "50"], ["", "50"]), true), "rung 2: the take-profit distance must be between 0 and 500%");
  assert.equal(ladderRungs(rows(["500", "50"]), true), "rung 1: the take-profit distance must be between 0 and 500%");
  assert.equal(ladderRungs(rows(["100", "50"]), false), "rung 1: a short's take-profit distance must be below 100%");
  assert.equal(typeof ladderRungs(rows(["100", "50"]), true), "object", "a long may aim at a doubling");
  assert.equal(ladderRungs(rows(["1", "60"], ["2", "50"]), true), "the rungs' shares add up to 110%: at most 100% of the position can be closed");
});

test("sizes are cut cumulatively on the lot grid", () => {
  const thirds = [{ share_pct: 30 }, { share_pct: 30 }, { share_pct: 40 }];
  assert.deepEqual(ladderSizes(thirds, 1, 3), [0.3, 0.3, 0.4]);
  // 33.3 % of 0.01 at a lot of 0.001: the cuts land on 0.003, 0.006, 0.01
  const even = [{ share_pct: 100 / 3 }, { share_pct: 100 / 3 }, { share_pct: 100 / 3 }];
  assert.deepEqual(ladderSizes(even, 0.01, 3), [0.003, 0.003, 0.004]);
  // half the position in two rungs: the other half stays under the stop
  assert.deepEqual(ladderSizes([{ share_pct: 25 }, { share_pct: 25 }], 0.7, 1), [0.1, 0.2]);
});

test("rung sizes never add up beyond the position and leave no dust", () => {
  let seed = 7;
  const next = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 2000; run++) {
    const szd = Math.floor(next() * 5);
    const lot = 10 ** -szd;
    const position = Math.max(lot, Math.floor(next() * 5000) * lot);
    const count = 1 + Math.floor(next() * MAX_RUNGS);
    const shares = Array.from({ length: count }, () => 1 + Math.floor(next() * 60));
    const total = shares.reduce((a, b) => a + b, 0);
    const rungs = shares.map((share) => ({ share_pct: total > 100 ? (share / total) * 100 : share }));
    const sizes = ladderSizes(rungs, position, szd);
    const sum = sizes.reduce((a, b) => a + b, 0);
    assert.ok(sum <= position + lot / 1e6, `run ${run}: ${sizes} of ${position}`);
    for (const size of sizes) assert.ok(Math.abs(size / lot - Math.round(size / lot)) < 1e-6, `run ${run}: ${size} is off the lot ${lot}`);
    // a ladder of 100 % closes the position to the last lot
    if (Math.abs(rungs.reduce((a, r) => a + r.share_pct, 0) - 100) < 1e-9) assert.ok(Math.abs(sum - position) < lot / 1e6, `run ${run}: ${sum} of ${position}`);
  }
});

test("a fired rung leaves its share to the rungs that are left", () => {
  const ladder = [{ share_pct: 30, done: true }, { share_pct: 30 }, { share_pct: 40 }];
  // 0.7 left of 1: the 30 % and 40 % rungs keep their sizes
  assert.deepEqual(ladderSizes(ladder, 0.7, 3), [0, 0.3, 0.4]);
});

test("a rung too small for the exchange is named with its value", () => {
  const rungs = [{ pct: 5, share_pct: 10 }, { pct: 10, share_pct: 90 }];
  // 0.5 at 100: the 10 % rung is 0.05, worth $4.73 at the 10 % limit of its market order
  assert.match(ladderProblem(rungs, true, 100, 0.5, 3), /^rung 1: 10% is 0.05, worth \$4.73 .* under \$10/);
  assert.equal(ladderProblem(rungs, true, 100, 5, 3), null);
  assert.match(ladderProblem([{ pct: 1, share_pct: 0.01 }], true, 100, 1, 2), /^rung 1: .* less than one lot/);
  // one rung for the whole position may be as small as the position
  assert.equal(ladderProblem([{ pct: 5, share_pct: 100 }], true, 100, 0.05, 3), null);
});

test("a rung's level is its price or the entry moved toward profit", () => {
  assert.equal(rungLevel({ px: 105, share_pct: 30 }, true, 100), 105);
  assert.ok(Math.abs(rungLevel({ pct: 2, share_pct: 30 }, true, 100) - 102) < 1e-9);
  assert.ok(Math.abs(rungLevel({ pct: 2, share_pct: 30 }, false, 100) - 98) < 1e-9);
  assert.equal(rungLevel({ pct: 2, share_pct: 30 }, true, 0), null);
});

test("a row added goes one step further out with what is left", () => {
  assert.deepEqual(nextRow(rows(["1", "30"], ["2", "30"])), { distance: "3", share: "40" });
  assert.deepEqual(nextRow(rows(["1", "50"], ["2", "40"])), { distance: "3", share: "10" });
  // nothing left: the share is for the user to take from the others
  assert.deepEqual(nextRow(rows(["1", "60"], ["2", "40"])), { distance: "3", share: "" });
  assert.equal(ladderRungs([...rows(["1", "60"], ["2", "40"]), nextRow(rows(["1", "60"], ["2", "40"]))], true), "rung 3: the share must be above 0 and at most 100% of the position");
  assert.deepEqual(nextRow([]), { distance: "1", share: "100" });
});

test("a resting ladder comes back as the rows that made it", () => {
  const rungs = ladderRungs(rows(["1", "30"], ["2.5", "70"]), true);
  assert.deepEqual(ladderRungs(ladderRows(rungs), true), rungs);
  assert.deepEqual(ladderRows([{ pct: 1, share_pct: 30, done: true }, { px: 110, share_pct: 30 }]), []);
});

test("a ladder half fired is offered again with the same sizes", () => {
  const view = (state, share_pct, pct, trigger_px) => ({ share_pct, pct, trigger_px, sz: "0", state, message: "" });
  // 30 / 30 / 40 on 1 from 100, the first fired, the last dragged to 104
  const rows = openRows([view("done", 30, 1, "101.00"), view("armed", 30, 2, "102.00"), view("armed", 40, null, "104.00")], 100, true);
  assert.deepEqual(rows, [
    { distance: "2", share: "42.86" },
    { distance: "4", share: "57.14" },
  ]);
  // left as offered, the ladder goes back as it was: the fired rung done, the sizes on the 0.7 left kept
  const resting = restingLadder([view("done", 30, 1, "101.00"), view("armed", 30, 2, "102.00"), view("armed", 40, null, "104.00")]);
  assert.deepEqual(resting, [
    { pct: 1, share_pct: 30, done: true },
    { pct: 2, share_pct: 30 },
    { px: 104, share_pct: 40 },
  ]);
  assert.deepEqual(ladderSizes(resting, 0.7, 3), [0, 0.3, 0.4]);
  // each rung goes back the way it was set: one in percent keeps following the average entry
  assert.deepEqual(restingLadder([view("armed", 50, 1.5, "98.50"), view("placing", 25, null, "97.00"), view("done", 25, 3, "97.00")]), [
    { pct: 1.5, share_pct: 50 },
    { px: 97, share_pct: 25 },
    { pct: 3, share_pct: 25, done: true },
  ]);
  // a short's rung dragged below the entry
  assert.deepEqual(openRows([view("armed", 50, null, "95.00")], 100, false), [{ distance: "5", share: "50" }]);
  assert.deepEqual(openRows([view("done", 100, 1, "101.00")], 100, true), []);
  assert.deepEqual(openRows(undefined, 100, true), []);
});

test("the ladder in a few characters", () => {
  const view = (state) => ({ share_pct: 30, pct: 1, trigger_px: "101.00", sz: "0.3", state, message: "" });
  assert.equal(ladderState([view("armed"), view("armed"), view("placing")]), "TP x3");
  assert.equal(ladderState([view("done"), view("armed"), view("armed")]), "TP 1/3 done");
  assert.equal(ladderState([]), "");
  assert.equal(ladderState(undefined), "");
  assert.equal(ladderDetail([view("done"), { ...view("small"), message: "under $10" }]), "1: 101.00 · 30% · 0.3 · done\n2: 101.00 · 30% · 0.3 · small - under $10");
  assert.equal(rungLabel({ index: 1, of: 3, share_pct: 30 }), "TP 2/3 30%");
  assert.equal(rungLabel({ index: 0, of: 2, share_pct: 33.3333 }), "TP 1/2 33.33%");
});
