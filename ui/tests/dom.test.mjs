// The DOM ladder without a browser: the volume recorded from the tape stream, the rows of the
// ladder with the book, the volume and your orders on them, the centre, and what a click or a drop
// on a row means.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLadder, clickAffordance, clickSide, depthTo, ladderGrid, ladderRowCount, nextCenter, oneClickChip, ownByPrice, rowAt, shiftCenter, snapToGrid, rowOrderPx } from "../src/dom.ts";
import { pxDecimals } from "../src/format.ts";
import { fmtClock } from "../src/format.ts";
import { VOLUME_MAX_LEVELS, emptyVolume, volumeAppend, volumeAt, volumeInit, volumeNote } from "../src/volume.ts";

// [time ms, price, size, aggressor]
const print = (t, px, sz, side = "B") => [t, px, sz, side];

// the volume profile

test("volume: built from the prints received, split by the aggressor, with the time it began", () => {
  const profile = volumeInit("ETH", [print(1000, "1650.1", "2", "B"), print(1500, "1650.1", "1.5", "A"), print(2000, "1650.2", "3", "B")]);
  assert.equal(profile.coin, "ETH");
  assert.equal(profile.since, 1000, "the oldest print recorded");
  assert.equal(profile.prints, 3);
  assert.deepEqual(volumeAt(profile, 1650.1), { buy: 2, sell: 1.5 });
  assert.deepEqual(volumeAt(profile, 1650.2), { buy: 3, sell: 0 });
  assert.deepEqual(volumeAt(profile, 1650.3), { buy: 0, sell: 0 }, "nothing printed there");
  assert.deepEqual(volumeAt(null, 1650.1), { buy: 0, sell: 0 });
  // later messages add to it
  const next = volumeAppend(profile, "ETH", [print(2500, "1650.1", "1", "B")]);
  assert.deepEqual(volumeAt(next, 1650.1), { buy: 3, sell: 1.5 });
  assert.equal(next.prints, 4);
  assert.equal(next.since, 1000, "the recording began at the first print, not at the last");
  assert.notEqual(next, profile, "a render that keys on the profile sees the change");
});

test("volume: a message without prints changes nothing; a bad print is skipped, not counted", () => {
  const profile = volumeInit("ETH", [print(1000, "10", "1")]);
  assert.equal(volumeAppend(profile, "ETH", undefined), profile);
  assert.equal(volumeAppend(profile, "ETH", []), profile);
  const same = volumeAppend(profile, "ETH", [print(2000, "x", "1"), print(2000, "10", "0"), print(2000, "-1", "1"), print(2000, "10", "NaN")]);
  assert.equal(same, profile, "nothing usable: the same profile");
  assert.equal(same.prints, 1);
});

test("volume: another market starts a new recording; nothing of the old one is carried over", () => {
  const eth = volumeInit("ETH", [print(1000, "1650", "5")]);
  const btc = volumeAppend(eth, "BTC", [print(3000, "60000", "0.1", "A")]);
  assert.equal(btc.coin, "BTC");
  assert.equal(btc.since, 3000);
  assert.equal(btc.prints, 1);
  assert.deepEqual(volumeAt(btc, 1650), { buy: 0, sell: 0 });
  // a new tape of the same market starts over too: what was heard before it is not claimed
  const again = volumeInit("BTC", [print(9000, "60001", "1")]);
  assert.equal(again.since, 9000);
  assert.equal(again.prints, 1);
  assert.deepEqual(volumeAt(again, 60000), { buy: 0, sell: 0 });
  assert.equal(emptyVolume().since, null);
});

test("volume: the note says when the recording began, and says so when it has heard nothing", () => {
  assert.equal(volumeNote(emptyVolume("ETH")), "no trades received yet");
  assert.equal(volumeNote(null), "no trades received yet");
  const t = Date.UTC(2026, 10, 29, 14, 2, 11);
  assert.equal(volumeNote({ since: t, prints: 87 }), `volume since ${fmtClock(t)} · 87 trades`);
  assert.match(volumeNote({ since: t, prints: 87 }), /^volume since \d\d:\d\d:\d\d · 87 trades$/);
  assert.match(volumeNote({ since: t, prints: 1 }), /· 1 trade$/);
});

