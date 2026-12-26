// The order a Smart Maker or a Chase Exit is moving: its mark for the book, the DOM ladder and the
// chart, and the live strip of a working task's card. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chaseStrip, chasingByPrice, chasingLabel, chasingMarks } from "../src/chasing.ts";

const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} is not ${expected}`);

const savings = (over = {}) => ({ saved_usd: 0, saved_bps: 0, price_saved_usd: 0, fee_saved_usd: 0, filled_sz: 0, filled_usd: 0, taker_fee_bps: 4.5, maker_fee_bps: 1.5, builder_fee_bps: 0.5, ...over });
const chase = (over = {}) => ({
  id: 1,
  coin: "BTC",
  is_buy: true,
  outcome: null,
  total_sz: "0.01648",
  filled_sz: "0",
  resting_px: "60664",
  resting_sz: "0.01648",
  stats: { placed: 1, requotes: 0, alo_rejects: 0, cancels: 0, fills: 0, slices_done: 0 },
  savings: savings(),
  ...over,
});

test("the tag names the side of the book the order rests on", () => {
  assert.equal(chasingLabel(true), "CHASING BID");
  assert.equal(chasingLabel(false), "CHASING ASK");
});

test("a working task with an order on the book has a mark at its resting price", () => {
  const marks = chasingMarks({ chases: [chase({ id: 7, stats: { requotes: 3 } })], chase_exits: [] });
  assert.deepEqual(marks, [{ id: 7, coin: "BTC", side: "bid", px: 60664, sz: 0.01648, label: "CHASING BID", exit: false, requotes: 3 }]);
});

test("a sell rests on the ask, and a Chase Exit is marked as one", () => {
  const [mark] = chasingMarks({ chases: [chase({ id: 9, is_buy: false, resting_px: "60665", resting_sz: "0.5" })], chase_exits: [9] });
  assert.equal(mark.side, "ask");
  assert.equal(mark.label, "CHASING ASK");
  assert.equal(mark.exit, true);
  assert.equal(mark.px, 60665);
  assert.equal(mark.sz, 0.5);
});

test("the mark follows a re-quote: it is read from the task's resting price each time", () => {
  const before = chasingMarks({ chases: [chase()] });
  const after = chasingMarks({ chases: [chase({ resting_px: "60666", stats: { requotes: 1 } })] });
  assert.equal(before[0].px, 60664);
  assert.equal(after[0].px, 60666);
  assert.equal(after[0].requotes, 1);
});

test("no mark for a finished task, for one with nothing resting, or without a state", () => {
  assert.deepEqual(chasingMarks(null), []);
  assert.deepEqual(chasingMarks(undefined), []);
  assert.deepEqual(chasingMarks({}), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ outcome: "done" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ outcome: "canceled" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_px: null, resting_sz: null })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_sz: "0" })] }), []);
  assert.deepEqual(chasingMarks({ chases: [chase({ resting_px: "abc" })] }), []);
  // an older core sends no list of exits: the marks are there, none is an exit
  assert.equal(chasingMarks({ chases: [chase()] })[0].exit, false);
});

test("the marks of one market by price", () => {
  const marks = chasingMarks({
    chases: [chase({ id: 1 }), chase({ id: 2, coin: "ETH", resting_px: "3000.5" }), chase({ id: 3, is_buy: false, resting_px: "60670" }), chase({ id: 4 })],
  });
  const btc = chasingByPrice(marks, "BTC");
  assert.deepEqual([...btc.keys()], [60664, 60670]);
  assert.equal(btc.get(60664).id, 1, "two tasks at one price: the first of the state carries the tag");
  assert.equal(btc.get(60670).label, "CHASING ASK");
  assert.equal(chasingByPrice(marks, "ETH").get(3000.5).id, 2);
  assert.equal(chasingByPrice(marks, "SOL").size, 0);
});

test("the strip before the first fill: nothing saved yet, the whole order at the fee edge", () => {
  const strip = chaseStrip(chase());
  assert.equal(strip.label, "CHASING BID");
  assert.equal(strip.px, "60664");
  assert.equal(strip.requotes, 0);
  assert.equal(strip.filledPct, 0);
  assert.equal(strip.savedUsd, null, "a number the core did not send is not shown");
  near(strip.edgeBps, 2.5);
  // 0.01648 x 60,664 = $999.74, 2.5 bps of it
  near(strip.fullUsd, 0.01648 * 60664 * 0.00025);
});

test("the strip of a task filled 40 %: the core's saving so far, plus the fee edge on the rest", () => {
  const strip = chaseStrip(
    chase({
      total_sz: "0.01",
      filled_sz: "0.004",
      resting_px: "60000",
      stats: { placed: 4, requotes: 3, alo_rejects: 0, cancels: 0, fills: 1, slices_done: 0 },
      savings: savings({ saved_usd: 0.12, filled_sz: 0.004, filled_usd: 240 }),
    }),
  );
  assert.equal(strip.filledPct, 40);
  assert.equal(strip.requotes, 3);
  assert.equal(strip.savedUsd, 0.12);
  // the rest: 0.006 x 60,000 = $360 at 2.5 bps = $0.09
  near(strip.fullUsd, 0.12 + 0.09);
});

test("the strip has no projection without a resting price or once nothing is left", () => {
  assert.equal(chaseStrip(chase({ resting_px: null })).fullUsd, null);
  assert.equal(chaseStrip(chase({ filled_sz: "0.01648", savings: savings({ saved_usd: 0.3, filled_sz: 0.01648 }) })).fullUsd, null);
  assert.equal(chaseStrip(chase({ filled_sz: "0.01648", savings: savings({ saved_usd: 0.3, filled_sz: 0.01648 }) })).filledPct, 100);
});

test("the strip is honest when a maker fill is not cheaper: the projection goes down, not up", () => {
  const strip = chaseStrip(chase({ total_sz: "1", filled_sz: "0", resting_px: "100", savings: savings({ taker_fee_bps: 1, maker_fee_bps: 1, builder_fee_bps: 0.5 }) }));
  near(strip.edgeBps, -0.5);
  near(strip.fullUsd, -0.005);
});

test("L-19: a task's phase is said in a person's words, with why; a phase the page does not know is shown as it came", async () => {
  const { chasePhaseWords } = await import("../src/chasing.ts");
  // the engine's names (hl-engines maker_chase.rs `phase`), and the word the card writes before the price
  const words = { resting: "resting", retreat: "waiting", parked: "waiting", placing: "placing", requoting: "moving", canceling: "canceling", checking: "checking", taking: "taking", settling: "finishing", paused: "paused", waiting: "waiting", done: "done", canceled: "canceled", failed: "failed" };
  for (const [phase, word] of Object.entries(words)) {
    const said = chasePhaseWords(phase);
    assert.equal(said.word, word, phase);
    assert.ok(said.what.length > 10 && /\.$/.test(said.what), `${phase}: the tooltip says why`);
    assert.doesNotMatch(`${said.word} ${said.what}`, /retreat|requot|settl|parked|\btaker\b/i, `${phase}: no word of the engine`);
  }
  // the two that wait say why each waits
  assert.match(chasePhaseWords("retreat").what, /stepped back from the best price.*Anti-Snipe Shield/);
  assert.match(chasePhaseWords("parked").what, /waits at its limit/);
  assert.deepEqual(chasePhaseWords("a phase of tomorrow"), { word: "a phase of tomorrow", what: "" });
});

test("L-19: what a finished task's fills came to against a market order: saved, or cost more; long and short", async () => {
  const { savedWords } = await import("../src/chasing.ts");
  const sentence = (w, tail) => `${w.lead} ${w.money} ${tail}`;
  const saved = savedWords(0.22, "$0.22");
  assert.equal(sentence(saved, saved.long), "saved $0.22 against a market order");
  assert.equal(sentence(saved, saved.short), "saved $0.22 vs market");
  assert.equal(saved.worse, false);
  const worse = savedWords(-0.05, "$0.05");
  assert.equal(sentence(worse, worse.long), "cost $0.05 more than a market order");
  assert.equal(sentence(worse, worse.short), "cost $0.05 vs market");
  assert.equal(worse.worse, true);
  assert.equal(sentence(savedWords(0, "$0.00"), savedWords(0, "$0.00").long), "saved $0.00 against a market order");
});
