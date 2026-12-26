// Movement as the layouts draw it (owner 21.12), the pure parts: the comet's curve on Orders in flight (a quadratic Bézier with its top
// 26 px over the higher end at 35 % of the way, cut into keyframes of equal length with the bar's angle), the pace of the BOTS flow
// (4.6 s, linear, a refusal stopped red at the gate with its tag), and the tape that runs like a conveyor without a jump.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMET, apexControl, cometCurve, cometFrames } from "../src/flightPath.ts";
import { FLOW, GATE, admit, easeOut, flowPoint, taggedLanes } from "../src/flowPace.ts";
import { Conveyor, TAPE } from "../src/tapeConveyor.ts";

const bez = (a, c, b, t) => ({ x: (1 - t) ** 2 * a.x + 2 * t * (1 - t) * c.x + t * t * b.x, y: (1 - t) ** 2 * a.y + 2 * t * (1 - t) * c.y + t * t * b.y });

test("the comet's curve: its highest point is 26 px over the higher end, at 35 % of the way across, and it is one curve", () => {
  for (const [a, b] of [
    [{ x: 175, y: 70 }, { x: 600, y: 278 }],
    [{ x: 175, y: 330 }, { x: 600, y: 62 }],
    [{ x: 1300, y: 200 }, { x: 860, y: 206 }],
    [{ x: 1300, y: 70 }, { x: 860, y: 422 }],
  ]) {
    const { c, apex } = cometCurve(a, b);
    assert.equal(apex.y, Math.min(a.y, b.y) - COMET.lift);
    assert.ok(Math.abs(apex.x - (a.x + (b.x - a.x) * COMET.apexAt)) < 1e-9);
    // the top of the curve, found by a fine walk, is the apex
    let top = { y: Infinity, x: 0 };
    for (let k = 0; k <= 20_000; k += 1) {
      const p = bez(a, c, b, k / 20_000);
      if (p.y < top.y) top = p;
    }
    assert.ok(Math.abs(top.y - apex.y) < 0.01, `top ${top.y} against ${apex.y}`);
    assert.ok(Math.abs(top.x - apex.x) < 0.5, `top at x ${top.x} against ${apex.x}`);
  }
  assert.throws(() => apexControl({ x: 0, y: 10 }, { x: 10, y: 10 }, { x: 5, y: 20 }), /above both ends/);
});

test("the comet's keyframes: at least 24, of equal length along the curve, the bar's angle along it and never turning in a jump", () => {
  for (const [a, b] of [
    [{ x: 175, y: 70 }, { x: 600, y: 278 }],
    [{ x: 1300, y: 70 }, { x: 860, y: 422 }],
  ]) {
    const frames = cometFrames(a, b);
    assert.ok(frames.length >= 24);
    assert.deepEqual([frames[0].offset, frames.at(-1).offset], [0, 1]);
    assert.ok(Math.hypot(frames[0].x - a.x, frames[0].y - a.y) < 1e-6 && Math.hypot(frames.at(-1).x - b.x, frames.at(-1).y - b.y) < 1e-6, "from the box to the price");
    const steps = frames.slice(1).map((f, k) => Math.hypot(f.x - frames[k].x, f.y - frames[k].y));
    const mean = steps.reduce((s, v) => s + v, 0) / steps.length;
    assert.ok(steps.every((s) => Math.abs(s - mean) / mean < 0.02), `equal steps: ${Math.min(...steps).toFixed(2)}..${Math.max(...steps).toFixed(2)}`);
    const turns = frames.slice(1).map((f, k) => Math.abs(f.angle - frames[k].angle));
    assert.ok(Math.max(...turns) < 20, `the bar turns smoothly: ${Math.max(...turns).toFixed(1)}° at most between two keyframes`);
    // the bar points along the way: up at the start, down at the landing (a buy flies right, a sale left, at about 180°)
    const right = b.x > a.x;
    const norm = (d) => (((d % 360) + 540) % 360) - 180;
    assert.ok(right ? norm(frames[0].angle) < 0 : Math.abs(norm(frames[0].angle)) > 90, `takes off up and ${right ? "right" : "left"}: ${frames[0].angle}`);
    assert.ok(right ? norm(frames.at(-1).angle) > 0 : Math.abs(norm(frames.at(-1).angle)) > 90, `lands down: ${frames.at(-1).angle}`);
  }
  assert.deepEqual([COMET.flyMs, COMET.fadeMs, COMET.easing, COMET.gapMs, COMET.flying, COMET.ringMs, COMET.labelMs], [2_300, 400, "cubic-bezier(.45,.05,.3,1)", 400, 8, 1_000, 1_900]);
});

