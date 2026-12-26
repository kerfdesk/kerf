// A stop that closes a part of its position (src/stopCover.ts): found from the stop-loss orders that rest and the desk's own stops, and said in words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { coverBody, coverDone, partStop, partStopText, partStopTitle } from "../src/stopCover.ts";

const sl = (coin, sz, isBuy = false) => ({ coin, tpsl: "sl", is_buy: isBuy, sz });
const task = (coin, extra = {}) => ({ coin, is_long: true, status: "armed", position_stop: false, ...extra });

test("the walk's case: a Smart Maker with a stop bought 1.69 SOL, a TWAP bought 1.69 more, and the stop closes 1.69 of 3.38", () => {
  const position = { coin: "SOL", szi: "3.38" };
  const part = partStop(position, [sl("SOL", "1.69")], [task("SOL")]);
  assert.deepEqual(part, { covered: 1.69, size: 3.38 });
  assert.equal(partStopText(part, 2), "1.69 of 3.38");
  assert.equal(partStopText(part, 2, () => "•••"), "••• of •••", "share mode hides the amounts");
  assert.match(partStopTitle(part, 2, "SOL"), /^This stop closes 1\.69 of the 3\.38 SOL you hold/);
  // the same on BTC, with its five decimals
  assert.equal(partStopText(partStop({ coin: "BTC", szi: "0.00382" }, [sl("BTC", "0.00169")]), 5), "0.00169 of 0.00382");
});

test("a stop for all of the position, or none, is no part", () => {
  assert.equal(partStop({ coin: "SOL", szi: "3.38" }, [sl("SOL", "3.38")]), null);
  assert.equal(partStop({ coin: "SOL", szi: "3.38" }, [sl("SOL", "3.4")]), null, "a stop larger than the position closes it");
  assert.equal(partStop({ coin: "SOL", szi: "3.38" }, []), null, "no stop is said as no stop");
  assert.equal(partStop({ coin: "SOL", szi: "0" }, [sl("SOL", "1")]), null);
  // two tasks' stops that add up to the position
  assert.equal(partStop({ coin: "SOL", szi: "3.38" }, [sl("SOL", "1.69"), sl("SOL", "1.69")]), null);
  assert.equal(partStop({ coin: "ETH", szi: "0.3" }, [sl("ETH", "0.1"), sl("ETH", "0.2")]), null, "0.1 + 0.2 is 0.3 here");
  assert.deepEqual(partStop({ coin: "SOL", szi: "5" }, [sl("SOL", "1.69"), sl("SOL", "1.69")]), { covered: 3.38, size: 5 });
});

test("only the stop-losses of this market that close this side count", () => {
  const position = { coin: "SOL", szi: "3.38" };
  assert.equal(partStop(position, [sl("ETH", "1")]), null, "another market's");
  assert.equal(partStop(position, [{ coin: "SOL", tpsl: "tp", is_buy: false, sz: "1" }]), null, "a take-profit is no stop");
  assert.equal(partStop(position, [{ coin: "SOL", tpsl: null, is_buy: false, sz: "1" }]), null, "a plain order");
  assert.equal(partStop(position, [sl("SOL", "1", true)]), null, "a buy stop closes a short, not this long");
  // a short is closed by a buy
  assert.deepEqual(partStop({ coin: "HYPE", szi: "-1.51" }, [sl("HYPE", "0.5", true)]), { covered: 0.5, size: 1.51 });
});

test("a stop set on the position follows it: while it is resized its order has the old size, and that is no part", () => {
  const position = { coin: "SOL", szi: "3.38" };
  assert.equal(partStop(position, [sl("SOL", "1.69")], [task("SOL", { position_stop: true, status: "resizing" })]), null);
  assert.equal(partStop(position, [sl("SOL", "1.69")], [task("SOL", { position_stop: true })]), null);
  // one that is gone, another market's, or the other side's does not vouch for this one
  assert.ok(partStop(position, [sl("SOL", "1.69")], [task("SOL", { position_stop: true, status: "flat" })]));
  assert.ok(partStop(position, [sl("SOL", "1.69")], [task("ETH", { position_stop: true })]));
  assert.ok(partStop(position, [sl("SOL", "1.69")], [task("SOL", { position_stop: true, is_long: false })]));
});

test("Cover all: its request, and what the desk says after", () => {
  assert.deepEqual(coverBody("SOL"), { coin: "SOL", cover: true });
  assert.equal(coverDone("SOL", true, true), "SOL: the simulated stop now closes the whole position");
  assert.equal(coverDone("SOL", true, false), "SOL: the exchange stop now closes the whole position");
  assert.equal(coverDone("SOL", false, false), "SOL: the stop already closes the whole position");
});
