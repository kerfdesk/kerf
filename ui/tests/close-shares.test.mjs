// The share buttons of a position (25 / 50 / 75 / 100 % at market) and Chase Exit, their pure parts: the size
// each share closes (rounded down to the lot as the core does), the $10 rule (the closed part and what is
// left are each worth $10, except at 100 %), the core's words for a refusal, Chase Exit's own $10 rule for a
// maker, the bodies the buttons send, and what asks first when 1-click is locked.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHASE_EXIT_NOTE,
  CLOSE_SHARES,
  MIN_CLOSE_USD,
  chaseExitAsk,
  chaseExitBody,
  chaseExitProblem,
  chaseExitToast,
  closeAsk,
  closeBody,
  closeShare,
  closeShares,
  chaseExitWorking,
  closeToast,
  isChaseExit,
  parseShare,
  sharePercent,
} from "../src/closing.ts";

test("four shares, a minimum of $10, and the tooltip of Chase Exit says what it never does", () => {
  assert.deepEqual(CLOSE_SHARES, [0.25, 0.5, 0.75, 1]);
  assert.equal(MIN_CLOSE_USD, 10);
  assert.match(CHASE_EXIT_NOTE, /^passive: follows the best bid\/ask, reduce-only, no taker fee - it may not fill if the market runs away$/);
  assert.equal(sharePercent(0.25), 25);
  assert.equal(sharePercent(1), 100);
});

test("a share is rounded down to the lot, like the core's close, and the whole position is the whole position", () => {
  // 0.5 ETH at $3000 with a lot of 0.0001
  const half = closeShare(0.5, 3000, 4, 0.5);
  assert.deepEqual([half.size, half.usd, half.leftUsd, half.ok, half.reason], [0.25, 750, 750, true, null]);
  // a share that does not land on a lot is rounded toward zero, never up
  const third = closeShare(0.0003, 60_000, 4, 0.5);
  assert.equal(third.size, 0.0001);
  assert.equal(closeShare(1.2345, 100, 2, 0.25).size, 0.30, "1.2345 x 0.25 = 0.308625, rounded down to 2 decimals");
  assert.equal(closeShare(7, 100, 0, 0.5).size, 3, "a market that trades whole units");
  assert.equal(closeShare(-2, 3000, 4, 0.25).size, 0.5, "a short is counted by its size");
  const all = closeShare(0.1234, 3000, 4, 1);
  assert.deepEqual([all.size, all.percent, all.leftUsd, all.ok], [0.1234, 100, 0, true]);
  // float noise does not cost a lot: 0.07 x 0.5 is 0.035
  assert.equal(closeShare(0.07, 100, 3, 0.5).size, 0.035);
  assert.equal(closeShares(2, 1000, 3).length, 4);
  assert.deepEqual(closeShares(2, 1000, 3).map((s) => s.percent), [25, 50, 75, 100]);
});

test("a share worth under $10, or one that leaves under $10, is off with the core's words; 100 % goes at any size", () => {
  // a $30 position: a quarter is $7.50
  const small = closeShares(0.01, 3000, 4);
  assert.equal(small[0].ok, false);
  assert.equal(small[0].reason, "25% of this position is $7.50: Hyperliquid refuses a partial close under $10 - close 100% at market (allowed below $10) or a larger share");
  assert.equal(small[1].ok, true, "half is $15 and leaves $15");
  assert.equal(small[2].ok, false, "three quarters is $22.50 but leaves $7.50");
  assert.equal(small[2].reason, "75% would leave $7.50, under Hyperliquid's $10 minimum: close 100% at market (allowed below $10) or a smaller share");
  assert.equal(small[3].ok, true);
  assert.equal(small[3].reason, null);
  // exactly $10 each way is allowed: the closed part and the rest must each be worth $10, no less
  const edge = closeShare(0.02, 1000, 4, 0.5);
  assert.deepEqual([edge.usd, edge.leftUsd, edge.ok], [10, 10, true]);
  const justUnder = closeShare(0.0199, 1000, 4, 0.5);
  assert.equal(justUnder.ok, false);
  // a position under $10 as a whole: only 100 %
  const dust = closeShares(0.005, 1000, 4);
  assert.deepEqual(dust.map((s) => s.ok), [false, false, false, true]);
  assert.match(dust[0].reason, /^25% of this position is \$1\.20: Hyperliquid refuses a partial close under \$10/);
  // a share that rounds to nothing
  assert.equal(closeShare(0.0001, 1000, 4, 0.25).reason, "the position is too small to split - close 100%");
  // nothing to close, no price, a share that is not one
  assert.equal(closeShare(0, 1000, 4, 0.5).reason, "no position on this market");
  assert.equal(closeShare(1, null, 4, 0.5).reason, "no price for this market yet");
  assert.equal(closeShare(1, 0, 4, 1).ok, false, "even the whole position waits for a price");
  assert.equal(closeShare(1, 1000, 4, 1.5).reason, "close between 1% and 100% of the position");
  assert.equal(closeShare(1, 1000, 4, 0).reason, "close between 1% and 100% of the position");
});

