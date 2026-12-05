// The info line of the active chart without a browser (src/chartInfo.ts): the funding rate per hour, the time to the next
// payment from the clock, the 24h volume, the live spread, and how the line gives up its items from the right when the chart
// is narrow. Run: node --test tests/chart-info.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { FUNDING_INTERVAL_MS, fitInfo, fmtCountdown, fmtFundingRate, fmtSpread, fmtVolume, infoItems, itemWidth, msToNextFunding, spreadBpsOf } from "../src/chartInfo.ts";

test("funding is paid on the hour (UTC): the countdown is what is left of the hour, mm:ss", () => {
  const hour = Date.UTC(2026, 11, 1, 14, 0, 0);
  assert.equal(msToNextFunding(hour), FUNDING_INTERVAL_MS, "on the hour the next payment is an hour away");
  assert.equal(msToNextFunding(hour + 1), FUNDING_INTERVAL_MS - 1);
  assert.equal(fmtCountdown(msToNextFunding(hour + (12 * 60 + 34) * 1000)), "47:26");
  assert.equal(fmtCountdown(msToNextFunding(hour + 3_599_000)), "00:01");
  assert.equal(fmtCountdown(0), "00:00");
  assert.equal(fmtCountdown(-5), "00:00", "never negative");
  assert.equal(fmtCountdown(61_999), "01:01", "whole seconds, rounded down");
  // a clock before 1970 still gives a time inside the hour
  assert.ok(msToNextFunding(-1) > 0 && msToNextFunding(-1) <= FUNDING_INTERVAL_MS);
});

test("the funding rate is a percent per hour, signed, four decimals; a rate that rounds to nothing is plain zero", () => {
  assert.equal(fmtFundingRate(0.0000125), "+0.0013%/h");
  assert.equal(fmtFundingRate(0.0001), "+0.0100%/h");
  assert.equal(fmtFundingRate(-0.000025), "-0.0025%/h");
  assert.equal(fmtFundingRate(0), "0.0000%/h");
  assert.equal(fmtFundingRate(-0.00000001), "0.0000%/h", "never -0.0000");
});

test("the 24h volume is compact with one decimal from a billion: $1.2B, $85.3M, $950K", () => {
  assert.equal(fmtVolume(1_234_567_890), "$1.2B");
  assert.equal(fmtVolume(12_340_000_000), "$12.3B");
  assert.equal(fmtVolume(999_960_000), "$1.0B", "a figure that rounds up to a billion is written as one");
  assert.equal(fmtVolume(85_300_000), "$85.3M");
  assert.equal(fmtVolume(950_400), "$950.4K");
  assert.equal(fmtVolume(640), "$640");
});

test("the spread is in basis points of the mid, from the best bid and ask; none without both", () => {
  assert.ok(Math.abs(spreadBpsOf(99.99, 100.01) - 2) < 1e-9);
  assert.ok(Math.abs(spreadBpsOf(60000, 60001) - 0.1666) < 1e-3);
  for (const [bid, ask] of [[null, 100], [100, null], [0, 100], [100, 0], [101, 100], [undefined, undefined]]) assert.equal(spreadBpsOf(bid, ask), null, `${bid} ${ask}`);
  assert.equal(spreadBpsOf(100, 100), 0, "a locked book has no spread");
  assert.equal(fmtSpread(1.234), "1.2 bps");
  assert.equal(fmtSpread(0), "0.0 bps");
  assert.equal(fmtSpread(0.04), "0.0 bps");
  assert.equal(fmtSpread(12.4), "12 bps");
  assert.equal(fmtSpread(9.96), "10 bps");
});

const full = { funding: 0.0000125, volume: 1_234_567_890, spreadBps: 1.2, msToFunding: 754_000 };

test("the line has the funding rate, its countdown, the volume and the spread, in that order, each with its colour and its words", () => {
  const items = infoItems(full);
  assert.deepEqual(items.map((item) => `${item.label} ${item.value}`), ["Fund +0.0013%/h", "Next 12:34", "Vol $1.2B", "Spr 1.2 bps"]);
  assert.deepEqual(items.map((item) => item.tone), ["up", "text", "text", "text"]);
  assert.deepEqual(items.map((item) => item.id), ["funding", "next", "volume", "spread"]);
  for (const item of items) assert.ok(item.title.length > 20, `${item.id} has a tooltip`);
  // a negative rate is the other colour, the last minute before a payment is the warning one
  assert.equal(infoItems({ ...full, funding: -0.00002 })[0].tone, "down");
  assert.equal(infoItems({ ...full, funding: 0 })[0].tone, "text");
  assert.equal(infoItems({ ...full, msToFunding: 59_000 })[1].tone, "warn");
});

test("a market with no funding (a spot pair) or no book has fewer items, never an empty word", () => {
  assert.deepEqual(infoItems({ ...full, funding: null, msToFunding: null }).map((item) => item.id), ["volume", "spread"]);
  assert.deepEqual(infoItems({ ...full, spreadBps: null }).map((item) => item.id), ["funding", "next", "volume"]);
  assert.deepEqual(infoItems({ funding: null, volume: null, spreadBps: null, msToFunding: null }), []);
  assert.deepEqual(infoItems({ ...full, volume: 0 }).map((item) => item.id), ["funding", "next", "spread"], "a volume of nothing says nothing");
  assert.deepEqual(infoItems({ ...full, funding: Number.NaN }).map((item) => item.id), ["next", "volume", "spread"]);
});

test("a narrow chart gives the items up from the right: the spread first, then the volume, then the countdown", () => {
  const items = infoItems(full);
  const ids = (room) => fitInfo(items, room).map((item) => item.id);
  const widths = items.map((item) => itemWidth(item));
  const need = (count) => widths.slice(0, count).reduce((a, b) => a + b, 0) + 10 * (count - 1);
  assert.deepEqual(ids(10_000), ["funding", "next", "volume", "spread"]);
  assert.deepEqual(ids(need(4)), ["funding", "next", "volume", "spread"], "exactly enough");
  assert.deepEqual(ids(need(4) - 1), ["funding", "next", "volume"]);
  assert.deepEqual(ids(need(3) - 1), ["funding", "next"]);
  assert.deepEqual(ids(need(2) - 1), ["funding"]);
  assert.deepEqual(ids(need(1) - 1), [], "not even the first fits: nothing, never a cut word");
  assert.deepEqual(ids(0), []);
  // the line never takes more than it was given
  for (let room = 0; room < 400; room += 7) {
    const kept = fitInfo(items, room);
    const used = kept.reduce((sum, item) => sum + itemWidth(item), 0) + 10 * Math.max(0, kept.length - 1);
    assert.ok(used <= room, `room ${room}: ${used}`);
  }
});

test("at a chart 1280 wide (a 600 px pane in a workspace) the whole line fits; at 320 px it is the funding and its countdown", () => {
  const items = infoItems(full);
  assert.equal(fitInfo(items, 600 - 82).length, 4);
  assert.deepEqual(fitInfo(items, 320 - 82).map((item) => item.id), ["funding", "next"]);
  assert.deepEqual(fitInfo(items, 200 - 82).map((item) => item.id), ["funding"]);
});
