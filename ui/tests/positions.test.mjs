// The positions table's added logic, without a browser: the risk columns, the bulk actions, Reverse,
// the passive close, the basket and the stress test as the page words them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { basketBody, basketFills, basketSplit, legSays, newestRow, nextKey, planBasket, resolveMarket } from "../src/basket.ts";
import { bulkBody, bulkLabel, bulkNothing, bulkPicks, bulkPreview, bulkSummary } from "../src/bulk.ts";
import { chaseCloseAsk, chaseCloseBody, chaseCloseToast, chaseFallbackNote, closeShare, escalationProblem } from "../src/closing.ts";
import { defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";
import { resolveKey } from "../src/hotkeys.ts";
import { ADL_LABEL, ADL_NOTE, adlCell, liquidationCell, marginModeCell, marginUsedCell } from "../src/positionRisk.ts";
import { newlyFinished, reverseBody, reverseNeedsConfirm, reverseProgress, reverseToast, reverseWorking } from "../src/reverse.ts";
import { crossLiquidationText, marginSourceText, parseShocks, shockLabel, stressBody, stressRows } from "../src/stress.ts";

const position = (coin, szi, extra = {}) => ({ coin, szi, entry_px: 100, mark_px: 100, notional: Math.abs(Number(szi)) * 100, upnl: 0, realized: 0, ...extra });

// risk columns

test("ADL: the rank with the index and the honest note, and why there is none", () => {
  const ranked = adlCell({ adl_rank: 2, adl_index: 0.1234567 });
  assert.equal(ranked.text, "2");
  assert.match(ranked.title, /^ADL \(est\.\) rank 2 among your positions in profit · index 0\.1235\n/);
  assert.ok(ranked.title.includes(ADL_NOTE));
  assert.match(ADL_NOTE, /does not publish the queue/);
  assert.match(ADL_NOTE, /entry \/ mark/);
  assert.match(ADL_NOTE, /1 = deleveraged first/);
  // it is always called an estimate, with its formula
  assert.equal(ADL_LABEL, "ADL (est.)");
  assert.match(ADL_NOTE, /^ADL \(est\.\): an estimate/);
  assert.match(ADL_NOTE, /index = \(mark \/ entry\) x \(notional \/ account value\) for a long, \(entry \/ mark\) x \(notional \/ account value\) for a short/);
  // a position that is not in profit has an index and no rank
  const losing = adlCell({ adl_rank: null, adl_index: 0.02 });
  assert.equal(losing.text, "none");
  assert.match(losing.title, /^ADL \(est\.\): not in profit, so not in the ADL queue · index 0\.0200/);
  // an older core, or an account whose value is not known: neither
  const none = adlCell({});
  assert.equal(none.text, "none yet");
  assert.match(none.title, /no index yet, it needs the account's value/);
});

test("margin mode, margin and liquidation price are shown only when the core sent them", () => {
  assert.deepEqual(marginModeCell({ leverage: 10, cross: true })?.text, "10x cross");
  assert.deepEqual(marginModeCell({ leverage: 5, cross: false })?.text, "5x isolated");
  assert.match(marginModeCell({ leverage: 5, cross: false }).title, /^Isolated margin/);
  assert.equal(marginModeCell({ leverage: 3 })?.text, "3x");
  assert.equal(marginModeCell({}), null);
  assert.equal(marginUsedCell({ margin_used: 149.77 })?.text, "margin $149.77");
  assert.equal(marginUsedCell({ margin_used: null }), null);
  assert.equal(marginUsedCell({}), null);
  assert.equal(liquidationCell({ liquidation_px: null, mark_px: 64 }, 2), null);
  assert.equal(liquidationCell({ liquidation_px: 0, mark_px: 64 }, 2), null);
  const liq = liquidationCell({ liquidation_px: 58.21, mark_px: 64.03 }, 3);
  assert.equal(liq.text, "liq $58.210");
  assert.match(liq.title, /-9\.09% from the mark/);
});

// bulk actions

test("bulk: losers, winners and trim pick the positions by the core's rule", () => {
  const book = [position("A", "1", { upnl: -5 }), position("B", "-2", { upnl: 7 }), position("C", "1", { upnl: 0 }), position("D", "1", { upnl: null }), position("E", "0", { upnl: -9 })];
  const coins = (choice) => bulkPicks(choice, book).map((p) => p.coin);
  assert.deepEqual(coins({ action: "close_losers" }), ["A"], "below zero only; no mark is neither; flat is not a position");
  assert.deepEqual(coins({ action: "close_winners" }), ["B"], "above zero only; exactly zero is neither");
  assert.deepEqual(coins({ action: "trim", fraction: 0.25 }), ["A", "B", "C", "D"], "trim takes every open position");
});

test("bulk: the confirmation lists what it touches, with the pair legs, reverses and the $10 minimum left out", () => {
  const book = [position("HYPE", "10", { upnl: -3, notional: 640 }), position("ETH", "-1", { upnl: -2, notional: 1650 }), position("DOGE", "100", { upnl: -1, notional: 30 }), position("SOL", "2", { upnl: -4, notional: 300 })];
  const context = {
    name: (coin) => coin,
    pairs: [{ state: "open", config: { leg_a: "@107", leg_b: "HYPE" } }, { state: "closed", config: { leg_a: "SOL", leg_b: "BTC" } }],
    reverses: [{ coin: "ETH", state: "opening" }],
  };
  const losers = bulkPreview({ action: "close_losers" }, book, context);
  const left = Object.fromEntries(losers.rows.map((row) => [row.coin, row.leftAlone]));
  assert.match(left.HYPE, /a leg of a running pair/);
  assert.equal(left.ETH, "a reverse is working on it");
  assert.equal(left.DOGE, null, "a full close has no minimum");
  assert.equal(left.SOL, null, "a closed pair holds nothing");
  assert.equal(losers.affected, 2);
  assert.equal(losers.leftAlone, 2);
  assert.equal(losers.upnl, -5, "the P&L of what will close: DOGE and SOL");
  // 25% of a $30 position is $7.50: under the minimum, so the core leaves it out
  const trim = bulkPreview({ action: "trim", fraction: 0.25 }, book, context);
  assert.match(trim.rows.find((row) => row.coin === "DOGE").leftAlone, /^\$7\.50 is under the \$10 minimum order/);
  assert.equal(trim.rows.find((row) => row.coin === "SOL").closeUsd, 75);
  assert.equal(trim.rows.find((row) => row.coin === "ETH").long, false);
  assert.equal(trim.rows.find((row) => row.coin === "ETH").size, "1", "the sign is the side's, not the size's");
});

test("bulk: the request, the labels and the answer in a line", () => {
  assert.deepEqual(bulkBody({ action: "close_losers" }, true), { action: "close_losers", maker: true });
  assert.deepEqual(bulkBody({ action: "trim", fraction: 0.5 }, false), { action: "trim", fraction: 0.5, maker: false });
  assert.equal(bulkLabel({ action: "close_winners" }), "Close winners");
  assert.equal(bulkLabel({ action: "trim", fraction: 0.25 }), "Close 25% of all");
  assert.equal(bulkLabel({ action: "trim", fraction: 0.1 }), "Close 10% of all");
  assert.equal(bulkNothing({ action: "close_losers" }), "Close losers: no position is in loss");
  assert.equal(bulkNothing({ action: "trim", fraction: 0.5 }), "Close 50% of all: no open position");
  assert.equal(bulkSummary({ action: "trim 25%", closed: [{}, {}], skipped: [{}] }), "trim 25%: 2 positions closing, 1 left alone");
  assert.equal(bulkSummary({ action: "trim 25%", closed: [{}], skipped: [] }, "Close 25% of all"), "Close 25% of all: 1 position closing, 0 left alone", "the toast says the words of the button");
  assert.equal(bulkSummary({ action: "close losers", closed: [{}], skipped: [] }), "close losers: 1 position closing, 0 left alone");
});

// Reverse

test("reverse: asks first, unless 1-click is unlocked; the request carries the stop switch", () => {
  assert.equal(reverseNeedsConfirm(false), true);
  assert.equal(reverseNeedsConfirm(true), false);
  assert.deepEqual(reverseBody("ETH", true), { coin: "ETH", keep_stop: true });
  assert.deepEqual(reverseBody("ETH", false), { coin: "ETH", keep_stop: false });
});

test("reverse: its hotkey (none by default since v1.1.4; Alt+Shift+R given by hand here) acts on the selected market's position and asks first by the same rule", () => {
  const key = { key: "R", code: "KeyR", shiftKey: true, ctrlKey: false, altKey: true, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false };
  const ctx = { enabled: true, overlayOpen: false, coin: "ETH", stale: false, sizeUsd: 0, hasPosition: true };
  const bindings = withBinding(defaultBindings(), "reverse", "Alt+Shift+R");
  const resolveHotkey = (event, state) => resolveKey(event, state, bindings);
  // on the defaults the key fires nothing: Shift+R was Reverse until v1.1.3, next to Move Stop to Breakeven on Shift+E
  assert.equal(resolveKey(key, ctx), null);
  assert.equal(resolveKey({ ...key, altKey: false }, ctx), null);
  assert.deepEqual(resolveHotkey(key, ctx), { id: "reverse", confirm: true });
  assert.deepEqual(resolveHotkey({ ...key, key: "r" }, ctx), { id: "reverse", confirm: true });
  assert.deepEqual(resolveHotkey(key, { ...ctx, oneClick: true }), { id: "reverse", confirm: false }, "1-click unlocked: sent at once");
  assert.deepEqual(resolveHotkey(key, { ...ctx, hasPosition: false }), { id: "reverse", blocked: "no position on ETH" });
  assert.deepEqual(resolveHotkey(key, { ...ctx, hasPosition: false, coin: "@107", name: "HYPE/USDC" }), { id: "reverse", blocked: "no position on HYPE/USDC" });
  assert.deepEqual(resolveHotkey(key, { ...ctx, stale: true }), { id: "reverse", blocked: "stale market data" });
  assert.deepEqual(resolveHotkey(key, { ...ctx, coin: "" }), { id: "reverse", blocked: "no market selected" });
  // the same silences as every execution hotkey
  assert.equal(resolveHotkey(key, { ...ctx, enabled: false }), null);
  assert.equal(resolveHotkey(key, { ...ctx, overlayOpen: true }), null);
  assert.equal(resolveHotkey({ ...key, targetTag: "INPUT" }, ctx), null);
  assert.equal(resolveHotkey({ ...key, repeat: true }, ctx), null);
  assert.equal(resolveHotkey({ ...key, ctrlKey: true }, ctx), null);
  // without Shift it is Alt+R, the chart's reset, never a reverse
  assert.notEqual(resolveHotkey({ ...key, shiftKey: false }, ctx)?.id, "reverse");
});

const reverse = (extra = {}) => ({ id: 3, coin: "ETH", was_long: true, position_sz: "0.5", closed_sz: "0.5", opened_sz: "0.5", state: "done", reason: "", started_ms: 1, events: [], ...extra });

test("reverse: the row shows the one working, and a finished one says what it did", () => {
  assert.equal(reverseWorking([reverse({ state: "done" }), reverse({ id: 4, state: "opening" })], "ETH")?.id, 4);
  assert.equal(reverseWorking([reverse({ state: "done" })], "ETH"), undefined);
  assert.equal(reverseWorking([reverse({ state: "closing" })], "BTC"), undefined);
  assert.equal(reverseWorking(undefined, "ETH"), undefined);
  assert.equal(reverseProgress({ state: "closing" }), "closing…");
  assert.equal(reverseProgress({ state: "opening" }), "opening…");
  assert.deepEqual(reverseToast(reverse(), "ETH"), { text: "ETH: reversed long to short · closed 0.5, opened 0.5", tone: "ok" });
  assert.deepEqual(reverseToast(reverse({ was_long: false, reason: "exchange stop moved to the new side" }), "ETH"), { text: "ETH: reversed short to long · closed 0.5, opened 0.5 · exchange stop moved to the new side", tone: "ok" });
  const small = reverseToast(reverse({ opened_sz: "0", reason: "$7.00 is under the $10 minimum: not reopened" }), "DOGE");
  assert.equal(small.tone, "warn");
  assert.match(small.text, /^DOGE: closed 0\.5 of the long, nothing reopened: \$7\.00 is under/);
  const failed = reverseToast(reverse({ state: "failed", closed_sz: "0", opened_sz: "0", reason: "the exchange refused the order" }), "ETH");
  assert.deepEqual(failed, { text: "ETH: reverse of the long failed: the exchange refused the order", tone: "error" });
  assert.match(reverseToast(reverse({ state: "failed", opened_sz: "0", reason: "x" }), "ETH").text, /failed \(closed 0\.5, opened 0\)/);
});

test("reverse: a finish is announced once, and one that was already over when the page opened is not", () => {
  const first = newlyFinished(null, [reverse({ id: 1, state: "done" }), reverse({ id: 2, state: "closing" })]);
  assert.deepEqual(first.finished, [], "the first look only records");
  const second = newlyFinished(first.seen, [reverse({ id: 1, state: "done" }), reverse({ id: 2, state: "done" })]);
  assert.deepEqual(second.finished.map((r) => r.id), [2], "2 finished since the last look");
  const third = newlyFinished(second.seen, [reverse({ id: 1, state: "done" }), reverse({ id: 2, state: "done" })]);
  assert.deepEqual(third.finished, [], "and is not announced again");
  // one that started and finished between two looks, and a failure, oldest first
  const fourth = newlyFinished(third.seen, [reverse({ id: 4, state: "failed" }), reverse({ id: 3, state: "done" }), reverse({ id: 2, state: "done" }), reverse({ id: 1, state: "done" })]);
  assert.deepEqual(fourth.finished.map((r) => r.id), [3, 4]);
  assert.deepEqual(newlyFinished(fourth.seen, []).finished, []);
});

// the passive close

test("passive close with the fallback: the threshold the core takes, the request, and the words of the question and the toast", () => {
  assert.equal(escalationProblem("30"), null);
  assert.equal(escalationProblem("2"), null);
  assert.equal(escalationProblem("500"), null);
  assert.match(escalationProblem("1.9"), /2 to 500 bps/);
  assert.match(escalationProblem("501"), /2 to 500 bps/);
  assert.match(escalationProblem(""), /enter the escalation/);
  assert.match(escalationProblem("abc"), /enter the escalation/);
  assert.deepEqual(chaseCloseBody("ETH", 0.5, "25"), { coin: "ETH", fraction: 0.5, escalate_bps: 25 });
  assert.match(chaseFallbackNote("45"), /^passive like Chase Exit; once the book has run 45 bps against the position the rest goes as a reduce-only IOC/);
  // the question before it goes: a Smart Maker that follows the touch, and what happens past the threshold
  const share = closeShare(10, 100, 2, 0.5);
  const ask = chaseCloseAsk({ name: "ETH", szi: 10, sizeText: "5", share, escalateText: "25" });
  assert.equal(ask.title, "Chase + IOC 50% of ETH");
  assert.equal(ask.sentence, "Sell 5 ETH with a reduce-only Smart Maker that follows the best ask: 50% of the long.");
  assert.match(ask.estimate, /^Worth about \$500\. Once the book has run 25 bps against the position, what is left goes as a reduce-only IOC at market: a taker fee\.$/);
  assert.match(chaseCloseAsk({ name: "ETH", szi: -10, sizeText: "10", share: closeShare(10, 100, 2, 1), escalateText: "30" }).sentence, /^Buy 10 ETH with .* best bid: the whole short\.$/);
  assert.match(chaseCloseToast("ETH", 50, { id: 9, size: "0.25", escalate_bps: 45 }), /^ETH: closing 50% passively \(reduce-only Smart Maker #9\).*45 bps/);
});

// stress test

test("stress: the scenarios field as typed, with the core's limits", () => {
  assert.deepEqual(parseShocks(""), { shocks: null, problem: null }, "empty: the core's own list");
  assert.deepEqual(parseShocks("-5, -10  +15%; 25"), { shocks: [-5, -10, 15, 25], problem: null });
  assert.deepEqual(parseShocks("-99.9, 1000"), { shocks: [-99.9, 1000], problem: null });
  assert.match(parseShocks("-100").problem, /^-100%: a move is above -100% and at most \+1000%/);
  assert.match(parseShocks("1001").problem, /at most \+1000%/);
  assert.equal(parseShocks("abc, 5").problem, "abc is not a number");
  assert.equal(parseShocks("1 2 3 4 5 6 7 8 9 10 11 12 13").problem, "at most 12 scenarios");
  assert.equal(parseShocks("1 2 3 4 5 6 7 8 9 10 11 12").problem, null);
  assert.deepEqual(stressBody(null), {});
  assert.deepEqual(stressBody([-5, 10]), { shocks_pct: [-5, 10] });
  assert.equal(shockLabel(-10), "-10%");
  assert.equal(shockLabel(15), "+15%");
  assert.equal(shockLabel(-12.5), "-12.5%");
});

const answer = {
  account_value_usd: 1000,
  scenarios: [
    { shock_pct: -5, pnl_change_usd: -50, account_value_after_usd: 950, cross_equity_after_usd: 950, cross_maintenance_after_usd: 23.75, cross_margin_ratio: 0.025, cross_liquidated: false, positions: [{ coin: "BTC", pnl_change_usd: -50, notional_after_usd: 950, isolated_equity_after_usd: null, liquidated: false }] },
    {
      shock_pct: -10,
      pnl_change_usd: -300,
      account_value_after_usd: 700,
      cross_equity_after_usd: 700,
      cross_maintenance_after_usd: 800,
      cross_margin_ratio: 1.142,
      cross_liquidated: true,
      positions: [
        { coin: "BTC", pnl_change_usd: -250, notional_after_usd: 900, isolated_equity_after_usd: null, liquidated: false },
        { coin: "@107", pnl_change_usd: -50, notional_after_usd: 90, isolated_equity_after_usd: 0, liquidated: true },
      ],
    },
    { shock_pct: -25, pnl_change_usd: -600, account_value_after_usd: -100, cross_equity_after_usd: -100, cross_maintenance_after_usd: 700, cross_margin_ratio: null, cross_liquidated: true, positions: [] },
    { shock_pct: 15, pnl_change_usd: 150, account_value_after_usd: 1150, cross_equity_after_usd: 1150, cross_maintenance_after_usd: 28.75, cross_margin_ratio: 0.025, cross_liquidated: false, positions: [] },
  ],
  cross_liquidation_shock_pct: -7.69,
  positions: [],
  maintenance_rule: "half of the initial margin at the market's maximum leverage",
};

test("stress: one row per scenario, liquidations marked, the cross move and the margin source worded", () => {
  const rows = stressRows(answer, (coin) => (coin === "@107" ? "HYPE/USDC" : coin));
  assert.deepEqual(rows.map((row) => [row.label, row.pnlText, row.accountAfter, row.ratio, row.liquidated, row.status]), [
    ["-5%", "-$50.00", "$950.00", "2.5%", false, "ok"],
    ["-10%", "-$300.00", "$700.00", "114.2%", true, "cross + HYPE/USDC"],
    ["-25%", "-$600.00", "-$100.00", "no equity", true, "cross"],
    ["+15%", "+$150.00", "$1,150.00", "2.5%", false, "ok"],
  ]);
  assert.equal(rows[1].crossMaintenance, "$800.00");
  assert.deepEqual(rows[1].coins, ["HYPE/USDC"]);
  assert.equal(crossLiquidationText(answer).text, "-7.7%");
  assert.match(crossLiquidationText(answer).title, /-7\.69%/);
  assert.equal(crossLiquidationText({ cross_liquidation_shock_pct: null }).text, "none");
  assert.equal(marginSourceText({ cross: true, margin: null, margin_from: "cross" }), "shares the account's equity");
  assert.equal(marginSourceText({ cross: false, margin: 150, margin_from: "the liquidation price" }), "$150.00 from the liquidation price");
  assert.equal(marginSourceText({ cross: false, margin: null, margin_from: "" }), "isolated");
});

// basket

const MARKETS = [
  { coin: "ETH", name: "ETH", kind: "perp" },
  { coin: "BTC", name: "BTC", kind: "perp" },
  { coin: "@107", name: "HYPE/USDC", kind: "spot" },
  { coin: "xyz:NVDA", name: "xyz:NVDA", kind: "perp" },
];
const leg = (key, market, isBuy = true, weight = "1") => ({ key, market, isBuy, weight });

test("basket: the total is split by weight, the same proportions the core uses", () => {
  assert.deepEqual(basketSplit([1, 1], 1000), [500, 500]);
  assert.deepEqual(basketSplit([1, 1, 2], 1000), [250, 250, 500]);
  const odd = basketSplit([1, 2, 3], 100);
  assert.ok(Math.abs(odd.reduce((a, b) => a + b, 0) - 100) < 1e-9, "the legs add up to the total");
  assert.ok(Math.abs(odd[2] / odd[0] - 3) < 1e-12);
  assert.deepEqual(basketSplit([0.5, 0.5], 40), [20, 20]);
  // nothing is split while a weight or the total is not usable
  assert.deepEqual(basketSplit([1, 0], 100), []);
  assert.deepEqual(basketSplit([1, -1], 100), []);
  assert.deepEqual(basketSplit([1, NaN], 100), []);
  assert.deepEqual(basketSplit([1, 1], 0), []);
  assert.deepEqual(basketSplit([1, 1], NaN), []);
  assert.deepEqual(basketSplit([], 100), []);
});

test("basket: a market is found by its coin or its name, any case", () => {
  assert.equal(resolveMarket("eth", MARKETS)?.coin, "ETH");
  assert.equal(resolveMarket(" HYPE/usdc ", MARKETS)?.coin, "@107");
  assert.equal(resolveMarket("@107", MARKETS)?.coin, "@107");
  assert.equal(resolveMarket("XYZ:nvda", MARKETS)?.coin, "xyz:NVDA");
  assert.equal(resolveMarket("DOGE", MARKETS), null);
  assert.equal(resolveMarket("  ", MARKETS), null);
});

test("basket: every refusal the core would make is seen before sending, with the leg it is about", () => {
  const ok = planBasket([leg(1, "ETH"), leg(2, "BTC", false, "3")], "1000", "50", MARKETS);
  assert.equal(ok.blocked, null);
  assert.deepEqual(ok.legs.map((l) => [l.coin, l.usd, l.problem]), [["ETH", 250, null], ["BTC", 750, null]]);
  assert.equal(ok.legs[1].isBuy, false);
  assert.equal(ok.legs[1].weight, 3);

  const names = planBasket([leg(1, "@107"), leg(2, "ETH")], "100", null, MARKETS);
  assert.equal(names.legs[0].name, "HYPE/USDC", "a spot pair by its name");

  const few = planBasket([leg(1, "ETH")], "1000", "50", MARKETS);
  assert.equal(few.problem, "a basket has 2 to 6 legs");
  assert.equal(few.blocked, "a basket has 2 to 6 legs");
  const many = planBasket([1, 2, 3, 4, 5, 6, 7].map((i) => leg(i, "ETH")), "1000", "50", MARKETS);
  assert.equal(many.problem, "a basket has 2 to 6 legs");

  const twice = planBasket([leg(1, "ETH"), leg(2, "eth")], "1000", "50", MARKETS);
  assert.equal(twice.legs[0].problem, null);
  assert.equal(twice.legs[1].problem, "ETH is in the basket twice");
  assert.equal(twice.blocked, "ETH: ETH is in the basket twice");
  assert.equal(twice.legs[1].field, "market");

  const unknown = planBasket([leg(1, "ETH"), leg(2, "DOGE")], "1000", "50", MARKETS);
  assert.equal(unknown.legs[1].problem, "DOGE is not a market on this network");
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "")], "1000", "50", MARKETS).legs[1].problem, "pick a market");

  const weight = planBasket([leg(1, "ETH", true, "0"), leg(2, "BTC")], "1000", "50", MARKETS);
  assert.equal(weight.legs[0].problem, "the weight is a number above zero");
  assert.equal(weight.legs[0].field, "weight");
  assert.equal(weight.legs[0].usd, null, "no leg is priced while a weight is not usable");
  assert.equal(planBasket([leg(1, "ETH", true, ""), leg(2, "BTC")], "1000", "50", MARKETS).legs[0].weight, null);

  // $10 is the exchange's minimum for each leg: 5 + 95 of 100 leaves the small one under it
  const small = planBasket([leg(1, "ETH", true, "1"), leg(2, "BTC", true, "19")], "100", "50", MARKETS);
  assert.equal(small.legs[0].problem, "$5.00 of the basket is below the $10 minimum order");
  assert.equal(small.legs[0].field, "usd");
  assert.equal(small.legs[1].problem, null);

  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "", "50", MARKETS).problem, "enter the basket's total in USD");
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "-5", "50", MARKETS).problem, "enter the basket's total in USD");
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "1000", "0", MARKETS).problem, "the slippage cap is 1 to 500 bps");
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "1000", "501", MARKETS).problem, "the slippage cap is 1 to 500 bps");
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "1000", "", MARKETS).problem, "the slippage cap is 1 to 500 bps");
  // a Smart Maker basket has no slippage to check
  assert.equal(planBasket([leg(1, "ETH"), leg(2, "BTC")], "1000", null, MARKETS).problem, null);
});

