// The ticket's Limit (src/limitOrder.ts): what a price means, which one is asked about, and what is sent. The core has the same rule about a slip
// (crates/kerf/src/core_market.rs `looks_like_a_slip`): its numbers are read from its source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bestPrice, crossesBook, FAR_PRICE, FAR_SHARE, farPriceWords, gridPrice, limitBody, limitNotice, limitSlip, sizingPrice, slipQuestion, THROUGH_BPS } from "../src/limitOrder.ts";
import { admitEntry, isEntryRoute } from "../src/pressGuard.ts";

const BTC = { bid: 59_939, ask: 59_941, mid: 59_940 };
const words = { szDecimals: 5 };

test("the best price is the person's own side of the book, and the mid of a market whose book is not read", () => {
  assert.equal(bestPrice(true, BTC), 59_939);
  assert.equal(bestPrice(false, BTC), 59_941);
  assert.equal(bestPrice(true, { bid: null, ask: null, mid: 12.5 }), 12.5);
  assert.equal(bestPrice(true, { bid: null, ask: null, mid: null }), null);
});

test("a price between two ticks is the one the core places: a buy down, a sell up, and a price on the grid stays", () => {
  // kPEPE (no decimals of size): LEDGER 263
  assert.equal(gridPrice(false, 0.0039202, 0), 0.003921);
  assert.equal(gridPrice(true, 0.0039202, 0), 0.00392);
  for (const isBuy of [true, false]) {
    for (let n = 3900; n < 4100; n += 1) assert.equal(gridPrice(isBuy, n / 1e6, 0), n / 1e6, `${n} ticks stay`);
    for (let n = 58_000; n < 58_300; n += 1) assert.equal(gridPrice(isBuy, n / 1000, 2), n / 1000, `${n} ticks of 0.001 stay`);
    assert.equal(gridPrice(isBuy, 47060, 5), 47060);
    assert.equal(gridPrice(isBuy, 0, 2), 0);
    assert.equal(gridPrice(isBuy, NaN, 2), 0);
  }
  // the grid is finer below a power of ten: the core reads the level of the price typed
  assert.equal(gridPrice(true, 9.99996, 2), 9.9999);
  assert.equal(gridPrice(false, 9.99996, 2), 10);
  assert.equal(gridPrice(true, 47060.7, 5), 47060);
  assert.equal(gridPrice(false, 47060.2, 5), 47061);
  // below one tick a buy has no price, as in the core
  assert.equal(gridPrice(true, 0.0000004, 0), 0);
  // a spot market: eight decimals less the size's
  assert.equal(gridPrice(false, 0.123456, 2, 8), 0.12346);
});

test("the page rounds a price the way the core does", () => {
  const core = readFileSync(new URL("../../crates/kerf/src/core_market.rs", import.meta.url), "utf8");
  assert.match(core, /px::from_f64\(params\.px\)\.round_dp\(9\),\s*spec\.grid\(\),\s*if is_buy \{ Round::Down \} else \{ Round::Up \}/);
});

test("an order takes at once from the other side's best price on", () => {
  assert.equal(crossesBook(true, 59_940, BTC), false);
  assert.equal(crossesBook(true, 59_941, BTC), true);
  assert.equal(crossesBook(false, 59_940, BTC), false);
  assert.equal(crossesBook(false, 59_939, BTC), true);
  assert.equal(crossesBook(true, 0, BTC), false, "no price");
  assert.equal(crossesBook(true, 70_000, { bid: null, ask: null, mid: 59_940 }), true, "no book read: the mid says it");
  assert.equal(crossesBook(true, 59_000, { bid: null, ask: null, mid: 59_940 }), false);
  assert.equal(crossesBook(true, 70_000, { bid: null, ask: null, mid: null }), false, "no price at all: nothing is claimed");
});

test("a price that looks like a slip is asked about: through the touch by more than a market order goes, or more than 10 % from the market", () => {
  assert.equal(limitSlip(true, 59_939, BTC), null);
  assert.equal(limitSlip(true, 59_941 * 1.0049, BTC), null, "inside the cap of a market order");
  assert.equal(limitSlip(true, 54_000, BTC), null, "9.9 % under it: a bid that waits");
  const digit = limitSlip(true, 5_994, BTC);
  assert.deepEqual([digit.through, digit.above, Math.round(digit.pct)], [false, false, 90]);
  assert.equal(slipQuestion(true, 5_994, digit, words), "That is 90% below the market, $59,940. Check the price for a digit too many or too few.");
  const through = limitSlip(true, 65_000, BTC);
  assert.equal(through.through, true);
  assert.equal(slipQuestion(true, 65_000, through, words), "That is 8.4% above the best ask, $59,941. The order fills at once, at any price up to $65,000.");
  const sell = limitSlip(false, 59_000, BTC);
  assert.equal(slipQuestion(false, 59_000, sell, words), "That is 1.6% below the best bid, $59,939. The order fills at once, at any price down to $59,000.");
  assert.equal(limitSlip(true, 0, BTC), null);
  assert.equal(limitSlip(true, 100, { bid: null, ask: null, mid: null }), null, "nothing to measure it from: the core has its own price");
});

