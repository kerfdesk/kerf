// KERF v1.2.1, brief A (order entry): the words and the small decisions of the ticket that need no page.
//   - the reason the action button is off: one sentence, in the order of what the person fixes first (src/components/ticket/rules.ts)
//   - the leverage popover: the risk scale (Conservative / Moderate / Elevated / High risk) and its margin line, from the order's size or from the balance
//   - the one line of the Advanced execution row
//   - the plan request is what it was: an empty leverage is no leverage in it, so the leverage button is the one place it is set
import assert from "node:assert/strict";
import { test } from "node:test";
import { SIZE_MODES, planRequest } from "../src/plan.ts";
import { NO_STOP_RISK, NO_STOP_RISK_SHORT, feeLine, feeEdge, ticketRisk } from "../src/ticket.ts";
import { LEVERAGE_PRESETS, advancedSummary, capFirst, leverageMargin, leverageNote, makerRefusal, marginReason, sentence, sizeReason } from "../src/components/ticket/rules.ts";

const ok = { hasMarket: true, sizeProblem: null, riskMode: false, planReady: true, planError: "", planShown: false, orderUsd: 1000, sellProblem: null, margin: null, chaseProblem: null, guardProblem: null };

// ---- the reason the button is off

test("a sentence starts with a capital and ends with one full stop", () => {
  assert.equal(sentence("enter a size"), "Enter a size.");
  assert.equal(sentence("Enter a size."), "Enter a size.");
  assert.equal(sentence("  not enough HYPE...  "), "Not enough HYPE.");
  assert.equal(sentence(""), "");
});

test("the size problems of src/plan.ts are said as the ticket says them under its button", () => {
  assert.equal(sizeReason("min $10 (Hyperliquid)"), "Minimum order is $10.");
  assert.equal(sizeReason("enter a size"), "Enter a size.");
  assert.equal(sizeReason("enter the dollar risk"), "Enter the dollar risk.");
  assert.equal(sizeReason("enter the risk in % of the equity"), "Enter the risk in % of equity.");
  assert.equal(sizeReason("at most 100% of the equity"), "Risk can be at most 100% of equity.");
  assert.equal(sizeReason("set the stop-loss price: the risk is measured to it"), "Add a stop-loss to size by risk.");
  assert.equal(sizeReason("a long's stop-loss must be below the entry"), "Fix the stop-loss or take-profit price.");
  assert.equal(sizeReason("a short's take-profit must be below the entry"), "Fix the stop-loss or take-profit price.");
});

test("the margin reason names what is free and what is needed", () => {
  assert.equal(marginReason(100, 12.4), "Not enough margin: $12.40 free, $100.00 needed.");
  assert.equal(marginReason(100, null), "Not enough margin: $100.00 needed.");
});

test("an order that can go has no reason", () => {
  assert.equal(makerRefusal(ok), null);
});

test("the first thing to fix is the one said: market, size, plan, a spot sell, margin, the engine's settings", () => {
  const all = { ...ok, hasMarket: false, sizeProblem: "enter a size", sellProblem: "only 1 HYPE free", margin: { neededUsd: 100, freeUsd: 12.4 }, chaseProblem: "0 bps or more", guardProblem: "Toxicity Guard, VPIN high: above 0, at most 1." };
  assert.equal(makerRefusal(all), "Pick a market first.");
  assert.equal(makerRefusal({ ...all, hasMarket: true }), "Enter a size.");
  assert.equal(makerRefusal({ ...all, hasMarket: true, sizeProblem: null }), "Only 1 HYPE free.");
  assert.equal(makerRefusal({ ...all, hasMarket: true, sizeProblem: null, sellProblem: null }), "Not enough margin: $12.40 free, $100.00 needed.");
  assert.equal(makerRefusal({ ...all, hasMarket: true, sizeProblem: null, sellProblem: null, margin: null }), "Max chase must be 0 bps or more.");
  assert.equal(makerRefusal({ ...all, hasMarket: true, sizeProblem: null, sellProblem: null, margin: null, chaseProblem: null }), "Toxicity Guard, VPIN high: above 0, at most 1.");
});

