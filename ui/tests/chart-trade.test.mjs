// Trading on the chart without a browser (src/chartTrade.ts, src/ladder.ts): which order a Shift+Click
// places and which refusal stops it, the four readings on the plate of a level that is dragged, and a scaled
// grid shifted in parallel by dragging any one of its levels. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chartLevels, tradeSides } from "../src/chart.ts";
import { exitFeeUsd, exitFeesOf, fitPlate, goneMoveText, gridProblem, isMoveCanceled, ladderShiftBody, limitFeeUsd, limitReading, moveAsk, moveCanceled, movedBps, movedGrid, moveStillLive, plateReadings, resultingPosition, riskReward, shiftLineMoved, shiftPlan, shiftSide, triggerPnlAfterFees } from "../src/chartTrade.ts";
import { ladderLevels, ladderMoveBody } from "../src/ladder.ts";

const fmt = { px: (value) => value.toFixed(2), sz: (value) => String(Number(value.toFixed(4))) };

const context = (extra = {}) => ({
  px: 99,
  pxText: "99.00",
  last: 100,
  bestBid: 99.9,
  bestAsk: 100.1,
  stop: false,
  oneClick: true,
  sizeUsd: 500,
  replay: false,
  spread: false,
  popout: false,
  formReady: true,
  ...extra,
});

test("a size by risk is no dollar size (U-24): the line says the risk, the dollars are left to the core, and a stop-loss on the wrong side of the price is refused", () => {
  const risk = { sizeUsd: 100, risk: "max risk $100", stopPx: 95 };
  const buy = shiftPlan(context(risk));
  assert.deepEqual([buy.ok, buy.side, buy.type, buy.usd, buy.send, buy.text], [true, "buy", "limit", null, true, "BUY max risk $100 @ 99.00"]);
  // a risk under the $10 of an order is a size all the same
  assert.equal(shiftPlan(context({ ...risk, sizeUsd: 5, risk: "max risk $5" })).ok, true);
  const stop = shiftPlan(context({ ...risk, px: 101, pxText: "101.00", stop: true }));
  assert.deepEqual([stop.ok, stop.usd, stop.text], [true, null, "BUY STOP max risk $100 @ 101.00"]);
  assert.match(shiftPlan(context({ ...risk, px: 94, pxText: "94.00" })).reason, /stop-loss is above this price/);
  assert.match(shiftPlan(context({ ...risk, px: 101, pxText: "101.00" })).reason, /stop-loss is below this price/, "a sell needs its stop over it");
  // without a stop-loss the form has no size by risk
  assert.equal(shiftPlan(context({ sizeUsd: 0, risk: "max risk $100", stopPx: null })).reason, "no size in the Smart Maker form");
  assert.equal(shiftPlan(context()).usd, 500, "a size in dollars is itself");
});

test("a limit rests on the passive side of the last price, a stop entry on the aggressive side", () => {
  assert.equal(shiftSide(99, 100, false), "buy", "a limit below the price buys");
  assert.equal(shiftSide(101, 100, false), "sell", "a limit above it sells");
  assert.equal(shiftSide(101, 100, true), "buy", "a stop above it is a breakout up: a buy");
  assert.equal(shiftSide(99, 100, true), "sell", "a stop below it sells");
  for (const stop of [false, true]) {
    assert.equal(shiftSide(100, 100, stop), null, "at the price itself neither side is meant");
    assert.equal(shiftSide(0, 100, stop), null);
    assert.equal(shiftSide(99, 0, stop), null);
    assert.equal(shiftSide(Number.NaN, 100, stop), null);
  }
});