test("the flow's pace: an order crosses in 4.6 s linearly, showing over 8 % and going over 8 %; a fill comes back; a refusal stops red at the gate with its tag", () => {
  assert.deepEqual([FLOW.flyMs, FLOW.fade, FLOW.perLane, FLOW.gapMs], [4_600, 0.08, 6, 600]);
  const order = [0, 0.04, 0.08, 0.5, 0.92, 0.96, 1].map((t) => flowPoint("order", t));
  assert.deepEqual(order.map((p) => +p.alpha.toFixed(3)), [0, 0.5, 1, 1, 1, 0.5, 0]);
  // linear: equal parts of the time, equal parts of the way
  const xs = [0.2, 0.4, 0.6].map((t) => flowPoint("order", t).x);
  assert.ok(Math.abs(xs[1] - xs[0] - (xs[2] - xs[1])) < 1e-9);
  assert.ok(flowPoint("fill", 0).x > flowPoint("fill", 1).x, "a fill comes back from the exchange");
  const r = (t) => flowPoint("refusal", t);
  assert.ok(Math.abs(r(FLOW.gateAt).x - GATE) < 1e-9, "at the gate at 48 %");
  assert.ok(r(0.3).x < GATE && r(0.7).x === GATE && r(0.99).x === GATE, "it stands there");
  assert.deepEqual([r(0.47).red, r(FLOW.redBy).red], [0, 1]);
  assert.ok(r(0.6).alpha > 0.5 && r(1).alpha === 0, "and fades");
  assert.deepEqual([0.45, 0.5, 0.58, 0.7, 0.88, 1].map((t) => +r(t).tag.toFixed(3)), [0, 0, 1, 1, 1, 0], "the tag from 58 % to 88 %");
  assert.ok(Math.abs(easeOut(0.5) - 0.684) < 0.01, "CSS ease-out");
});

// what a person sees of the tape: the chips and copies on the strip, left to right, and the widest stretch of it with none
const onStrip = (belt, view) => {
  const spans = [];
  for (const c of belt.all.values()) for (const x of [c.x, c.copy]) if (x !== null && x < view && x + c.w > 0) spans.push({ key: c.key, x, w: c.w });
  return spans.sort((p, q) => p.x - q.x);
};
const widestHole = (spans, view) => {
  let end = 0;
  let hole = 0;
  for (const sp of spans) {
    hole = Math.max(hole, sp.x - end);
    end = Math.max(end, sp.x + sp.w);
  }
  return Math.max(hole, view - end);
};
const chipsOf = (n, w = () => 200) => Array.from({ length: n }, (_, k) => ({ key: "f" + (n - k), w: w(n - k) }));

test("a busy lane's queue: past two waiting the oldest is skipped, never a refusal while an order waits (film v4: \"✕ stopped\" was pushed out)", () => {
  const order = (seq) => ({ seq, at_ms: seq, kind: "order" });
  const refusal = (at) => ({ seq: 0, at_ms: at, kind: "refusal", rule: "markets", coin: "ETH" });
  const q = [];
  let skipped = 0;
  for (const p of [order(1), order(2), refusal(3), order(4), order(5), order(6)]) skipped += admit(q, p);
  assert.equal(q.length, FLOW.waiting);
  assert.deepEqual(q.map((p) => p.kind), ["refusal", "order"], "the refusal stays, in its place, ahead of the newest order");
  assert.equal(q[1].seq, 6);
  assert.equal(skipped, 4);
  // nothing but refusals: the oldest goes, as before
  const r = [];
  for (const at of [1, 2, 3]) admit(r, refusal(at));
  assert.deepEqual(r.map((p) => p.at_ms), [2, 3]);
  // a quiet lane skips nothing
  const quiet = [];
  assert.equal(admit(quiet, order(1)) + admit(quiet, refusal(2)), 0);
});

