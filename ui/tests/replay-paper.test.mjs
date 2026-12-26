import assert from "node:assert/strict";
import { test } from "node:test";
import { atEnd, defaultStart, exitsFromText, fmtUtcStamp, indexAtTime, paperMarketOf, parseReplay, parseUtcStamp, placeContext, replayKey, rewindRun, shownBars, sizeFromText, startProblem, startRun, stepDelayMs, stepRun } from "../src/replay.ts";
import {
  addRung,
  advance,
  balanceOf,
  buyingPower,
  cancelOrder,
  clearExits,
  equityOf,
  fillName,
  moveOrder,
  moveRung,
  newAccount,
  paperFees,
  paperLevels,
  paperMenu,
  placeOrder,
  placeRisk,
  riskLevels,
  riskLines,
  riskPlan,
  setExits,
  setStop,
  summarize,
  unrealizedOf,
} from "../src/replayPaper.ts";

// ETH-like: lots of 0.001, prices of about 100 on a 0.01 tick; taker 5 bps, maker 2 bps
const MIN = 60_000;
const market = { coin: "ETH", szDecimals: 3, pxMaxDecimals: 6, fees: paperFees({ taker_bps: 5, maker_bps: 2 }) };
const TAKER = 0.0005;
const MAKER = 0.0002;

/** the bar that opens `i` minutes after the epoch */
const bar = (i, o, h, l, c = o) => ({ t: i * MIN, o, h, l, c });
/** an order placed at the cursor on bar `i`: it may fill from the bar after it */
const at = (i, last) => ({ from: (i + 1) * MIN, last });
const near = (a, b, digits = 6) => assert.ok(Math.abs(a - b) < 10 ** -digits, `${a} is not ${b}`);

function ok(placed) {
  assert.equal(placed.ok, true, placed.error);
  return placed.account;
}

/** a long of 10 at 100 opened by a market order on bar 1, with the exits given */
function longOf10(exits = null) {
  const placed = ok(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 10, exits }, at(0, 100)));
  return advance(placed, market, bar(1, 100, 101, 99.5, 100.5));
}

test("fees: the exchange's taker and maker rate, and no KERF fee on a replay's manual orders; a maker rate the core did not give is the taker's", () => {
  const fees = paperFees({ taker_bps: 4.5, maker_bps: 1.5, builder_bps: 0.5 });
  near(fees.taker, 0.00045);
  near(fees.maker, 0.00015);
  const same = paperFees({ taker_bps: 4.5, maker_bps: null, builder_bps: 0 });
  assert.equal(same.maker, same.taker);
  assert.deepEqual(paperFees({ taker_bps: Number.NaN, maker_bps: -1 }), { taker: 0, maker: 0 });
});

test("a market order fills at the open of the next bar with the taker fee, never on the bar it was placed on", () => {
  const placed = ok(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 10 }, at(0, 100)));
  assert.equal(placed.orders.length, 1);
  assert.equal(placed.position, null);
  // the bar the order was placed on (and any bar before the next open) fills nothing, and says nothing changed
  assert.equal(advance(placed, market, bar(0, 100, 101, 99)), placed);
  const filled = advance(placed, market, bar(1, 100.2, 101, 99.5, 100.8));
  assert.deepEqual(filled.position, { long: true, size: 10, entry: 100.2, since: MIN });
  assert.equal(filled.orders.length, 0);
  assert.equal(filled.fills.length, 1);
  assert.deepEqual({ kind: filled.fills[0].kind, side: filled.fills[0].side, px: filled.fills[0].px, size: filled.fills[0].size, pnl: filled.fills[0].pnl }, { kind: "market", side: "buy", px: 100.2, size: 10, pnl: null });
  near(filled.fees, 10 * 100.2 * TAKER);
  near(balanceOf(filled), 10_000 - 10 * 100.2 * TAKER);
  near(unrealizedOf(filled, 101), 8);
  near(equityOf(filled, 101), 10_000 - 10 * 100.2 * TAKER + 8);
  // a sell opens a short the same way
  const short = advance(ok(placeOrder(newAccount(), market, { kind: "market", side: "sell", size: 2 }, at(3, 100))), market, bar(4, 99, 100, 98));
  assert.equal(short.position.long, false);
  assert.equal(short.position.entry, 99);
});

test("a limit order fills when a later bar trades through its price, at the limit price with the maker fee", () => {
  const buy = ok(placeOrder(newAccount(), market, { kind: "limit", side: "buy", size: 10, px: 99.5 }, at(0, 100)));
  // the bar stays above the limit: it rests
  assert.equal(advance(buy, market, bar(1, 100, 101, 99.6)), buy);
  // touching it is trading through it
  const touched = advance(buy, market, bar(1, 100, 101, 99.5));
  assert.equal(touched.position.entry, 99.5);
  near(touched.fees, 10 * 99.5 * MAKER);
  assert.equal(touched.fills[0].kind, "limit");
  // a sell limit needs the high
  const sell = ok(placeOrder(newAccount(), market, { kind: "limit", side: "sell", size: 10, px: 100.5 }, at(0, 100)));
  assert.equal(advance(sell, market, bar(1, 100, 100.4, 99)), sell);
  const sold = advance(sell, market, bar(1, 100, 100.5, 99));
  assert.equal(sold.position.long, false);
  assert.equal(sold.position.entry, 100.5);
  // a limit placed before a later bar fills there, not on the bar between
  const later = ok(placeOrder(newAccount(), market, { kind: "limit", side: "buy", size: 10, px: 99 }, at(4, 100)));
  assert.equal(advance(later, market, bar(4, 100, 101, 98)), later, "bar 4 is the bar it was placed on");
  assert.equal(advance(later, market, bar(5, 100, 101, 98)).position.entry, 99);
});

