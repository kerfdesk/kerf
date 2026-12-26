// The order form's plan: the four ways to give a size and the request each sends (src/plan.ts),
// and the plan on the sandbox's simulated core (src/demo/plan.ts, `/api/order/plan`): the loss per
// coin at the stop, the size rounded down to the lot, the refusals of the core.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { orderPlan } from "../src/demo/plan.ts";
import { SIZE_MODES, isRiskMode, levelSideProblem, orderSize, planRequest, planRows, planStopConfig, planValue, sizeProblemOf, sizeText, sizeUsdOf, typedPrice } from "../src/plan.ts";

const form = (extra = {}) => ({ sizing: "usd", usd: "1000", coins: "", risk: "100", riskPct: "0.5", entryPx: "", stop: "", tpPx: "", leverage: "", ...extra });

test("the four modes are the core's: notional, size, risk in dollars, risk in percent of the equity", () => {
  assert.deepEqual(
    SIZE_MODES.map((mode) => [mode.value, mode.plan, mode.label]),
    [
      ["usd", "notional_usd", "Notional $"],
      ["size", "size", "Size"],
      ["risk", "risk_usd", "Risk $"],
      ["risk_pct", "risk_pct_equity", "Risk % Eq."],
    ],
  );
  assert.deepEqual(SIZE_MODES.filter((mode) => isRiskMode(mode.value)).map((mode) => mode.value), ["risk", "risk_pct"]);
});

test("the request carries the mode's value and only the prices that were typed", () => {
  assert.deepEqual(planRequest("ETH", true, form()), { coin: "ETH", is_buy: true, mode: "notional_usd", value: 1000, maker: true });
  assert.deepEqual(planRequest("ETH", false, form({ sizing: "size", coins: "0.25", entryPx: "1700", stop: "1750", tpPx: "1600", leverage: "5" })), {
    coin: "ETH",
    is_buy: false,
    mode: "size",
    value: 0.25,
    maker: true,
    entry_px: 1700,
    stop_px: 1750,
    tp_px: 1600,
    leverage: 5,
  });
  assert.deepEqual(planRequest("ETH", true, form({ sizing: "risk", stop: "1650" })), { coin: "ETH", is_buy: true, mode: "risk_usd", value: 100, maker: true, stop_px: 1650 });
  assert.deepEqual(planRequest("ETH", true, form({ sizing: "risk_pct", stop: "1650" })), { coin: "ETH", is_buy: true, mode: "risk_pct_equity", value: 0.5, maker: true, stop_px: 1650 });
  // nothing to ask: no market, no value, a risk without the stop it is measured to
  assert.equal(planRequest("", true, form()), null);
  assert.equal(planRequest("ETH", true, form({ usd: "" })), null);
  assert.equal(planRequest("ETH", true, form({ usd: "-5" })), null);
  assert.equal(planRequest("ETH", true, form({ sizing: "risk" })), null);
  assert.equal(planRequest("ETH", true, form({ sizing: "risk_pct", stop: "0" })), null);
  // a zero or a word in an optional field is not a price
  assert.deepEqual(planRequest("ETH", true, form({ entryPx: "0", tpPx: "x", leverage: "" })), { coin: "ETH", is_buy: true, mode: "notional_usd", value: 1000, maker: true });
  assert.equal(typedPrice(" "), null);
  assert.equal(typedPrice("12.5"), 12.5);
});

test("the size field says what is missing in the words of its mode", () => {
  assert.equal(sizeProblemOf(form({ usd: "" }), true, 1700), "enter a size");
  assert.equal(sizeProblemOf(form({ usd: "9" }), true, 1700), "min $10 (Hyperliquid)");
  assert.equal(sizeProblemOf(form(), true, 1700), null);
  assert.equal(sizeProblemOf(form({ sizing: "size", coins: "" }), true, 1700), "enter a size");
  assert.equal(sizeProblemOf(form({ sizing: "size", coins: "0.001" }), true, 1700), "min $10 (Hyperliquid)");
  assert.equal(sizeProblemOf(form({ sizing: "size", coins: "0.01" }), true, 1700), null);
  assert.equal(sizeProblemOf(form({ sizing: "risk", risk: "" }), true, 1700), "enter the dollar risk");
  assert.equal(sizeProblemOf(form({ sizing: "risk" }), true, 1700), "set the stop-loss price: the risk is measured to it");
  assert.equal(sizeProblemOf(form({ sizing: "risk", stop: "1650" }), true, 1700), null);
  assert.equal(sizeProblemOf(form({ sizing: "risk_pct", riskPct: "" }), true, 1700), "enter the risk in % of the equity");
  assert.equal(sizeProblemOf(form({ sizing: "risk_pct", riskPct: "101", stop: "1650" }), true, 1700), "at most 100% of the equity");
});