test("volume: bounded, and what it drops is the farthest from the latest price", () => {
  const many = [];
  for (let i = 0; i < VOLUME_MAX_LEVELS + 100; i += 1) many.push(print(i, String(1000 + i), "1"));
  // the latest print is at the top of the range: the lowest prices go
  const profile = volumeInit("ETH", many);
  assert.ok(profile.levels.size <= VOLUME_MAX_LEVELS, `${profile.levels.size} levels`);
  assert.ok(profile.levels.has(1000 + VOLUME_MAX_LEVELS + 99), "the price just printed stays");
  assert.ok(!profile.levels.has(1000), "the farthest one is gone");
  assert.equal(profile.prints, VOLUME_MAX_LEVELS + 100, "the count of prints heard is not the count of levels");
});

// your orders by price

const order = (oid, px, sz, is_buy, extra = {}) => ({ oid, px, sz, is_buy, ...extra });

test("own orders: a price level holds the limit orders resting there, never an exchange stop", () => {
  const own = ownByPrice([order(1, "100.5", "2", true, { movable: true }), order(2, "100.5", "3", true), order(3, "101", "1", false), order(4, "99", "1", false, { trigger_px: "99", tpsl: "sl", movable: true })]);
  assert.equal(own.size, 2, "the stop is not a level of the book");
  const level = own.get(100.5);
  assert.deepEqual({ ...level }, { isBuy: true, sz: 5, usd: 502.5, count: 2, moveOid: 1 });
  assert.equal(own.get(101).moveOid, null, "an order an engine manages cannot be dragged");
  assert.equal(own.get(101).isBuy, false);
  // the first order the core can move is the one a drag takes
  assert.equal(ownByPrice([order(7, "5", "1", true), order(8, "5", "1", true, { movable: true })]).get(5).moveOid, 8);
  assert.equal(ownByPrice(undefined).size, 0);
  assert.equal(ownByPrice([order(9, "x", "1", true)]).size, 0);
});

// the rows

const book = {
  bids: [["100.00", "5", 2], ["99.99", "7", 1], ["99.97", "3", 1]],
  asks: [["100.02", "4", 1], ["100.03", "6", 2], ["100.05", "9", 1]],
};

test("grid: the tick of the market at its price, and a price snapped onto it", () => {
  assert.deepEqual(ladderGrid(100.01, 2), { decimals: 2, tick: 0.01 });
  assert.deepEqual(ladderGrid(64.031, 2), { decimals: 3, tick: 0.001 });
  assert.deepEqual(ladderGrid(67000.5, 5), { decimals: 0, tick: 1 });
  const grid = ladderGrid(100.01, 2);
  assert.equal(snapToGrid(100.0149, grid), 100.01);
  assert.equal(snapToGrid(100.016, grid), 100.02);
  assert.equal(snapToGrid(100.1 + 0.2, grid), 100.3, "no floating-point tail");
});

test("ladder: rows of the tick grid around the centre, highest price first, with the book on them", () => {
  const ladder = buildLadder({ book, centerPx: 100.01, count: 9, szDecimals: 2 });
  assert.equal(ladder.rows.length, 9);
  assert.deepEqual(ladder.rows.map((row) => row.px), [100.05, 100.04, 100.03, 100.02, 100.01, 100.0, 99.99, 99.98, 99.97]);
  assert.equal(ladder.bestBid, 100);
  assert.equal(ladder.bestAsk, 100.02);
  assert.equal(ladder.mid, 100.01);
  const at = (px) => ladder.rows.find((row) => row.px === px);
  assert.equal(at(100.0).bid, 5);
  assert.equal(at(100.0).best, "bid");
  assert.equal(at(100.02).ask, 4);
  assert.equal(at(100.02).best, "ask");
  assert.equal(at(100.01).inSpread, true, "between the best bid and the best ask");
  assert.equal(at(100.01).bid + at(100.01).ask, 0, "a price with no level is an empty row, never a gap");
  assert.equal(at(99.98).bid, 0, "no bid at 99.98: the book skips it");
  assert.equal(at(99.97).bid, 3);
  assert.equal(at(100.03).inSpread, false);
  assert.equal(ladder.maxSize, 9, "the largest size on the rows");
  assert.equal(ladder.decimals, 2);
});

