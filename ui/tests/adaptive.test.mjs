// Adaptive Slice of the Passive TWAP form: its settings, what is wrong with them, the request, what a
// slice would be on the book now, and how a running TWAP says what its last slice stood on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { planAdaptive } from "../src/demo/micro.ts";
import { ADAPTIVE_HELP, ADAPTIVE_HINT, DEFAULT_ADAPTIVE, adaptiveBlocked, adaptiveConfig, adaptiveProblems, adaptiveSummary, evenPace, lastSliceLines, previewAdaptive, previewLine, roughUsd, weightedObi } from "../src/adaptive.ts";
import { twapBlocked, twapRequest } from "../src/twap.ts";

const on = (extra = {}) => ({ ...DEFAULT_ADAPTIVE, enabled: true, ...extra });

test("off by default, and the request is the even schedule's while it is off", () => {
  assert.deepEqual(DEFAULT_ADAPTIVE, { enabled: false, depthShare: "25", depthBps: "10", minGapS: "5", maxGapS: "60", maxSliceUsd: "", paceCap: "4" });
  assert.equal(adaptiveConfig(DEFAULT_ADAPTIVE), null);
  assert.equal(adaptiveBlocked({ ...DEFAULT_ADAPTIVE, depthShare: "oops" }), null, "the fields of a switch that is off are nobody's business");
  assert.equal(adaptiveSummary(DEFAULT_ADAPTIVE), "");
});

test("on: depth share in percent becomes the core's fraction, gaps in seconds become milliseconds, an empty cap is none, the pace cap goes as typed", () => {
  assert.deepEqual(adaptiveConfig(on()), { depth_share: 0.25, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: null, pace_cap: 4 });
  assert.deepEqual(adaptiveConfig(on({ depthShare: "12.5", depthBps: "25", minGapS: "7.5", maxGapS: "90", maxSliceUsd: "400", paceCap: "2.5" })), { depth_share: 0.125, depth_bps: 25, min_interval_ms: 7500, max_interval_ms: 90000, max_slice_usd: 400, pace_cap: 2.5 });
  assert.equal(adaptiveSummary(on({ depthShare: "40" })), " · Adaptive 40%");
  assert.equal(adaptiveConfig(on({ depthShare: "100" })).depth_share, 1);
});

test("what the core refuses is said next to the field, and the request is not made", () => {
  assert.deepEqual(adaptiveProblems(on()), { depthShare: null, depthBps: null, minGap: null, maxGap: null, maxSlice: null, paceCap: null });
  assert.equal(adaptiveProblems(on({ depthShare: "0" })).depthShare, "above 0, at most 100 %");
  assert.equal(adaptiveProblems(on({ depthShare: "101" })).depthShare, "above 0, at most 100 %");
  assert.equal(adaptiveProblems(on({ depthShare: "" })).depthShare, "above 0, at most 100 %");
  assert.equal(adaptiveProblems(on({ depthBps: "0.5" })).depthBps, "1 to 500 bps");
  assert.equal(adaptiveProblems(on({ depthBps: "501" })).depthBps, "1 to 500 bps");
  assert.equal(adaptiveProblems(on({ minGapS: "4" })).minGap, "5 s or more");
  assert.equal(adaptiveProblems(on({ minGapS: "30", maxGapS: "20" })).maxGap, "not under the shortest gap");
  assert.equal(adaptiveProblems(on({ maxGapS: "" })).maxGap, "a number of seconds");
  assert.equal(adaptiveProblems(on({ maxSliceUsd: "12" })).maxSlice, "$12.5 or more, or empty");
  assert.equal(adaptiveProblems(on({ maxSliceUsd: "12.5" })).maxSlice, null);
  assert.equal(adaptiveProblems(on({ maxSliceUsd: "x" })).maxSlice, "$12.5 or more, or empty");
  assert.equal(adaptiveConfig(on({ depthBps: "0" })), null);
  assert.equal(adaptiveBlocked(on({ minGapS: "2" })), "Adaptive Slice, Min gap: 5 s or more.");
  assert.equal(adaptiveBlocked(on({ depthShare: "0" })), "Adaptive Slice, Depth share: above 0, at most 100 %.");
});