test("a stop-loss or take-profit on the wrong side of the entry is named before the core is asked", () => {
  assert.equal(levelSideProblem(true, 1700, 1650, 1800), null);
  assert.equal(levelSideProblem(true, 1700, 1750, null), "a long's stop-loss must be below the entry");
  assert.equal(levelSideProblem(false, 1700, 1650, null), "a short's stop-loss must be above the entry");
  assert.equal(levelSideProblem(true, 1700, null, 1600), "a long's take-profit must be above the entry");
  assert.equal(levelSideProblem(false, 1700, null, 1800), "a short's take-profit must be below the entry");
  assert.equal(levelSideProblem(true, undefined, 1750, null), null, "no price to check against: the core decides");
  // the typed entry is the reference, else the price of the moment
  assert.equal(sizeProblemOf(form({ stop: "1710", entryPx: "1700" }), true, 1650), "a long's stop-loss must be below the entry");
  assert.equal(sizeProblemOf(form({ stop: "1660" }), true, 1650), "a long's stop-loss must be below the entry");
});

test("what the order is sent with: dollars, coins, or the plan's size for a risk mode", () => {
  assert.deepEqual(orderSize(form(), null), { usd: 1000, size: null });
  assert.deepEqual(orderSize(form({ sizing: "size", coins: "0.5" }), null), { usd: null, size: 0.5 });
  assert.deepEqual(orderSize(form({ sizing: "risk", stop: "1650" }), { size: "0.4707" }), { usd: null, size: 0.4707 });
  assert.deepEqual(orderSize(form({ sizing: "risk", stop: "1650" }), null), { usd: null, size: null });
});

test("the hotkeys and the toasts read the form: a rough dollar size, and a sentence for the size", () => {
  assert.equal(sizeUsdOf(form(), 1700), 1000);
  assert.equal(sizeUsdOf(form({ usd: "" }), 1700), 0);
  assert.equal(sizeUsdOf(form({ sizing: "size", coins: "0.5" }), 1700), 850);
  assert.equal(sizeUsdOf(form({ sizing: "size", coins: "0.5" }), undefined), 0);
  // a risk mode has a size once a stop-loss is set
  assert.equal(sizeUsdOf(form({ sizing: "risk" }), 1700), 0);
  assert.equal(sizeUsdOf(form({ sizing: "risk", stop: "1650" }), 1700), 100);
  assert.ok(sizeUsdOf(form({ sizing: "risk_pct", stop: "1650" }), 1700) > 0);
  assert.equal(sizeText(form({ usd: "11.5" }), "ETH"), "$11.50");
  assert.equal(sizeText(form({ sizing: "size", coins: "0.5" }), "ETH"), "0.5 ETH");
  assert.equal(sizeText(form({ sizing: "risk" }), "ETH"), "max risk $100");
  assert.equal(sizeText(form({ sizing: "risk_pct" }), "ETH"), "max risk 0.5% of equity");
  assert.equal(planValue(form({ usd: "abc" })), 0);
});

test("the exchange stop follows the stop-loss and take-profit prices of the plan", () => {
  assert.equal(planStopConfig(form()), null);
  assert.deepEqual(planStopConfig(form({ stop: "1650" })), { stop_px: 1650 });
  assert.deepEqual(planStopConfig(form({ stop: "1650", tpPx: "1800" })), { stop_px: 1650, tp_px: 1800 });
  assert.equal(planStopConfig(form({ tpPx: "1800" })), null, "a take-profit alone is not a stop");
});

const answer = (extra = {}) => ({
  size: "0.4707",
  notional_usd: 800.25,
  required_margin_usd: 80.025,
  leverage: 10,
  est_max_loss_usd: 99.99,
  reward_usd: 199.5,
  rr: 1.995,
  fees_usd: 0.88,
  margin_ok: true,
  warnings: [],
  entry_px: 1700,
  entry_fee_bps: 2,
  exit_fee_bps: 5,
  fees_source: "base",
  ...extra,
});