test("a risk mode waits for the plan, says the core's refusal, and keeps the exchange's $10 minimum", () => {
  const risk = { ...ok, riskMode: true, planShown: true };
  // while the core works the plan out the button is on: Start asks for the plan itself
  assert.equal(makerRefusal({ ...risk, planReady: false }), null);
  assert.equal(makerRefusal({ ...risk, planReady: false, planError: "a long's stop must be below the entry" }), "A long's stop must be below the entry.");
  assert.equal(makerRefusal({ ...risk, orderUsd: 4 }), "Minimum order is $10: raise the risk or tighten the stop.");
  assert.equal(makerRefusal({ ...risk, orderUsd: 400 }), null);
  // a plan the form asked for in a size mode: its error stops the order too
  assert.equal(makerRefusal({ ...ok, planShown: true, planError: "the plan could not be worked out" }), "The plan could not be worked out.");
});

test("every reason is one short sentence", () => {
  const reasons = [
    makerRefusal({ ...ok, hasMarket: false }),
    makerRefusal({ ...ok, sizeProblem: "enter a size" }),
    makerRefusal({ ...ok, sizeProblem: "min $10 (Hyperliquid)" }),
    makerRefusal({ ...ok, sizeProblem: "set the stop-loss price: the risk is measured to it", riskMode: true }),
    makerRefusal({ ...ok, margin: { neededUsd: 1234.5, freeUsd: 12.71 } }),
    makerRefusal({ ...ok, riskMode: true, orderUsd: 3 }),
  ];
  for (const reason of reasons) {
    assert.ok(reason && reason.length <= 60, `short: ${reason}`);
    assert.match(reason, /^[A-Z]/, `a capital: ${reason}`);
    assert.match(reason, /\.$/, `a full stop: ${reason}`);
    assert.doesNotMatch(reason, /—/, `no long dash: ${reason}`);
  }
});

// ---- the leverage popover

test("the risk scale: 1x to 5x calm, 6x to 9x a middle step, 10x amber, 20x red", () => {
  assert.deepEqual([1, 3, 5].map((x) => leverageNote(x).word), ["Conservative", "Conservative", "Conservative"]);
  assert.deepEqual([1, 5].map((x) => leverageNote(x).tone), ["calm", "calm"]);
  assert.deepEqual([6, 9].map((x) => leverageNote(x).word), ["Moderate", "Moderate"]);
  assert.deepEqual([10, 19].map((x) => leverageNote(x)), [{ tone: "elevated", word: "Elevated" }, { tone: "elevated", word: "Elevated" }]);
  assert.deepEqual([20, 40].map((x) => leverageNote(x)), [{ tone: "high", word: "High risk" }, { tone: "high", word: "High risk" }]);
});

test("the margin line is the order's margin at the chosen leverage, else what the free balance could carry", () => {
  assert.equal(leverageMargin({ value: 3, orderUsd: 250, availableUsd: 12.71 }), "$250 order → $83.33 margin at 3x");
  assert.equal(leverageMargin({ value: 3, orderUsd: null, availableUsd: 12.71 }), "$12.71 available → up to $38.13 at 3x");
  assert.equal(leverageMargin({ value: 3, orderUsd: 0, availableUsd: 12.71 }), "$12.71 available → up to $38.13 at 3x");
  assert.equal(leverageMargin({ value: 10, orderUsd: 12, availableUsd: null }), "$12.00 order → $1.20 margin at 10x");
  assert.equal(leverageMargin({ value: 5, orderUsd: null, availableUsd: null }), null);
  // never the fixed $1,000 the popover used to show
  for (const line of [leverageMargin({ value: 3, orderUsd: 250, availableUsd: 12.71 }), leverageMargin({ value: 3, orderUsd: null, availableUsd: 12.71 })]) assert.doesNotMatch(line, /1,000/);
});

