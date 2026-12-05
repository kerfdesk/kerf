// Cluster over profile: the delta of each row of a volume profile as a small number on its bar, only
// where the row is tall enough, from the rows the profile already reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { profileFromLevels } from "../src/flow.ts";
import { MIN_DELTA_ROW_PX, deltaLabels, deltaText, profileRowPx } from "../src/profileDelta.ts";

test("a row's number: buying less selling, compact, signed, nothing for a balanced row", () => {
  assert.equal(deltaText(12.4, 3), "+9.4");
  assert.equal(deltaText(3, 12.4), "-9.4");
  assert.equal(deltaText(1_500, 200), "+1.3K");
  assert.equal(deltaText(200, 24_000), "-24K");
  assert.equal(deltaText(2_500_000, 0), "+2.5M");
  assert.equal(deltaText(340, 0), "+340");
  assert.equal(deltaText(0.05, 0), "+0.05");
  assert.equal(deltaText(5, 5), null, "a balanced row has no number");
  assert.equal(deltaText(0, 0), null);
  assert.equal(deltaText(NaN, 1), null);
});

test("the numbers sit on the rows tall enough to hold them, with the side that won", () => {
  const profile = profileFromLevels(
    [
      [100, 10, 4], // +6
      [101, 3, 9], // -6
      [102, 5, 5], // balanced
      [103, 40, 0], // +40
      [105, 0, 7.5], // -7.5
    ],
    1,
  );
  assert.equal(profile.rows.length, 6, "every row between the lowest and the highest, empty ones too");
  // a price scale where one bucket is 14 px tall and the pane is 200 px
  const yOf = (px) => (106 - px) * 14;
  const labels = deltaLabels(profile.rows, 1, yOf, 200);
  assert.deepEqual(labels.map((label) => [label.level, label.text, label.tone]), [[100, "+6", "buy"], [101, "-6", "sell"], [103, "+40", "buy"], [105, "-7.5", "sell"]]);
  // the middle of the row: between its two edges
  for (const label of labels) assert.ok(Math.abs(label.y - (yOf(label.level) + yOf(label.level + 1)) / 2) < 1e-9);
  // zoomed out: rows 6 px tall carry no numbers
  assert.deepEqual(deltaLabels(profile.rows, 1, (px) => (106 - px) * 6, 200), []);
  assert.equal(MIN_DELTA_ROW_PX, 8, "a digit of the 10 px font is 7 px tall");
  assert.equal(profileRowPx(profile.rows, 1, yOf), 14);
  assert.equal(profileRowPx([], 1, yOf), 0);
  assert.equal(profileRowPx(profile.rows, 1, () => null), 0);
  // exactly as tall as the least: kept; a hair under: not
  assert.equal(deltaLabels(profile.rows, 1, (px) => (106 - px) * MIN_DELTA_ROW_PX, 400).length, 4);
  assert.equal(deltaLabels(profile.rows, 1, (px) => (106 - px) * (MIN_DELTA_ROW_PX - 0.01), 400).length, 0);
  // off the pane, and a price with no place on the scale
  const short = deltaLabels(profile.rows, 1, yOf, 50);
  assert.ok(short.length > 0 && short.length < 4 && short.every((label) => label.y <= 50));
  assert.deepEqual(deltaLabels(profile.rows, 1, () => null, 200), []);
  assert.deepEqual(deltaLabels([], 1, yOf, 200), []);
});

test("a row with no trades gets nothing, and the numbers of a profile add up to its rows' deltas", () => {
  const profile = profileFromLevels([[10, 1, 0], [13, 0, 2]], 1);
  const labels = deltaLabels(profile.rows, 1, (px) => (20 - px) * 20, 400);
  assert.deepEqual(labels.map((label) => label.text), ["+1", "-2"]);
  assert.equal(labels.length, profile.rows.filter((row) => row.total > 0).length);
});