test("the plan as the box writes it: size, loss, margin, R:R and which fee rates", () => {
  const rows = planRows(answer(), "ETH");
  assert.deepEqual(rows, {
    size: "0.4707 ETH",
    notional: "$800",
    margin: "$80.03 at 10x",
    loss: "$99.99",
    reward: "$199.50",
    rr: "2.00 : 1",
    fees: "$0.88",
    source: "base fee rates: the account's own are not read yet",
    marginOk: true,
  });
  const bare = planRows(answer({ est_max_loss_usd: null, reward_usd: null, rr: null, fees_source: "account", margin_ok: null, leverage: 7.5 }), "ETH");
  assert.equal(bare.loss, "no stop-loss");
  assert.equal(bare.rr, "-");
  assert.equal(bare.reward, "-");
  assert.equal(bare.source, "your account's fee rates, builder fee included");
  assert.equal(bare.margin, "$80.03 at 7.5x");
  assert.equal(bare.marginOk, null);
});

test("a plan before the exchange has named the account's leverage says so where it showed a margin at the default", () => {
  const unread = planRows(answer({ required_margin_usd: null, leverage: null, margin_ok: null, leverage_source: "unread" }), "ETH");
  assert.equal(unread.margin, "leverage unread");
  assert.equal(unread.marginOk, null);
  assert.equal(unread.notional, "$800", "what does not depend on the leverage is shown as it was");
  assert.equal(unread.loss, "$99.99");
});

// the plan on the simulated core

const market = (extra = {}) => ({ coin: "T", name: "T", spot: false, bid: 100, ask: 100.1, mid: 100.05, szDecimals: 2, maxLeverage: 20, leverage: 10, makerFee: 0.00015, takerFee: 0.00045, builderFee: 0.00005, ...extra });
const account = { equityUsd: 100_000, availableUsd: 100_000 };
const refuse = (message) => {
  throw new Error(message);
};
const plan = (body, m = market(), a = account) => orderPlan(m, a, { coin: "T", is_buy: true, ...body }, refuse);

test("sandbox plan: the loss per coin is the move plus the entry fee plus the exit fee and the slippage at the stop", () => {
  // entry 100 (the bid, the entry rests: a Smart Maker of the person's own, no KERF fee), stop 98 (a trigger: the taker fee alone, v1.3):
  // 2 + 100 x 0.00015 + 98 x (0.00045 + 0.0005)
  const perCoin = 2 + 100 * 0.00015 + 98 * (0.00045 + 0.0005);
  const answered = plan({ mode: "risk_usd", value: 100, stop_px: 98 });
  assert.equal(answered.entry_px, 100);
  assert.equal(answered.size, "47.43", "100 / 2.1081 = 47.4361, rounded down to the lot of 0.01");
  assert.ok(Math.abs(answered.est_max_loss_usd - perCoin * 47.43) < 1e-9);
  assert.ok(answered.est_max_loss_usd <= 100 && answered.est_max_loss_usd + perCoin * 0.01 > 100, "the largest size that stays within the risk");
  assert.equal(answered.notional_usd, 47.43 * 100);
  assert.equal(answered.required_margin_usd, (47.43 * 100) / 10);
  assert.ok(Math.abs(answered.entry_fee_bps - 1.5) < 1e-9 && Math.abs(answered.exit_fee_bps - 4.5) < 1e-9);
  assert.equal(answered.fees_source, "base");
  assert.equal(answered.margin_ok, true);
  assert.deepEqual(answered.warnings, []);
  // a taker entry pays the ask and the taker fee, with no builder fee
  const taking = plan({ mode: "notional_usd", value: 1000, maker: false });
  assert.equal(taking.entry_px, 100.1);
  assert.ok(Math.abs(taking.entry_fee_bps - 4.5) < 1e-9);
  // a short rests on the ask
  assert.equal(plan({ mode: "size", value: 2, is_buy: false }).entry_px, 100.1);
});

test("sandbox plan: a percent of the equity is a risk, the take-profit gives the reward and the R:R", () => {
  const dollars = plan({ mode: "risk_usd", value: 500, stop_px: 98 });
  const percent = plan({ mode: "risk_pct_equity", value: 0.5, stop_px: 98 });
  assert.equal(percent.size, dollars.size, "0.5% of $100,000 is $500");
  const withTarget = plan({ mode: "risk_usd", value: 100, stop_px: 98, tp_px: 106 });
  const size = 47.43;
  const reward = (6 - 100 * 0.00015 - 106 * 0.00045) * size;
  assert.ok(Math.abs(withTarget.reward_usd - reward) < 1e-9);
  assert.ok(Math.abs(withTarget.rr - reward / withTarget.est_max_loss_usd) < 1e-12);
  assert.equal(plan({ mode: "risk_usd", value: 100, stop_px: 98 }).rr, null);
  assert.deepEqual(plan({ mode: "notional_usd", value: 1000, stop_px: 98, tp_px: 90 }).warnings, ["the take-profit is on the losing side of the entry"]);
  assert.equal(plan({ mode: "notional_usd", value: 1000 }).est_max_loss_usd, null, "no stop, no loss");
});