test("Shift+Click with 1-click unlocked sends a post-only limit of the form's size; without it the form opens with the price", () => {
  const armed = shiftPlan(context());
  assert.deepEqual(armed, { ok: true, side: "buy", type: "limit", usd: 500, send: true, text: "BUY $500 @ 99.00" });
  // with Reduce only on in the form the limit order is reduce-only and the line says so; a stop entry only opens, so none is sent
  const reduces = shiftPlan(context({ reduceOnly: true }));
  assert.deepEqual([reduces.ok, reduces.send, reduces.text], [true, true, `${armed.text} reduce-only`]);
  assert.deepEqual(shiftPlan(context({ px: 101, pxText: "101.00", stop: true, reduceOnly: true })), { ok: false, reason: "Reduce only is on in the order entry, and a stop entry opens a position" });
  assert.equal(shiftPlan(context({ oneClick: false, reduceOnly: true })).text, shiftPlan(context({ oneClick: false })).text, "without 1-click a click only fills the form, which keeps it");
  const sell = shiftPlan(context({ px: 101, pxText: "101.00", bestBid: 100.5, bestAsk: 100.9 }));
  assert.deepEqual([sell.ok, sell.side, sell.type, sell.send], [true, "sell", "limit", true]);
  const locked = shiftPlan(context({ oneClick: false }));
  assert.deepEqual([locked.ok, locked.send, locked.side], [true, false, "buy"], "the order form takes it instead of a request");
  // Shift+Alt: a stop entry on the aggressive side
  const stop = shiftPlan(context({ px: 101, pxText: "101.00", stop: true }));
  assert.deepEqual(stop, { ok: true, side: "buy", type: "stop", usd: 500, send: true, text: "BUY STOP $500 @ 101.00" });
  assert.equal(shiftPlan(context({ px: 99, stop: true })).side, "sell");
  assert.equal(shiftPlan(context({ px: 101, stop: true, oneClick: false })).send, false);
});

test("Shift+Click is refused with the words of the hotkeys and of the chart menu, and nothing is sent", () => {
  const why = (extra) => {
    const plan = shiftPlan(context(extra));
    assert.equal(plan.ok, false, JSON.stringify(extra));
    return plan.reason;
  };
  assert.equal(why({ sizeUsd: 0 }), "no size in the Smart Maker form");
  assert.equal(why({ sizeUsd: Number.NaN }), "no size in the Smart Maker form");
  assert.equal(why({ stale: "feed silent for 7 s" }), "stale market data (feed silent for 7 s)");
  assert.match(why({ popout: true, formReady: false }), /^the Smart Maker form of the desk page has not reached this window/);
  assert.match(why({ popout: true, oneClick: false }), /^the order forms are on the desk page: unlock 1-click to place an order from this window/);
  assert.match(why({ popout: true, oneClick: false, stop: true, px: 101 }), /^the breakout entry form is on the desk page/);
  assert.match(why({ replay: true }), /^a Replay trades with its own paper account/);
  assert.match(why({ spread: true }), /^a spread has no price to trade/);
  assert.match(why({ px: 100, pxText: "100.00" }), /^this price is the last price/);
  // the 1-click rules of the menu: the minimum, and the side of the book the price is on
  assert.match(why({ sizeUsd: 5 }), /min \$10/);
  assert.match(why({ px: 100, pxText: "100.00", last: 100.1 }), /middle of the spread/);
  // a pop-out with 1-click unlocked places the order from any window
  assert.equal(shiftPlan(context({ popout: true, formReady: true })).ok, true);
});

test("the plate of a stop says its price, its size, its distance from the last price and what it would realize", () => {
  const sl = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5 };
  const parts = plateReadings(sl, "SL", 58000, 57000, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v) });
  assert.deepEqual(parts.map((part) => part.text), ["SL 57000", "0.5 · $28,500", "-578.5 bps / -5.79% from last", "PnL -$1,500.00", "R:R —", "moved -172.4 bps"]);
  assert.deepEqual(parts.map((part) => part.tone), ["side", "text", "text", "down", "text", "text"]);
  // a take-profit of a short, on the other side of its entry
  const tp = plateReadings({ kind: "tp", oid: 11, long: false, entry: 100, szi: -2 }, "TP 1/2 50%", 95, 94, 99, fmt);
  assert.equal(tp[3].text, "PnL +$12.00");
  assert.equal(tp[3].tone, "up");
  assert.equal(tp[2].text.endsWith("from last"), true);
  // a stop without a size or entry still has its price and its distance
  const bare = plateReadings({ kind: "sl", oid: 1, long: true }, "SL", 90, 91, 100, fmt);
  assert.deepEqual(bare.map((part) => part.text), ["SL 91.00", "size —", "-900.0 bps / -9.00% from last", "PnL —", "moved +111.1 bps"]);
});

