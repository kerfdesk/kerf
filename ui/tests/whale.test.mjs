// Whale prints: the tape's minimum and the chart's Whale VWAP, one setting. The line is the average of
// the recorded prints at or above the size, from the UTC day start or the first visible bar, drawn
// only where the recording holds them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countAtLeast, tapeRows } from "../src/tape.ts";
import { WHALE_DEFAULT_USD, WHALE_PRESETS, WHALE_READ_LIMIT, WHALE_REFRESH_MS, parseUsd, presetLabel, usdShort, utcDayStart, whaleAnchor, whaleFilterUsd, whaleLegend, whaleNeedsRead, whaleThreshold, whaleValueText, whaleVwap } from "../src/whale.ts";

const DAY = 86_400_000;

test("the size is one setting: the tape filters from it, the chart's line counts from it, $25k while none is set", () => {
  assert.deepEqual([...WHALE_PRESETS], [10_000, 25_000, 100_000]);
  assert.equal(parseUsd("25000"), 25_000);
  assert.equal(parseUsd(" 1,500 "), 1_500);
  assert.equal(parseUsd("$40000"), 40_000);
  for (const bad of ["", "  ", "0", "-5", "abc", "1e999", null, undefined]) assert.equal(parseUsd(bad), null, String(bad));
  assert.equal(whaleFilterUsd(""), 0, "the tape shows every print while none is set");
  assert.equal(whaleFilterUsd("100000"), 100_000);
  assert.equal(whaleThreshold(""), WHALE_DEFAULT_USD);
  assert.equal(whaleThreshold("nope"), 25_000);
  assert.equal(whaleThreshold("100000"), 100_000);
  assert.deepEqual([10_000, 25_000, 100_000, 1_500_000, 2_500, 950].map(usdShort), ["$10k", "$25k", "$100k", "$1.5M", "$2,500", "$950"]);
  assert.deepEqual(WHALE_PRESETS.map(presetLabel), ["10K", "25K", "100K"]);
  assert.equal(whaleLegend(25_000), "VWAP of prints >= $25k, recorded");
  assert.equal(whaleLegend(100_000), "VWAP of prints >= $100k, recorded");
});

test("the tape's filter hides the prints under the size and counts the ones it lets through", () => {
  const print = (t, px, sz, side) => [t, String(px), String(sz), side];
  const prints = [print(1, 100, 50, "B"), print(2, 100, 400, "A"), print(3, 100, 100, "B"), print(4, 100, 5, "A"), print(5, 100, 250, "B")];
  const tape = { prints, first: 0 };
  assert.deepEqual(tapeRows(tape, 10, 1e9).map((row) => row.usd), [25_000, 500, 10_000, 40_000, 5_000], "no filter: every print, newest first");
  assert.deepEqual(tapeRows(tape, 10, 1e9, 10_000).map((row) => row.usd), [25_000, 10_000, 40_000]);
  assert.deepEqual(tapeRows(tape, 10, 1e9, 25_000).map((row) => row.usd), [25_000, 40_000], "a print of exactly the size stays");
  assert.deepEqual(tapeRows(tape, 10, 1e9, 100_000), []);
  // the count caps what is listed, not what is filtered out
  assert.deepEqual(tapeRows(tape, 2, 1e9, 10_000).map((row) => row.key), [4, 2]);
  assert.deepEqual([countAtLeast(prints, 0), countAtLeast(prints, 10_000), countAtLeast(prints, 40_000), countAtLeast(prints, 40_001)], [5, 3, 1, 0]);
  // a row keeps the number it had when the filter is on: it does not jump
  assert.deepEqual(tapeRows(tape, 10, 1e9, 25_000).map((row) => row.key), [4, 1]);
});

test("the line starts at the UTC day or the first visible bar, whichever is later", () => {
  const noon = 5 * DAY + 12 * 3_600_000;
  assert.equal(utcDayStart(noon), 5 * DAY);
  assert.equal(utcDayStart(5 * DAY), 5 * DAY);
  assert.equal(whaleAnchor(noon - 3_600_000, noon), 5 * DAY + 11 * 3_600_000, "a chart of the last hour: its first bar");
  assert.equal(whaleAnchor(noon - 3 * DAY, noon), 5 * DAY, "a chart of days: the start of the day of its last bar");
  assert.equal(whaleAnchor(5 * DAY, noon), 5 * DAY);
});

const trade = (t, px, sz, side = "B") => [t, px, sz, side];