test("the pace cap is 1 to 20 times the even pace, as the core says, and a cap outside it stops the start", () => {
  for (const paceCap of ["0.99", "0", "-4", "20.01", "21", "", "  ", "x"]) {
    assert.equal(adaptiveProblems(on({ paceCap })).paceCap, "1 to 20 ×", `"${paceCap}" is refused`);
    assert.equal(adaptiveConfig(on({ paceCap })), null, `"${paceCap}" sends nothing`);
  }
  for (const paceCap of ["1", "4", "7.5", "20"]) {
    assert.equal(adaptiveProblems(on({ paceCap })).paceCap, null, `"${paceCap}" is allowed`);
    assert.equal(adaptiveConfig(on({ paceCap })).pace_cap, Number(paceCap));
  }
  assert.equal(adaptiveBlocked(on({ paceCap: "30" })), "Adaptive Slice, Pace cap: 1 to 20 ×.");
  assert.equal(adaptiveBlocked({ ...DEFAULT_ADAPTIVE, paceCap: "30" }), null, "a switch that is off is nobody's business");
  // the fields before it are named first
  assert.equal(adaptiveBlocked(on({ paceCap: "30", maxSliceUsd: "5" })), "Adaptive Slice, Max slice: $12.5 or more, or empty.");
});

const form = (adaptive) => ({ isBuy: true, usd: "20000", duration: "30", interval: "", randomize: true, priceGuard: "", mode: "strict_passive", maxSpread: "", offset: 0, shield: true, split: false, adaptive, stopDraft: { on: false, mode: "pct", stop: "2", tp: "" } });

test("the TWAP request carries `adaptive` only when it is on, and a bad setting stops the start", () => {
  const plain = twapRequest("HYPE", form(DEFAULT_ADAPTIVE), false, null);
  assert.ok(!("adaptive" in plain), "absent: the even schedule");
  const adaptive = twapRequest("HYPE", form(on({ depthShare: "30" })), false, null);
  assert.deepEqual(adaptive.adaptive, { depth_share: 0.3, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: null, pace_cap: 4 });
  assert.equal(twapRequest("HYPE", form(on({ paceCap: "12" })), false, null).adaptive.pace_cap, 12);
  assert.equal(adaptive.coin, "HYPE");
  assert.equal(twapBlocked("HYPE", form(on({ minGapS: "1" }))), "Adaptive Slice, Min gap: 5 s or more.");
  assert.equal(twapRequest("HYPE", form(on({ minGapS: "1" })), false, null), null);
  assert.equal(twapBlocked("HYPE", form(on({ paceCap: "30" }))), "Adaptive Slice, Pace cap: 1 to 20 ×.");
  assert.equal(twapRequest("HYPE", form(on({ paceCap: "30" })), false, null), null);
  // a form from before the switch existed is the even schedule
  const old = { ...form(DEFAULT_ADAPTIVE) };
  delete old.adaptive;
  assert.equal(twapBlocked("HYPE", old), null);
  assert.ok(!("adaptive" in twapRequest("HYPE", old, false, null)));
  // the form's own problems come first
  assert.equal(twapBlocked("HYPE", { ...form(on({ minGapS: "1" })), usd: "5" }), "Size: min $10 (Hyperliquid).");
});

const level = (px, sz) => [String(px), String(sz), 1];
const book = (bids, asks) => ({ bids: bids.map(([p, s]) => level(p, s)), asks: asks.map(([p, s]) => level(p, s)) });
// a book of ten levels a side near 100, half a bp apart, 50 coins each side: all of it is within 5 bps of the mid
const flat = book(Array.from({ length: 10 }, (_, i) => [99.995 - i * 0.005, 50]), Array.from({ length: 10 }, (_, i) => [100.005 + i * 0.005, 50]));
const config = { depth_share: 0.25, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: null, pace_cap: 4 };
// the even schedule's pace of a $20,000 order over 30 minutes
const PACE = evenPace(20_000, 30);

test("the weighted imbalance leans to the heavier side and weighs the touch most", () => {
  assert.ok(Math.abs(weightedObi(flat)) < 1e-3, "a symmetric book is balanced");
  assert.equal(weightedObi({ bids: [], asks: flat.asks }), null);
  const heavyBids = book(flat.bids.map(([p]) => [Number(p), 150]), flat.asks.map(([p]) => [Number(p), 50]));
  assert.ok(weightedObi(heavyBids) > 0.4);
  // a large size far from the mid counts for less than the same size at the touch
  const farBids = book([[99.995, 50], ...Array.from({ length: 9 }, (_, i) => [99.9 - i * 0.01, 50])], flat.asks.map(([p]) => [Number(p), 50]));
  assert.ok(weightedObi(farBids) < 0);
  assert.ok(weightedObi(heavyBids) <= 1 && weightedObi(heavyBids) >= -1);
});