test("the plate says the trade's reward against its risk with the held line where the pointer has it", () => {
  const px = { px: (v) => v.toFixed(0), sz: (v) => String(v) };
  // a long from 60000 with its take-profit at 63000: the stop dragged to 59000 risks 1000 for 3000, to 58500 risks 1500 for 3000
  const sl = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5, stopPx: 58000, targetPx: 63000 };
  assert.equal(plateReadings(sl, "SL", 58000, 59000, 60500, px)[4].text, "R:R 1:3.0");
  assert.equal(plateReadings(sl, "SL", 58000, 58500, 60500, px)[4].text, "R:R 1:2.0", "it follows the pointer, not the order's own price");
  // the take-profit dragged against the stop where it stands
  const tp = { kind: "tp", oid: 11, long: true, entry: 60000, szi: 0.5, stopPx: 58000, targetPx: 63000 };
  assert.equal(plateReadings(tp, "TP", 63000, 61000, 60500, px)[4].text, "R:R 1:0.50");
  assert.equal(plateReadings(tp, "TP", 63000, 66000, 60500, px)[4].text, "R:R 1:3.0");
  // a short: the stop above the entry, the take-profit below it
  assert.equal(riskReward(100, 102, 95, false), "1:2.5");
  assert.equal(riskReward(100, 101, 80, false), "1:20");
  assert.equal(riskReward(100, 100.01, 40, false), "1:99+");
  // a stop at the entry or beyond it locks the trade in: nothing is at risk
  assert.equal(riskReward(60000, 60000, 63000, true), "risk-free");
  assert.equal(riskReward(60000, 60500, 63000, true), "risk-free");
  // no stop, no take-profit, or a take-profit on the losing side: no ratio to say
  assert.equal(riskReward(60000, undefined, 63000, true), "—");
  assert.equal(riskReward(60000, 59000, null, true), "—");
  assert.equal(riskReward(60000, 59000, 59500, true), "—");
  assert.equal(riskReward(0, 59000, 63000, true), "—");
  // a line that is not a stop or a take-profit of a position has no R:R reading
  assert.equal(plateReadings({ kind: "limit", oid: 5, long: true, size: 2 }, "BUY", 95, 90, 99, fmt).length, 5);
  assert.equal(plateReadings({ kind: "sl", oid: 1, long: true }, "SL", 90, 91, 100, fmt).length, 5);
});

test("the stop and the take-profit of a position are read from its trigger orders: the first stop, the rungs' average by size", () => {
  const orders = [
    { coin: "BTC", tpsl: "sl", trigger_px: "58000", sz: "1" },
    { coin: "BTC", tpsl: "tp", trigger_px: "61000", sz: "0.5" },
    { coin: "BTC", tpsl: "tp", trigger_px: "63000", sz: "0.5" },
    { coin: "ETH", tpsl: "tp", trigger_px: "9000", sz: "1" },
    { coin: "BTC", px: "59000", sz: "1" },
  ];
  assert.deepEqual(tradeSides("BTC", orders), { stopPx: 58000, targetPx: 62000 });
  assert.deepEqual(tradeSides("ETH", orders), { targetPx: 9000 });
  assert.deepEqual(tradeSides("SOL", orders), {});
  assert.deepEqual(tradeSides("BTC", undefined), {});
});

