// The numbers of the order ticket's summary without a browser: the fee edge of a maker fill over a
// taker fill (and the line that says it, for perps, spot and the day a maker fill is not cheaper), the
// margin at the market's leverage, the risk at the stop in dollars and in percent of equity, and the
// words of the action button.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NO_STOP_RISK, actionLabel, feeEdge, feeLine, feeLineText, fmtFeeUsd, orderFees, ticketMargin, ticketRates, ticketRisk, ticketSizeText } from "../src/ticket.ts";

const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} is not ${expected}`);

const market = (over = {}) => ({ kind: "perp", taker_bps: 4.5, maker_bps: 1.5, builder_bps: 0.5, growth_mode: false, ...over });
const tier = (over = {}) => ({ source: "account", maker_bps: 1.5, taker_bps: 4.5, spot_maker_bps: 2, spot_taker_bps: 7, ...over });
const hello = (over = {}) => ({ fees: tier(), builder: { active: true, simulated: false, fee_bps_standard: 0.5, fee_bps_growth: 0.05 }, ...over });

// the rates

test("the rates are the market's own: the account's tier as the core scaled it for the market, plus the builder fee of its kind", () => {
  assert.deepEqual(ticketRates(market(), hello(), true), { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5, spot: false, spotBuy: false, source: "account" });
  // a growth-mode market carries the core's lower figures as they are
  assert.deepEqual(ticketRates(market({ growth_mode: true, taker_bps: 0.45, maker_bps: 0.15, builder_bps: 0.05 }), hello(), false), { makerBps: 0.15, takerBps: 0.45, builderBps: 0.05, spot: false, spotBuy: false, source: "account" });
});

test("a manual order pays no KERF fee, and the line says so: a limit at the maker rate, a market order at the taker rate", () => {
  const rates = { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 };
  // the ticket's engines post algorithm orders: the default, and the only method the builder fee is in
  assert.deepEqual([feeEdge(rates, 1000).method, feeEdge(rates, 1000).builderBps, feeEdge(rates, 1000).allInBps], ["algo", 0.5, 2]);
  const limit = feeEdge(rates, 1000, "limit");
  assert.deepEqual([limit.method, limit.builderBps, limit.allInBps, limit.edgeBps], ["limit", 0, 1.5, 3]);
  near(limit.saveUsd, 0.3);
  const line = feeLine(limit);
  assert.deepEqual([line.cost, line.versus, line.result, line.short, line.tone], ["Maker 1.50 bps", "vs Taker 4.50 bps", "Manual order: no KERF fee", "Manual order: no KERF fee", "flat"]);
  assert.equal(line.compact, "Manual order: no KERF fee · 1.50 vs 4.50 bps");
  assert.equal(feeLineText(limit), "Maker 1.50 bps vs Taker 4.50 bps → Manual order: no KERF fee");
  const market = feeEdge(rates, 1000, "taker");
  assert.deepEqual([market.builderBps, market.allInBps, market.edgeBps, market.verdict], [0, 4.5, 0, "same"]);
  assert.equal(feeLineText(market), "Taker 4.50 bps → Manual order: no KERF fee");
  assert.equal(feeLine(market).compact, "Manual order: no KERF fee · taker 4.50 bps");
  assert.doesNotMatch(feeLineText(limit) + feeLineText(market), /builder/, "no builder fee is named where none is charged");
});

test("a spot buy pays no builder fee, a spot sell does: the line is built on the spot rates", () => {
  const spot = market({ kind: "spot", taker_bps: 7, maker_bps: 2, builder_bps: 1 });
  assert.deepEqual(ticketRates(spot, hello(), true), { makerBps: 2, takerBps: 7, builderBps: 0, spot: true, spotBuy: true, source: "account" });
  assert.deepEqual(ticketRates(spot, hello(), false), { makerBps: 2, takerBps: 7, builderBps: 1, spot: true, spotBuy: false, source: "account" });
});

test("without the market's own rates the tier and the builder's standard (or growth) rate stand in, the spot rates for a spot pair", () => {
  assert.deepEqual(ticketRates(null, hello(), true), { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5, spot: false, spotBuy: false, source: "account" });
  assert.equal(ticketRates({ growth_mode: true }, hello(), true).builderBps, 0.05);
  const base = ticketRates({ kind: "spot" }, hello({ fees: tier({ source: "base" }) }), false);
  assert.deepEqual(base, { makerBps: 2, takerBps: 7, builderBps: 0.5, spot: true, spotBuy: false, source: "base" });
  assert.equal(ticketRates({ kind: "spot" }, hello(), true).builderBps, 0, "no builder fee on the buying side of a spot pair");
  // a builder that is neither active nor simulated charges nothing
  assert.equal(ticketRates(null, hello({ builder: { active: false, simulated: false, fee_bps_standard: 0.5, fee_bps_growth: 0.05 } }), true).builderBps, 0);
  assert.equal(ticketRates(null, null, true), null, "nothing known: no rates, no made-up line");
  assert.equal(ticketRates(null, hello({ fees: tier({ maker_bps: undefined }) }), true), null);
});

// the fee edge

test("the fee edge: maker plus builder against taker, in bps and in dollars of the size typed", () => {
  const edge = feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 1000);
  assert.equal(edge.allInBps, 2);
  assert.equal(edge.edgeBps, 2.5);
  near(edge.saveUsd, 0.25);
  assert.equal(edge.verdict, "cheaper");
  // it follows the size
  near(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 4000).saveUsd, 1);
  near(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 100).saveUsd, 0.025);
  assert.equal(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 0).saveUsd, null, "no size, no dollars");
  assert.equal(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, Number.NaN).saveUsd, null);
});

test("the line of the brief: maker + builder = all-in against taker, and what it saves", () => {
  const edge = feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 1000);
  assert.equal(feeLineText(edge), "Maker 1.50 + builder 0.50 = 2.00 bps vs Taker 4.50 bps → Save $0.25 (2.5 bps)");
  const line = feeLine(edge);
  assert.equal(line.cost, "Maker 1.50 + builder 0.50 = 2.00 bps");
  assert.equal(line.versus, "vs Taker 4.50 bps");
  assert.equal(line.result, "Save $0.25 (2.5 bps)");
  assert.equal(line.tone, "good");
  assert.equal(line.compact, "Save $0.25 (2.5 bps) · 2.00 vs 4.50 bps", "the short panel's line puts the result first");
  // a size under ten cents of saving says its third decimal
  assert.equal(feeLine(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 100)).result, "Save $0.025 (2.5 bps)");
  // no size: the bps alone
  assert.equal(feeLine(feeEdge({ makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 }, 0)).result, "Save 2.5 bps");
});

test("honest when a maker fill is not cheaper: it says so, with what it costs more, in amber", () => {
  const dearer = feeEdge({ makerBps: 3, takerBps: 4, builderBps: 2 }, 1000);
  assert.equal(dearer.edgeBps, -1);
  assert.equal(dearer.verdict, "dearer");
  const line = feeLine(dearer);
  assert.equal(line.tone, "warn");
  assert.equal(line.result, "Maker is not cheaper here: $0.10 more (1.0 bps)");
  assert.equal(line.short, "Not cheaper: $0.10 more");
  assert.equal(line.compact, "Not cheaper: $0.10 more · 5.00 vs 4.00 bps");
  assert.equal(feeLine(feeEdge({ makerBps: 3, takerBps: 4, builderBps: 2 }, 0)).result, "Maker is not cheaper here: 1.0 bps more");
  assert.doesNotMatch(feeLine(dearer).result, /save/);
});

test("an edge of nothing is no edge: a rounding error is not a saving and not a cost", () => {
  const same = feeEdge({ makerBps: 1.5, takerBps: 2.0004, builderBps: 0.5 }, 1000);
  assert.equal(same.verdict, "same");
  assert.equal(feeLine(same).tone, "flat");
  assert.equal(feeLine(same).result, "No fee edge: a maker fill costs the same");
  assert.equal(feeLine(feeEdge({ makerBps: 1.5, takerBps: 1.9996, builderBps: 0.5 }, 1000)).short, "No fee edge");
});

test("spot: a buy has no builder fee and the line says so; a sell has the spot rates and its builder fee", () => {
  const spot = market({ kind: "spot", taker_bps: 7, maker_bps: 2, builder_bps: 1 });
  const buy = feeEdge(ticketRates(spot, hello(), true), 500);
  assert.equal(feeLine(buy).cost, "Maker 2.00 bps, no builder fee");
  assert.equal(buy.edgeBps, 5);
  near(buy.saveUsd, 0.25);
  const sell = feeEdge(ticketRates(spot, hello(), false), 500);
  assert.equal(feeLine(sell).cost, "Maker 2.00 + builder 1.00 = 3.00 bps");
  assert.equal(sell.edgeBps, 4);
});

test("dollars of a fee: cents, and a third decimal under ten cents", () => {
  assert.equal(fmtFeeUsd(0.25), "$0.25");
  assert.equal(fmtFeeUsd(0.025), "$0.025");
  assert.equal(fmtFeeUsd(0.0996), "$0.10", "rounds up to ten cents and stops there");
  assert.equal(fmtFeeUsd(12.3), "$12.30");
  assert.equal(fmtFeeUsd(-0.05), "$0.050", "the sign is the caller's: it says more or less in words");
});

// the margin

test("margin: the notional over the market's leverage, with the margin mode", () => {
  assert.deepEqual(
    (({ usd, text, tone }) => ({ usd, text, tone }))(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10, cross: true })),
    { usd: 100, text: "$100.00 at 10x cross", tone: "plain" },
  );
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 5, cross: false }).text, "$200.00 at 5x isolated");
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10 }).text, "$100.00 at 10x", "no mode known: none said");
});

test("margin: the core's own figure when the plan has one, and 'not free' when the account cannot pay it", () => {
  const plan = { required_margin_usd: 84.5, leverage: 12, margin_ok: true };
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10, cross: true, plan }).text, "$84.50 at 12x cross");
  const short = ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10, cross: true, plan: { ...plan, margin_ok: false } });
  assert.equal(short.text, "$84.50 at 12x cross · not free");
  assert.equal(short.tone, "warn");
  assert.match(short.title, /does not have this much margin free/);
});

test("margin: LIVE before the exchange has named the account's leverage the ticket says so and counts nothing at the default", () => {
  const said = ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10, cross: true, unread: true });
  assert.deepEqual((({ usd, text, tone }) => ({ usd, text, tone }))(said), { usd: null, text: "leverage unread", tone: "dim" });
  assert.match(said.title, /never at a default/);
  // the core's plan for another market says the same, with no margin in it
  const plan = { required_margin_usd: null, leverage: null, margin_ok: null, leverage_source: "unread" };
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 10, cross: true, plan }).text, "leverage unread");
  // read: as before
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: false, leverage: 3, cross: true, unread: false }).text, "$333.33 at 3x cross");
  // a spot order and a reduce-only one take no margin to be unread about
  assert.equal(ticketMargin({ usd: 250, spot: true, reduceOnly: false, unread: true }).text, "$250.00 in full, no leverage");
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: true, unread: true }).text, "None: reduce-only");
});

test("margin: a spot order is paid in full, a reduce-only one takes none, no size or no leverage says so", () => {
  assert.equal(ticketMargin({ usd: 250, spot: true, reduceOnly: false }).text, "$250.00 in full, no leverage");
  assert.equal(ticketMargin({ usd: 0, spot: true, reduceOnly: false }).text, "Spot: paid in full, no leverage");
  assert.equal(ticketMargin({ usd: 1000, spot: false, reduceOnly: true, leverage: 10 }).text, "None: reduce-only");
  assert.equal(ticketMargin({ usd: 0, spot: false, reduceOnly: false, leverage: 10, cross: true }).text, "— at 10x cross");
  assert.equal(ticketMargin({ usd: 0, spot: false, reduceOnly: false }).text, "—");
  const unknown = ticketMargin({ usd: 1000, spot: false, reduceOnly: false });
  assert.equal(unknown.text, "—");
  assert.equal(unknown.usd, null);
  assert.match(unknown.title, /selected market only/);
});

// the risk

const risk = (over) => ticketRisk({ usd: 1000, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "none" }, attached: true, entryPx: 100, equity: 10000, ...over });

test("risk without a stop is the whole position, said in amber", () => {
  const none = risk({});
  assert.equal(none.text, NO_STOP_RISK);
  assert.equal(none.text, "No stop-loss: the whole position is at risk.");
  assert.equal(none.tone, "warn");
  assert.equal(none.usd, null);
});

test("risk with a stop in percent: the dollars and the share of equity, an estimate marked with a tilde", () => {
  const two = risk({ stop: { kind: "pct", pct: 2 } });
  assert.equal(two.usd, 20);
  assert.equal(two.pctEquity, 0.2);
  assert.equal(two.text, "~$20.00 · 0.20% of equity");
  assert.equal(two.tone, "plain");
  // no equity: the dollars alone
  assert.equal(risk({ stop: { kind: "pct", pct: 2 }, equity: null }).text, "~$20.00");
  assert.equal(risk({ stop: { kind: "pct", pct: 2 }, equity: 0 }).text, "~$20.00");
  // a tiny share is not shown as 0.00
  assert.equal(risk({ stop: { kind: "pct", pct: 0.1 }, equity: 1e8 }).text, "~$1.00 · <0.01% of equity");
});

test("risk with a stop price: measured from the entry, on the right side of it only", () => {
  const long = risk({ stop: { kind: "px", px: 98 } });
  near(long.usd, 20);
  assert.equal(long.text, "~$20.00 · 0.20% of equity");
  const short = risk({ isBuy: false, stop: { kind: "px", px: 103 } });
  near(short.usd, 30);
  // a stop above a long's entry is refused by the core: no figure is made up for it
  const wrong = risk({ stop: { kind: "px", px: 101 } });
  assert.equal(wrong.usd, null);
  assert.equal(wrong.text, "Set a stop-loss to see the risk.");
  assert.equal(risk({ stop: { kind: "px", px: 98 }, entryPx: null }).text, "Set a stop-loss to see the risk.");
  assert.equal(risk({ stop: { kind: "px", px: 98 }, usd: 0 }).text, "—");
});

test("risk from the core's plan is its own figure, fees and slippage buffer included, with no tilde", () => {
  const plan = risk({ stop: { kind: "plan", lossUsd: -23.4 } });
  assert.equal(plan.usd, 23.4);
  assert.equal(plan.text, "$23.40 · 0.23% of equity");
  assert.match(plan.title, /the entry and exit fees and the slippage buffer/);
});

test("risk of a stop that is not attached: the figure is shown, with the amber words that nothing rests on the exchange", () => {
  const loose = risk({ stop: { kind: "pct", pct: 2 }, attached: false });
  assert.equal(loose.tone, "warn");
  assert.equal(loose.text, "$20.00 · 0.20% of equity · stop not attached");
});

test("risk: a reduce-only order and a spot order have their own words, never a made-up figure", () => {
  assert.equal(risk({ reduceOnly: true }).text, "Reduce-only: it can only shrink a position.");
  assert.equal(risk({ reduceOnly: true }).tone, "dim");
  assert.equal(risk({ spot: true }).text, "Spot: no stop, you risk the cost.");
  assert.equal(risk({ spot: true, reduceOnly: true }).usd, null);
});

// the size and the action

test("the size in coins and in dollars, or what is known of it", () => {
  assert.equal(ticketSizeText(0.01648, 5, "BTC", 1000), "0.01648 BTC · $1,000");
  assert.equal(ticketSizeText(15.5, 2, "HYPE", 0), "15.50 HYPE");
  assert.equal(ticketSizeText(0, 2, "HYPE", 1000), "~ $1,000", "dollars typed, no price yet to turn them into coins");
  assert.equal(ticketSizeText(0, 2, "HYPE", 0), "—");
});

test("the action button says side, size and market, then how", () => {
  const label = actionLabel({ isBuy: true, size: 0.01648, szDecimals: 5, token: "BTC", usd: 1000, engine: "Smart Maker" });
  assert.equal(label.order, "Buy 0.01648 BTC · $1,000");
  assert.equal(label.engine, "Smart Maker");
  assert.equal(label.text, "Buy 0.01648 BTC · $1,000 · Smart Maker");
  assert.equal(actionLabel({ isBuy: false, size: 2, szDecimals: 1, token: "SOL", usd: 0, engine: "Smart Maker" }).order, "Sell 2.0 SOL");
  assert.equal(actionLabel({ isBuy: false, size: 0, szDecimals: 1, token: "SOL", usd: 0, engine: "Smart Maker" }).order, "Sell SOL", "no size yet: the side and the market");
});

test("beside the stop's field: where it would rest and what it would cost, before the press", async () => {
  const { stopAhead } = await import("../src/ticket.ts");
  const at = (stop, patch = {}) => stopAhead({ isBuy: true, entryPx: 45_500, usd: 1_000, stop, formatPx: (px) => px.toFixed(0), ...patch })?.text;
  assert.equal(at({ kind: "pct", pct: 2 }), "SL ≈ 44590 · −$20.00");
  assert.equal(at({ kind: "pct", pct: 2 }, { isBuy: false }), "SL ≈ 46410 · −$20.00");
  assert.equal(at({ kind: "px", px: 43_225 }), "SL 43225 · −$50.00");
  assert.equal(at({ kind: "pct", pct: 2 }, { usd: 0 }), "SL ≈ 44590", "no size yet: its price only");
  // nothing is made up: no stop, no price, a stop on the wrong side
  assert.equal(at({ kind: "none" }), undefined);
  assert.equal(at({ kind: "pct", pct: 2 }, { entryPx: null }), undefined);
  assert.equal(at({ kind: "px", px: 46_000 }), undefined);
  assert.equal(at({ kind: "pct", pct: 0 }), undefined);
});

test("the two fees under the button: an order of a person pays KERF nothing, a Passive TWAP says how much at most", () => {
  const rates = { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 };
  const words = (method, usd, r = rates) => {
    const fees = orderFees(r, usd, method);
    return [fees.exchange, fees.kerf, fees.free];
  };
  assert.deepEqual(words("maker", 1000), ["$0.15", "$0", true]);
  assert.deepEqual(words("taker", 1000), ["$0.45", "$0", true]);
  assert.deepEqual(words("limit", 1000), ["$0.15", "$0", true]);
  assert.deepEqual(words("algo", 1000), ["$0.15", "up to $0.05", false]);
  assert.deepEqual(words("algo", 1000, { ...rates, builderBps: 0.2 }), ["$0.15", "up to $0.02", false], "HIP-3 in growth mode");
  assert.deepEqual(words("algo", 1000, { ...rates, builderBps: 0 }), ["$0.15", "$0", true], "the referral code, or a builder that is not approved");
  assert.deepEqual(words("algo", null), ["1.5 bps", "up to 0.5 bps", false], "no size yet: the rates");
  assert.deepEqual(words("maker", null), ["1.5 bps", "$0", true]);
  // a fee that is not nothing never reads as zero, and "up to" is never less than the fee
  assert.deepEqual(words("algo", 5), ["under $0.001", "up to $0.001", false]);
  assert.deepEqual(words("algo", 12.3), ["$0.002", "up to $0.001", false]);
  assert.deepEqual(words("algo", 25), ["$0.004", "up to $0.002", false]);
  assert.deepEqual(words("maker", 1000, { ...rates, makerBps: -0.3 }), ["pays you $0.03", "$0", true], "a maker rebate");
  assert.deepEqual(words("maker", 1000, { ...rates, makerBps: 0 }), ["$0", "$0", true]);
  assert.deepEqual(words("maker", 1000, null), ["reading the rates", "$0", true]);
  assert.deepEqual(words("algo", 1000, null), ["reading the rates", "reading the rates", false], "KERF's rate is not guessed");
});