// no pace given: the pace cap does not apply
const NO_PACE = 0;

test("a slice on the book now: the share of the depth on the order's side, sooner on a lean toward the price leaving, never under the minimum", () => {
  const p = previewAdaptive(flat, true, config, 30_000, NO_PACE);
  // ten bid levels within 10 bps of the mid (100.00): 50 coins at about 99.9x
  assert.ok(Math.abs(p.depthUsd - 50 * flat.bids.reduce((sum, [px]) => sum + Number(px), 0)) < 1e-6);
  assert.ok(Math.abs(p.sliceUsd - 0.25 * p.depthUsd) < 0.001 * p.depthUsd, "a balanced book: a quarter of the depth");
  assert.ok(Math.abs(p.urgency) < 1e-3);
  assert.ok(p.intervalMs >= 30_000 * 0.99 && p.intervalMs <= 30_000 * 1.07, `the even window when balanced (a little longer for the 1 bp spread): ${p.intervalMs}`);
  // the cap and the minimum
  assert.equal(previewAdaptive(flat, true, { ...config, max_slice_usd: 500 }, 30_000, NO_PACE).sliceUsd, 500);
  assert.equal(previewAdaptive(flat, true, { ...config, depth_share: 0.000001 }, 30_000, NO_PACE).sliceUsd, 12.5);
  // a buy leaning against: bids heavy means price leaving a buy's way -> hurry (bids outweighing asks)
  const bidsHeavy = book(flat.bids.map(([px]) => [Number(px), 120]), flat.asks.map(([px]) => [Number(px), 50]));
  const hurry = previewAdaptive(bidsHeavy, true, config, 30_000, NO_PACE);
  assert.ok(hurry.urgency > 0.3);
  assert.ok(hurry.intervalMs < 30_000 * 0.9, "sooner");
  const sell = previewAdaptive(bidsHeavy, false, config, 30_000, NO_PACE);
  assert.ok(sell.urgency < -0.3 && sell.intervalMs > 30_000 * 1.1, "the same book leans the other way for a sell: later");
  // the gap stays within the settings
  assert.equal(previewAdaptive(bidsHeavy, true, { ...config, min_interval_ms: 80_000, max_interval_ms: 80_000 }, 30_000, NO_PACE).intervalMs, 80_000);
  assert.equal(previewAdaptive(bidsHeavy, false, { ...config, max_interval_ms: 35_000 }, 30_000, NO_PACE).intervalMs, 35_000);
  // a wide spread waits longer
  const wide = book(flat.bids.map(([px]) => [Number(px) - 0.5, 50]), flat.asks.map(([px]) => [Number(px) + 0.5, 50]));
  assert.ok(previewAdaptive(wide, true, { ...config, depth_bps: 200 }, 30_000, NO_PACE).intervalMs > previewAdaptive(flat, true, config, 30_000, NO_PACE).intervalMs * 1.3);
  assert.equal(previewAdaptive(null, true, config, 90_000, NO_PACE), null);
  assert.equal(previewAdaptive({ bids: [], asks: [] }, true, config, 90_000, NO_PACE), null);
});

test("the even pace is the whole order over the whole duration, and nothing usable gives no pace", () => {
  assert.ok(Math.abs(PACE - 20_000 / (30 * 60_000)) < 1e-15);
  assert.equal(evenPace(0, 30), 0);
  assert.equal(evenPace(20_000, 0), 0);
  assert.equal(evenPace(NaN, 30), 0);
  assert.equal(evenPace(20_000, NaN), 0);
  assert.equal(evenPace(-5, 30), 0);
});