test("a bar that opens beyond a limit fills it at the open, still as a maker", () => {
  const buy = ok(placeOrder(newAccount(), market, { kind: "limit", side: "buy", size: 10, px: 99.5 }, at(0, 100)));
  const gapped = advance(buy, market, bar(1, 98.2, 99, 97.5));
  assert.equal(gapped.position.entry, 98.2);
  near(gapped.fees, 10 * 98.2 * MAKER);
  const sell = ok(placeOrder(newAccount(), market, { kind: "limit", side: "sell", size: 10, px: 100.5 }, at(0, 100)));
  assert.equal(advance(sell, market, bar(1, 101.7, 102, 101)).position.entry, 101.7);
});

test("the stop fills at its price, a bar that opens through it fills at the open, both with the taker fee", () => {
  const held = longOf10({ stop: 95, rungs: [] });
  assert.equal(held.exits.stop, 95);
  // a bar that does not reach it
  assert.equal(advance(held, market, bar(2, 100, 101, 95.01)), held);
  const stopped = advance(held, market, bar(2, 100, 101, 94));
  assert.equal(stopped.position, null);
  assert.deepEqual(stopped.exits, { stop: null, rungs: [] });
  const fill = stopped.fills.at(-1);
  assert.deepEqual({ kind: fill.kind, side: fill.side, px: fill.px, size: fill.size }, { kind: "stop", side: "sell", px: 95, size: 10 });
  near(fill.pnl, -50);
  near(fill.fee, 10 * 95 * TAKER);
  near(stopped.realized, -50);
  // a gap: the market had already left the stop behind
  const gapped = advance(held, market, bar(2, 92, 93, 90));
  assert.equal(gapped.fills.at(-1).px, 92);
  near(gapped.realized, -80);
  // a short's stop is above
  const short = advance(ok(placeOrder(newAccount(), market, { kind: "market", side: "sell", size: 10, exits: { stop: 105, rungs: [] } }, at(0, 100))), market, bar(1, 100, 101, 99));
  const out = advance(short, market, bar(2, 101, 105.5, 100));
  assert.equal(out.fills.at(-1).px, 105);
  assert.equal(out.fills.at(-1).side, "buy");
  near(out.realized, -50);
});

test("a take-profit closes its share at its price, a gap fills at the open, and what is left goes on to the next rung", () => {
  const held = longOf10({ stop: 95, rungs: [{ px: 110, share: 50 }, { px: 120, share: 50 }] });
  // the first rung only
  const half = advance(held, market, bar(2, 105, 112, 104, 111));
  assert.equal(half.position.size, 5);
  assert.deepEqual(half.fills.at(-1), { id: half.fills.at(-1).id, t: 2 * MIN, kind: "tp", side: "sell", size: 5, px: 110, fee: 5 * 110 * TAKER, pnl: 50, rung: 1 });
  assert.deepEqual(half.exits.rungs.map((r) => r.done), [true, false]);
  // the second closes the rest and clears the exits
  const flat = advance(half, market, bar(3, 111, 121, 110));
  assert.equal(flat.position, null);
  assert.equal(flat.fills.at(-1).px, 120);
  assert.equal(flat.fills.at(-1).rung, 2);
  near(flat.realized, 50 + 100);
  assert.deepEqual(flat.exits, { stop: null, rungs: [] });
  // a bar that opens above the first rung fills it at the open (better than its price) and goes on to the second
  const gap = advance(held, market, bar(2, 115, 125, 114));
  assert.deepEqual(gap.fills.slice(-2).map((f) => [f.rung, f.px, f.size]), [[1, 115, 5], [2, 120, 5]]);
  assert.equal(gap.position, null);
});

test("when one bar reaches the stop and a take-profit the stop comes first: the bar cannot show the order", () => {
  const held = longOf10({ stop: 95, rungs: [{ px: 110, share: 100 }] });
  const both = advance(held, market, bar(2, 102, 112, 94));
  assert.equal(both.position, null);
  assert.deepEqual(both.fills.slice(1).map((f) => [f.kind, f.px]), [["stop", 95]]);
  near(both.realized, -50);
  // a short, mirrored
  const short = advance(ok(placeOrder(newAccount(), market, { kind: "market", side: "sell", size: 10, exits: { stop: 105, rungs: [{ px: 90, share: 100 }] } }, at(0, 100))), market, bar(1, 100, 101, 99));
  const mirrored = advance(short, market, bar(2, 98, 106, 89));
  assert.deepEqual(mirrored.fills.slice(1).map((f) => [f.kind, f.px]), [["stop", 105]]);
});

