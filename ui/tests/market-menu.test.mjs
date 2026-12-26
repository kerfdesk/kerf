// The list of markets under the market's button (src/marketMenu.ts): what a tab has, what the field finds, the order of a column, the rows drawn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MENU_SORT, dayMove, menuOrder, rowsInSight, sortBy } from "../src/marketMenu.ts";

const market = (coin, over = {}) => ({ coin, dex: "", hip3: false, sz_decimals: 2, max_leverage: 10, mark: 100, oracle: 100, prev_day: 100, volume: 0, funding: 0, ...over });
const MARKETS = [
  market("BTC", { mark: 60000, prev_day: 59000, volume: 3e9, funding: 0.00001 }),
  market("ETH", { mark: 1600, prev_day: 1700, volume: 9e8, funding: -0.00002 }),
  market("SOL", { mark: 70, prev_day: 70, volume: 2e8, funding: 0.00003 }),
  market("xyz:GOLD", { dex: "xyz", hip3: true, mark: 4000, prev_day: 0, volume: 5e8 }),
  market("xyz:SOLAR", { dex: "xyz", hip3: true, mark: 12, prev_day: 10, volume: 3e8 }),
  market("@107", { kind: "spot", name: "HYPE/USDC", base: "HYPE", quote: "USDC", mark: 64, prev_day: 60, volume: 1e8 }),
];
const order = (view = {}, stars = [], mids = {}) => menuOrder(MARKETS, mids, new Set(stars), { tab: "all", query: "", sort: MENU_SORT, ...view });

test("the list opens on every market, the most traded first; the starred ones stand on top", () => {
  assert.deepEqual(order(), ["BTC", "ETH", "xyz:GOLD", "xyz:SOLAR", "SOL", "@107"]);
  assert.deepEqual(order({}, ["SOL", "@107"]), ["SOL", "@107", "BTC", "ETH", "xyz:GOLD", "xyz:SOLAR"]);
});

test("a tab has its own markets", () => {
  assert.deepEqual(order({ tab: "crypto" }), ["BTC", "ETH", "SOL"]);
  assert.deepEqual(order({ tab: "hip3" }), ["xyz:GOLD", "xyz:SOLAR"]);
  assert.deepEqual(order({ tab: "spot" }), ["@107"]);
  assert.deepEqual(order({ tab: "favorites" }), []);
  assert.deepEqual(order({ tab: "favorites" }, ["ETH"]), ["ETH"]);
});

test("the field finds a part of a name, a spot pair by its name, and puts the exact name first", () => {
  assert.deepEqual(order({ query: "sol" }), ["SOL", "xyz:SOLAR"]);
  assert.deepEqual(order({ query: " Hype " }), ["@107"]);
  assert.deepEqual(order({ query: "sol" }, ["xyz:SOLAR"]), ["SOL", "xyz:SOLAR"], "a star does not come before the name that was typed");
  assert.deepEqual(order({ query: "zzz" }), []);
});

test("a press on a column sorts by it, a second one turns it around; a market without the figure is last both ways", () => {
  assert.deepEqual(sortBy(MENU_SORT, "volume"), { column: "volume", down: false });
  assert.deepEqual(sortBy(MENU_SORT, "price"), { column: "price", down: true });
  assert.deepEqual(sortBy(MENU_SORT, "name"), { column: "name", down: false });
  assert.deepEqual(order({ sort: { column: "price", down: true } }), ["BTC", "xyz:GOLD", "ETH", "SOL", "@107", "xyz:SOLAR"]);
  assert.deepEqual(order({ sort: { column: "price", down: true } }, [], { SOL: 5000 })[1], "SOL", "the price of now, not the one of the list");
  assert.deepEqual(order({ sort: { column: "day", down: true } }).at(-1), "xyz:GOLD");
  assert.deepEqual(order({ sort: { column: "day", down: false } }).at(-1), "xyz:GOLD");
  assert.deepEqual(order({ sort: { column: "funding", down: false } })[0], "ETH");
  assert.deepEqual(order({ sort: { column: "funding", down: false } }).at(-1), "@107");
  assert.deepEqual(order({ sort: { column: "name", down: false }, tab: "crypto" }), ["BTC", "ETH", "SOL"]);
  assert.equal(dayMove(MARKETS[3]), null);
});

test("of a long list only the rows in sight are drawn, with a few more on each side", () => {
  assert.deepEqual(rowsInSight(700, 0, 352, 32), { from: 0, to: 17 });
  assert.deepEqual(rowsInSight(700, 3200, 352, 32), { from: 94, to: 117 });
  assert.deepEqual(rowsInSight(5, 0, 352, 32), { from: 0, to: 5 });
  assert.deepEqual(rowsInSight(3, 9000, 352, 32), { from: 3, to: 3 }, "a list that became short under a scroll");
});
