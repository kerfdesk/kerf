// Share mode must cost the formatters nothing while it is off: every figure they write is, character for character, what 1.2.2 wrote. The fixture
// `fixtures/format-before-share.ts` is src/format.ts of 799e21c (the tree before share mode), kept as it was; the same values go through it and through
// the formatters of today with share mode off, and again after it was switched on and off. `pnlTone` is the one function left out: another change (the
// palette's contrast pair) rewrote its classes on purpose.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as before from "./fixtures/format-before-share.ts";
import * as now from "../src/format.ts";
import { setShare } from "../src/shareMode.ts";

/** a small deterministic generator: the same values on every machine */
function generator(seed) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

function values() {
  const rand = generator(20231111);
  const list = [0, -0, 1, -1, 0.5, -0.5, 0.005, -0.005, 0.0049999, 0.01, 0.015, 1.005, 2.675, 99.995, 999.995, 999999.5, 0.00001, -0.00001, 1e-9, -1e-9, 1e-12, 123456789.123456, -123456789.123456, 1e15, -1e15, 1e21, -1e21, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, Number.MAX_VALUE, NaN, Infinity, -Infinity, null, undefined];
  for (let i = 0; i < 4000; i += 1) {
    const magnitude = 10 ** (rand() * 18 - 9);
    const sign = rand() < 0.45 ? -1 : 1;
    const raw = sign * magnitude * (0.5 + rand());
    list.push(raw, Number(raw.toFixed(2)), Number(raw.toFixed(4)), Math.round(raw));
  }
  return list;
}

/** what a formatter writes, or the error it throws (a digit count that Intl refuses is the same error in both) */
const run = (fn, args) => {
  try {
    return `= ${fn(...args)}`;
  } catch (error) {
    return `throws ${error?.name}: ${error?.message}`;
  }
};
const SAME = ["fmtUsd", "fmtSignedUsd", "fmtPnlUsd", "fmtSavings", "fmtSizeUsd", "fmtCompact", "fmtPct", "fmtBps", "fmtSignedBps", "fmtPx", "fmtFixed", "pnlSign", "fmtMicros", "fmtMs"];
// the formatters of signed dollars: all three write through fmtSignedUsd
const SIGNED_USD = ["fmtSignedUsd", "fmtPnlUsd", "fmtSavings"];
const DIGITS = [undefined, 0, 1, 2, 3, 4, 6];

function sweep(label) {
  const list = values();
  let compared = 0;
  for (const name of SAME) {
    assert.equal(typeof before[name], "function", `${name} is in the fixture`);
    assert.equal(typeof now[name], "function", `${name} is in format.ts`);
    for (const value of list) {
      const digits = name === "fmtFixed" ? [0, 2, 4] : name === "fmtSavings" || name === "fmtSizeUsd" || name === "pnlSign" ? [undefined] : DIGITS;
      for (const d of digits) {
        const args = d === undefined ? [value] : [value, d];
        // one difference is meant (23.12): a figure that is written as zero has no sign. 1.2.2 gave it a plus, and that plus is the only thing gone
        const was = run(before[name], args);
        const want = SIGNED_USD.includes(name) ? was.replace(/^= \+(\$0(?:\.0+)?)$/, "= $1") : was;
        assert.equal(run(now[name], args), want, `${label}: ${name}(${args.map((a) => (Object.is(a, -0) ? "-0" : String(a))).join(", ")})`);
        compared += 1;
      }
    }
  }
  // the price formatters take the market's decimals
  for (const value of list) {
    for (const [sz, max] of [[0, 6], [2, 6], [4, 6], [5, 8]]) {
      assert.equal(run(now.fmtTickPx, [value, sz, max]), run(before.fmtTickPx, [value, sz, max]), `${label}: fmtTickPx(${value}, ${sz}, ${max})`);
      assert.equal(run(now.fmtAvgPx, [value, sz, max]), run(before.fmtAvgPx, [value, sz, max]), `${label}: fmtAvgPx(${value}, ${sz}, ${max})`);
      compared += 2;
    }
  }
  // an address, whole and short, and what is not one
  const addresses = ["0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37", "0x0000000000000000000000000000000000000000", "0xabc", "", "a1b2c3d4e5f6", null, undefined, `0x${"f".repeat(64)}`];
  for (const address of addresses) {
    assert.equal(run(now.shortAddr, [address]), run(before.shortAddr, [address]), `${label}: shortAddr(${address})`);
    compared += 1;
  }
  return compared;
}

test("with share mode off every dollar, size, saving and address the formatters write is what 1.2.2 wrote: some forty thousand figures, negatives, zero, -0, NaN, tiny, huge", () => {
  setShare({ on: false });
  const compared = sweep("off");
  assert.ok(compared > 40_000, `compared ${compared} figures`);
});

test("and again after share mode was on and was switched off: nothing of it is left in a formatter", () => {
  setShare({ on: true });
  assert.equal(now.fmtUsd(1234.5), "•••", "on, the person's dollars are dots");
  assert.equal(now.fmtUsdPublic(1234.5), "$1,234.50", "and the market's dollars are not");
  setShare({ on: false });
  assert.equal(sweep("off again") > 40_000, true);
});
