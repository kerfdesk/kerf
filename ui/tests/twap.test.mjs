import assert from "node:assert/strict";
import { test } from "node:test";
import { fmtSpan } from "../src/format.ts";
import { holdText, optionalNumber, twapBlocked, twapProblems, twapRequest } from "../src/twap.ts";

const form = (extra = {}) => ({
  isBuy: true,
  usd: "100000",
  duration: "30",
  interval: "",
  randomize: true,
  priceGuard: "",
  mode: "strict_passive",
  maxSpread: "",
  offset: 0,
  shield: true,
  split: false,
  stopDraft: { on: false, mode: "pct", stop: "2", tp: "" },
  ...extra,
});

test("a time span drops its empty parts", () => {
  assert.equal(fmtSpan(15_000), "15s");
  assert.equal(fmtSpan(90_000), "1m 30s");
  assert.equal(fmtSpan(300_000), "5m");
  assert.equal(fmtSpan(1_800_000), "30m");
  assert.equal(fmtSpan(3_600_000), "1h");
  assert.equal(fmtSpan(5_400_000), "1h 30m");
  assert.equal(fmtSpan(0), "0s");
  assert.equal(fmtSpan(-5), "0s");
});

test("an optional field: empty is null, out of range is NaN", () => {
  assert.equal(optionalNumber("", 5), null);
  assert.equal(optionalNumber("  ", 5), null);
  assert.equal(optionalNumber("5", 5), 5);
  assert.equal(optionalNumber("12.5", 5), 12.5);
  assert.ok(Number.isNaN(optionalNumber("4.9", 5)));
  assert.ok(Number.isNaN(optionalNumber("abc", 5)));
  assert.ok(Number.isNaN(optionalNumber("1001", 0.1, 1000)));
});

test("the default form has no problems", () => {
  assert.deepEqual(twapProblems(form()), { size: null, duration: null, interval: null, guard: null, spread: null });
  assert.equal(twapBlocked("xyz:NVDA", form()), null);
});

test("each field is checked against the core's limits", () => {
  assert.equal(twapProblems(form({ usd: "" })).size, "enter a size");
  assert.equal(twapProblems(form({ usd: "9" })).size, "min $10 (Hyperliquid)");
  for (const duration of ["", "0", "0.5", "1441", "x"]) assert.ok(twapProblems(form({ duration })).duration, `duration "${duration}"`);
  for (const duration of ["1", "45", "1440"]) assert.equal(twapProblems(form({ duration })).duration, null);
  assert.ok(twapProblems(form({ interval: "4" })).interval);
  assert.equal(twapProblems(form({ interval: "5" })).interval, null);
  for (const priceGuard of ["0", "-1"]) assert.ok(twapProblems(form({ priceGuard })).guard, `guard "${priceGuard}"`);
  assert.equal(twapProblems(form({ priceGuard: "131.5" })).guard, null);
  for (const maxSpread of ["0", "0.05", "1000.1"]) assert.ok(twapProblems(form({ maxSpread })).spread, `spread "${maxSpread}"`);
  assert.equal(twapProblems(form({ maxSpread: "0.1" })).spread, null);
});

test("the start button names the first problem", () => {
  assert.equal(twapBlocked("", form()), "Pick a market on the left first.");
  assert.equal(twapBlocked("xyz:NVDA", form({ usd: "", duration: "0" })), "Size: enter a size.");
  assert.equal(twapBlocked("xyz:NVDA", form({ duration: "0" })), "Duration: 1 to 1440 minutes.");
  assert.equal(twapBlocked("xyz:NVDA", form({ interval: "2" })), "Slice interval: 5 s or more.");
});

test("the request carries the form: empty optional fields go as null", () => {
  assert.deepEqual(twapRequest("xyz:NVDA", form(), false, null), {
    coin: "xyz:NVDA",
    is_buy: true,
    usd: 100000,
    duration_min: 30,
    slice_interval_s: null,
    randomize: true,
    price_guard: null,
    mode: "strict_passive",
    max_spread_bps: null,
    split: false,
    offset_ticks: 0,
    shield_enabled: true,
    exchange_stop: null,
  });
});

test("the request carries every tuning field, the split and the stop", () => {
  const body = twapRequest("xyz:NVDA", form({ isBuy: false, interval: "45", randomize: false, priceGuard: "129.5", mode: "catch_up", maxSpread: "8", offset: 1, shield: false }), true, { stop_pct: 2 });
  assert.deepEqual(body, {
    coin: "xyz:NVDA",
    is_buy: false,
    usd: 100000,
    duration_min: 30,
    slice_interval_s: 45,
    randomize: false,
    price_guard: 129.5,
    mode: "catch_up",
    max_spread_bps: 8,
    split: true,
    offset_ticks: 1,
    shield_enabled: false,
    exchange_stop: { stop_pct: 2 },
  });
});

test("no request while a field would be refused", () => {
  assert.equal(twapRequest("", form(), false, null), null);
  assert.equal(twapRequest("xyz:NVDA", form({ interval: "3" }), false, null), null);
  assert.equal(twapRequest("xyz:NVDA", form({ priceGuard: "0" }), false, null), null);
});

test("a standing clock is explained in plain words", () => {
  assert.equal(holdText("paused"), "paused: stale data or guard");
  assert.equal(holdText("guard"), "paused: beyond Price Guard");
  assert.equal(holdText("spread"), "paused: spread above the guard");
});
