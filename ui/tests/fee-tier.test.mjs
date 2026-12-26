// The KERF fee tier as data and words (src/feeTierRule.ts): the tier a volume is in and the fee the rule gives, boundary by
// boundary, for every combination of tier, referral and growth mode (the table of the Stage A contract); the view the
// sandbox builds from it; the progress scale to $25M and $100M; the states of the referral code; and the sentences of the
// Setup card. The card itself, in a browser, is in tests/fee-tier-visual.test.mjs. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KERF_REFERRAL_CODE,
  KERF_REFERRAL_URL,
  REFERRAL_CAP_USD,
  REFERRAL_PERK,
  RULE_LINES,
  TIER_NAMES,
  VIP_DESK_USD,
  VIP_PRO_USD,
  effectiveBuilderF,
  feeBpsFor,
  fmtBps,
  fmtVolume,
  makeFeeTierView,
  rateLine,
  referralState,
  referralWords,
  scaleOf,
  tierOf,
  volumeLine,
} from "../src/feeTierRule.ts";

const M = 1_000_000;

test("the constants are the contract's", () => {
  assert.equal(KERF_REFERRAL_CODE, "KERF");
  assert.equal(KERF_REFERRAL_URL, "https://app.hyperliquid.xyz/join/KERF");
  assert.equal(VIP_PRO_USD, 25 * M);
  assert.equal(VIP_DESK_USD, 100 * M);
  assert.equal(REFERRAL_CAP_USD, 1000 * M);
});

test("a volume's tier: exactly $25M is Pro, exactly $100M is Desk, nothing known is Standard", () => {
  assert.equal(tierOf(0), "standard");
  assert.equal(tierOf(24_999_999.99), "standard");
  assert.equal(tierOf(VIP_PRO_USD), "pro");
  assert.equal(tierOf(99_999_999), "pro");
  assert.equal(tierOf(VIP_DESK_USD), "desk");
  assert.equal(tierOf(5_000 * M), "desk");
  assert.equal(tierOf(null), "standard");
  assert.equal(tierOf(Number.NaN), "standard");
});

test("the fee the rule gives, tenths of a bp, for every tier with and without the code KERF, on a standard and a growth-mode market", () => {
  // [volume, kerf bound, cum volume, growth] -> f (null: no builder field at all)
  const cases = [
    [1 * M, false, 0, false, 5],
    [1 * M, false, 0, true, 2],
    [1 * M, true, 50 * M, false, 5], // under $25M the referral changes nothing
    [1 * M, true, 50 * M, true, 2],
    [24.9 * M, true, 50 * M, false, 5],
    [VIP_PRO_USD, false, 0, false, 2], // Pro: 0.2 on every market
    [VIP_PRO_USD, false, 0, true, 2],
    [60 * M, false, 0, false, 2],
    [VIP_PRO_USD, true, 10 * M, false, null], // Pro with the code: nothing, and no field
    [VIP_PRO_USD, true, 10 * M, true, null],
    [VIP_DESK_USD, false, 0, false, 1], // Desk: 0.1 on every market
    [VIP_DESK_USD, false, 0, true, 1],
    [VIP_DESK_USD, true, 999 * M, false, null],
    [VIP_DESK_USD, true, REFERRAL_CAP_USD - 1, true, null],
    [VIP_DESK_USD, true, REFERRAL_CAP_USD, false, 1], // exactly $1B: the waiver is gone
    [60 * M, true, REFERRAL_CAP_USD, false, 2],
    [60 * M, true, 3_000 * M, true, 2],
    [null, true, null, false, 5], // never read: Standard
    [null, false, null, true, 2],
  ];
  for (const [vol, bound, cum, growth, f] of cases) assert.equal(effectiveBuilderF(vol, bound, cum, growth), f, `${vol} bound=${bound} cum=${cum} growth=${growth}`);
});