test("the shares of a ladder are cut on the lot as the desk's own ladder is, and the last rung takes what is left", () => {
  // 0.01 of a coin in thirds on a lot of 0.001: 0.003, 0.003, 0.004
  const placed = ok(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 1, exits: { stop: null, rungs: [{ px: 101, share: 33.3 }, { px: 102, share: 33.3 }, { px: 103, share: 33.4 }] } }, at(0, 100)));
  let account = advance(placed, market, bar(1, 100, 100.5, 99.5));
  assert.equal(account.position.size, 1);
  account = advance(account, market, bar(2, 100.5, 103.5, 100));
  assert.deepEqual(account.fills.slice(1).map((f) => f.size), [0.333, 0.333, 0.334]);
  assert.equal(account.position, null);
  near(account.fills.slice(1).reduce((sum, f) => sum + f.size, 0), 1);
});

test("exits are checked before anything rests: the side of the price, four rungs, shares of at most 100%, a lot and $10 a rung", () => {
  const place = (exits, size = 10, side = "buy") => placeOrder(newAccount(), market, { kind: "market", side, size, exits }, at(0, 100));
  assert.match(place({ stop: 101, rungs: [] }).error, /a long's stop must stay below the price \(100\)/);
  assert.match(place({ stop: 99, rungs: [] }, 10, "sell").error, /a short's stop must stay above the price/);
  assert.match(place({ stop: null, rungs: [{ px: 99, share: 50 }] }).error, /rung 1: a long's take-profit must stay above the price/);
  const five = [1, 2, 3, 4, 5].map((n) => ({ px: 100 + n, share: 10 }));
  assert.match(place({ stop: null, rungs: five }).error, /at most 4 rungs \(5 given\)/);
  assert.match(place({ stop: null, rungs: [{ px: 101, share: 60 }, { px: 102, share: 50 }] }).error, /add up to 110%/);
  assert.match(place({ stop: null, rungs: [{ px: 101, share: 0 }] }).error, /rung 1: the share must be above 0/);
  // 10% of 0.2 is 0.02: a lot, but $2 is under the exchange's minimum for a rung that is not the whole position
  assert.match(place({ stop: null, rungs: [{ px: 101, share: 10 }, { px: 102, share: 90 }] }, 0.2).error, /rung 1: .* worth \$2.02: Hyperliquid refuses orders under \$10/);
  // half a percent of 0.12 is under a lot
  assert.match(place({ stop: null, rungs: [{ px: 101, share: 0.5 }] }, 0.12).error, /rung 1: 0.5% of 0.12 is less than one lot \(0.001\)/);
  assert.equal(place({ stop: 95, rungs: [{ px: 101, share: 50 }, { px: 102, share: 50 }] }).ok, true);
  // prices are put on the market's grid: three decimals below 100, two from there
  const grid = ok(place({ stop: 95.0004, rungs: [{ px: 110.126, share: 100 }] }));
  assert.equal(grid.orders[0].exits.stop, 95);
  assert.equal(grid.orders[0].exits.rungs[0].px, 110.13);
});

test("what an order may be: a lot, $10, a price for a limit, what the equity carries at 20x", () => {
  const place = (request) => placeOrder(newAccount(), market, request, at(0, 100));
  assert.match(place({ kind: "market", side: "buy", size: 0 }).error, /enter a size/);
  assert.match(place({ kind: "market", side: "buy", size: 0.0004 }).error, /under one lot \(0.001\)/);
  assert.match(place({ kind: "market", side: "buy", size: 0.05 }).error, /worth \$5: Hyperliquid refuses orders under \$10/);
  assert.match(place({ kind: "limit", side: "buy", size: 1 }).error, /enter the price of the limit order/);
  assert.match(place({ kind: "limit", side: "buy", size: 1, px: 0 }).error, /enter the price/);
  assert.equal(place({ kind: "market", side: "buy", size: 2000 }).ok, true, "$200,000 is 20x of $10,000");
  assert.match(place({ kind: "market", side: "buy", size: 2100 }).error, /more than the account carries: its equity of \$10,000 at 20x allows \$200,000/);
  assert.equal(buyingPower(newAccount(500), 100), 10_000);
  // the size is cut to the lot, not rounded up
  const cut = ok(place({ kind: "market", side: "buy", size: 1.23456 }));
  assert.equal(cut.orders[0].size, 1.234);
  assert.match(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 1 }, { from: MIN, last: 0 }).error, /no price yet/);
});

test("a spot pair has no leverage and no short: the account holds what it paid for and sells only that", () => {
  const spot = { ...market, spot: true };
  assert.match(placeOrder(newAccount(), spot, { kind: "market", side: "sell", size: 1 }, at(0, 100)).error, /a spot pair has no short/);
  // $10,000 buys $10,000 of it, not $200,000
  assert.equal(placeOrder(newAccount(), spot, { kind: "market", side: "buy", size: 100 }, at(0, 100)).ok, true);
  assert.match(placeOrder(newAccount(), spot, { kind: "market", side: "buy", size: 101 }, at(0, 100)).error, /with no leverage allows \$10,000/);
  assert.equal(buyingPower(newAccount(500), 100, true), 500);
  assert.equal(buyingPower(newAccount(500), 100), 10_000);
  // what is held can be sold, and no more
  const held = advance(ok(placeOrder(newAccount(), spot, { kind: "market", side: "buy", size: 10 }, at(0, 100))), spot, bar(1, 100, 101, 99));
  assert.equal(placeOrder(held, spot, { kind: "market", side: "sell", size: 10 }, at(1, 100)).ok, true);
  assert.match(placeOrder(held, spot, { kind: "market", side: "sell", size: 11 }, at(1, 100)).error, /a spot pair has no short/);
  // the replay hands the account the market's kind
  assert.equal(paperMarketOf(parseReplay(answer(10, { market: { ...answer(10).market, spot: true } }), "1m"), 2, 8).spot, true);
  assert.equal(paperMarketOf(parseReplay(answer(10), "1m"), 3, 6).spot, false);
});

test("reduce only: only against a position, never more than it, and dropped once it is gone", () => {
  const long = longOf10({ stop: 95, rungs: [] });
  assert.match(placeOrder(newAccount(), market, { kind: "limit", side: "sell", size: 1, px: 105, reduceOnly: true }, at(0, 100)).error, /no long position to reduce/);
  assert.match(placeOrder(long, market, { kind: "limit", side: "buy", size: 1, px: 99, reduceOnly: true }, at(1, 100)).error, /no short position to reduce/);
  assert.match(placeOrder(long, market, { kind: "limit", side: "sell", size: 11, px: 105, reduceOnly: true }, at(1, 100)).error, /the position is 10, the order 11/);
  const resting = ok(placeOrder(long, market, { kind: "limit", side: "sell", size: 4, px: 105, reduceOnly: true }, at(1, 100)));
  const part = advance(resting, market, bar(2, 104, 105.5, 103));
  assert.equal(part.position.size, 6);
  assert.equal(part.fills.at(-1).px, 105);
  assert.equal(part.fills.at(-1).kind, "limit");
  near(part.fills.at(-1).pnl, 20);
  // the stop closes the position first: the order has nothing left to reduce and goes
  const stopped = advance(resting, market, bar(2, 100, 106, 94));
  assert.equal(stopped.position, null);
  assert.equal(stopped.orders.length, 0);
  assert.equal(stopped.fills.filter((f) => f.kind === "limit").length, 0, "the stop came first, so the order did not fill");
});

test("an order against the position closes it, and what is more turns it over", () => {
  const long = longOf10();
  const flipped = advance(ok(placeOrder(long, market, { kind: "market", side: "sell", size: 25 }, at(1, 100))), market, bar(2, 102, 103, 101));
  assert.deepEqual({ long: flipped.position.long, size: flipped.position.size, entry: flipped.position.entry }, { long: false, size: 15, entry: 102 });
  const fill = flipped.fills.at(-1);
  near(fill.pnl, (102 - 100.0) * 10, 6);
  assert.equal(fill.size, 25);
  near(fill.fee, 25 * 102 * TAKER);
  // an order on the position's side adds to it at the average
  const more = advance(ok(placeOrder(long, market, { kind: "market", side: "buy", size: 10 }, at(1, 100))), market, bar(2, 110, 111, 109));
  near(more.position.entry, 105);
  assert.equal(more.position.size, 20);
});

test("exits that go with a market entry work from its own bar; those of a limit entry too, but its take-profits wait for the next bar", () => {
  // a market entry at the open, stopped inside the same bar
  const market1 = ok(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 10, exits: { stop: 95, rungs: [] } }, at(0, 100)));
  const same = advance(market1, market, bar(1, 100, 101, 94, 96));
  assert.equal(same.position, null);
  assert.deepEqual(same.fills.map((f) => f.kind), ["market", "stop"]);
  // a limit entry: the bar trades down through it, then the stop is reached after the fill
  const limit = ok(placeOrder(newAccount(), market, { kind: "limit", side: "buy", size: 10, px: 99, exits: { stop: 95, rungs: [{ px: 105, share: 100 }] } }, at(0, 100)));
  const out = advance(limit, market, bar(1, 100, 100.5, 94));
  assert.deepEqual(out.fills.map((f) => [f.kind, f.px]), [["limit", 99], ["stop", 95]]);
  // a bar that fills the limit and reaches the take-profit shows no order: the rung waits
  const wait = advance(limit, market, bar(1, 100, 106, 98.9, 105));
  assert.equal(wait.fills.length, 1);
  assert.equal(wait.position.size, 10);
  assert.deepEqual(wait.exits, { stop: 95, rungs: [{ px: 105, share: 100, done: false }] });
  // the next bar opens through it: filled at the open
  const next = advance(wait, market, bar(2, 105.5, 106, 105));
  assert.deepEqual(next.fills.slice(1).map((f) => [f.kind, f.px]), [["tp", 105.5]]);
});