test("ladder: the rows are the same grid whatever the count, and an even count gives the odd one below it", () => {
  const nine = buildLadder({ book, centerPx: 100.01, count: 9, szDecimals: 2 });
  const five = buildLadder({ book, centerPx: 100.01, count: 5, szDecimals: 2 });
  assert.deepEqual(five.rows.map((row) => row.px), [100.03, 100.02, 100.01, 100.0, 99.99]);
  assert.equal(buildLadder({ book, centerPx: 100.01, count: 8, szDecimals: 2 }).rows.length, 7);
  assert.equal(buildLadder({ book, centerPx: 100.01, count: 1, szDecimals: 2 }).rows.length, 1);
  assert.ok(nine.rows.length > five.rows.length);
  // no book: rows without sizes, and no spread
  const empty = buildLadder({ book: null, centerPx: 100.01, count: 3, szDecimals: 2 });
  assert.deepEqual(empty.rows.map((row) => [row.bid, row.ask, row.best, row.inSpread]), [[0, 0, null, false], [0, 0, null, false], [0, 0, null, false]]);
  assert.equal(empty.mid, null);
});

test("ladder: the volume traded at a price, your orders and their side land on the row of their price", () => {
  const volume = volumeInit("ETH", [print(1, "100.00", "2", "B"), print(2, "100.00", "1", "A"), print(3, "100.02", "6", "A"), print(4, "100.40", "9", "B")]);
  const own = ownByPrice([order(11, "99.99", "4", true, { movable: true }), order(12, "100.03", "2", false)]);
  const ladder = buildLadder({ book, centerPx: 100.01, count: 9, szDecimals: 2, volume, own });
  const at = (px) => ladder.rows.find((row) => row.px === px);
  assert.deepEqual([at(100.0).buy, at(100.0).sell], [2, 1]);
  assert.deepEqual([at(100.02).buy, at(100.02).sell], [0, 6]);
  assert.equal(ladder.rows.some((row) => row.px === 100.4), false, "a price off the ladder is not on a row");
  assert.equal(ladder.maxVolume, 6);
  assert.equal(at(99.99).own.isBuy, true);
  assert.equal(at(99.99).own.moveOid, 11);
  assert.equal(at(100.03).own.isBuy, false);
  assert.equal(at(100.03).own.moveOid, null);
  assert.equal(at(100.01).own, null);
});

test("ladder: a cheap market's grid carries as many decimals as its tick", () => {
  const cheap = { bids: [["0.1234", "100", 1]], asks: [["0.1236", "80", 1]] };
  const ladder = buildLadder({ book: cheap, centerPx: 0.1235, count: 5, szDecimals: 0 });
  assert.equal(ladder.decimals, 5);
  assert.deepEqual(ladder.rows.map((row) => row.px), [0.12352, 0.12351, 0.1235, 0.12349, 0.12348]);
  const wide = buildLadder({ book: cheap, centerPx: 0.1235, count: 3, szDecimals: 0, pxMax: 6 });
  assert.equal(wide.decimals, 5);
});

// the centre