test("sandbox plan: the refusals are the core's", () => {
  assert.throws(() => plan({ mode: "risk_usd", value: 100, stop_px: 101 }), /^Error: a long's stop must be below the entry$/);
  assert.throws(() => plan({ mode: "risk_usd", value: 100, stop_px: 99, is_buy: false }), /^Error: a short's stop must be above the entry$/);
  assert.throws(() => plan({ mode: "risk_usd", value: 100 }), /set the stop-loss: the risk is measured to it/);
  assert.throws(() => plan({ mode: "notional_usd", value: 1000, leverage: 25 }), /^Error: 25x is above this market's maximum of 20x$/);
  assert.throws(() => plan({ mode: "notional_usd", value: 1000, leverage: 0.5, }), /^Error: 0.5x|leverage must be at least 1x/);
  assert.throws(() => plan({ mode: "risk_pct_equity", value: 101, stop_px: 98 }), /between 0 and 100% of the equity/);
  assert.throws(() => plan({ mode: "risk_pct_equity", value: 1, stop_px: 98 }, market(), { equityUsd: 0, availableUsd: 0 }), /equity is not known/);
  assert.throws(() => plan({ mode: "size", value: 0.001 }), /less than one lot/);
  assert.throws(() => plan({ mode: "notional_usd", value: 1000 }, market({ spot: true })), /for perps/);
  assert.throws(() => plan({ mode: "nonsense", value: 1 }), /unknown sizing mode/);
  assert.throws(() => plan({ mode: "notional_usd", value: 1000, slippage_bps: 2000 }), /between 0 and 1000 bps/);
});

test("sandbox plan: a size under $10, margin that is not free and a stop at the liquidation are warned of, not refused", () => {
  assert.deepEqual(plan({ mode: "notional_usd", value: 5 }).warnings, ["$5.00 is below the $10 minimum order: the exchange refuses it"]);
  const big = plan({ mode: "notional_usd", value: 2_000_000 }, market(), { equityUsd: 100_000, availableUsd: 50_000 });
  assert.equal(big.margin_ok, false);
  assert.match(big.warnings[0], /^needs \$200000\.00 of margin at 10x, \$50000\.00 is free$/);
  // 10x leverage liquidates about 10% away: a stop 9% away is as far
  assert.match(plan({ mode: "notional_usd", value: 1000, stop_px: 90 }).warnings.join(" "), /the stop is about as far as the liquidation at 10x: lower the leverage/);
});

// the same plan through the request of the page

const NOW = 1_795_800_000_000;

function desk() {
  const sim = new DemoDesk({ seed: 7, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const ask = (path, body = {}) => sim.request("POST", path, body);
  return { sim, ask };
}

test("sandbox: /api/order/plan answers the plan of a market of the desk and changes nothing", () => {
  const d = desk();
  const before = JSON.stringify(d.sim.state().chases);
  const mid = d.sim.byCoin.get("ETH").mid;
  const wrong = d.ask("/api/order/plan", { coin: "ETH", is_buy: true, mode: "risk_usd", value: 50, stop_px: Number((mid * 1.02).toFixed(2)) });
  assert.equal(wrong.body.ok, false);
  assert.equal(wrong.body.error, "a long's stop must be below the entry");
  const good = d.ask("/api/order/plan", { coin: "ETH", is_buy: true, mode: "risk_usd", value: 50, stop_px: Number((mid * 0.98).toFixed(2)), tp_px: Number((mid * 1.04).toFixed(2)) });
  assert.equal(good.body.ok, true, good.body.error);
  const data = good.body.data;
  for (const key of ["size", "notional_usd", "required_margin_usd", "leverage", "est_max_loss_usd", "reward_usd", "rr", "fees_usd", "margin_ok", "warnings", "entry_px", "entry_fee_bps", "exit_fee_bps", "fees_source"]) assert.ok(key in data, key);
  assert.ok(data.est_max_loss_usd <= 50);
  assert.ok(data.rr > 1.5 && data.rr < 3, `a 4% target over a 2% stop: ${data.rr}`);
  assert.equal(JSON.stringify(d.sim.state().chases), before);
  const refused = d.ask("/api/order/plan", { coin: "ETH", is_buy: true, mode: "notional_usd", value: 1000, leverage: 500 });
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.error, /^500x is above this market's maximum of \d+x$/);
  const spot = d.ask("/api/order/plan", { coin: "@107", is_buy: true, mode: "notional_usd", value: 1000 });
  assert.match(spot.body.error, /^sizing by leverage and stops is for perps/);
});