test("the plate's P&L is after the exit's fee: the taker rate for a stop, the maker rate for a take-profit, and no KERF fee on either (the builder rule)", () => {
  const rates = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };
  const withFees = { ...fmt, fees: rates };
  // a long's stop at 57000 closing 0.5 BTC: -$1,500 before fees; the exit pays 4.5 bps of $28,500 (a trigger order carries no builder code)
  const sl = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5 };
  assert.equal(exitFeeUsd("sl", 57000, 0.5, rates), 12.825);
  assert.equal(triggerPnlAfterFees("sl", 57000, 60000, 0.5, rates), -1512.825);
  const stop = plateReadings(sl, "SL", 58000, 57000, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v), fees: rates });
  assert.equal(stop[3].text, "PnL -$1,512.83 after fees");
  assert.equal(stop[3].tone, "down");
  // a short's take-profit at 94 closing 2 coins: +$12 before fees; the exit is a maker limit, 1.5 bps of $188
  const tp = plateReadings({ kind: "tp", oid: 11, long: false, entry: 100, szi: -2 }, "TP", 95, 94, 99, withFees);
  assert.equal(exitFeeUsd("tp", 94, -2, rates), 0.0282);
  assert.equal(tp[3].text, "PnL +$11.97 after fees");
  // the market's builder rate changes neither: KERF's fee is on an algorithm's post-only order alone
  assert.equal(exitFeeUsd("sl", 57000, 0.5, { ...rates, builderBps: 0 }), exitFeeUsd("sl", 57000, 0.5, rates));
  assert.equal(exitFeeUsd("tp", 94, -2, { ...rates, builderBps: 3 }), exitFeeUsd("tp", 94, -2, rates));
  assert.equal(tp[3].tone, "up");
  // the same price as a stop pays the taker rate instead: more
  assert.ok(exitFeeUsd("sl", 94, -2, rates) > exitFeeUsd("tp", 94, -2, rates));
  // a take-profit that is a gain before fees and a loss after them says so: the colour follows the net number
  const thin = plateReadings({ kind: "tp", oid: 12, long: true, entry: 100, szi: 1000 }, "TP", 100.1, 100.01, 100, { ...fmt, fees: { takerBps: 5, makerBps: 5, builderBps: 5 } });
  assert.equal(thin[3].text, "PnL -$40.00 after fees");
  assert.equal(thin[3].tone, "down", "five bps of fees eat a gain of one bp");
  // a rebate is not counted on: a negative maker rate pays nothing, never earns
  assert.equal(exitFeeUsd("tp", 100, 1, { takerBps: 4.5, makerBps: -0.3, builderBps: 0.5 }), 0);
  // the rates are not known yet: the old number, as it was, with no words after it
  for (const none of [undefined, null]) {
    const old = plateReadings(sl, "SL", 58000, 57000, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v), fees: none });
    assert.equal(old[3].text, "PnL -$1,500.00");
  }
  // zero rates: the number is the same as without them, with the words
  assert.equal(plateReadings(sl, "SL", 58000, 57000, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v), fees: { takerBps: 0, makerBps: 0, builderBps: 0 } })[3].text, "PnL -$1,500.00 after fees");
  // a limit order that adds to the position realizes nothing: its notional, its fee at the maker rate (a manual order: no KERF fee), and the position it makes
  const limit = plateReadings({ kind: "limit", oid: 5, long: true, size: 2, position: { entry: 100, szi: 2 } }, "BUY", 95, 90, 99, withFees);
  assert.equal(limit[3].text, "$180 · fee $0.03 · avg 95.00 · pos 4");
});

test("the rates an exit is priced with are the market's own, then the account's tier from hello, and none when neither is known", () => {
  const hello = { fees: { source: "account", taker_bps: 3.5, maker_bps: 1, spot_taker_bps: 7, spot_maker_bps: 4, referral_discount: 0, staking_discount: 0, volume_14d: 0, read_ms: 1 }, builder: { active: true, fee_bps_growth: 0.2, fee_bps_standard: 0.5 } };
  // a market carries its dex's scaling and the builder fee of this terminal
  assert.deepEqual(exitFeesOf({ taker_bps: 9, maker_bps: 3, builder_bps: 0.5, growth_mode: false }, hello), { takerBps: 9, makerBps: 3, builderBps: 0.5 });
  // no market in the list yet: the tier of hello, the builder's standard rate, or its growth rate on a growth-mode market
  assert.deepEqual(exitFeesOf(undefined, hello), { takerBps: 3.5, makerBps: 1, builderBps: 0.5 });
  assert.deepEqual(exitFeesOf({ taker_bps: Number.NaN, maker_bps: 3, builder_bps: 0.5, growth_mode: true }, hello), { takerBps: 3.5, makerBps: 1, builderBps: 0.2 });
  // a builder that is not active charges nothing
  assert.deepEqual(exitFeesOf(undefined, { ...hello, builder: { ...hello.builder, active: false } }), { takerBps: 3.5, makerBps: 1, builderBps: 0 });
  // not known: no rates, so the plate keeps the number of the prices alone
  assert.equal(exitFeesOf(undefined, undefined), null);
  assert.equal(exitFeesOf(undefined, null), null);
  assert.equal(exitFeesOf(undefined, { builder: hello.builder }), null);
  assert.equal(exitFeesOf(undefined, { fees: { ...hello.fees, taker_bps: Number.NaN }, builder: hello.builder }), null);
});