test("centre: auto follows the mid once it leaves the middle third; manual stays put", () => {
  const grid = ladderGrid(100.01, 2);
  // no centre yet: the ladder starts on the mid
  assert.equal(nextCenter(null, 100.013, grid, 10, true), 100.01);
  assert.equal(nextCenter(null, 100.013, grid, 10, false), 100.01);
  assert.equal(nextCenter(null, null, grid, 10, true), null, "no mid, nothing to centre on");
  // 10 rows each side: the mid may drift 3 ticks before the ladder moves
  assert.equal(nextCenter(100.0, 100.03, grid, 10, true), 100.0, "3 ticks: still inside");
  assert.equal(nextCenter(100.0, 100.04, grid, 10, true), 100.04, "4 ticks: re-centred on the mid");
  assert.equal(nextCenter(100.0, 99.95, grid, 10, true), 99.95);
  // off: it stays however far the mid went
  assert.equal(nextCenter(100.0, 101.5, grid, 10, false), 100.0);
  // a short ladder moves for one tick
  assert.equal(nextCenter(100.0, 100.01, grid, 2, true), 100.0);
  assert.equal(nextCenter(100.0, 100.02, grid, 2, true), 100.02);
  assert.equal(shiftCenter(100.0, 3, grid), 100.03);
  assert.equal(shiftCenter(100.0, -3, grid), 99.97);
});

test("rows: as many as fit, an odd number, never fewer than five", () => {
  assert.equal(ladderRowCount(0), 5);
  assert.equal(ladderRowCount(60), 5);
  assert.equal(ladderRowCount(19 * 5), 5);
  assert.equal(ladderRowCount(19 * 9), 9);
  assert.equal(ladderRowCount(19 * 9 + 18), 9);
  assert.equal(ladderRowCount(19 * 10), 9, "ten fit: nine are drawn, so the centre has a row of its own");
  assert.equal(ladderRowCount(19 * 21), 21);
});

// click and drop

test("click: a bid or lower buys, an ask or higher sells, the spread goes by the mid", () => {
  assert.equal(clickSide(99.99, 100.0, 100.02), "buy");
  assert.equal(clickSide(100.0, 100.0, 100.02), "buy", "the best bid itself");
  assert.equal(clickSide(100.02, 100.0, 100.02), "sell", "the best ask itself");
  assert.equal(clickSide(100.05, 100.0, 100.02), "sell");
  assert.equal(clickSide(100.01, 100.0, 100.02), null, "the exact middle of a two-tick spread is neither");
  assert.equal(clickSide(100.01, 100.0, 100.03), "buy", "below the mid of a wider spread");
  assert.equal(clickSide(100.02, 100.0, 100.03), "sell", "above it");
  assert.equal(clickSide(100.0, null, 100.02), null, "no bid: no side");
  assert.equal(clickSide(100.0, 100.0, null), null);
});

test("drop: the row under the pointer, none above or below the rows", () => {
  assert.equal(rowAt(100, 100, 9), 0);
  assert.equal(rowAt(100 + 19 * 4 + 5, 100, 9), 4);
  assert.equal(rowAt(100 + 19 * 9 - 1, 100, 9), 8);
  assert.equal(rowAt(100 + 19 * 9, 100, 9), null, "below the last row");
  assert.equal(rowAt(99, 100, 9), null, "above the first");
});

// 1-click: the words of its switch and of a row, and the book from the touch to a row

test("1-click chip: locked says so, armed names the size every click sends", () => {
  assert.equal(oneClickChip(false, 100), "1-CLICK OFF");
  assert.equal(oneClickChip(false, 0), "1-CLICK OFF", "the size is not shown while it is locked");
  assert.equal(oneClickChip(true, 100), "1-CLICK ARMED · $100");
  assert.equal(oneClickChip(true, 12.5), "1-CLICK ARMED · $12.5");
  assert.equal(oneClickChip(true, 2500), "1-CLICK ARMED · $2,500");
  assert.equal(oneClickChip(true, 0), "1-CLICK ARMED · no size", "armed without a size: it says so, a click would send nothing");
  assert.equal(oneClickChip(true, Number.NaN), "1-CLICK ARMED · no size");
});

test("what a click on a row would send while 1-click is armed: its side and its size", () => {
  assert.equal(clickAffordance("buy", 100), "BUY $100");
  assert.equal(clickAffordance("sell", 250), "SELL $250");
  assert.equal(clickAffordance(null, 100), null, "the exact middle of the spread is neither");
  assert.equal(clickAffordance("buy", 0), null, "no size: nothing is promised");
  assert.equal(clickAffordance("buy", Number.NaN), null);
});