test("the VWAP of the prints that count: price x size at or above the size, from the anchor, step by step", () => {
  const trades = [
    trade(1_000, 100, 100), // $10,000: under 25k
    trade(2_000, 100, 300), // $30,000
    trade(3_000, 102, 500), // $51,000
    trade(4_000, 99, 250, "A"), // $24,750: under
    trade(5_000, 101, 250), // $25,250
  ];
  const line = whaleVwap(trades, 25_000, 0, null);
  assert.equal(line.prints, 3);
  assert.equal(line.volume, 1_050);
  assert.ok(Math.abs(line.notional - (30_000 + 51_000 + 25_250)) < 1e-6);
  assert.deepEqual(line.points.map((point) => point.t), [2_000, 3_000, 5_000]);
  assert.equal(line.points[0].vwap, 100);
  assert.ok(Math.abs(line.points[1].vwap - (30_000 + 51_000) / 800) < 1e-9);
  assert.ok(Math.abs(line.vwap - 106_250 / 1_050) < 1e-9);
  assert.deepEqual(line.gaps, [false, false]);
  assert.equal(line.reach, null, "without coverage there is nothing to say of the reach");
  // the anchor drops what is before it
  const later = whaleVwap(trades, 25_000, 2_500, null);
  assert.deepEqual(later.points.map((point) => point.t), [3_000, 5_000]);
  assert.ok(Math.abs(later.vwap - (51_000 + 25_250) / 750) < 1e-9);
  // the size is the notional, not the coins: the same prints at a higher threshold
  assert.equal(whaleVwap(trades, 50_000, 0, null).prints, 1);
  assert.equal(whaleVwap(trades, 60_000, 0, null).vwap, null);
  assert.equal(whaleVwap(trades, 0, 0, null).prints, 0, "no size, no line");
  // nonsense in the prints is not counted
  assert.equal(whaleVwap([trade(1, 0, 1e9), trade(2, 100, 0), trade(3, 100, -5), trade(NaN, 100, 1e9), trade(4, 100, 1e9)], 25_000, 0, null).prints, 1);
});

test("drawn only where the recording holds the prints: outside it nothing counts, across a stop the line breaks", () => {
  const trades = [trade(1_000, 100, 300), trade(2_000, 101, 300), trade(5_000, 103, 300), trade(9_000, 104, 300)];
  const covered = [[500, 2_500], [4_000, 6_000]];
  const line = whaleVwap(trades, 25_000, 0, covered);
  assert.deepEqual(line.points.map((point) => point.t), [1_000, 2_000, 5_000], "the print at 9,000 is outside what was recorded");
  assert.deepEqual(line.gaps, [false, true], "the recording stopped between 2,000 and 5,000");
  assert.equal(line.reach, 6_000, "the line goes on to where the recording that holds its last print ends");
  // the average goes on across the stop: the prints before it still count
  assert.ok(Math.abs(line.vwap - (300 * 100 + 300 * 101 + 300 * 103) / 900) < 1e-9);
  // no coverage at all: no line
  const nothing = whaleVwap(trades, 25_000, 0, []);
  assert.equal(nothing.prints, 0);
  assert.equal(nothing.reach, null);
});

test("the legend line after the words: the value and the count, or what the recording gave", () => {
  const px = (value) => value.toFixed(2);
  assert.equal(whaleValueText(null, px), "reading the recording...");
  assert.equal(whaleValueText(whaleVwap([], 25_000, 0, null), px), "none recorded in this range");
  assert.equal(whaleValueText(whaleVwap([trade(1, 100, 300)], 25_000, 0, null), px), "100.00 · 1 print");
  assert.equal(whaleValueText(whaleVwap([trade(1, 100, 300), trade(2, 102, 300)], 25_000, 0, null), px), "101.00 · 2 prints");
});

test("when the prints are read again: another market or anchor, a later end of a range in the past, a live range after the refresh", () => {
  const span = 60_000;
  const loaded = { coin: "HYPE", anchor: 1_000, to: 5_000_000, at: 9_000_000 };
  const want = { coin: "HYPE", anchor: 1_000, to: 5_000_000 };
  assert.equal(whaleNeedsRead(null, want, 9_000_000, span), true);
  assert.equal(whaleNeedsRead(loaded, want, 20_000_000, span), false);
  assert.equal(whaleNeedsRead(loaded, { ...want, coin: "ETH" }, 20_000_000, span), true);
  assert.equal(whaleNeedsRead(loaded, { ...want, anchor: 2_000 }, 20_000_000, span), true);
  assert.equal(whaleNeedsRead(loaded, { ...want, to: 5_000_000 + 2 * span }, 20_000_000, span), true, "the chart was scrolled on, still in the past");
  assert.equal(whaleNeedsRead(loaded, { ...want, to: 5_000_000 - 10 * span }, 20_000_000, span), false);
  const live = { ...loaded, to: 9_000_000 };
  assert.equal(whaleNeedsRead(live, { ...want, to: 9_000_000 }, 9_000_000 + WHALE_REFRESH_MS - 1, span), false);
  assert.equal(whaleNeedsRead(live, { ...want, to: 9_000_000 }, 9_000_000 + WHALE_REFRESH_MS, span), true);
  assert.ok(WHALE_READ_LIMIT >= 100_000);
});