test("the plate of a limit order has no P&L, but the average entry and size it would make of the position", () => {
  const buy = { kind: "limit", oid: 5, long: true, size: 2, position: { entry: 100, szi: 2 } };
  const parts = plateReadings(buy, "BUY $190", 95, 90, 99, fmt);
  assert.equal(parts[0].text, "BUY 90.00");
  assert.equal(parts[1].text, "2 · $180");
  assert.match(parts[2].text, /^-909\.1 bps \/ -9\.09% from last$/);
  assert.equal(parts[3].text, "$180 · avg 95.00 · pos 4", "no rates known: the notional and the position, no fee");
  assert.equal(parts[3].tone, "dim");
  // no position: nothing to average, the notional is all there is to say
  assert.equal(plateReadings({ kind: "limit", oid: 5, long: true, size: 2 }, "BUY", 95, 90, 99, fmt)[3].text, "$180");
  // reducing keeps the entry; the same size the other way closes it; through zero the rest is at this price
  assert.deepEqual(resultingPosition({ entry: 100, szi: 4 }, false, 1, 110), { szi: 3, entry: 100 });
  assert.equal(resultingPosition({ entry: 100, szi: 4 }, false, 4, 110), null);
  assert.deepEqual(resultingPosition({ entry: 100, szi: 4 }, false, 6, 110), { szi: -2, entry: 110 });
  assert.deepEqual(resultingPosition({ entry: 100, szi: -3 }, false, 3, 90), { szi: -6, entry: 95 });
  const close = plateReadings({ kind: "limit", oid: 6, long: false, size: 4, position: { entry: 100, szi: 4 } }, "SELL", 105, 106, 100, fmt);
  assert.equal(close[3].text, "PnL +$24.00 · closes it", "a limit that closes the position realizes the gain against its entry");
  assert.equal(close[3].tone, "up");
});

test("a limit order that reduces, closes or flips the position says what it realizes after the maker fee (a manual order: no KERF fee); one that opens says its fee", () => {
  const rates = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };
  const withFees = { ...fmt, fees: rates };
  const long4 = { entry: 100, szi: 4 };
  // closing the whole long at 106: +$24 before fees; the fill pays 1.5 bps of $424
  assert.equal(limitFeeUsd(106, 4, rates), 0.0636);
  const closes = limitReading(long4, false, 4, 106, rates, fmt);
  assert.deepEqual([closes.text, closes.tone, closes.part], ["PnL +$23.94 after fees · closes it", "up", "pnl"]);
  // a quarter of it: only the part that closes is realized
  assert.equal(limitReading(long4, false, 1, 106, rates, fmt).text, "PnL +$5.98 after fees · reduces 25%");
  // more than the position: the part that closes realizes, the rest opens the other side
  assert.equal(limitReading(long4, false, 6, 106, rates, fmt).text, "PnL +$23.90 after fees · flips it");
  // a short closed by a buy below its entry gains too; one above loses, and the colour follows the net number
  assert.equal(limitReading({ entry: 100, szi: -4 }, true, 2, 90, rates, fmt).text, "PnL +$19.97 after fees · reduces 50%");
  const losing = limitReading({ entry: 100, szi: -4 }, true, 4, 101, rates, fmt);
  assert.deepEqual([losing.text, losing.tone], ["PnL -$4.06 after fees · closes it", "down"]);
  // no rates known: the prices alone, with no words about fees
  assert.equal(limitReading(long4, false, 4, 106, null, fmt).text, "PnL +$24.00 · closes it");
  // a rebate is not counted on
  assert.equal(limitFeeUsd(100, 1, { takerBps: 4.5, makerBps: -0.3, builderBps: 0.5 }), 0);
  // adding to a position, or opening one, realizes nothing: the notional, the fee and where it leaves the position
  assert.equal(limitReading(long4, true, 2, 95, rates, fmt).text, "$190 · fee $0.03 · avg 98.33 · pos 6");
  assert.equal(limitReading(undefined, true, 2, 95, rates, fmt).text, "$190 · fee $0.03");
  // and through the plate: the whole row of a SELL limit that closes
  const plate = plateReadings({ kind: "limit", oid: 6, long: false, size: 4, position: long4 }, "SELL", 105, 106, 100, withFees);
  assert.deepEqual(plate.map((part) => part.text), ["SELL 106.00", "4 · $424", "+600.0 bps / +6.00% from last", "PnL +$23.94 after fees · closes it", "moved +95.2 bps"]);
});

