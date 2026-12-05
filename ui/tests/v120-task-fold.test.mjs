// v1.2.0: the list of task cards beside the chart (src/taskFold.ts; the cards' compact and open forms are src/taskCards.ts). A working task always stands as its card; of the
// finished ones the newest is a card while nothing works, and every other one is behind ONE line; a list that scrolls is fitted to whole
// rows; a folded card still says why its task failed. Found in the rehearsal of the live run: with five finished tasks (none dismissed)
// the stack took the chart down to 39 % of a 1920x1080 window and its last row was cut by the box; with one task working, whole, the
// chart had 30 %. The page's side of it is in v120-layout.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldedNotes, foldText, planTasks, taskBoxCap, wholeRowsHeight } from "../src/taskFold.ts";

const item = (key, done, ids = [Number(key.slice(1))], dismissable = true) => ({ key, done, ids, dismissable, node: key });
const keys = (list) => list.map((entry) => entry.key);

test("nothing working: the newest finished task is a card and the rest is behind the line, newest first", () => {
  const plan = planTasks([item("l1", 500), item("e3", 900), item("c7", 700), item("c5", 100)], false);
  assert.deepEqual(keys(plan.working), []);
  assert.deepEqual(keys(plan.shown), ["e3"]);
  assert.deepEqual(keys(plan.folded), ["c7", "l1", "c5"]);
  assert.deepEqual(keys(plan.finished), ["e3", "c7", "l1", "c5"]);
  assert.equal(plan.fold, true);
});

test("beside a working task every finished one is behind the line: the working tasks keep the list's order", () => {
  const items = [item("l1", 500), item("t2", null), item("e3", 900), item("c7", 700), item("c6", null), item("c5", 100)];
  const plan = planTasks(items, false);
  assert.deepEqual(keys(plan.working), ["t2", "c6"]);
  assert.deepEqual(keys(plan.shown), []);
  assert.deepEqual(keys(plan.folded), ["e3", "c7", "l1", "c5"]);
  assert.equal(plan.fold, true);
  // one finished task beside a working one is behind the line too
  const one = planTasks([item("c1", 100), item("c2", null)], false);
  assert.deepEqual([keys(one.working), keys(one.shown), keys(one.folded), one.fold], [["c2"], [], ["c1"], true]);
});

test("Show lists every finished task, newest first, and folds none; the line stays, to hide them again", () => {
  const plan = planTasks([item("c1", 100), item("c2", 300), item("c3", 200)], true);
  assert.deepEqual(keys(plan.shown), ["c2", "c3", "c1"]);
  assert.deepEqual(plan.folded, []);
  assert.equal(plan.fold, true);
  const beside = planTasks([item("c1", 100), item("c9", null)], true);
  assert.deepEqual([keys(beside.working), keys(beside.shown), beside.fold], [["c9"], ["c1"], true]);
});

test("one finished task and nothing working is a card and no line; only working tasks, or none at all, is no line either", () => {
  const one = planTasks([item("c1", 100)], false);
  assert.deepEqual([keys(one.shown), keys(one.folded), one.fold], [["c1"], [], false]);
  // the list was opened and all but one were dismissed: nothing left to fold
  assert.equal(planTasks([item("c1", 100)], true).fold, false);
  const working = planTasks([item("c1", null), item("t2", null)], false);
  assert.deepEqual([keys(working.working), working.shown, working.fold], [["c1", "t2"], [], false]);
  const none = planTasks([], false);
  assert.deepEqual([none.working, none.shown, none.folded, none.finished, none.fold], [[], [], [], [], false]);
});

test("two tasks that finished in the same millisecond: the later engine first (a moved ladder counts by its newest grid)", () => {
  const plan = planTasks([item("c4", 100), item("l2", 100, [2, 9]), item("c5", 100)], true);
  assert.deepEqual(keys(plan.shown), ["l2", "c5", "c4"]);
});

test("a finished task that Dismiss does not take (an iceberg) is folded like the others and keeps its flag", () => {
  const plan = planTasks([item("i1", 100, [1], false), item("c2", 200), item("c3", 300)], false);
  assert.deepEqual(keys(plan.shown), ["c3"]);
  assert.deepEqual(keys(plan.folded), ["c2", "i1"]);
  assert.deepEqual(plan.finished.filter((entry) => entry.dismissable).map((entry) => entry.key), ["c3", "c2"], "Dismiss all asks for these");
});