test("basket: the request, with the slippage only for IOC legs", () => {
  const plan = planBasket([leg(1, "ETH"), leg(2, "@107", false, "2")], "900", "40", MARKETS);
  assert.deepEqual(basketBody(plan, "900", false, "40"), { legs: [{ coin: "ETH", is_buy: true, weight: 1 }, { coin: "@107", is_buy: false, weight: 2 }], total_usd: 900, maker: false, slippage_bps: 40 });
  assert.deepEqual(basketBody(plan, "900", true, "40"), { legs: [{ coin: "ETH", is_buy: true, weight: 1 }, { coin: "@107", is_buy: false, weight: 2 }], total_usd: 900, maker: true });
  assert.equal(nextKey([leg(1, "a"), leg(5, "b")]), 6);
  assert.equal(nextKey([]), 1);
});

// what became of a basket: the page promises the size and the price of each market

test("the result of a basket: each market's size and average price from its own fills, never those of another order", () => {
  const row = (seq, coin, detail, more = {}) => ({ seq, t_ms: seq, owner: "manual", kind: "fill", coin, detail, result: "taker", ok: true, paper: true, fill: true, ...more });
  const log = [
    row(9, "SOL", "SELL 1.5 @ 100 ($150.00)"),
    row(8, "ETH", "BUY 0.2 @ 1540 ($308.00)", { owner: "bot#1" }),
    row(7, "BTC", "BUY 0.003 @ 48,010 ($144.03)"),
    row(6, "BTC", "BUY 0.001 @ 48,002 ($48.00)"),
    row(5, "BTC", "BUY 0.004 @ 47,000 ($188.00)"),
  ];
  const leg = (coin, is_buy, size, more) => ({ coin, name: coin, is_buy, usd: 200, size, ...more });
  const btc = leg("BTC", true, "0.004", { limit_px: "48240" });
  const eth = leg("ETH", true, "0.2", { limit_px: "1550" });
  const sol = leg("SOL", false, "2", { limit_px: "99.5" });
  assert.equal(newestRow(log), 9);
  const got = basketFills({ legs: [btc, eth, sol, leg("HYPE", true, "3", { id: 4 })] }, log, 5);
  assert.deepEqual(Object.keys(got), ["BTC", "SOL"], "a bot's fill is not the basket's");
  assert.equal(got.BTC.sz, 0.004);
  assert.equal(got.BTC.px.toFixed(2), "48008.00");
  const px = (value) => value.toLocaleString("en-US");
  assert.equal(legSays(btc, got.BTC, undefined, false, px), "0.004 filled at 48,008");
  assert.equal(legSays(sol, got.SOL, undefined, true, px), "1.5 of 2 filled at 100");
  assert.equal(legSays(eth, undefined, undefined, false, px), "0.2 · sent, no worse than 1,550");
  assert.equal(legSays(eth, undefined, undefined, true, px), "0.2 · not filled, nothing within 1,550");
  assert.deepEqual(basketFills({ legs: [btc] }, log, 7), {}, "an earlier fill is not the basket's");
});

test("the result of a Smart Maker basket: what it got, or that it waits", () => {
  const leg = { coin: "HYPE", name: "HYPE", is_buy: true, usd: 200, size: "3", id: 4 };
  const chase = (filled_sz, outcome = null, fill_vwap = null) => ({ filled_sz, total_sz: "3", outcome, savings: { fill_vwap } });
  assert.equal(legSays(leg, undefined, chase("0"), false, String), "3 · Smart Maker #4, waiting for a fill");
  assert.equal(legSays(leg, undefined, chase("1.2", null, 44.1), false, String), "1.2 of 3 filled at 44.1 · Smart Maker #4");
  assert.equal(legSays(leg, undefined, chase("3", "done", 44.2), true, String), "3 filled at 44.2 · Smart Maker #4");
  assert.equal(legSays(leg, undefined, chase("0", "canceled"), true, String), "3 · Smart Maker #4, ended with nothing filled");
  assert.equal(legSays({ ...leg, error: "no price" }, undefined, undefined, true, String), "no price");
});
