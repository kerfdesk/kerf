// The top bar's choice of a level (src/headerFit.ts): the first level at which the bar fits, the classes of
// a level, and the short label of the dead man's switch. Since v1.2.1 the bar has two levels (the bar is three islands and
// the rest is in Desk Health). The measuring needs a layout engine and is tested in a browser (v121-header.test.mjs). No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIT_MAX, levelClasses, pickLevel } from "../src/headerFit.ts";
import { dmsLabel, dmsShortLabel } from "../src/notices.ts";

test("the bar takes the first level at which it fits, level 0 when everything fits, the last one when nothing does", () => {
  const needs = [1400, 1250, 1100];
  const at = (width) => pickLevel((level) => needs[level] <= width);
  assert.equal(at(1920), 0, "everything in full when it fits");
  assert.equal(at(1400), 0, "a level that fits exactly is a level that fits");
  assert.equal(at(1300), 1);
  assert.equal(at(1250), 1);
  assert.equal(at(1100), 2);
  assert.equal(at(800), FIT_MAX, "nothing fits: the most compact one, which is as much as the bar can do");
  assert.equal(FIT_MAX, 2);
  // a level is asked for in order and no more than once, and the answer is not asked about after it was found
  const asked = [];
  pickLevel((level) => (asked.push(level), level >= 1));
  assert.deepEqual(asked, [0, 1]);
  const askedAll = [];
  pickLevel((level) => (askedAll.push(level), false));
  assert.deepEqual(askedAll, [0, 1], "the last level is the answer when none before it fits: it is not asked about");
  assert.equal(pickLevel(() => true), 0);
  assert.equal(pickLevel(() => false, 3), 3, "with a limit of its own");
});

test("a level is the classes of every level up to it, so a rule for a level also holds above it", () => {
  assert.deepEqual(levelClasses(0), []);
  assert.deepEqual(levelClasses(1), ["fit-1"]);
  assert.deepEqual(levelClasses(2), ["fit-1", "fit-2"]);
  assert.equal(levelClasses(FIT_MAX).length, FIT_MAX);
  assert.deepEqual(levelClasses(99), levelClasses(FIT_MAX), "no level beyond the last");
  assert.deepEqual(levelClasses(-2), []);
  assert.deepEqual(levelClasses(1.9), ["fit-1"], "a level is a whole number");
});

test("the dead man's switch is the dot and 'DMS' alone on a crowded bar while it is fine, and keeps its words when it is not", () => {
  const dms = (extra = {}) => ({ enabled: true, armed: false, error: null, unavailable: null, held_for_stop: false, ...extra });
  assert.equal(dmsShortLabel(dms({ armed: true })), "DMS");
  assert.equal(dmsShortLabel(dms()), "DMS");
  for (const odd of [dms({ enabled: false }), dms({ unavailable: "needs $1M" }), dms({ error: "refused" }), dms({ held_for_stop: true })]) {
    assert.equal(dmsShortLabel(odd), dmsLabel(odd), "a state that says something is wrong says it in full");
    assert.notEqual(dmsShortLabel(odd), "DMS");
  }
});
