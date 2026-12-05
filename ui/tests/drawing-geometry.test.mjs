import assert from "node:assert/strict";
import { test } from "node:test";
import { FIB_EXT_LEVELS, FIB_EXTRA, FIB_LEVELS, channelOf, fibExtLevels, fibLevels, fibRatios, ratioText, reachEnds, segPositive, segPxAt } from "../src/drawingGeometry.ts";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

test("a retracement: 0 where the move ended, 1 where it began, the pullbacks between", () => {
  // an up move from 100 to 200: a pullback of 61.8 % ends at 138.2
  const up = fibLevels({ t: 0, px: 100 }, { t: 10, px: 200 }, false);
  assert.deepEqual(
    up.map((line) => line.ratio),
    [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1],
  );
  close(up[0].px, 200);
  close(up[1].px, 176.4);
  close(up[3].px, 150);
  close(up[4].px, 138.2);
  close(up[6].px, 100);
  // a down move from 200 to 100: the pullback goes up
  const down = fibLevels({ t: 0, px: 200 }, { t: 10, px: 100 }, false);
  close(down[0].px, 100);
  close(down[4].px, 161.8);
  close(down[6].px, 200);
});

test("the optional levels of a retracement lie past the start of the move, and a level under zero is not drawn", () => {
  assert.deepEqual(fibRatios(false), [...FIB_LEVELS]);
  assert.deepEqual(fibRatios(true), [...FIB_LEVELS, ...FIB_EXTRA]);
  const wide = fibLevels({ t: 0, px: 100 }, { t: 10, px: 200 }, true);
  assert.equal(wide.length, 9);
  close(wide[7].px, 200 + (100 - 200) * 1.272);
  close(wide[8].px, 200 + (100 - 200) * 1.618);
  // a fall from 100 to 10: 1.618 is below zero
  const fall = fibLevels({ t: 0, px: 10 }, { t: 5, px: 100 }, true);
  assert.ok(fall.every((line) => line.px > 0));
  assert.equal(ratioText(0.382), "0.382");
  assert.equal(ratioText(1), "1");
  assert.equal(ratioText(1.2720000001), "1.272");
});

test("an extension lays the move A to B again from C", () => {
  const lines = fibExtLevels({ t: 0, px: 100 }, { t: 10, px: 120 }, { t: 20, px: 110 });
  assert.deepEqual(
    lines.map((line) => line.ratio),
    [...FIB_EXT_LEVELS],
  );
  close(lines[0].px, 110);
  close(lines[2].px, 130);
  close(lines[4].px, 110 + 20 * 1.618);
  // a down move from 100 to 80 laid from 50: the targets go down and stop at zero
  const down = fibExtLevels({ t: 0, px: 100 }, { t: 10, px: 80 }, { t: 20, px: 50 });
  assert.ok(down.every((line) => line.px > 0));
  assert.ok(down.length < FIB_EXT_LEVELS.length, "the levels under zero are left out");
  close(down[2].px, 30);
});

test("a channel: the line through two points, its parallel through the third and the middle between them", () => {
  // a rising line from (0, 100) to (10, 110); the third point is 5 above it at t = 5
  const channel = channelOf({ t: 0, px: 100 }, { t: 10, px: 110 }, { t: 5, px: 110 });
  assert.ok(channel);
  close(channel.offset, 5);
  assert.deepEqual(channel.base, { t1: 0, p1: 100, t2: 10, p2: 110 });
  assert.deepEqual(channel.parallel, { t1: 0, p1: 105, t2: 10, p2: 115 });
  assert.deepEqual(channel.middle, { t1: 0, p1: 102.5, t2: 10, p2: 112.5 });
  assert.equal(channel.upper, channel.parallel);
  assert.equal(channel.lower, channel.base);
  // the third point under the line: the parallel is the lower one
  const under = channelOf({ t: 0, px: 100 }, { t: 10, px: 110 }, { t: 5, px: 100 });
  assert.ok(under);
  close(under.offset, -5);
  assert.equal(under.upper, under.base);
  assert.equal(under.lower, under.parallel);
  // the ends in either order are the same lines
  close(segPxAt(channel.base, 5), 105);
  close(segPxAt(channel.parallel, 15), 120);
  assert.equal(channelOf({ t: 3, px: 1 }, { t: 3, px: 2 }, { t: 5, px: 1 }), null, "two points at one time make no line");
  assert.equal(segPositive({ t1: 0, p1: 1, t2: 1, p2: 2 }), true);
  assert.equal(segPositive({ t1: 0, p1: -1, t2: 1, p2: 2 }), false);
});

test("a line drawn on past its points: not at all, to the right, or both ways", () => {
  const from = { x: 100, y: 50 };
  const to = { x: 200, y: 60 };
  assert.deepEqual(reachEnds(from, to, "none"), [from, to]);
  const [leftEnd, rightEnd] = reachEnds(from, to, "right", 10);
  assert.deepEqual(leftEnd, from);
  assert.deepEqual(rightEnd, { x: 100 + 100 * 11, y: 50 + 10 * 11 });
  const [beyondLeft, beyondRight] = reachEnds(to, from, "both", 10);
  assert.deepEqual(beyondLeft, { x: 100 - 100 * 10, y: 50 - 10 * 10 });
  assert.deepEqual(beyondRight, { x: 100 + 100 * 11, y: 50 + 10 * 11 });
  // a vertical line has nothing to reach along
  assert.deepEqual(reachEnds({ x: 5, y: 1 }, { x: 5, y: 9 }, "right"), [
    { x: 5, y: 1 },
    { x: 5, y: 9 },
  ]);
});