test("the position is liquidated where its equity is gone, and the account is then worth nothing, not less", () => {
  const big = ok(placeOrder(newAccount(), market, { kind: "market", side: "buy", size: 1900 }, at(0, 100)));
  const open = advance(big, market, bar(1, 100, 100.5, 99.5));
  const liq = 100 - balanceOf(open) / 1900;
  const gone = advance(open, market, bar(2, 99, 99.2, 94));
  assert.equal(gone.position, null);
  const fill = gone.fills.at(-1);
  assert.equal(fill.kind, "liquidation");
  near(fill.px, liq);
  assert.equal(fill.fee, 0);
  near(equityOf(gone, 94), 0, 6);
  assert.equal(fillName(fill), "LIQUIDATED");
  // a bar that stays above it changes nothing
  assert.equal(advance(open, market, bar(2, 99, 99.2, liq + 0.01)), open);
});

test("a position is summarized at the price: balance, equity, PnL, fees, return", () => {
  const held = longOf10();
  const s = summarize(held, 102);
  near(s.unrealized, 20);
  near(s.fees, 0.5);
  near(s.balance, 10_000 - 0.5);
  near(s.equity, 10_000 - 0.5 + 20);
  near(s.returnPct, ((10_000 - 0.5 + 20) / 10_000 - 1) * 100);
  near(s.notional, 1020);
  assert.equal(summarize(newAccount(2500), 100).returnPct, 0);
});