test("the plate says how far the line was carried from where its order stands, in bps of that price, and says nothing while it has not moved", () => {
  assert.equal(movedBps(100, 100.5), 50);
  assert.equal(movedBps(100, 99), -100);
  assert.ok(Number.isNaN(movedBps(0, 5)));
  assert.ok(Number.isNaN(movedBps(100, Number.NaN)));
  const stop = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5 };
  const here = plateReadings(stop, "SL", 58000, 58000, 60500, fmt);
  assert.ok(!here.some((part) => part.part === "moved"), "a line dropped where it was says no move");
  const carried = plateReadings(stop, "SL", 58000, 58290, 60500, fmt);
  assert.equal(carried.at(-1).text, "moved +50.0 bps");
  assert.equal(carried.at(-1).part, "moved");
  // a grid has its own readings: no move among them
  const bound = { kind: "ladder_start", oid: 7, long: true, other: 96, grid: { id: 7, start: 100, end: 96, levels: [{ px: 100, sz: 1 }] } };
  assert.ok(!plateReadings(bound, "LADDER #7 START", 100, 99, 101, fmt).some((part) => part.part === "moved"));
});

test("a narrow plate gives up the faint readings and the captions, then the size, the distance and the R:R: the price, the move and the P&L stay", () => {
  const stop = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5, stopPx: 58000, targetPx: 63000 };
  const readings = plateReadings(stop, "SL", 58000, 58290, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v), fees: { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 } });
  const measure = (text) => text.length * 6;
  const texts = (room) => fitPlate(readings, measure, room).map((part) => part.text);
  const all = readings.map((part) => part.text);
  assert.deepEqual(texts(10_000), all, "room enough: everything");
  // the caption goes first
  assert.ok(texts(all.join("").length * 6 + 8 * 5 - 60).every((text) => !text.includes("from last")));
  // narrower: the size, then the distance, then the R:R
  const kept = (room) => fitPlate(readings, measure, room).map((part) => part.part ?? "name");
  assert.deepEqual(kept(1), ["name", "pnl", "moved"], "however narrow: the price, the P&L and the move");
  const order = [];
  for (let room = 1000; room >= 1; room -= 4) {
    const parts = fitPlate(readings, measure, room).map((part) => part.part ?? "name");
    for (const part of ["size", "dist", "rr"]) if (!parts.includes(part) && !order.includes(part)) order.push(part);
  }
  assert.deepEqual(order, ["size", "dist", "rr"], "they go in that order as the room shrinks");
  // a grid keeps what it has: nothing to spare but its faint line
  const onGrid = plateReadings({ kind: "ladder_start", oid: 7, long: true, other: 96, grid }, "LADDER #7 START", 100, 99, 101, fmt);
  assert.deepEqual(fitPlate(onGrid, measure, 1).map((part) => part.text), ["LADDER #7 START 96.00 - 99.00", "5 levels", "total $490"]);
});

test("a move asks first while 1-click is locked: what it moves, where to, how far, and the plate's own numbers", () => {
  const rates = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };
  const stop = { kind: "sl", oid: 10, long: true, entry: 60000, szi: 0.5, stopPx: 58000, targetPx: 63000 };
  const asked = moveAsk(stop, "BTC", 58000, 59000, 60500, { px: (v) => v.toFixed(0), sz: (v) => String(v), fees: rates });
  assert.equal(asked.title, "Move stop");
  assert.equal(asked.sentence, "Move the stop on BTC from 58000 to 59000 (+172.4 bps).");
  assert.deepEqual(asked.readings, ["0.5 · $29,500", "-247.9 bps / -2.48% from last", "PnL -$513.27 after fees", "R:R 1:3.0"]);
  const limit = moveAsk({ kind: "limit", oid: 5, long: true, size: 2 }, "HYPE", 95, 90, 99, fmt);
  assert.equal(limit.title, "Move limit order");
  assert.match(limit.sentence, /^Move the limit order on HYPE from 95\.00 to 90\.00 \(-526\.3 bps\)\.$/);
  assert.equal(moveAsk({ kind: "ladder_level", oid: 3, long: true, grid }, "ETH", 98, 97, 101, fmt).title, "Move ladder");
  // a No is no failure: the chart lets the line go back and says nothing
  assert.equal(isMoveCanceled(moveCanceled()), true);
  assert.equal(isMoveCanceled(new Error("the exchange refused")), false);
  assert.equal(isMoveCanceled("move canceled"), false);
});