test("a refusal standing at the gate keeps its lane's words while its tag shows; newer events on the lane are not printed over it", () => {
  const refusal = { seq: 0, at_ms: 1, kind: "refusal", rule: "markets", coin: "ETH" };
  const order = { seq: 2, at_ms: 2, kind: "order", coin: "HYPE", buy: false };
  const at = (t) => taggedLanes([{ id: 4, pulse: refusal, start: 0 }, { id: 7, pulse: order, start: 0 }], t * FLOW.flyMs);
  assert.equal(at(0.3).size, 0, "on its way to the gate it has no tag yet");
  for (const t of [0.55, 0.6, 0.75, 0.88, 0.95]) {
    assert.equal(at(t).get(4), refusal, `its tag stands at ${t}`);
    assert.equal(at(t).has(7), false, "an order's lane is never held");
  }
  assert.equal(at(1).size, 0, "gone at the end of its pass");
  // where the tag is fully there, the layout's 58 % to 88 %
  assert.equal(flowPoint("refusal", 0.6).tag, 1);
});

test("the tape with 1, 3 and 30 fills (owner 21.12): a chip on the strip in every frame; those that fit stand from the left, more run as a ring with no break", () => {
  const VIEW = 900;
  for (const n of [1, 3, 30]) {
    const belt = new Conveyor();
    belt.sync(chipsOf(n), VIEW);
    const first = onStrip(belt, VIEW).map((sp) => sp.x);
    assert.equal(belt.mode, n === 30 ? "run" : "stand", n + " fills");
    for (let k = 0; k < 2400; k += 1) {
      belt.step(1000 / 60);
      const spans = onStrip(belt, VIEW);
      assert.ok(spans.length > 0, n + " fills, frame " + k + ": a chip on the strip");
      if (n === 30) assert.ok(widestHole(spans, VIEW) <= TAPE.gap + 1e-6, "30 fills, frame " + k + ": no stretch without a chip but a gap");
      else assert.deepEqual(spans.map((sp) => sp.x), first, n + " fills stand where they are, from the left edge");
    }
    if (n < 30) assert.deepEqual(first, n === 1 ? [0] : [0, 210, 420]);
  }
});

test("a standing tape: a new fill slides in from the left in 280 ms and the others make room; once they no longer fit the strip runs, nothing jumps", () => {
  const VIEW = 900;
  const belt = new Conveyor();
  belt.sync(chipsOf(3), VIEW);
  const at = () => new Map([...belt.all.values()].map((c) => [c.key, c.x]));
  belt.sync(chipsOf(4), VIEW);
  assert.equal(at().get("f4"), -210, "the new fill waits just beyond the left edge");
  const path = [];
  for (let t = 0; t < 300; t += 1000 / 60) {
    belt.step(1000 / 60);
    path.push(at());
  }
  const xs = path.map((m) => m.get("f4"));
  assert.ok(xs.every((x, i) => i === 0 || x >= xs[i - 1]), "it slides one way");
  assert.ok(xs[0] - -210 > xs.at(-1) - xs.at(-2), "eased out: fast first, slow last");
  assert.deepEqual(["f4", "f3", "f2", "f1"].map((k) => at().get(k)), [0, 210, 420, 630], "the new fill at the left edge, the others one place along");
  const settled = path.findIndex((m) => m.get("f4") === 0);
  assert.ok(settled >= 0 && Math.abs((settled + 1) * (1000 / 60) - TAPE.enterMs) <= 1000 / 60, "in 280 ms");
  assert.equal(belt.mode, "stand");
  // a fifth no longer fits (1040 px on 900): it slides in the same way, then the strip runs from where the chips are
  belt.sync(chipsOf(5), VIEW);
  let before = at();
  let ran = 0;
  for (let k = 0; k < 120; k += 1) {
    const v = belt.speed();
    belt.step(1000 / 60);
    const now = at();
    for (const [key, x] of now) {
      const was = before.get(key);
      if (belt.mode === "run" && v > 0 && x !== null && was !== null) assert.ok(Math.abs(was - x - (v * 1000) / 60 / 1000) < 1e-6, key + " runs by one step");
      else if (was !== null && x !== null) assert.ok(Math.abs(x - was) <= 40, key + " moves by " + (x - was).toFixed(1) + " px in a frame, no jump");
    }
    if (belt.mode === "run") ran += 1;
    before = now;
  }
  assert.ok(ran > 90, "it runs once the chips are in their places: " + ran + " frames");
});