test("exits of the open position are set, moved and cleared, checked against the price now; orders are moved and canceled", () => {
  const held = longOf10();
  const ctx = at(1, 100.5);
  assert.match(setExits(newAccount(), market, { stop: 95, rungs: [] }, ctx).error, /there is no position/);
  assert.match(setExits(held, market, { stop: 101, rungs: [] }, ctx).error, /a long's stop must stay below the price/);
  const armed = ok(setExits(held, market, { stop: 95, rungs: [{ px: 110, share: 60 }, { px: 120, share: 40 }] }, ctx));
  assert.equal(armed.exits.stop, 95);
  assert.equal(armed.exits.rungs.length, 2);
  assert.equal(ok(setStop(armed, market, 96.5, ctx)).exits.stop, 96.5);
  assert.match(setStop(armed, market, 101, ctx).error, /below the price/);
  assert.match(setStop(newAccount(), market, 95, ctx).error, /no position to put a stop on/);
  // a stop where there was none; the ladder is left as it is
  const bare = ok(setExits(held, market, { stop: null, rungs: [{ px: 110, share: 100 }] }, ctx));
  assert.deepEqual(ok(setStop(bare, market, 94, ctx)).exits, { stop: 94, rungs: [{ px: 110, share: 100, done: false }] });
  // a rung added takes the share the others leave, four at most
  const added = ok(addRung(ok(setExits(held, market, { stop: null, rungs: [{ px: 110, share: 70 }] }, ctx)), market, 120, ctx));
  assert.deepEqual(added.exits.rungs.map((r) => [r.px, r.share]), [[110, 70], [120, 30]]);
  assert.match(addRung(added, market, 130, ctx).error, /shares already add up to 100%/);
  const four = ok(setExits(held, market, { stop: null, rungs: [105, 110, 115, 120].map((px) => ({ px, share: 20 })) }, ctx));
  assert.match(addRung(four, market, 130, ctx).error, /at most 4 rungs/);
  assert.match(addRung(newAccount(), market, 130, ctx).error, /no position/);
  assert.match(addRung(ok(setExits(held, market, { stop: null, rungs: [{ px: 110, share: 10 }] }, ctx)), market, 99, ctx).error, /take-profit must stay above the price/);
  assert.equal(ok(moveRung(armed, market, 1, 125, ctx)).exits.rungs[1].px, 125);
  assert.match(moveRung(armed, market, 1, 99, ctx).error, /take-profit must stay above/);
  assert.match(moveRung(armed, market, 5, 125, ctx).error, /no longer there/);
  assert.deepEqual(clearExits(armed).exits, { stop: null, rungs: [] });
  // a rung that has filled cannot be moved
  const half = advance(armed, market, bar(2, 105, 111, 104));
  assert.match(moveRung(half, market, 0, 112, at(2, 111)).error, /no longer there/);
  // a resting limit order
  const resting = ok(placeOrder(newAccount(), market, { kind: "limit", side: "buy", size: 1, px: 99, exits: { stop: 95, rungs: [] } }, at(0, 100)));
  const id = resting.orders[0].id;
  assert.equal(ok(moveOrder(resting, market, id, 98)).orders[0].px, 98);
  assert.match(moveOrder(resting, market, id, 94).error, /a long's stop must stay below the price \(94\)/);
  assert.match(moveOrder(resting, market, 99, 98).error, /no longer there/);
  assert.equal(cancelOrder(resting, id).orders.length, 0);
  assert.equal(cancelOrder(resting, 99), resting);
});

test("the paper account's lines on the chart: the position, its exits, the resting orders, each dragged by its own kind", () => {
  const held = ok(setExits(longOf10(), market, { stop: 95, rungs: [{ px: 110, share: 50 }, { px: 120, share: 50 }] }, at(1, 100.5)));
  const resting = ok(placeOrder(held, market, { kind: "limit", side: "buy", size: 1, px: 98, exits: { stop: 94, rungs: [{ px: 104, share: 100 }] } }, at(1, 100.5)));
  const levels = paperLevels(resting, 3);
  assert.deepEqual(
    levels.map((l) => [l.label, l.tone, l.px, l.move?.kind ?? null]),
    [
      ["ENTRY LONG", "entry", 100, null],
      ["SL", "sl", 95, "paper_stop"],
      ["TP1 50%", "tp", 110, "paper_tp"],
      ["TP2 50%", "tp", 120, "paper_tp"],
      ["BUY 1", "buy", 98, "paper_limit"],
      ["SL on order", "sl", 94, null],
      ["TP1 on order", "tp", 104, null],
    ],
  );
  assert.deepEqual(levels[1].move, { kind: "paper_stop", oid: 0, long: true, entry: 100, szi: 10 });
  assert.deepEqual(levels[3].move, { kind: "paper_tp", oid: 1, long: true, entry: 100, szi: 5 });
  assert.equal(levels[4].move.oid, resting.orders[0].id);
  assert.deepEqual(paperLevels(newAccount(), 3), []);
});

test("risk and reward: the size for a risk in dollars or in percent of the balance, the R multiple, the fees", () => {
  const input = { entry: 100, stop: 98, target: 106, mode: "usd", amount: 100, balance: 10_000, entryKind: "limit" };
  const plan = riskPlan(input, market);
  assert.equal(plan.buy, true);
  assert.equal(plan.size, 50);
  near(plan.riskUsd, 100);
  near(plan.rewardUsd, 300);
  near(plan.r, 3);
  near(plan.notional, 5000);
  near(plan.feesUsd, 50 * 100 * MAKER + 50 * 98 * TAKER);
  assert.deepEqual(riskPlan({ ...input, mode: "pct", amount: 1 }, market), plan, "1% of $10,000 is $100");
  // a market entry pays the taker fee on the way in
  near(riskPlan({ ...input, entryKind: "market" }, market).feesUsd, 50 * 100 * TAKER + 50 * 98 * TAKER);
  // a short is read from the lines
  const short = riskPlan({ ...input, entry: 100, stop: 102, target: 94 }, market);
  assert.equal(short.buy, false);
  near(short.r, 3);
  // the size is cut to the lot, so the risk never goes above what was asked
  const cut = riskPlan({ ...input, stop: 99.3, amount: 100 }, market);
  assert.equal(cut.size, 142.857);
  assert.ok(cut.riskUsd <= 100);
  assert.match(riskPlan({ ...input, stop: 101 }, market), /opposite sides of the entry/);
  assert.match(riskPlan({ ...input, amount: 0 }, market), /enter the risk in dollars/);
  assert.match(riskPlan({ ...input, mode: "pct", amount: 0 }, market), /percent of the balance/);
  assert.match(riskPlan({ ...input, entry: 0 }, market), /enter the entry, the stop and the target/);
  assert.match(riskPlan({ ...input, amount: 0.001 }, market), /less than one lot/);
  assert.deepEqual(riskLines(100, true, market), { entry: 100, stop: 99, target: 102 });
  assert.deepEqual(riskLines(100, false, market), { entry: 100, stop: 101, target: 98 });
  // the lines say what they risk and win
  assert.deepEqual(riskLevels(input, plan).map((l) => [l.label, l.tone, l.move.kind]), [
    ["R:R ENTRY 50", "entry", "rr_entry"],
    ["R:R STOP -$100.00", "sl", "rr_stop"],
    ["R:R TARGET +$300.00 3.00R", "tp", "rr_target"],
  ]);
  assert.deepEqual(riskLevels({ ...input, stop: 101 }, "x").map((l) => l.label), ["R:R ENTRY", "R:R STOP", "R:R TARGET"]);
});

test("Place turns the R:R lines into a limit (or market) entry with the stop and the target, and the fills follow the lines", () => {
  const input = { entry: 99, stop: 97, target: 105, mode: "usd", amount: 100, balance: 10_000, entryKind: "limit" };
  const placed = ok(placeRisk(newAccount(), market, input, at(0, 100)));
  const order = placed.orders[0];
  assert.deepEqual({ kind: order.kind, side: order.side, size: order.size, px: order.px }, { kind: "limit", side: "buy", size: 50, px: 99 });
  assert.deepEqual(order.exits, { stop: 97, rungs: [{ px: 105, share: 100, done: false }] });
  // the limit fills, then the target
  let account = advance(placed, market, bar(1, 100, 101, 98.5));
  assert.equal(account.position.entry, 99);
  account = advance(account, market, bar(2, 101, 105.5, 100));
  assert.equal(account.position, null);
  near(account.realized, 50 * 6);
  const asMarket = ok(placeRisk(newAccount(), market, { ...input, entryKind: "market" }, at(0, 100)));
  assert.equal(asMarket.orders[0].kind, "market");
  assert.equal(asMarket.orders[0].px, null);
  assert.match(placeRisk(newAccount(), market, { ...input, stop: 101 }, at(0, 100)).error, /opposite sides/);
  // a risk the account cannot carry is refused with the account's own words
  assert.match(placeRisk(newAccount(100), market, { ...input, balance: 100, amount: 100 }, at(0, 100)).error, /more than the account carries/);
});

test("the chart's menu: limits at the price, stop and take-profit only on a position and on the right side of the price", () => {
  const flat = paperMenu(newAccount(), 99, "99.00", 100);
  assert.deepEqual(flat.map((i) => [i.action, i.enabled]), [["paper-buy-limit", true], ["paper-sell-limit", true], ["paper-stop", false], ["paper-tp", false], ["paper-rr-long", true], ["paper-rr-short", true]]);
  assert.equal(flat[2].why, "there is no position");
  const long = paperMenu(longOf10(), 95, "95.00", 100);
  assert.equal(long[2].enabled, true);
  assert.equal(long[3].enabled, false);
  assert.match(long[3].why, /long's take-profit goes above/);
  assert.match(paperMenu(longOf10(), 105, "105.00", 100)[2].why, /long's stop goes below/);
  assert.equal(flat[0].detail, "Replay Paper, fills from the replayed bars");
});

// ---------------------------------------------------------------------------------------------
// the replay: bars, cursor, stamps, keys

function answer(n, extra = {}) {
  const time = Array.from({ length: n }, (_, i) => i * MIN);
  const px = (i) => 100 + i;
  return {
    time,
    open: time.map((_, i) => px(i)),
    high: time.map((_, i) => px(i) + 2),
    low: time.map((_, i) => px(i) - 2),
    close: time.map((_, i) => px(i) + 1),
    volume: time.map(() => 5),
    market: { coin: "ETH", name: "ETH", interval: "1m", spot: false, taker_bps: 5, maker_bps: 2, builder_bps: 0, fees_source: "account", recorded: { intervals: [[2 * MIN, 4 * MIN]], flow_bars: 2, context_bars: 2, dropped: 0 } },
    closed: n - 1,
    ...extra,
  };
}

test("the bars of the answer: only the closed ones, a bar with a hole is left out, the fees and the recording come with them", () => {
  const data = parseReplay(answer(10), "1m");
  assert.equal(typeof data, "object");
  assert.equal(data.bars.length, 9, "the forming bar is not replayed");
  assert.deepEqual(data.bars[0], { t: 0, o: 100, h: 102, l: 98, c: 101, v: 5, n: 0 });
  assert.equal(data.barMs, MIN);
  near(data.fees.taker, 0.0005);
  near(data.fees.maker, 0.0002);
  assert.deepEqual(data.recorded, [[2 * MIN, 4 * MIN]]);
  assert.equal(data.feesSource, "account");
  const holey = answer(8);
  holey.open[3] = null;
  holey.volume[4] = null;
  const parsed = parseReplay(holey, "1m");
  assert.deepEqual(parsed.bars.map((b) => b.t / MIN), [0, 1, 2, 4, 5, 6]);
  assert.equal(parsed.bars.find((b) => b.t === 4 * MIN).v, 0);
  assert.equal(parseReplay(answer(3), "1m"), "Hyperliquid gave too few closed bars of this market to replay");
  assert.equal(parseReplay({ ...answer(10), closed: 0 }, "1m"), "Hyperliquid gave too few closed bars of this market to replay");
  assert.equal(typeof parseReplay({ ...answer(10), market: { ...answer(10).market, recorded: null } }, "1m"), "object");
});

test("the cursor: the chart shows the bars up to it and no more, a step tells the next bar to the account, the start is kept to go back to", () => {
  const data = parseReplay(answer(20), "1m");
  assert.equal(defaultStart(500), 400);
  assert.equal(defaultStart(5), 3);
  assert.equal(defaultStart(3), 1);
  const paper = paperMarketOf(data, 3, 6);
  let run = startRun(10, 10_000);
  assert.equal(shownBars(data, run, false).length, 11);
  assert.equal(shownBars(data, run, false).at(-1).t, 10 * MIN, "nothing after the cursor");
  assert.equal(shownBars(data, run, true).length, data.bars.length, "a start being picked sees them all");
  // an order at the cursor fills on the next bar
  const ctx = placeContext(data, run);
  assert.deepEqual(ctx, { from: 11 * MIN, last: data.bars[10].c });
  run = { ...run, account: ok(placeOrder(run.account, paper, { kind: "market", side: "buy", size: 10 }, ctx)) };
  run = stepRun(data, paper, run);
  assert.equal(run.cursor, 11);
  assert.equal(shownBars(data, run, false).length, 12);
  assert.equal(run.account.position.entry, data.bars[11].o);
  // and back to the start the account starts over with its balance
  const back = rewindRun(run, 5000);
  assert.deepEqual([back.start, back.cursor, back.account.start, back.account.fills.length], [10, 10, 5000, 0]);
  // the end of the history: the same run comes back
  let end = startRun(data.bars.length - 2, 10_000);
  assert.equal(atEnd(data, end), false);
  end = stepRun(data, paper, end);
  assert.equal(atEnd(data, end), true);
  assert.equal(stepRun(data, paper, end), end);
});

test("a time is found in the bars: the bar it falls in, nothing before the first or after the last", () => {
  const data = parseReplay(answer(10), "1m");
  assert.equal(indexAtTime(data.bars, 0, MIN), 0);
  assert.equal(indexAtTime(data.bars, 3 * MIN + 59_999, MIN), 3);
  assert.equal(indexAtTime(data.bars, 4 * MIN, MIN), 4);
  assert.equal(indexAtTime(data.bars, -1, MIN), null);
  assert.equal(indexAtTime(data.bars, 9 * MIN, MIN), null, "9 bars were loaded: 0 to 8");
  assert.equal(indexAtTime(data.bars, Number.NaN, MIN), null);
  assert.equal(indexAtTime([], 0, MIN), null);
});

test("a start typed in UTC: the forms it takes, what it is not, and where it falls against the bars", () => {
  const ms = Date.UTC(2026, 10, 28, 14, 30);
  assert.equal(parseUtcStamp("2026-11-28 14:30"), ms);
  assert.equal(parseUtcStamp(" 2026-11-28T14:30Z "), ms);
  assert.equal(parseUtcStamp("2026-11-28 14:30 UTC"), ms);
  assert.equal(parseUtcStamp("2026-11-28 14:30:15"), ms + 15_000);
  assert.equal(parseUtcStamp("2026-11-28"), Date.UTC(2026, 10, 28));
  assert.equal(parseUtcStamp("2026-02-30 10:00"), null, "no such day");
  assert.equal(parseUtcStamp("2026-11-28 24:00"), null);
  assert.equal(parseUtcStamp("2026-11-28 14:75"), null);
  assert.equal(parseUtcStamp("yesterday"), null);
  assert.equal(parseUtcStamp(""), null);
  assert.equal(fmtUtcStamp(ms), "2026-11-28 14:30");
  const data = parseReplay({ ...answer(10), time: Array.from({ length: 10 }, (_, i) => ms + i * MIN) }, "1m");
  assert.equal(startProblem(data, "2026-11-28 14:33"), null);
  assert.match(startProblem(data, "2026-11-28 14:00"), /the loaded bars start at 2026-11-28 14:30 UTC/);
  assert.match(startProblem(data, "2026-11-28 15:00"), /the loaded bars end at 2026-11-28 14:39 UTC/);
  assert.match(startProblem(data, "soon"), /type a UTC date and time as 2026-11-28 14:30/);
});

test("the form: exits and sizes as typed, a blank field is nothing, a half-filled one is named, dollars become coins on the lot", () => {
  assert.deepEqual(exitsFromText("", [{ px: "", share: "" }]), { stop: null, rungs: [] });
  assert.deepEqual(exitsFromText(" 95.5 ", [{ px: "110", share: "50" }, { px: "", share: "" }, { px: "120", share: "50" }]), { stop: 95.5, rungs: [{ px: 110, share: 50 }, { px: 120, share: 50 }] });
  assert.equal(exitsFromText("abc", []), "the stop price must be a number above zero");
  assert.equal(exitsFromText("-1", []), "the stop price must be a number above zero");
  assert.equal(exitsFromText("", [{ px: "110", share: "" }]), "rung 1: give its price and its share of the position");
  assert.equal(exitsFromText("", [{ px: "", share: "10" }]), "rung 1: give its price and its share of the position");
  assert.equal(exitsFromText("", [{ px: "110", share: "50" }, { px: "x", share: "50" }]), "rung 2: the price must be a number above zero");
  assert.equal(exitsFromText("", [{ px: "110", share: "0" }]), "rung 1: the share must be a number above zero");
  // $1,000 at 100 is 10 coins; at 128.00 $10 is 0.079 (one lot over, not 0.078 = $9.98), as the desk's forms size it
  assert.equal(sizeFromText("usd", "1000", 100, 3), 10);
  assert.equal(sizeFromText("usd", "10", 128, 3), 0.079);
  assert.equal(sizeFromText("coin", "1.23456", 100, 3), 1.234);
  assert.equal(sizeFromText("usd", "", 100, 3), "enter the size in dollars");
  assert.equal(sizeFromText("coin", "0", 100, 3), "enter the size in coins");
  assert.equal(sizeFromText("coin", "0.0004", 100, 3), "the size is under one lot (0.001)");
});

test("the account is never changed in place: the one given stays as it was after orders, bars and exits", () => {
  const frozen = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const inner of Object.values(value)) frozen(inner);
    }
    return value;
  };
  let account = frozen(newAccount());
  account = frozen(ok(placeOrder(account, market, { kind: "market", side: "buy", size: 10, exits: { stop: 95, rungs: [{ px: 110, share: 100 }] } }, at(0, 100))));
  account = frozen(ok(placeOrder(account, market, { kind: "limit", side: "buy", size: 1, px: 90 }, at(0, 100))));
  // none of these throws on a frozen account
  account = frozen(advance(account, market, bar(1, 100, 101, 99)));
  account = frozen(advance(account, market, bar(2, 101, 111, 100)));
  account = frozen(clearExits(account));
  assert.equal(account.fills.length, 2, "the market order, then the take-profit");
  assert.equal(account.orders.length, 1);
});

test("keys on the replaying chart: Space plays and pauses, the right arrow goes one bar, nothing in a field or with a modifier", () => {
  assert.equal(replayKey({ key: " " }), "toggle");
  assert.equal(replayKey({ key: "ArrowRight" }), "step");
  assert.equal(replayKey({ key: "ArrowLeft" }), null);
  assert.equal(replayKey({ key: " ", targetTag: "INPUT" }), null);
  assert.equal(replayKey({ key: " ", targetTag: "button" }), null, "Space is the button's own");
  assert.equal(replayKey({ key: "ArrowRight", targetTag: "SELECT" }), null);
  assert.equal(replayKey({ key: "ArrowRight", ctrlKey: true }), null);
  assert.equal(replayKey({ key: " ", shiftKey: true }), null);
  assert.equal(replayKey({ key: " ", targetTag: "DIV" }), "toggle");
  assert.equal(stepDelayMs(1), 1000);
  assert.equal(stepDelayMs(20), 50);
  assert.equal(stepDelayMs(0), 1000);
});