test("chartLevels gives a limit order its size and the position, so the plate has them", () => {
  const long = { coin: "BTC", szi: "1", entry_px: 60000 };
  const order = { coin: "BTC", is_buy: true, orig_sz: "0.4", owner: "manual", movable: true, oid: 9, px: "59000", sz: "0.4" };
  const [, line] = chartLevels("BTC", [order], [long], []);
  assert.deepEqual(line.move, { kind: "limit", oid: 9, long: true, size: 0.4, position: { entry: 60000, szi: 1 } });
  assert.deepEqual(chartLevels("BTC", [order], [], [])[0].move, { kind: "limit", oid: 9, long: true, size: 0.4 });
});

const grid = { id: 7, start: 100, end: 96, levels: [100, 99, 98, 97, 96].map((px) => ({ px, sz: 1 })) };

test("dragging a bound re-ranges the grid, dragging a level between them shifts both bounds by the same delta", () => {
  assert.deepEqual(movedGrid(grid, "ladder_start", 100, 99.5), { start: 99.5, end: 96, levels: [] });
  assert.deepEqual(movedGrid(grid, "ladder_end", 96, 94), { start: 100, end: 94, levels: [] });
  const shifted = movedGrid(grid, "ladder_level", 98, 97.5);
  assert.deepEqual([shifted.start, shifted.end], [99.5, 95.5]);
  assert.deepEqual(shifted.levels, [99.5, 98.5, 97.5, 96.5, 95.5]);
  // the body of /api/ladder/move: both bounds for a level, the dragged one and the other for an end
  const inner = { kind: "ladder_level", oid: 55, other: undefined, grid };
  assert.deepEqual(ladderShiftBody(inner, 98, 97.5), { id: 7, start_px: 99.5, end_px: 95.5 });
  assert.deepEqual(ladderMoveBody(inner, 97.5, 98), { id: 7, start_px: 99.5, end_px: 95.5 });
  assert.deepEqual(ladderMoveBody({ kind: "ladder_start", oid: 7, other: 96, grid }, 99.5, 100), { id: 7, start_px: 99.5, end_px: 96 });
  assert.deepEqual(ladderMoveBody({ kind: "ladder_end", oid: 7, other: 100, grid }, 94, 96), { id: 7, start_px: 100, end_px: 94 });
  // a downward shift of a sell grid
  const sell = { id: 8, start: 101, end: 105, levels: [101, 103, 105].map((px) => ({ px, sz: 1 })) };
  assert.deepEqual(ladderShiftBody({ kind: "ladder_level", oid: 1, grid: sell }, 103, 102), { id: 8, start_px: 100, end_px: 104 });
});

test("a shifted grid is refused when its nearest level would stand on the wrong side of the last price", () => {
  const shifted = movedGrid(grid, "ladder_level", 98, 100.6);
  assert.equal(gridProblem(true, Math.max(...shifted.levels), 100), "a buy ladder's levels must stay below the last price");
  assert.equal(gridProblem(true, 99.9, 100), null);
  assert.equal(gridProblem(false, 100.1, 100), null);
  assert.equal(gridProblem(false, 99.9, 100), "a sell ladder's levels must stay above the last price");
  assert.equal(gridProblem(true, 0, 100), "the price must be above zero");
  assert.equal(gridProblem(true, 99, 0), null, "no price to check against: the core decides");
});

test("the plate of a grid line says the new range, the number of levels, the total size and how near its nearest level is", () => {
  const bound = { kind: "ladder_start", oid: 7, long: true, other: 96, grid };
  const rerange = plateReadings(bound, "LADDER #7 START", 100, 99, 101, fmt);
  assert.deepEqual(rerange.map((part) => part.text), ["LADDER #7 START 96.00 - 99.00", "5 levels", "total $490", "nearest -1.98%"]);
  const inner = { kind: "ladder_level", oid: 3, long: true, grid };
  const shifted = plateReadings(inner, "$98", 98, 97, 101, fmt);
  assert.deepEqual(shifted.map((part) => part.text), ["GRID #7 95.00 - 99.00", "5 levels", "total $490", "nearest -1.98%"]);
  // a sell grid's nearest level is the lowest
  const sellGrid = { id: 9, start: 102, end: 106, levels: [102, 104, 106].map((px) => ({ px, sz: 2 })) };
  const sell = plateReadings({ kind: "ladder_level", oid: 2, long: false, grid: sellGrid }, "$208", 104, 105, 100, fmt);
  assert.equal(sell[0].text, "GRID #9 103.00 - 107.00");
  assert.equal(sell[3].text, "nearest +3.00%");
});