test("Chase Exit rests a maker order: even the whole position must be worth $10, and a share follows the partial rule", () => {
  const [q, h, tq, all] = closeShares(0.02, 1000, 4);
  assert.equal(chaseExitProblem(h), null, "half of $20 is $10");
  assert.equal(chaseExitProblem(all), null);
  assert.match(chaseExitProblem(q), /^25% of this position is \$5\.00: Hyperliquid refuses a partial close under \$10 - close 100% at market/, "a share under $10 is refused as a partial close first");
  assert.match(chaseExitProblem(tq), /^75% would leave \$5\.00/);
  const dust = closeShares(0.005, 1000, 4);
  assert.equal(chaseExitProblem(dust[3]), "this close is $5.00: a maker order under $10 cannot rest on Hyperliquid - close 100% at market (allowed below $10)", "the whole of a $5 position cannot rest as a maker");
  assert.equal(chaseExitProblem(closeShare(0, 1000, 4, 1)), "no position on this market");
  assert.equal(chaseExitProblem(closeShare(1, null, 4, 1)), "no price for this market yet");
});

test("the last share chosen is where Chase Exit starts: the whole position until one is chosen", () => {
  assert.equal(parseShare(undefined), 1);
  assert.equal(parseShare(null), 1);
  assert.equal(parseShare(0.5), 0.5);
  assert.equal(parseShare(0.75), 0.75);
  assert.equal(parseShare(0.3), 1, "a share that is not one of the four is the whole position");
  assert.equal(parseShare("0.5"), 1);
  assert.equal(parseShare(NaN), 1);
});

test("what the buttons send", () => {
  assert.deepEqual(closeBody("ETH", 0.5), { coin: "ETH", fraction: 0.5, maker: false });
  assert.deepEqual(chaseExitBody("ETH", 0.25), { coin: "ETH", fraction: 0.25 });
  assert.deepEqual(chaseExitBody("xyz:NVDA", 1), { coin: "xyz:NVDA", fraction: 1 });
});

test("1-click locked: the close asks with the size and the estimated proceeds, the whole position says it is the whole", () => {
  const share = closeShare(2, 3000, 4, 0.5);
  const ask = closeAsk({ name: "ETH", szi: 2, upnl: 120, sizeText: "1", share });
  assert.equal(ask.title, "Close 50% of ETH");
  assert.equal(ask.sentence, "Sell 1 ETH at market, reduce-only: 50% of the long.");
  assert.equal(ask.estimate, "Estimated proceeds about $3,000 at the mark, +$60.00 of unrealized P&L realized, before fees and slippage. It leaves about $3,000 open.");
  const short = closeAsk({ name: "ETH", szi: -2, upnl: -40, sizeText: "2", share: closeShare(-2, 3000, 4, 1) });
  assert.equal(short.sentence, "Buy 2 ETH at market, reduce-only: the whole short.");
  // (v1.3.1) the buy that closes a short costs money: nothing "proceeds" from it
  assert.equal(short.estimate, "Estimated cost about $6,000 at the mark, -$40.00 of unrealized P&L realized, before fees and slippage.");
  assert.match(closeAsk({ name: "ETH", szi: 2, upnl: null, sizeText: "1", share }).estimate, /^Estimated proceeds about \$3,000 at the mark, before fees/);
  const chase = chaseExitAsk({ name: "ETH", szi: 2, sizeText: "0.5", share: closeShare(2, 3000, 4, 0.25) });
  assert.equal(chase.title, "Chase Exit 25% of ETH");
  assert.equal(chase.sentence, "Sell 0.5 ETH with a reduce-only Smart Maker that follows the best ask: 25% of the long.");
  assert.match(chase.estimate, /^Worth about \$1,500\. It never goes to market: passive: follows the best bid\/ask/);
  assert.match(chaseExitAsk({ name: "ETH", szi: -1, sizeText: "1", share: closeShare(-1, 3000, 4, 1) }).sentence, /^Buy 1 ETH with a reduce-only Smart Maker that follows the best bid: the whole short\.$/);
});

test("the toasts of a close and of a Chase Exit that started", () => {
  assert.equal(closeToast("ETH", 50, "1.0"), "ETH: closing 50% at market (reduce-only IOC), 1.0");
  assert.equal(closeToast("ETH", 100, ""), "ETH: closing 100% at market (reduce-only IOC)");
  assert.equal(chaseExitToast("ETH", 100, { id: 7, size: "2", side: "sell" }), "ETH: CHASE EXIT 100% started - Smart Maker #7 sell 2, reduce-only, follows the best ask (never at market)");
  assert.match(chaseExitToast("ETH", 50, { id: 8, size: "1", side: "buy" }), /follows the best bid/);
});

test("a Chase Exit working on a market is the Smart Maker the state names, until it ends", () => {
  const chases = [
    { id: 3, coin: "ETH", outcome: null },
    { id: 4, coin: "ETH", outcome: { kind: "done" } },
    { id: 5, coin: "BTC", outcome: null },
  ];
  assert.equal(chaseExitWorking(chases, [3], "ETH")?.id, 3);
  assert.equal(chaseExitWorking(chases, [4], "ETH"), null, "an ended one is not working");
  assert.equal(chaseExitWorking(chases, [3], "BTC"), null, "another market");
  assert.equal(chaseExitWorking(chases, [5], "BTC")?.id, 5);
  assert.equal(chaseExitWorking(chases, [], "ETH"), null);
  assert.equal(chaseExitWorking(chases, undefined, "ETH"), null, "an older core names none");
  assert.equal(chaseExitWorking(undefined, [3], "ETH"), null);
  assert.equal(isChaseExit([3, 9], 9), true);
  assert.equal(isChaseExit([3, 9], 4), false);
  assert.equal(isChaseExit(undefined, 3), false);
  assert.equal(isChaseExit([], 3), false);
});