test("the depth from the touch to a row: coins and dollars resting up to it, its own level included", () => {
  const book = {
    bids: [["100", "2"], ["99.5", "3"], ["99", "5"]],
    asks: [["100.5", "1"], ["101", "4"], ["101.5", "2"]],
  };
  const bid = depthTo(book, 99.5);
  assert.equal(bid.side, "bid");
  assert.equal(bid.sz, 5);
  assert.equal(bid.usd, 100 * 2 + 99.5 * 3);
  assert.equal(bid.levels, 2);
  assert.equal(bid.complete, true, "the row is within the levels the desk holds: nothing is missing from the figure");
  const ask = depthTo(book, 101.5);
  assert.equal(ask.side, "ask");
  assert.equal(ask.sz, 7);
  assert.equal(ask.levels, 3);
  assert.equal(ask.complete, true, "the last level the desk holds");
  assert.equal(depthTo(book, 100).sz, 2, "the touch itself");
  assert.equal(depthTo(book, 100.2), null, "inside the spread there is nothing to trade through");
  assert.equal(depthTo(null, 100), null);
  assert.equal(depthTo({ bids: [], asks: [] }, 100), null);
  assert.equal(depthTo(book, 0), null);
  // a price beyond the last level the desk holds: all of the side it has, and the real figure is larger
  const far = depthTo(book, 90);
  assert.equal(far.sz, 10);
  assert.equal(far.complete, false);
});

// v1.3.1 (look-131, L): a ladder has one tick, the one at its centre. Around 99.99 (a lot of 0.01) the tick is 0.001, and the rows above 100 are
// 100.001 ... 100.009: Hyperliquid takes five significant figures, so none of them is a price there. A click on "100.003" said "SELL at 100.003"
// and the core put the order at 100.01, seven rows away. The click now sends, and the row says, the price the order gets.
test("a row past a change of the number of digits sends the price the exchange takes, away from the other side", () => {
  const ladder = buildLadder({ book: { bids: [["99.985", "5"]], asks: [["99.995", "5"]] }, centerPx: 99.99, count: 41, szDecimals: 2 });
  assert.equal(ladder.tick, 0.001);
  const above = ladder.rows.filter((row) => row.px > 100).map((row) => row.px);
  assert.deepEqual(above.slice(-3), [100.003, 100.002, 100.001], "the ladder does have such rows");
  const takes = (px) => Number(px.toFixed(pxDecimals(px, 2))) === px;
  assert.equal(above.some((px) => !takes(px)), true, "and the exchange does not take them");
  for (const row of ladder.rows) {
    for (const isBuy of [true, false]) {
      const sent = rowOrderPx(row.px, isBuy, 2);
      assert.equal(takes(sent), true, `${row.px} ${isBuy ? "buy" : "sell"}: ${sent} is a price of the exchange`);
      // never toward the other side: a buy is not raised, a sell is not lowered
      assert.ok(isBuy ? sent <= row.px : sent >= row.px, `${row.px} ${isBuy ? "buy" : "sell"}: ${sent}`);
      assert.ok(Math.abs(sent - row.px) < 0.01, `${row.px}: ${sent} is within one tick of the exchange`);
    }
  }
  assert.equal(rowOrderPx(100.003, false, 2), 100.01);
  assert.equal(rowOrderPx(100.003, true, 2), 100);
  assert.equal(rowOrderPx(100.01, false, 2), 100.01, "a row that is a price is sent as it is");
  assert.equal(rowOrderPx(99.987, true, 2), 99.987);
  assert.equal(rowOrderPx(99.987, false, 2), 99.987);
  // a spot pair keeps its eight decimals less the lot
  assert.equal(rowOrderPx(0.123456, true, 2, 8), 0.12345);
  assert.equal(rowOrderPx(0.123456, false, 2, 8), 0.12346);
});
