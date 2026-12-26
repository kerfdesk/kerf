// Number formatting on the values that break it: a token at 0.00024, a price above 100,000,
// zeros, tiny negatives that round to zero, and what is not a number at all. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as format from "../src/format.ts";
import { aprText, breakevenText, costText, signedText } from "../src/carry.ts";
import { journalMoney } from "../src/journal.ts";
import { fmtDelta, fmtPrintUsd } from "../src/tape.ts";

const { fmtAvgPx, fmtBps, fmtClock, fmtCompact, fmtDuration, fmtFixed, fmtMicros, fmtMs, fmtPct, fmtPx, fmtSignedBps, fmtSignedUsd, fmtSizeUsd, fmtSpan, fmtSz, fmtTick, fmtTickPx, fmtTime, fmtUsd, pxDecimals, rounded, sizeDecimals } = format;

// what must never reach the screen
const BAD = /NaN|Infinity|undefined|null|\[object|-0(\.0+)?(?![\d.])|\de[+-]?\d/;

const CHEAP = 0.00024;
const DEAR = 104_356.5;

test("a cheap token keeps its digits: no exponent, no rounding to zero", () => {
  // a perp with szDecimals 0: six decimals, the tick is 0.000001
  assert.equal(pxDecimals(CHEAP, 0), 6);
  assert.equal(fmtTickPx(CHEAP, 0), "0.000240");
  assert.equal(fmtTick(CHEAP, 0), "0.000001");
  // a spot token: eight decimals less the lot
  assert.equal(fmtTickPx(0.0000264, 0, 8), "0.00002640");
  assert.equal(fmtTick(0.0000264, 0, 8), "0.00000001");
  assert.equal(fmtPx(CHEAP), "0.000240");
  assert.equal(fmtPx(0.0000264), "0.00002640", "below 0.0001 a price shows eight decimals, not 0.000026");
  assert.equal(fmtPx(0.00000012), "0.00000012");
  assert.equal(fmtAvgPx(CHEAP, 0), "0.0002400");
  assert.equal(fmtFixed(1e-7, 8), "0.00000010", "never 1e-7");
  assert.equal(fmtUsd(CHEAP, 4), "$0.0002");
  assert.equal(fmtUsd(CHEAP), "$0.00");
  assert.equal(fmtSignedUsd(-CHEAP), "-$0.0002", "a loss under half a cent is never written as +$0.00: it goes to four decimals");
  assert.equal(fmtSignedUsd(CHEAP), "+$0.0002");
});

test("an expensive market keeps its separators and its tick", () => {
  assert.equal(pxDecimals(DEAR, 5), 0);
  assert.equal(fmtTickPx(DEAR, 5), "104,357");
  assert.equal(fmtTickPx(99_999.6, 5), "100,000");
  assert.equal(fmtTick(DEAR, 5), "1");
  assert.equal(fmtPx(DEAR), "104,357");
  assert.equal(fmtPx(1_234_567.8), "1,234,568");
  assert.equal(fmtAvgPx(DEAR, 5), "104,356.5");
  assert.equal(fmtUsd(1_234_567.891), "$1,234,567.89");
  assert.equal(fmtCompact(DEAR), "104.4K");
  assert.equal(fmtCompact(2_500_000_000), "2.50B");
  assert.equal(fmtCompact(999_999_999_999), "1000.00B");
  assert.equal(sizeDecimals(0.00017, 5), 5);
  assert.equal(sizeDecimals(1_234_567, 0), 0);
  // a resting size too small for the column is said so: 0.000 read as a price with nothing on it
  assert.equal(fmtSz(0.00017, 3), "<0.001");
  assert.equal(fmtSz(0.4, 0), "<1");
  assert.equal(fmtSz(0.0005, 3), fmtFixed(0.0005, 3) === "0.000" ? "<0.001" : "0.001");
  assert.equal(fmtSz(0, 3), "0.000");
  assert.equal(fmtSz(16.088, 3), "16.088");
});

test("zero is one zero: never -0.00, whatever rounds to it", () => {
  // what is written with a sign takes it from the raw value (v1.2.0): an exact zero and a gain keep their plus, a loss never has one: float
  // noise below a hundredth of a cent is an unsigned zero, a money figure the rounding would zero but that is real is written with four
  // decimals, and a percent or a bps figure that rounds to zero from below is an unsigned zero
  const signed = new Map([
    [0, ["$0.00", "+0.00%", "+0.00 bps"]],
    [-0, ["$0.00", "+0.00%", "+0.00 bps"]],
    [-0.0001, ["-$0.0001", "0.00%", "0.00 bps"]],
    [0.0001, ["+$0.0001", "+0.00%", "+0.00 bps"]],
    [-1e-12, ["$0.00", "0.00%", "0.00 bps"]],
  ]);
  for (const tiny of [0, -0, -0.0001, 0.0001, -1e-12]) {
    assert.equal(fmtFixed(tiny, 2), "0.00", `fmtFixed ${tiny}`);
    assert.equal(fmtUsd(tiny), "$0.00", `fmtUsd ${tiny}`);
    const [usd, pct, bps] = signed.get(tiny);
    assert.equal(fmtSignedUsd(tiny), usd, `fmtSignedUsd ${tiny}`);
    assert.equal(fmtPct(tiny), pct, `fmtPct ${tiny}`);
    assert.equal(fmtBps(tiny), "0.0 bps", `fmtBps ${tiny}`);
    assert.equal(fmtSignedBps(tiny), bps, `fmtSignedBps ${tiny}`);
    assert.equal(fmtCompact(tiny), "0", `fmtCompact ${tiny}`);
    assert.equal(fmtSizeUsd(tiny), "$0.00", `fmtSizeUsd ${tiny}`);
    assert.equal(signedText(tiny), "+0.0", `signedText ${tiny}`);
    assert.equal(aprText(tiny), "+0.0%", `aprText ${tiny}`);
    assert.equal(costText(tiny), "0.0", `costText ${tiny}`);
    assert.equal(fmtDelta(tiny), "$0", `fmtDelta ${tiny}`);
  }
  // the journal shows four decimals under a dollar: a cent's hundredth is a number there, less is zero
  assert.equal(journalMoney(0), "$0.00");
  assert.equal(journalMoney(-0.0001), "-$0.0001");
  assert.equal(journalMoney(-0.00001), "$0.0000", "a loss of a thousandth of a cent is an unsigned zero, never a plus");
  assert.equal(rounded(-0.004, 2), 0);
  assert.ok(Object.is(rounded(-0.004, 2), 0), "the sign of the zero is gone too");
  assert.equal(fmtPx(0), "0.00000000");
  assert.equal(fmtPx(-0.000000001), "0.00000000");
  assert.equal(fmtTickPx(0, 3), "0");
});

test("what is not a number shows as a dash", () => {
  for (const bad of [NaN, Infinity, -Infinity, null, undefined]) {
    for (const [name, text] of [
      ["fmtFixed", fmtFixed(bad, 2)],
      ["fmtTickPx", fmtTickPx(bad, 2)],
      ["fmtPx", fmtPx(bad)],
      ["fmtAvgPx", fmtAvgPx(bad, 2)],
      ["fmtUsd", fmtUsd(bad)],
      ["fmtSignedUsd", fmtSignedUsd(bad)],
      ["fmtSizeUsd", fmtSizeUsd(bad)],
      ["fmtCompact", fmtCompact(bad)],
      ["fmtPct", fmtPct(bad)],
      ["fmtBps", fmtBps(bad)],
      ["fmtSignedBps", fmtSignedBps(bad)],
      ["fmtMicros", fmtMicros(bad)],
      ["fmtMs", fmtMs(bad)],
    ]) {
      assert.equal(text, "—", `${name}(${bad})`);
    }
    for (const text of [signedText(bad), aprText(bad), costText(bad), breakevenText(bad)]) assert.equal(text, "-", String(bad));
  }
  for (const bad of [NaN, Infinity]) {
    assert.equal(fmtTime(bad), "—");
    assert.equal(fmtClock(bad), "—");
    assert.equal(fmtDuration(bad), "—");
    assert.equal(fmtSpan(bad), "—");
  }
  assert.equal(pxDecimals(NaN, 2), 0);
  assert.equal(fmtTick(NaN, 2), "1");
  assert.equal(fmtPrintUsd(NaN), "$0");
});

test("no formatter lets a bad token through on a sweep of awkward values", () => {
  const values = [0, -0, 1e-9, -1e-9, CHEAP, -CHEAP, 0.004999, -0.004999, 0.005, 0.5, 9.99996, 11.5, 99.995, 999.6, 999_960, DEAR, -DEAR, 1e12, -1e12, 1e21];
  const seen = [];
  for (const value of values) {
    const texts = {
      fmtFixed: fmtFixed(value, 4),
      fmtTickPx: fmtTickPx(value, 2),
      fmtTickPxSpot: fmtTickPx(value, 0, 8),
      fmtPx: fmtPx(value),
      fmtAvgPx: fmtAvgPx(value, 2),
      fmtUsd: fmtUsd(value),
      fmtSignedUsd: fmtSignedUsd(value),
      fmtSizeUsd: fmtSizeUsd(value),
      fmtCompact: fmtCompact(value),
      fmtPct: fmtPct(value),
      fmtBps: fmtBps(value),
      fmtSignedBps: fmtSignedBps(value),
      fmtMs: fmtMs(Math.abs(value)),
      fmtMicros: fmtMicros(Math.abs(value)),
      fmtDuration: fmtDuration(value),
      fmtSpan: fmtSpan(value),
      signedText: signedText(value),
      aprText: aprText(value),
      costText: costText(value),
      breakevenText: breakevenText(value),
      journalMoney: journalMoney(value),
      fmtPrintUsd: fmtPrintUsd(value),
      fmtDelta: fmtDelta(value),
    };
    for (const [name, text] of Object.entries(texts)) {
      // 1e21 is past what a market shows; it must still not print a bad word
      if (Math.abs(value) < 1e21 ? BAD.test(text) : /NaN|Infinity|undefined/.test(text)) seen.push(`${name}(${value}) = ${text}`);
    }
  }
  assert.deepEqual(seen, []);
});

test("an order size keeps its cents below $100", () => {
  assert.equal(fmtSizeUsd(11.5), "$11.50", "not $12");
  assert.equal(fmtSizeUsd(11.9), "$11.90", "not $12");
  assert.equal(fmtSizeUsd(10), "$10.00");
  assert.equal(fmtSizeUsd(99.99), "$99.99");
  assert.equal(fmtSizeUsd(99.996), "$100", "what rounds to $100 is written as $100");
  assert.equal(fmtSizeUsd(100), "$100");
  assert.equal(fmtSizeUsd(1000), "$1,000");
  assert.equal(fmtSizeUsd(1234.4), "$1,234");
  assert.equal(fmtSizeUsd(250_000), "$250,000");
  assert.equal(fmtSizeUsd(-11.5), "-$11.50");
});

test("latencies and time spans stay readable at their edges", () => {
  assert.equal(fmtMicros(36), "36 µs");
  assert.equal(fmtMicros(0.7), "0.7 µs");
  assert.equal(fmtMicros(1500), "1.5 ms");
  assert.equal(fmtMs(9.96), "10 ms");
  assert.equal(fmtMs(0), "0.0 ms");
  assert.equal(fmtDuration(-500), "0s", "a clock that ran backwards is zero, not a negative time");
  assert.equal(fmtDuration(3_723_000), "1h 2m");
  assert.equal(fmtSpan(0), "0s");
  assert.match(fmtTime(Date.UTC(2026, 10, 27, 12, 0, 7, 5)), /^\d\d:\d\d:07\.005$/);
});

test("the cached formatter writes what toLocaleString wrote: the same digits, separators and signs, for every count of decimals", () => {
  const values = [0, -0, 1, -1, 0.5, 0.00024, 1234.5678, -98765.4321, 100_000.049, 1e9 + 0.5, 64.1, 0.005, 9.99996, 123456789.123456789];
  const grouped = (value, digits) => value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  for (const digits of [0, 1, 2, 3, 4, 5, 6, 8]) {
    for (const value of values) {
      const cents = rounded(value, digits);
      assert.equal(fmtFixed(value, digits), grouped(cents, digits), `${value} with ${digits} decimals`);
      assert.equal(fmtUsd(value, digits), (cents < 0 ? "-$" : "$") + grouped(Math.abs(cents), digits), `a dollar amount of ${value} with ${digits} decimals`);
      // cents that round to zero but are not: four decimals, so the sign is true (see "honest signs" below)
      if (digits === 2 && cents === 0 && rounded(value, 4) !== 0) assert.equal(fmtSignedUsd(value, digits), (value < 0 ? "-$" : "+$") + grouped(Math.abs(rounded(value, 4)), 4));
      else assert.equal(fmtSignedUsd(value, digits), (cents < 0 ? "-$" : cents === 0 ? "$" : "+$") + grouped(Math.abs(cents), digits));
    }
  }
  assert.equal(fmtFixed(-0.0001, 2), "0.00", "a value that rounds to zero has no minus sign");
});

test("the header's SESSION FEE SAVINGS: cents, but a fraction of a cent shows four decimals, so a fill that saved something never reads +$0.00", () => {
  const { fmtSavings } = format;
  assert.equal(fmtSavings(0), "$0.00");
  assert.equal(fmtSavings(0.0035748), "+$0.0036");
  assert.equal(fmtSavings(-0.0024), "-$0.0024");
  assert.equal(fmtSavings(0.01), "+$0.01");
  assert.equal(fmtSavings(0.3260602), "+$0.33");
  assert.equal(fmtSavings(-12.5), "-$12.50");
  assert.equal(fmtSavings(1234.5), "+$1,234.50");
  for (const odd of [null, undefined, NaN, Infinity]) assert.equal(fmtSavings(odd), "—");
});

test("a price that stands alone says its currency; in a column the head does", () => {
  const { pxAlone, priceHead, pxInColumn, pxPlain, fmtTickPx } = format;
  assert.equal(pxAlone(fmtTickPx(59949, 5)), "$59,949", "a perp is in dollars");
  assert.equal(pxAlone("0.0000264", "USDC"), "$0.0000264", "so is a spot pair against USDC");
  assert.equal(pxAlone("0.0123", "HYPE"), "0.0123 HYPE", "a pair against another token has its name after the number");
  assert.equal(pxAlone("1.0002", "USDH"), "1.0002 USDH", "a token near a dollar is not a dollar");
  assert.equal(pxAlone("-12.5"), "-$12.5", "the difference of a spread keeps its sign first");
  assert.equal(pxAlone("—"), "—", "no price, no sign");
  assert.equal(pxAlone(""), "");
  assert.equal(priceHead("Price"), "Price, $");
  assert.equal(priceHead("Entry", "USDC"), "Entry, $");
  assert.equal(priceHead("Price", "HYPE"), "Price, HYPE");
  assert.equal(pxInColumn("59,949", null), "59,949");
  assert.equal(pxInColumn("0.0123", "HYPE"), "0.0123 HYPE", "a row that is not in the money of the head says so");
  for (const [text, quote] of [["59,949", null], ["1,234,567.5", "USDC"], ["0.0123", "HYPE"]]) assert.equal(pxPlain(pxAlone(text, quote)), text.replace(/,/g, ""), "a field gets the bare number back");
});