test("the pace cap holds a slice on a deep book, as many times the even pace over its gap as the setting says", () => {
  // the flat book shows about $50,000 on a side: a quarter of it is $12,500 against an order of $20,000 over 30 minutes
  const open = previewAdaptive(flat, true, config, 30_000, NO_PACE);
  assert.ok(open.sliceUsd > 12_000 && !open.paceCapped, "without the cap one slice is most of the order");
  const held = previewAdaptive(flat, true, config, 30_000, PACE);
  assert.equal(held.paceCapped, true);
  assert.ok(Math.abs(held.sliceUsd - 4 * PACE * held.intervalMs) < 1e-6, `4 times the even pace over the gap of ${held.intervalMs} ms: ${held.sliceUsd}`);
  assert.ok(held.sliceUsd < open.sliceUsd / 5);
  assert.equal(held.intervalMs, open.intervalMs, "the cap does not move the gap");
  assert.equal(held.depthUsd, open.depthUsd);
  // a cap of 20 lets five times as much through (still the cap, in the same gap)
  const wide = previewAdaptive(flat, true, { ...config, pace_cap: 20 }, 30_000, PACE);
  assert.ok(wide.paceCapped);
  assert.ok(Math.abs(wide.sliceUsd - 20 * PACE * wide.intervalMs) < 1e-6);
  assert.ok(Math.abs(wide.sliceUsd / held.sliceUsd - 5) < 1e-9);
  // a cap of 1 is the even schedule's own slice
  const even = previewAdaptive(flat, true, { ...config, pace_cap: 1 }, 30_000, PACE);
  assert.ok(Math.abs(even.sliceUsd - PACE * even.intervalMs) < 1e-6);
  // the cap goes by the gap the book picked: a longer gap releases more
  const heavy = book(flat.bids.map(([px]) => [Number(px), 120]), flat.asks.map(([px]) => [Number(px), 50]));
  const sell = previewAdaptive(heavy, false, config, 30_000, PACE);
  assert.ok(sell.paceCapped && sell.intervalMs > 30_000 * 1.1);
  assert.ok(Math.abs(sell.sliceUsd - 4 * PACE * sell.intervalMs) < 1e-6);
  // the cap comes after the most one slice may be worth
  const small = previewAdaptive(flat, true, { ...config, max_slice_usd: 500 }, 30_000, PACE);
  assert.deepEqual([small.sliceUsd, small.paceCapped], [500, false], "a slice already under the cap is not held by it");
});

test("a book under the cap is untouched, and no pace means no cap", () => {
  // a thin book: a quarter of what it shows is less than 4 times the even pace over the gap
  const thin = book(flat.bids.map(([px]) => [Number(px), 0.4]), flat.asks.map(([px]) => [Number(px), 0.4]));
  const open = previewAdaptive(thin, true, config, 30_000, NO_PACE);
  const same = previewAdaptive(thin, true, config, 30_000, PACE);
  assert.ok(open.sliceUsd > 12.5 && open.sliceUsd < 4 * PACE * open.intervalMs);
  assert.deepEqual(same, open, "the same slice, not marked as held");
  assert.equal(same.paceCapped, false);
  // a pace that is zero, negative or not a number gives no cap, as in the core
  for (const pace of [0, -1, NaN, Infinity]) {
    const none = previewAdaptive(flat, true, config, 30_000, pace);
    assert.equal(none.paceCapped, false, `pace ${pace}`);
    assert.equal(none.sliceUsd, previewAdaptive(flat, true, config, 30_000, NO_PACE).sliceUsd);
  }
  // held to the cap but under the exchange's minimum: the minimum stays, and it is still said to be held
  const tiny = previewAdaptive(flat, true, config, 30_000, 1e-9);
  assert.deepEqual([tiny.sliceUsd, tiny.paceCapped], [12.5, true]);
});

test("the page's preview is the core's arithmetic: it agrees with the sandbox's port of plan_adaptive on the same book", () => {
  const numbers = (side) => side.map(([px, sz]) => [Number(px), Number(sz)]);
  for (const [bidSize, askSize, isBuy, cfg, pace] of [
    [50, 50, true, config, NO_PACE],
    [120, 50, true, config, NO_PACE],
    [120, 50, false, config, NO_PACE],
    [30, 90, true, { ...config, depth_share: 0.4, max_slice_usd: 900 }, NO_PACE],
    [30, 90, false, { ...config, depth_bps: 4, min_interval_ms: 20_000 }, NO_PACE],
    // with the pace cap: held, not held, a wide cap, a cap under the most one slice may be worth
    [50, 50, true, config, PACE],
    [120, 50, false, config, PACE],
    [3, 3, true, config, PACE],
    [50, 50, true, { ...config, pace_cap: 20 }, PACE],
    [50, 50, true, { ...config, max_slice_usd: 900, pace_cap: 1 }, PACE],
    [50, 50, true, { ...config, max_slice_usd: 100 }, PACE],
  ]) {
    const b = book(flat.bids.map(([px]) => [Number(px), bidSize]), flat.asks.map(([px]) => [Number(px), askSize]));
    const mine = previewAdaptive(b, isBuy, cfg, 90_000, pace);
    const core = planAdaptive({ bids: numbers(b.bids), asks: numbers(b.asks) }, 100, isBuy, cfg, 90_000, pace, 0);
    assert.ok(Math.abs(mine.depthUsd - core.depth_usd) < 1e-6, "depth");
    assert.ok(Math.abs(mine.urgency - core.urgency) < 1e-9, "urgency");
    assert.ok(Math.abs(mine.sliceUsd - core.slice_usd) < 1e-6, `slice ${mine.sliceUsd} against ${core.slice_usd}`);
    assert.ok(Math.abs(mine.intervalMs - core.interval_ms) <= 1, `interval ${mine.intervalMs} against ${core.interval_ms}`);
    assert.equal(mine.paceCapped, core.pace_capped, "held to the pace cap");
  }
});

