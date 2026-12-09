// Hand-computed cases for src/calc.ts. Run: npm test (Node 22.18+ strips the TypeScript types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateSavings, sliderFromVolume, volumeFromSlider } from "../src/calc.ts";
import { CALC, FEES, METRICS } from "../src/config.ts";

// The config states no size until the artifacts of release.yml are measured (src/config.ts says so): the two fields come and go together.
test("a binary size, when the config states one, is the measured bytes and the same in MiB", () => {
  assert.equal(METRICS.binarySizeBytes === undefined, METRICS.binarySizeMib === undefined, "the bytes and the MiB are stated together or not at all");
  if (METRICS.binarySizeBytes === undefined) return;
  assert.ok(Number.isInteger(METRICS.binarySizeBytes) && METRICS.binarySizeBytes > 0, "a whole number of bytes");
  assert.equal(METRICS.binarySizeMib, Math.round((METRICS.binarySizeBytes / 2 ** 20) * 10) / 10);
});

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} != ${expected}`);

test("the rates are the documented base-tier rates", () => {
  assert.deepEqual(FEES.markets.growth, { takerBps: 0.9, makerBps: 0.3, kerfBuilderBps: 0.2, assumedSpreadBps: 1.0 });
  assert.deepEqual(FEES.markets.standard, { takerBps: 4.5, makerBps: 1.5, kerfBuilderBps: 0.5, assumedSpreadBps: 0.2 });
  assert.deepEqual(FEES.markets.mixed, { takerBps: 2.7, makerBps: 0.9, kerfBuilderBps: 0.35, assumedSpreadBps: 0.6 });
  assert.equal(FEES.SPREAD_CREDIT_FRACTION, 0.5);
  assert.equal(FEES.thirdPartyBuilderBps, 1.5);
});

test("$5M, 70% shifted, HIP-3 growth mode, against native", () => {
  // shifted 3.5M; fees 3.5M * 0.6 bps = 210; spread 3.5M * 1.0 * 0.5 bps = 175; KERF 5M * 0.2 bps = 100
  const r = estimateSavings({ monthlyVolumeUsd: 5_000_000, shiftedShare: 0.7, marketMix: "growth", baseline: "native" }, FEES);
  near(r.shiftedVolumeUsd, 3_500_000, "shifted");
  near(r.feeSavedUsd, 210, "fee saved");
  near(r.spreadSavedUsd, 175, "spread saved");
  near(r.feeAndSpreadSavedUsd, 385, "fee and spread");
  near(r.kerfBuilderFeeUsd, 100, "kerf fee");
  near(r.thirdPartyFeeUsd, 0, "third party");
  near(r.netMonthlyUsd, 285, "net monthly");
  near(r.netAnnualUsd, 3420, "net annual");
  near(r.netBps, 0.57, "net bps");
});

test("$25M, 70% shifted, standard perps, against a 1.5 bps terminal", () => {
  // shifted 17.5M; fees 17.5M * 3.0 bps = 5,250; spread 17.5M * 0.2 * 0.5 bps = 175;
  // KERF 25M * 0.5 bps = 1,250; third party 25M * 1.5 bps = 3,750; net 5,250 + 175 - 1,250 + 3,750 = 7,925
  const r = estimateSavings({ monthlyVolumeUsd: 25_000_000, shiftedShare: 0.7, marketMix: "standard", baseline: "third_party" }, FEES);
  near(r.feeSavedUsd, 5250, "fee saved");
  near(r.spreadSavedUsd, 175, "spread saved");
  near(r.kerfBuilderFeeUsd, 1250, "kerf fee");
  near(r.thirdPartyFeeUsd, 3750, "third party");
  near(r.netMonthlyUsd, 7925, "net monthly");
  near(r.netAnnualUsd, 95_100, "net annual");
});

test("$100M, everything shifted, mixed markets, against native", () => {
  // fees 100M * 1.8 bps = 18,000; spread 100M * 0.6 * 0.5 bps = 3,000; KERF 100M * 0.35 bps = 3,500
  const r = estimateSavings({ monthlyVolumeUsd: 100_000_000, shiftedShare: 1, marketMix: "mixed", baseline: "native" }, FEES);
  near(r.feeAndSpreadSavedUsd, 21_000, "fee and spread");
  near(r.kerfBuilderFeeUsd, 3500, "kerf fee");
  near(r.netMonthlyUsd, 17_500, "net monthly");
});

test("a small shift on growth markets is a net cost, and the estimate says so", () => {
  // shifted 100K; fees 6; spread 5; KERF 1M * 0.2 bps = 20; net -9
  const r = estimateSavings({ monthlyVolumeUsd: 1_000_000, shiftedShare: 0.1, marketMix: "growth", baseline: "native" }, FEES);
  near(r.netMonthlyUsd, -9, "net monthly");
  assert.ok(r.netAnnualUsd < 0);
});

test("nothing shifted: the whole difference is the builder fees", () => {
  const native = estimateSavings({ monthlyVolumeUsd: 10_000_000, shiftedShare: 0, marketMix: "standard", baseline: "native" }, FEES);
  near(native.netMonthlyUsd, -500, "native");
  const third = estimateSavings({ monthlyVolumeUsd: 10_000_000, shiftedShare: 0, marketMix: "standard", baseline: "third_party" }, FEES);
  near(third.netMonthlyUsd, 1000, "third party");
});

test("bad inputs are clamped, never NaN", () => {
  const r = estimateSavings({ monthlyVolumeUsd: Number.NaN, shiftedShare: 7, marketMix: "growth", baseline: "native" }, FEES);
  assert.equal(r.netMonthlyUsd, 0);
  assert.equal(r.netBps, 0);
  const over = estimateSavings({ monthlyVolumeUsd: 1_000_000, shiftedShare: 7, marketMix: "growth", baseline: "native" }, FEES);
  near(over.shiftedVolumeUsd, 1_000_000, "share clamped to 1");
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