test("the view the sandbox answers carries the rule's numbers, in bps, with the code recognized in any case", () => {
  const standard = makeFeeTierView({ vol14d: 3.4 * M, cum: 12.8 * M, referredBy: null, updatedMs: 1_000 });
  assert.deepEqual(
    { ...standard },
    { tier: "standard", vol_14d_usd: 3.4 * M, cum_vlm_usd: 12.8 * M, is_kerf_referral: false, referred_by: null, can_set_referrer: true, effective_f: 5, effective_f_growth: 2, effective_bps: 0.5, effective_bps_growth: 0.2, cap_reached: false, updated_ms: 1_000, stale: false, source: "exchange" },
  );
  const pro = makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: "kerf" });
  assert.equal(pro.is_kerf_referral, true, "the code is read in any case");
  assert.equal(pro.tier, "pro");
  assert.equal(pro.effective_f, null);
  assert.equal(pro.effective_bps, 0, "an absent builder field is 0.0 bps");
  assert.equal(pro.effective_bps_growth, 0);
  assert.equal(pro.can_set_referrer, false, "a bound account cannot set a referrer again");
  const proOther = makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: "ABC" });
  assert.deepEqual([proOther.effective_bps, proOther.effective_bps_growth, proOther.is_kerf_referral, proOther.can_set_referrer], [0.2, 0.2, false, false]);
  const desk = makeFeeTierView({ vol14d: 300 * M, cum: 5 * M, referredBy: null });
  assert.deepEqual([desk.tier, desk.effective_bps, desk.effective_bps_growth], ["desk", 0.1, 0.1]);
  const capped = makeFeeTierView({ vol14d: 300 * M, cum: REFERRAL_CAP_USD, referredBy: "KERF" });
  assert.deepEqual([capped.cap_reached, capped.effective_bps, capped.is_kerf_referral], [true, 0.1, true]);
  const paper = makeFeeTierView({ vol14d: 300 * M, cum: 5 * M, referredBy: "KERF", source: "paper" });
  assert.deepEqual([paper.source, paper.tier, paper.vol_14d_usd, paper.cum_vlm_usd, paper.effective_bps, paper.updated_ms], ["paper", "standard", null, null, 0.5, null], "no account read: Standard numbers, volumes null");
});

test("feeBpsFor follows the view, and is the Standard tier while nothing is known", () => {
  assert.equal(feeBpsFor(null, false), 0.5);
  assert.equal(feeBpsFor(null, true), 0.2);
  const pro = makeFeeTierView({ vol14d: 30 * M, cum: 0, referredBy: "KERF" });
  assert.equal(feeBpsFor(pro, false), 0);
  assert.equal(feeBpsFor(makeFeeTierView({ vol14d: 30 * M, cum: 0, referredBy: null }), true), 0.2);
});

test("volumes and rates read short: $3.4M, $25M, $100M, $1B, 0.5 bps", () => {
  assert.equal(fmtVolume(3.4 * M), "$3.4M");
  assert.equal(fmtVolume(25 * M), "$25M");
  assert.equal(fmtVolume(100 * M), "$100M");
  assert.equal(fmtVolume(1000 * M), "$1B");
  assert.equal(fmtVolume(1_250 * M), "$1.25B");
  assert.equal(fmtVolume(850_000), "$850K");
  assert.equal(fmtVolume(12), "$12");
  assert.equal(fmtVolume(null), "-");
  assert.equal(fmtBps(0.5), "0.5 bps");
  assert.equal(fmtBps(0), "0.0 bps");
});

test("the progress scale: the first half of the bar is $0 to $25M, the second $25M to $100M, so a small volume still shows", () => {
  assert.equal(scaleOf(0).pct, 0);
  assert.equal(scaleOf(null).pct, 0);
  assert.equal(scaleOf(12.5 * M).pct, 25);
  assert.equal(scaleOf(VIP_PRO_USD).pct, 50);
  assert.equal(scaleOf(62.5 * M).pct, 75);
  assert.equal(scaleOf(VIP_DESK_USD).pct, 100);
  assert.equal(scaleOf(900 * M).pct, 100);
  assert.deepEqual(scaleOf(10 * M).marks.map((mark) => [mark.at, mark.label, mark.tier]), [[50, "$25M", "pro"], [100, "$100M", "desk"]]);
  assert.deepEqual(scaleOf(10 * M).next, { tier: "pro", need_usd: 15 * M });
  assert.deepEqual(scaleOf(40 * M).next, { tier: "desk", need_usd: 60 * M });
  assert.equal(scaleOf(VIP_DESK_USD).next, null);
});