test("the preview line says what the slices follow and what the first one would be, and rounds so it does not flicker with the book", () => {
  const p = previewAdaptive(flat, true, config, 90_000, NO_PACE);
  const line = previewLine(config, p, 1_111);
  assert.ok(line.startsWith(`Slices follow the book: each is 25% of the size on your side within 10 bps, 5 to 60 s apart. On this book the first one is about ${roughUsd(p.sliceUsd)} (${roughUsd(p.depthUsd)} shown, lean `));
  assert.match(line, /lean [+-]0\.0\), the next about \d+ s later\. The duration holds: a slice is raised when the even schedule \(\$1,100 each\) would be ahead of it\.$/);
  assert.match(previewLine(config, null, 1_000), /Waiting for the book\.$/);
  // held to the pace cap: the line says what limits the first slice, in the same words as the plain one otherwise
  const held = previewAdaptive(flat, true, config, 90_000, PACE);
  const heldLine = previewLine(config, held, 1_111);
  assert.ok(held.paceCapped);
  assert.ok(heldLine.startsWith(`Slices follow the book: each is 25% of the size on your side within 10 bps, 5 to 60 s apart. On this book the first one is about ${roughUsd(held.sliceUsd)}, held to 4× the even pace (${roughUsd(held.depthUsd)} shown, lean `), heldLine);
  assert.match(heldLine, /, held to 4× the even pace \(\$[\d,]+ shown, lean [+-]0\.0\), the next about \d+ s later\. The duration holds: /);
  assert.ok(!line.includes("even pace"), "a slice the book itself limits says nothing of the cap");
  assert.match(previewLine({ ...config, pace_cap: 2.5 }, { ...held }, 1_111), /, held to 2\.5× the even pace \(/);
  assert.match(previewLine({ ...config, pace_cap: 20 }, { ...held }, 1_111), /, held to 20× the even pace \(/);
  assert.equal(roughUsd(1234.5), "$1,200");
  assert.equal(roughUsd(85.04), "$85");
  assert.equal(roughUsd(12.5), "$12.5");
  assert.equal(roughUsd(7.123), "$7.12");
  assert.equal(roughUsd(0), "$0");
  assert.equal(roughUsd(49_860), "$50,000");
  assert.match(ADAPTIVE_HELP, /never smaller than what the even schedule would have released by now/);
  assert.match(ADAPTIVE_HELP, /A deep book does not turn the TWAP into one order: a slice trades at most the pace cap times the even pace \(the whole size over the whole duration\) over its gap/);
  assert.match(ADAPTIVE_HINT, /the duration holds/);
});

test("a running TWAP says what its last slice was sized on, when it was raised to keep the duration and when the pace cap held it", () => {
  const last = { depth_usd: 12_345.6, obi: 0.31, spread_bps: 1.2, urgency: 0.31, slice_usd: 1_234.5, interval_ms: 8_200, held_to_schedule: false, pace_capped: false };
  assert.deepEqual(lastSliceLines(config, last), ["depth $12,346 within 10 bps · urgency +0.31", "slice $1,235 (25% of the depth) · next gap 8 s"]);
  assert.deepEqual(lastSliceLines(config, { ...last, urgency: -0.2, held_to_schedule: true, slice_usd: 80 }), ["depth $12,346 within 10 bps · urgency -0.20", "slice $80.00 (25% of the depth) · next gap 8 s", "raised to keep the duration"]);
  assert.deepEqual(lastSliceLines(config, { ...last, pace_capped: true }), ["depth $12,346 within 10 bps · urgency +0.31", "slice $1,235 (25% of the depth) · next gap 8 s", "held to the pace cap"]);
  // the core never sets both; if both arrived, the duration is what is said
  assert.deepEqual(lastSliceLines(config, { ...last, held_to_schedule: true, pace_capped: true }).slice(2), ["raised to keep the duration"]);
  assert.deepEqual(lastSliceLines(config, null), [], "before its first slice");
  assert.deepEqual(lastSliceLines(null, last), [], "not an adaptive TWAP");
});
