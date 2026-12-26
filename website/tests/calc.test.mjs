// Hand-computed cases for src/calc.ts. Run: npm test (Node 22.18+ strips the TypeScript types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateSavings, sliderFromVolume, volumeFromSlider } from "../src/calc.ts";
import { CALC, FEES, METRICS } from "../src/config.ts";
import { OTHER_FEES, OTHER_FEES_CHECKED, THIRD_PARTY_BPS } from "../src/otherFees.ts";

// The config states no size until the artifacts of release.yml are measured (src/config.ts says so): the two fields come and go together.
test("a binary size, when the config states one, is the measured bytes and the same in MiB", () => {
  assert.equal(METRICS.binarySizeBytes === undefined, METRICS.binarySizeMib === undefined, "the bytes and the MiB are stated together or not at all");
  if (METRICS.binarySizeBytes === undefined) return;
  assert.ok(Number.isInteger(METRICS.binarySizeBytes) && METRICS.binarySizeBytes > 0, "a whole number of bytes");
  assert.equal(METRICS.binarySizeMib, Math.round((METRICS.binarySizeBytes / 2 ** 20) * 10) / 10);
});

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} != ${expected}`);

const RATES = { standard: FEES.markets.standard, thirdPartyBuilderBps: THIRD_PARTY_BPS };

test("the rates are the documented base-tier rates", () => {
  assert.deepEqual(FEES.markets.growth, { takerBps: 0.9, makerBps: 0.3, kerfBuilderBps: 0.2 });
  assert.deepEqual(FEES.markets.standard, { takerBps: 4.5, makerBps: 1.5, kerfBuilderBps: 0.5 });
  assert.equal(THIRD_PARTY_BPS, Math.min(...OTHER_FEES.map((app) => app.bps)), "the calculator compares with the lowest published rate");
  for (const app of OTHER_FEES) assert.match(app.source, /^https:\/\//, `${app.name}: the page its rate is from`);
  assert.match(OTHER_FEES_CHECKED, /^\d{4}-\d{2}-\d{2}$/);
});

test("$5M, 70% shifted, against native: 1.19 / 1.49 / 2.11 bps of the shifted volume", () => {
  // shifted 3.5M; 4.5 - 1.5 - 1.81 = 1.19, - 1.51 = 1.49, - 0.89 = 2.11
  const r = estimateSavings({ monthlyVolumeUsd: 5_000_000, shiftedShare: 0.7, baseline: "native" }, RATES);
  near(r.shiftedVolumeUsd, 3_500_000, "shifted");
  near(r.netMonthlyUsd.pessimistic, 416.5, "pessimistic");
  near(r.netMonthlyUsd.realistic, 521.5, "realistic");
  near(r.netMonthlyUsd.optimistic, 738.5, "optimistic");
  near(r.netAnnualUsd.realistic, 6258, "a year");
  near(r.thirdPartyFeeUsd, 0, "third party");
});

test("$25M, 70% shifted, against a 1 bps terminal: its fee on the whole volume comes on top", () => {
  const r = estimateSavings({ monthlyVolumeUsd: 25_000_000, shiftedShare: 0.7, baseline: "third_party" }, RATES);
  near(r.savedUsd.realistic, 2607.5, "saved"); // 17.5M * 1.49 bps
  near(r.thirdPartyFeeUsd, 2500, "third party");
  near(r.netMonthlyUsd.realistic, 5107.5, "net monthly");
});

test("nothing shifted saves nothing; bad inputs are clamped, never NaN", () => {
  near(estimateSavings({ monthlyVolumeUsd: 10_000_000, shiftedShare: 0, baseline: "native" }, RATES).netMonthlyUsd.realistic, 0, "nothing shifted");
  assert.equal(estimateSavings({ monthlyVolumeUsd: Number.NaN, shiftedShare: 7, baseline: "native" }, RATES).netMonthlyUsd.realistic, 0);
  near(estimateSavings({ monthlyVolumeUsd: 1_000_000, shiftedShare: 7, baseline: "native" }, RATES).shiftedVolumeUsd, 1_000_000, "share clamped to 1");
});

test("the volume slider covers its range and the presets land on themselves", () => {
  const { volumeMinUsd: lo, volumeMaxUsd: hi, volumeSliderSteps: n } = CALC;
  assert.equal(volumeFromSlider(0, n, lo, hi), lo);
  assert.equal(volumeFromSlider(n, n, lo, hi), hi);
  let prev = 0;
  for (let p = 0; p <= n; p++) {
    const v = volumeFromSlider(p, n, lo, hi);
    assert.ok(v > prev, `position ${p} does not move the volume`);
    prev = v;
  }
  for (const preset of CALC.volumePresetsUsd) {
    const p = sliderFromVolume(preset, n, lo, hi);
    assert.ok(p >= 0 && p <= n);
    assert.ok(Math.abs(volumeFromSlider(p, n, lo, hi) / preset - 1) < 0.03);
  }
});