test("the presets are 1x 3x 5x 10x and Max, the same five whatever the market's maximum", () => {
  assert.deepEqual([...LEVERAGE_PRESETS], [1, 3, 5, 10]);
});

// ---- the Advanced execution row

test("the folded row says what is set in it, in one line", () => {
  const base = { offsetLabel: "Join BBO", maxChaseBps: 50, sliceUsd: 0, stealth: false, shield: true, reduceOnly: false, split: false, strict: false, guard: "" };
  assert.equal(advancedSummary(base), "Join BBO · Max 50 bps · Anti-Snipe on");
  assert.equal(advancedSummary({ ...base, shield: false, sliceUsd: 200, stealth: true, reduceOnly: true, split: true, strict: true, guard: " · Toxicity 0.6/0.8" }), "Join BBO · Max 50 bps · Slice $200 +-15% · Anti-Snipe off · Reduce only · Split · Zero-Overfill · Toxicity 0.6/0.8");
  assert.equal(advancedSummary({ ...base, maxChaseBps: null }), "Join BBO · Max n/a bps · Anti-Snipe on");
  assert.doesNotMatch(advancedSummary(base), /Toxic Shield|Anti-Toxic/, "one name for the shield");
});

// ---- the words of the summary and the capsule

test("the risk of an order with no stop-loss says so in a sentence", () => {
  assert.equal(NO_STOP_RISK, "No stop-loss: the whole position is at risk.");
  const none = ticketRisk({ usd: 1000, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "none" }, attached: true });
  assert.equal(none.text, NO_STOP_RISK);
  assert.equal(none.tone, "warn");
  // a short panel has one row of 216 px for it
  assert.equal(none.short, NO_STOP_RISK_SHORT);
  assert.ok(NO_STOP_RISK_SHORT.length <= 34, "one row");
  assert.equal(ticketRisk({ usd: 1000, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "pct", pct: 2 }, attached: true }).short, undefined);
});

test("the fee line starts every sentence with a capital", () => {
  const rates = { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 };
  assert.equal(feeLine(feeEdge(rates, 1000)).result, "Save $0.25 (2.5 bps)");
  assert.match(feeLine(feeEdge({ makerBps: 4, takerBps: 4.5, builderBps: 1 }, 1000)).result, /^Maker is not cheaper here/);
  assert.equal(feeLine(feeEdge({ makerBps: 4, takerBps: 4.5, builderBps: 0.5 }, 1000)).result, "No fee edge: a maker fill costs the same");
});

test("the size capsule prints four short labels and keeps the whole names for a reader", () => {
  assert.deepEqual(SIZE_MODES.map((mode) => mode.short), ["Notional $", "Size", "Risk $", "Risk %"]);
  assert.deepEqual(SIZE_MODES.map((mode) => mode.label), ["Notional $", "Size", "Risk $", "Risk % Eq."]);
  assert.match(SIZE_MODES[3].title, /^Risk % of equity/);
});

// ---- nothing the form sends changed

test("the plan request is what it was: an empty leverage is no leverage in it, and no other key moved", () => {
  const form = { sizing: "risk", usd: "1000", coins: "", risk: "50", riskPct: "0.5", entryPx: "", stop: "60", tpPx: "70", leverage: "" };
  assert.deepEqual(planRequest("HYPE", true, form), { coin: "HYPE", is_buy: true, mode: "risk_usd", value: 50, maker: true, stop_px: 60, tp_px: 70 });
  assert.equal("leverage" in planRequest("HYPE", true, form), false);
  assert.deepEqual(planRequest("HYPE", true, { ...form, sizing: "usd" }), { coin: "HYPE", is_buy: true, mode: "notional_usd", value: 1000, maker: true, stop_px: 60, tp_px: 70 });
});

test("a hint a constant wrote in lower case gets its capital on the page", () => {
  assert.equal(capFirst("not on spot markets"), "Not on spot markets");
  assert.equal(capFirst("Already"), "Already");
  assert.equal(capFirst(""), "");
});