test("a running tape: a new fill joins past the right edge and comes in from there in turn, one dropped from the list leaves unseen, the ring never breaks", () => {
  const VIEW = 900;
  const widths = (k) => 150 + ((k * 37) % 110);
  const belt = new Conveyor();
  let newest = 14;
  const list = () => Array.from({ length: 14 }, (_, k) => ({ key: "f" + (newest - k), w: widths(newest - k) }));
  belt.sync(list(), VIEW);
  assert.equal(belt.mode, "run");
  let before = onStrip(belt, VIEW);
  const entered = new Map();
  for (let k = 0; k < 3600; k += 1) {
    // a fill every 4 s, and now and then two at once
    if (k % 240 === 45 || k % 960 === 50) {
      newest += 1;
      belt.sync(list(), VIEW);
      // the arrival moved nothing on the strip
      assert.deepEqual(onStrip(belt, VIEW), before, "frame " + k + ": the strip as it was");
    }
    const v = belt.speed();
    belt.step(1000 / 60);
    const now = onStrip(belt, VIEW);
    const dx = (v * 1000) / 60 / 1000;
    // every chip seen in the frame before is one step left now, or has left the strip on the left
    for (const sp of before) {
      const x = sp.x - dx;
      if (x + sp.w <= 0) continue;
      assert.ok(now.some((q) => q.key === sp.key && Math.abs(q.x - x) < 1e-6), "frame " + k + ": " + sp.key + " moved by one step");
    }
    // a chip comes on the strip only across its right edge
    for (const q of now)
      if (!before.some((sp) => sp.key === q.key && Math.abs(sp.x - dx - q.x) < 1e-6)) {
        assert.ok(q.x >= VIEW - dx - 1e-6, "frame " + k + ": " + q.key + " came in at " + q.x.toFixed(2) + ", not across the right edge");
        if (!entered.has(q.key)) entered.set(q.key, k);
      }
    assert.ok(widestHole(now, VIEW) <= TAPE.gap + 1e-6, "frame " + k + ": the ring has no break");
    assert.ok(belt.all.size <= 18, "a dropped fill does not linger: " + belt.all.size + " chips");
    before = now;
  }
  // every new fill came in, in turn
  const order = [...entered.entries()].filter(([key]) => Number(key.slice(1)) > 14).sort((p, q) => p[1] - q[1]).map(([key]) => Number(key.slice(1)));
  assert.ok(order.length >= newest - 15, "the new fills came on the strip: " + order.join(","));
  assert.deepEqual(order, [...order].sort((p, q) => p - q), "first come, first in");
  // a long pause (a hidden tab) moves the strip no further than one short frame
  const x0 = onStrip(belt, VIEW)[0];
  const v = belt.speed();
  belt.step(10_000);
  const x1 = [...belt.all.values()].find((c) => c.key === x0.key);
  assert.ok(Math.min(...[x1.x, x1.copy].filter((x) => x !== null).map((x) => Math.abs(x0.x - x))) <= (v * TAPE.maxStepMs) / 1000 + 1e-6);
});

test("the book's ladder slides by the rows the mid moved, and stays put when only its levels changed", async () => {
  const { ladderShift } = await import("../src/flightPath.ts");
  const ladder = (top) => Array.from({ length: 13 }, (_, i) => +(top - i * 0.001).toFixed(3));
  assert.equal(ladderShift(ladder(71.673), ladder(71.674)), 1, "the mid up a tick: every price one row lower");
  assert.equal(ladderShift(ladder(71.673), ladder(71.671)), -2, "two ticks down");
  assert.equal(ladderShift(ladder(71.673), ladder(71.673)), 0, "the same ladder");
  // a level that empties in the middle changes the rows under it, not the ladder's place
  const holed = ladder(71.673).filter((_, i) => i !== 9).concat(71.66);
  assert.equal(ladderShift(ladder(71.673), holed), 0);
  assert.equal(ladderShift([], ladder(71.673)), 0);
});
