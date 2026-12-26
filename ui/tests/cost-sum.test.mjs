// v1.3.1 (look-131, L-18): "costs $0.13" over "Hyperliquid fee $0.15" read as a mistake. The figures were right: a cost is counted from the
// middle of the book, and a Smart Maker rests half the spread better than the middle. The hint of the card shows the sum: the fee, half the
// spread saved or paid, a price move if the estimate has one, and the total. Here: the parts are the fields the card's figure is made of, and
// what is written adds up to the figure on the card, to its last decimal, for a range of sizes, spreads and both sides.
import assert from "node:assert/strict";
import { test } from "node:test";
import { costSum, costSumText, costUsdText, ticketWays } from "../src/leanTicket.ts";

const RATES = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };

/** The numbers of a hint, in the order they are written. */
const numbers = (text) => [...text.matchAll(/([+-]?)\$([\d,]+\.\d+)/g)].map((m) => (m[1] === "-" ? -1 : 1) * Number(m[2].replace(/,/g, "")));

test("a Smart Maker: the fee less half the spread it saves; a market order: the fee and half the spread", () => {
  // $1,000 of a market at 60,000 with a spread of 2: half of it is 1 a coin, 0.0167 coins
  const size = 1000 / 60_000;
  const book = { mid: 60_000, maker_px: 59_999, sweep_vwap: 60_001 };
  const all = ticketWays({ isBuy: true, size, rates: RATES, book, urgency: "normal" });
  const maker = costSum(all.smartMaker, book, size, all.taker.feesUsd);
  const makerText = costSumText(maker, "smart_maker");
  assert.equal(makerText, "Fee $0.15, half the spread saved -$0.02, total $0.13");
  const taker = costSum(all.taker, book, size, all.taker.feesUsd);
  assert.equal(costSumText(taker, "taker"), "Fee $0.45, half the spread +$0.02, total $0.47");
  // the total is the card's figure, written by the same function
  assert.equal(`$${Math.abs(numbers(makerText).at(-1)).toFixed(2)}`, costUsdText(Math.abs(all.smartMaker.usd)));
  assert.equal(`$${Math.abs(numbers(costSumText(taker, "taker")).at(-1)).toFixed(2)}`, costUsdText(Math.abs(all.taker.usd)));
});

test("a market order that walks the book past its best price: that part is a line of its own, and the lines add up", () => {
  const size = 5;
  const book = { mid: 100, maker_px: 99.99, sweep_vwap: 100.05 };
  const all = ticketWays({ isBuy: true, size, rates: RATES, book, urgency: "normal" });
  const sum = costSum(all.taker, book, size, all.taker.feesUsd);
  const text = costSumText(sum, "taker");
  assert.equal(text, "Fee $0.23, half the spread +$0.05\nThe book past its best price +$0.20\nTotal $0.48");
  assert.equal(sum.fee + sum.half + sum.move, sum.total);
  assert.equal(costUsdText(all.taker.usd), "$0.48");
});

test("whatever the size, the spread and the side: the parts are the card's fields, and what is written adds up to the figure on the card", () => {
  let seen = 0;
  for (const isBuy of [true, false]) {
    for (const mid of [0.0123, 1.5, 64.2, 3_100, 60_000]) {
      for (const spreadBps of [0.1, 1, 4, 25]) {
        for (const usd of [12, 100, 1_000, 25_000, 400_000]) {
          for (const depthBps of [0, 0.5, 6]) {
            for (const urgency of ["passive", "normal", "urgent", "now"]) {
              const half = (mid * spreadBps) / 20_000;
              const side = isBuy ? 1 : -1;
              const book = { mid, maker_px: mid - side * half, sweep_vwap: mid + side * (half + (mid * depthBps) / 10_000) };
              const size = usd / mid;
              const all = ticketWays({ isBuy, size, rates: RATES, book, urgency });
              for (const way of [all.smartMaker, all.taker]) {
                const sum = costSum(way, book, size, all.taker.feesUsd);
                const where = `${isBuy ? "buy" : "sell"} $${usd} at ${mid}, spread ${spreadBps} bps, depth ${depthBps} bps, ${urgency}, ${way.way}`;
                const unit = 10 ** sum.digits;
                // the same fields as the card's figure: the total is `way.usd` as the card writes it, the fee is `way.feesUsd`
                assert.equal(Math.abs(sum.total), Math.round(Number(costUsdText(Math.abs(way.usd)).replace(/[$,]/g, "")) * unit), where);
                assert.equal(Math.sign(sum.total) * Math.sign(way.usd) >= 0, true, where);
                assert.ok(Math.abs(sum.fee - way.feesUsd * unit) <= 0.5 + 1e-6, `${where}: the fee ${sum.fee} for ${way.feesUsd * unit}`);
                assert.equal(sum.fee + sum.half + sum.move, sum.total, `${where}: the parts add up`);
                // half the spread is half the spread, to the rounding of the other parts
                const spread = Math.abs(book.mid - book.maker_px) * size * unit;
                if (!sum.taking) assert.ok(Math.abs(-sum.half - spread) <= 1.5, `${where}: saved ${-sum.half}, half the spread is ${spread}`);
                else assert.ok(sum.half >= -1 && sum.half <= spread + 1.5, `${where}: paid ${sum.half}, half the spread is ${spread}`);
                // what is written: the fee, the parts and the total, and the written numbers add up
                const text = costSumText(sum, way.way);
                const written = numbers(text);
                assert.equal(written.length, sum.move === 0 ? 3 : 4, `${where}: ${text}`);
                const total = written.at(-1);
                const parts = written.slice(0, -1).reduce((a, b) => a + b, 0);
                assert.ok(Math.abs(parts - total) < 0.5 / unit, `${where}: ${text}`);
                // and the total is the figure on the card, as the card writes it
                const card = costUsdText(Math.abs(way.usd));
                assert.equal(`$${Math.abs(total).toLocaleString("en-US", { minimumFractionDigits: sum.digits, maximumFractionDigits: sum.digits })}`, card, `${where}: ${text}`);
                assert.equal(total < 0, way.usd < 0 && Number(card.replace(/[$,]/g, "")) > 0, `${where}: a gain is written with its minus`);
                seen += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.equal(seen, 2 * 5 * 4 * 5 * 3 * 4 * 2);
});