// v1.1.3: the order behind a dragged line is checked against the live order list at the drop

test("the order behind a dragged line must be on the live list at the drop: a stop, a take-profit or a limit order that was filled or canceled during the drag is gone", () => {
  const live = { orders: [{ oid: 11 }, { oid: 12 }], entries: [{ id: 5, state: "waiting" }], ladders: [{ id: 7 }] };
  for (const kind of ["sl", "tp", "limit"]) {
    assert.equal(moveStillLive({ kind, oid: 11 }, live), true, `${kind}: its order is on the list`);
    assert.equal(moveStillLive({ kind, oid: 99 }, live), false, `${kind}: its order was filled or canceled during the drag`);
  }
  // the same stop after its position closed: no order is left on the list
  assert.equal(moveStillLive({ kind: "sl", oid: 11 }, { orders: [], entries: [], ladders: [] }), false);
});

test("a waiting entry, a grid and a grid level are checked against their own lists; a replay's line and an unknown list are left to the core", () => {
  const live = { orders: [{ oid: 11 }], entries: [{ id: 5, state: "waiting" }, { id: 6, state: "armed" }], ladders: [{ id: 7 }] };
  assert.equal(moveStillLive({ kind: "entry", oid: 5 }, live), true);
  assert.equal(moveStillLive({ kind: "entry", oid: 6 }, live), false, "an entry that went off (armed) is no longer a level to move");
  assert.equal(moveStillLive({ kind: "entry", oid: 8 }, live), false, "an entry that is gone");
  assert.equal(moveStillLive({ kind: "ladder_start", oid: 7 }, live), true);
  assert.equal(moveStillLive({ kind: "ladder_end", oid: 8 }, live), false, "a grid that ended");
  assert.equal(moveStillLive({ kind: "ladder_level", oid: 11 }, live), true);
  assert.equal(moveStillLive({ kind: "ladder_level", oid: 12 }, live), false, "a level whose order traded");
  assert.equal(moveStillLive({ kind: "ladder_level", oid: -701 }, live), true, "a level that is not on the book yet has no order to be missing");
  for (const kind of ["paper_limit", "paper_stop", "paper_tp", "rr_entry", "rr_stop", "rr_target"]) assert.equal(moveStillLive({ kind, oid: 1 }, live), true, `${kind} is the page's own`);
  assert.equal(moveStillLive({ kind: "sl", oid: 1 }, null), true, "no state: the core decides");
  assert.equal(moveStillLive({ kind: "sl", oid: 1 }, {}), true, "no list: the core decides");
});

test("the notice of a move that was not sent says what happened to the order, in the chart's own style", () => {
  assert.equal(goneMoveText("HYPE: ", "SL"), "HYPE: SL was filled or canceled while you were moving it - nothing sent");
  assert.equal(goneMoveText("", "limit order"), "limit order was filled or canceled while you were moving it - nothing sent");
});

test("a click places what the line at the pointer says, or nothing: the price went through the pointer, the scale moved, or the answer changed since the line was drawn", () => {
  const buy = { px: 64.05, ok: true, side: "buy", stop: false };
  // nothing moved: the same order
  assert.equal(shiftLineMoved(buy, 64.05, { ...buy }), false);
  // the last price fell through the pointer's price: the click would sell where the line said BUY
  assert.equal(shiftLineMoved(buy, 64.05, { ...buy, side: "sell" }), true);
  // the scale moved under the pointer: another price at the same place
  assert.equal(shiftLineMoved(buy, 64.11, { ...buy, px: 64.11 }), true);
  // Alt came in between: a stop entry for a limit
  assert.equal(shiftLineMoved(buy, 64.05, { ...buy, stop: true }), true);
  // the line said "refused" and the click would place an order, or the other way round
  assert.equal(shiftLineMoved({ ...buy, ok: false }, 64.05, { ...buy }), true);
  assert.equal(shiftLineMoved(buy, 64.05, { ...buy, ok: false }), true);
  // refused then, refused now: the click says why, as it did
  assert.equal(shiftLineMoved({ ...buy, ok: false }, 64.05, { ...buy, ok: false, side: "sell" }), false);
  // the page has nothing to say of this price any more
  assert.equal(shiftLineMoved(buy, 64.05, null), true);
});
