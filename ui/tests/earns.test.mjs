// What "How KERF earns" says (src/earns.ts) against the one rule of KERF's fee (src/cost.ts, src/feeTierRule.ts) and docs/fees.md.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { carriesKerfFee } from "../src/cost.ts";
import { EARNS_PER_USD, earnsRateText, earnsText, earnsUsd, FREE_WORK, PAID_WORK, PER_TEXT, REFERRAL_TEXT } from "../src/earns.ts";
import { makeFeeTierView } from "../src/feeTierRule.ts";

const view = (vol14d, referredBy = null, cum = 0) => makeFeeTierView({ vol14d, cum, referredBy });

test("what the window calls free carries no KERF fee by the rule, on any tier; what it calls paid does", () => {
  for (const tier of [null, view(1_000), view(30e6), view(200e6)]) {
    for (const work of FREE_WORK) assert.equal(earnsUsd(work, tier), 0, work.name);
    for (const work of PAID_WORK) assert.ok(earnsUsd(work, tier) > 0, work.name);
  }
  assert.ok(FREE_WORK.every((work) => (work.methods ?? []).every((method) => !carriesKerfFee(method))));
});

test("the sums are the account's rate on $1,000", () => {
  assert.equal(EARNS_PER_USD, 1000);
  const said = (tier) => PAID_WORK.map((work) => earnsText(earnsUsd(work, tier)));
  assert.deepEqual(said(null), ["$0.05", "$0.05"]);
  assert.deepEqual(said(view(25e6)), ["$0.02", "$0.02"]);
  assert.deepEqual(said(view(100e6)), ["$0.01", "$0.01"]);
  assert.deepEqual(said(view(25e6, "KERF", 1e6)), ["$0", "$0"], "the referral waiver of the Pro tier");
  assert.equal(PER_TEXT, "per $1,000 filled");
});

test("the foot says the rate and when it falls", () => {
  assert.equal(earnsRateText(null), "0.5 bps (0.2 bps on HIP-3 growth markets), less from $25M of volume in 14 days. Review shows the fee of each fill.");
  assert.equal(earnsRateText(view(30e6)), "0.2 bps. Review shows the fee of each fill.");
  assert.equal(earnsRateText(view(30e6, "KERF", 1e6)), "Your account pays KERF nothing now. Review shows the fee of each fill.");
});

test("docs/fees.md says the same rates and the same discount", () => {
  const doc = readFileSync(new URL("../../docs/fees.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  for (const words of ["0.5 bps (0.2 bps on HIP-3 growth-mode markets)", "takes 4% off Hyperliquid's fees on your first $25M of volume", "Hyperliquid pays KERF a part of its fees"]) assert.ok(doc.includes(words), words);
  assert.equal(REFERRAL_TEXT, "Hyperliquid pays KERF a part of its own fee. The code takes 4% off Hyperliquid's fee on your first $25M.");
});