test("while the book of the market is not read, a price through the mid is asked about with the same cap", () => {
  const away = { bid: null, ask: null, mid: 100 };
  const slip = limitSlip(false, 92, away);
  assert.deepEqual([slip.through, slip.noBook, Math.round(slip.pct)], [true, true, 8]);
  assert.equal(slipQuestion(false, 92, slip, { szDecimals: 2 }), "That is 8.0% below the market, $100.00. The order fills at once, at any price down to $92.000.");
  assert.equal(limitSlip(false, 99.6, away), null);
  assert.equal(limitSlip(false, 103, away), null, "it waits on its own side");
});

test("the dollars typed are the most the order trades for: a sell under the market is counted at the market's price", () => {
  assert.equal(sizingPrice(false, 30_000, BTC), 59_939);
  assert.equal(sizingPrice(false, 61_000, BTC), 61_000);
  assert.equal(sizingPrice(true, 61_000, BTC), 61_000, "a buy at its own price, the worst it pays");
  assert.equal(sizingPrice(false, 50, { bid: null, ask: null, mid: 100 }), 100);
  assert.equal(sizingPrice(false, 0, BTC), 0);
});

test("the page and the core ask about the same prices", () => {
  const core = readFileSync(new URL("../../crates/kerf/src/core_market.rs", import.meta.url), "utf8");
  assert.equal(Number(core.match(/const DEFAULT_SLIPPAGE_BPS: f64 = ([\d.]+);/)[1]), THROUGH_BPS);
  assert.equal(Number(core.match(/const FAR_SHARE: f64 = ([\d.]+);/)[1]), FAR_SHARE);
  assert.equal(`${core.match(/pub const FAR_PRICE: &str = "(\w+)";/)[1]}: `, FAR_PRICE);
  assert.equal(farPriceWords("far_price: 5994 is 90.0 % below the market (59940)"), "5994 is 90.0 % below the market (59940).");
  assert.equal(farPriceWords("order must be worth at least $10"), null);
});

test("the body says only what is on, and far_ok after the question alone", () => {
  const order = { coin: "BTC", isBuy: true, px: 59_939, usd: 1000, reduceOnly: false, postOnly: false };
  assert.deepEqual(limitBody(order, false), { coin: "BTC", is_buy: true, px: 59_939, usd: 1000 });
  // coins are sent as they were typed, and nothing says dollars beside them
  assert.deepEqual(limitBody({ ...order, size: 0.005 }, false), { coin: "BTC", is_buy: true, px: 59_939, size: 0.005 });
  assert.deepEqual(limitBody({ ...order, reduceOnly: true, postOnly: true }, true), { coin: "BTC", is_buy: true, px: 59_939, usd: 1000, reduce_only: true, post_only: true, far_ok: true });
});

test("the notice says what was sent, that it takes now, and that no stop goes with it", () => {
  const answer = { side: "buy", size: "0.01668", px: "59939", crosses: false, reduce_only: false };
  assert.equal(limitNotice("BTC", answer, words, false), "Limit order sent: buy 0.01668 BTC at $59,939");
  assert.match(limitNotice("BTC", { ...answer, crosses: true }, words, true), /takes what the book has up to its price now, the rest waits · no stop attached$/);
  assert.match(limitNotice("BTC", { ...answer, side: "sell", reduce_only: true }, words, true), /^Limit order sent: sell .* · reduce-only$/);
});

test("it is an entry of the press guard; the answer to the question is another order than the one refused", () => {
  assert.equal(isEntryRoute("/api/order/limit"), true);
  const order = { coin: "GUARD", isBuy: true, px: 10, usd: 100, reduceOnly: false, postOnly: false };
  const done = admitEntry("/api/order/limit", limitBody(order, false), 1000, false);
  assert.equal(typeof done, "function");
  done(1010);
  assert.equal(typeof admitEntry("/api/order/limit", limitBody(order, true), 1100, false), "function");
});
