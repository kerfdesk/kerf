// The fuzzy fit the palette and the Setup search share: letters in order with bonuses, and one transposed pair of letters. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FUZZY_MAX, FUZZY_MIN_SCORE, subsequenceScore, transposedFit, wordsOf } from "../src/fuzzy.ts";

test("letters in order fit, in 11 to 48; letters out of order, a missing letter or a longer query than the text do not", () => {
  for (const [text, query] of [["open the stress test", "strt"], ["smart maker & ladder", "sml"], ["cancel all", "cnl"], ["toxicity guard", "toxg"]]) {
    const score = subsequenceScore(text, query);
    assert.ok(score >= FUZZY_MIN_SCORE && score <= FUZZY_MAX, `${query} in ${text}: ${score}`);
  }
  assert.equal(subsequenceScore("cancel all", "lnc"), 0);
  assert.equal(subsequenceScore("cancel all", "cancelx"), 0);
  assert.equal(subsequenceScore("cancel", "cancel all"), 0);
  assert.equal(subsequenceScore("cancel", ""), 0);
});

test("the start of a word and a run of letters are worth more than letters scattered through words", () => {
  // each letter at a word start
  assert.ok(subsequenceScore("smart maker ladder", "sml") > subsequenceScore("reversal marker ladder", "sml"));
  // a run beats scattered word starts
  assert.ok(subsequenceScore("toxicity guard", "toxg") > subsequenceScore("turn on the xylophone gently", "toxg"));
  // a whole word fits better than the same letters spread over a text
  assert.ok(subsequenceScore("stress test", "stress") > subsequenceScore("scalp tuning for the rest of the session", "stress"));
});

test("a transposed pair of letters still fits its word (or the start of it) and nothing else does", () => {
  assert.equal(transposedFit("reverse", "reveres"), true);
  assert.equal(transposedFit("reverse", "rveerse"), true);
  assert.equal(transposedFit("reverse", "reversr"), false, "a substitution is not a swap");
  assert.equal(transposedFit("reverse", "reverse"), false, "the word itself is no typo");
  assert.equal(transposedFit("reverse", "rveersx"), false);
  assert.equal(transposedFit("reverse", "rveerses"), false, "longer than the word");
  assert.equal(transposedFit("reverse", "rvee"), true, "the start of a word, swapped");
  assert.equal(transposedFit("reverse", "rev"), false, "three letters are too few for a word");
  assert.equal(transposedFit("btc", "bct", 3), true, "a ticker accepts three");
  assert.equal(transposedFit("btc", "bct"), false);
  assert.equal(transposedFit("btc", "btc", 3), false);
  assert.equal(transposedFit("stress", "tsrses"), false, "two pairs");
  assert.equal(transposedFit("stress", "sterss"), true, "one pair in the middle");
});

test("a label is cut into words of letters, digits and percent signs", () => {
  assert.deepEqual(wordsOf("close 25% of btc (hype/usdc)"), ["close", "25%", "of", "btc", "hype", "usdc"]);
  assert.deepEqual(wordsOf("--"), []);
  assert.deepEqual(wordsOf("alt+1"), ["alt", "1"]);
});