test("the fold's words: the earlier ones under a card, all of them beside a working task, and the open list", () => {
  assert.equal(foldText(2, 1, false), "+1 earlier finished task");
  assert.equal(foldText(8, 1, false), "+7 earlier finished tasks");
  assert.equal(foldText(1, 0, false), "1 finished task");
  assert.equal(foldText(8, 0, false), "8 finished tasks");
  assert.equal(foldText(1, 1, true), "1 finished task listed");
  assert.equal(foldText(8, 8, true), "8 finished tasks listed");
});

test("a folded card says why its task failed, a warning of its own and why its button did not work; a task that ended well says nothing", () => {
  assert.deepEqual(foldedNotes({ reason: "filled", failed: false, error: "" }), []);
  assert.deepEqual(foldedNotes({ reason: null, failed: true, error: "" }), []);
  assert.deepEqual(foldedNotes({ reason: "Insufficient margin to place order", failed: true, error: "" }), [{ text: "Insufficient margin to place order", tone: "bad" }]);
  assert.deepEqual(foldedNotes({ reason: "canceled by the user", failed: false, warn: "no builder fee", error: "the desk did not answer" }), [
    { text: "no builder fee", tone: "warn" },
    { text: "the desk did not answer", tone: "bad" },
  ]);
  assert.deepEqual(foldedNotes({}), []);
});

test("the box keeps to the room its column has left and to its share of the column, whichever is less", () => {
  // a 1080 window: the column is 750 px, the chart can give all but its least height
  assert.equal(taskBoxCap(750, 0.45, 480, 55), 337.5, "the share is the limit");
  // a 720 window: the column is 359 px and the chart is nearly at its least height
  assert.equal(taskBoxCap(359, 0.45, 61, 55), 61, "the room is the limit: one compact card, and the column does not scroll");
  assert.equal(taskBoxCap(359, 0.45, 122, 55), 122);
});

test("where the room cannot hold the first card it still stands whole (the column scrolls then anyway); of a card taller than the share, its header and one line at least", () => {
  // an R:R box asks the chart for more than the window has: no room at all
  assert.equal(taskBoxCap(359, 0.45, -120, 55), 55);
  assert.equal(taskBoxCap(359, 0.45, 30, 55), 55);
  // a task opened whole, 210 px, on a 720 window: it cannot be whole in 45 % of the column, it scrolls inside what room there is
  assert.equal(taskBoxCap(359, 0.45, 95, 210), 95);
  assert.equal(taskBoxCap(359, 0.45, 10, 210), 56, "never a sliver");
  assert.equal(taskBoxCap(359, 0.45, 400, 210), 359 * 0.45, "never more than the share");
  // a column that is not on screen
  assert.equal(taskBoxCap(0, 0.45, -300, 55), 0);
  // nothing in the box
  assert.equal(taskBoxCap(750, 0.45, 480, 0), 337.5);
});

test("a list that fits needs no fitting; one that does not is as tall as the whole rows that fit, and its lower edge is a row's", () => {
  // eight rows of 61 px, 6 px apart
  const rows = Array.from({ length: 8 }, () => 61);
  assert.equal(wholeRowsHeight(rows, 6, 600), null, "530 px of rows in 600");
  assert.equal(wholeRowsHeight(rows, 6, 530), null, "exactly the cap");
  assert.equal(wholeRowsHeight(rows, 6, 333), 329, "five rows (5 x 61 + 4 x 6) in 333, not five and a piece of the sixth");
  assert.equal(wholeRowsHeight(rows, 6, 195), 195, "three rows fit 195 exactly");
  assert.equal(wholeRowsHeight(rows, 6, 194), 128, "one px short of three: two");
  assert.equal(wholeRowsHeight([], 6, 100), null);
  // the height is a whole number of row pitches less one gap, so every rest of a snapped scroll shows whole rows
  const fitted = wholeRowsHeight(rows, 6, 333);
  assert.equal((fitted + 6) % 67, 0);
});

test("rows of different heights: the run from the top that fits; a first row taller than the cap scrolls inside a list as tall as the cap", () => {
  assert.equal(wholeRowsHeight([210, 61, 61], 6, 300), 277, "the working card and one finished row");
  assert.equal(wholeRowsHeight([210, 61, 61], 6, 250), 210, "the working card alone");
  assert.equal(wholeRowsHeight([400, 61], 6, 333), 333, "the card cannot be whole: the list keeps to its cap");
  assert.equal(wholeRowsHeight([400], 6, 333.7), 333);
  assert.equal(wholeRowsHeight([400], 6, 500), null);
});