test("the referral code's state: bound, not bound, another code, the cap, and not read in a paper session", () => {
  const view = (patch) => ({ ...makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: null }), ...patch });
  assert.equal(referralState(view({})), "none");
  assert.equal(referralState(makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: "KERF" })), "bound");
  assert.equal(referralState(makeFeeTierView({ vol14d: 300 * M, cum: REFERRAL_CAP_USD + 1, referredBy: "KERF" })), "cap");
  assert.equal(referralState(makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: "OTHER" })), "other");
  assert.equal(referralState(makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: null, source: "paper" })), "paper");
  assert.deepEqual(referralWords(view({})).badge, "Not bound");
  assert.match(referralWords(view({})).text, /not bound to this account yet/);
  assert.deepEqual([referralWords(makeFeeTierView({ vol14d: 1, cum: 1, referredBy: "KERF" })).badge, referralWords(makeFeeTierView({ vol14d: 1, cum: 1, referredBy: "KERF" })).good], ["Bound", true]);
  assert.match(referralWords(makeFeeTierView({ vol14d: 300 * M, cum: REFERRAL_CAP_USD, referredBy: "KERF" })).text, /waiver has ended/);
  const other = referralWords(makeFeeTierView({ vol14d: 30 * M, cum: 5 * M, referredBy: "FRIEND" }));
  assert.equal(other.badge, "Another code");
  assert.match(other.text, /another code \(FRIEND\)/);
  assert.match(other.text, /binds a code only once/);
  assert.equal(referralWords(makeFeeTierView({ vol14d: 1, cum: 1, referredBy: null, source: "paper" })).badge, "Not read");
});

test("the sentences: what KERF's fee is now, what the volume says, the rules in human words, the perk of the code", () => {
  assert.equal(rateLine(makeFeeTierView({ vol14d: 1 * M, cum: 0, referredBy: null })), "KERF's fee is 0.5 bps, and 0.2 bps on HIP-3 growth-mode markets.");
  assert.equal(rateLine(makeFeeTierView({ vol14d: 30 * M, cum: 0, referredBy: null })), "KERF's fee is 0.2 bps on every market.");
  assert.equal(rateLine(makeFeeTierView({ vol14d: 30 * M, cum: 0, referredBy: "KERF" })), "KERF's fee is 0.0 bps on every market: it takes nothing.");
  assert.equal(rateLine(makeFeeTierView({ vol14d: 300 * M, cum: 0, referredBy: null })), "KERF's fee is 0.1 bps on every market.");
  assert.equal(volumeLine(makeFeeTierView({ vol14d: 3.4 * M, cum: 0, referredBy: null })), "$3.4M traded in the last 14 days; $21.6M more reaches Pro VIP.");
  assert.equal(volumeLine(makeFeeTierView({ vol14d: 40 * M, cum: 0, referredBy: null })), "$40M traded in the last 14 days; $60M more reaches Desk VIP.");
  assert.equal(volumeLine(makeFeeTierView({ vol14d: 150 * M, cum: 0, referredBy: null })), "$150M traded in the last 14 days: the top tier.");
  assert.equal(volumeLine({ ...makeFeeTierView({ vol14d: 1, cum: 0, referredBy: null }), vol_14d_usd: null }), "The 14-day volume is not read yet: the Standard rates apply.");
  assert.deepEqual(TIER_NAMES, { standard: "Standard", pro: "Pro VIP", desk: "Desk VIP" });
  assert.equal(RULE_LINES.length, 5);
  assert.match(RULE_LINES[0], /only on a Passive TWAP and on an order your bot asks KERF to fill.* Your other orders pay KERF \$0\./);
  assert.match(RULE_LINES[1], /Under \$25M .* 0\.5 bps \(0\.2 bps on HIP-3 growth-mode markets\)/);
  assert.match(RULE_LINES[2], /From \$25M, a wallet bound to the code KERF pays KERF nothing until it has traded \$1B in total; any other wallet pays 0\.2 bps/);
  assert.match(RULE_LINES[3], /From \$100M, other wallets pay 0\.1 bps/);
  assert.match(RULE_LINES[4], /separate from Hyperliquid's own fees/);
  assert.match(REFERRAL_PERK, /4% off Hyperliquid's own fee on your first \$25M/);
});
