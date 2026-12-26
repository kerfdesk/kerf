// Where a position would be liquidated after the ticket's order (src/liqEstimate.ts), from Hyperliquid's formula, and a stop inside the spread.
import assert from "node:assert/strict";
import { test } from "node:test";
import { liqText, liquidationAfter, paperLiquidation, paperMargins, stopBpsOf, stopTooNear } from "../src/liqEstimate.ts";

const base = { coin: "ETH", isBuy: true, size: 1, price: 3000, reduceOnly: false, leverage: 10, cross: false, equity: 1000, positions: [], maxLeverage: () => 25 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6 * Math.abs(b), `${a} against ${b}`);

test("isolated: the order's own margin, both sides", () => {
  // margin 300, maintenance 2%: the position is liquidated where margin + pnl = 2% of its value
  const long = liquidationAfter(base);
  close(long.px, (3000 - 300) / 0.98);
  close(300 + (long.px - 3000), 0.02 * long.px);
  const short = liquidationAfter({ ...base, isBuy: false });
  close(300 + (3000 - short.px), 0.02 * short.px);
});

test("cross: the whole equity backs it, less what the other positions need and what is isolated elsewhere", () => {
  const positions = [
    { coin: "BTC", szi: "-0.01", mark_px: 100_000, cross: true },
    { coin: "SOL", szi: "1", mark_px: 200, margin_used: 50, cross: false },
  ];
  const liq = liquidationAfter({ ...base, cross: true, positions });
  // at that price: equity 1000 - 50 isolated + pnl = 2% of BTC's 1000 + 2% of ETH's value
  close(950 + (liq.px - 3000), 20 + 0.02 * liq.px);
  assert.deepEqual(liquidationAfter({ ...base, cross: true, equity: 5000 }), { kind: "none" });
  assert.deepEqual(liquidationAfter({ ...base, cross: true, equity: null }), { kind: "unread" });
});

test("with a position there: adding, reducing, closing and turning over", () => {
  const held = (szi) => [{ coin: "ETH", szi, mark_px: 3000, margin_used: 300, cross: false }];
  close(liquidationAfter({ ...base, positions: held("1") }).px, (3000 - 300) / 0.98);
  close(liquidationAfter({ ...base, size: 0, positions: held("1") }).px, (3000 - 300) / 0.98);
  assert.equal(liquidationAfter({ ...base, positions: held("-1") }), null, "flat after it");
  assert.equal(liquidationAfter({ ...base, size: 5, reduceOnly: true, positions: held("-1") }), null, "reduce-only stops at flat");
  const over = liquidationAfter({ ...base, size: 2, positions: held("-1") });
  assert.equal(over.long, true);
  close(over.px, (3000 - 300) / 0.98);
  assert.equal(liquidationAfter({ ...base, size: 0 }), null);
});

test("the words: the price, the percent and the dollars; near and past are warnings", () => {
  const said = liqText(liquidationAfter(base), 4);
  assert.equal(said.text, "~2,755.1 · -8.2% · $245 away");
  assert.equal(said.tone, "plain");
  assert.equal(liqText(liquidationAfter({ ...base, leverage: 25 }), 4).tone, "warn");
  assert.match(liqText(liquidationAfter({ ...base, cross: true, equity: 10 }), 4).text, /not enough margin/);
  assert.equal(liqText(null, 4).text, "—");
  assert.equal(liqText({ kind: "unread" }, 4).text, "needs an account's margin");
});

// $500 short on an account of $100,000: "~5,994,736 · +9881.4% · $5,934,677 away" was true and told a person nothing
test("a liquidation out of any reach is said in words, with its number in the hint: a small long, a small short, and the edge", () => {
  const small = { ...base, price: 60_000, size: 500 / 60_000, cross: true, equity: 100_000 };
  assert.equal(liqText(liquidationAfter(small), 5).text, "none: the margin covers it");
  const short = liquidationAfter({ ...small, isBuy: false });
  assert.ok(short.kind === "px" && short.pct > 5000, JSON.stringify(short));
  const said = liqText(short, 5);
  assert.deepEqual([said.text, said.tone], ["none in reach", "dim"]);
  assert.match(said.title, /Here it is ~[\d,]+, \+[\d,]+% from the price\.$/);
  const at = (pct) => liqText({ kind: "px", px: 3000 * (1 + pct / 100), pct, usd: 30 * pct, long: false }, 4).text;
  assert.equal(at(500), "~18,000 · +500.0% · $15,000 away");
  assert.equal(at(500.1), "none in reach");
});

test("a stop nearer than two spreads is said, one at two spreads is not", () => {
  assert.equal(stopBpsOf({ on: true, mode: "pct", stop: "0.05" }, 100), 5);
  assert.equal(stopBpsOf({ on: true, mode: "px", stop: "99" }, 100), 100);
  assert.equal(stopBpsOf({ on: false, mode: "pct", stop: "2" }, 100), null);
  assert.match(stopTooNear(5, 1.5), /5\.0 bps away and the spread is 3\.0/);
  assert.equal(stopTooNear(6, 1.5), null);
  assert.equal(stopTooNear(null, 1.5), null);
});

// The ticket said "~1,423.2" before a Paper buy of all the margin, and the row of Positions said "none" after it (a newcomer, 24.12)
test("Paper: the row of an open position says the ticket's number, and the number stays when the price moves", () => {
  const max = () => 25;
  const number = (cell) => Number(cell.text.replace(/^liq ~/, "").replace(/,/g, ""));
  for (const cross of [true, false])
    for (const side of [1, -1]) {
      const at = `${cross ? "cross" : "isolated"} ${side > 0 ? "long" : "short"}`;
      const before = liquidationAfter({ ...base, isBuy: side > 0, size: 2, cross, equity: 1000 });
      assert.equal(before.kind, "px", at);
      for (const mark of [3000, 2950, 3080]) {
        const upnl = side * 2 * (mark - 3000);
        // what the core of PAPER says: the margin is the notional of the moment over the leverage
        const held = { coin: "ETH", szi: String(side * 2), entry_px: 3000, mark_px: mark, margin_used: (2 * mark) / 10, leverage: 10, cross, upnl };
        // the virtual balance moves with the trades; the value of a connected wallet does not
        for (const [equity, fixed] of [[1000 + upnl, false], [1000, true]]) {
          const row = paperLiquidation("ETH", paperMargins([held], equity, fixed), max, 2);
          assert.ok(Math.abs(number(row) - before.px) < 0.06, `${at}, mark ${mark}: ${row.text} against ${before.px}`);
          assert.match(row.title, /^Paper does not liquidate you\. On Hyperliquid it would be near this price, /);
          // the ticket with no size typed says the open position's
          const ticket = liquidationAfter({ ...base, size: 0, price: mark, cross, max, ...paperMargins([held], equity, fixed) });
          assert.ok(Math.abs(ticket.px - before.px) < 1e-6 * before.px, `${at}, mark ${mark}: the ticket`);
        }
      }
    }
});

test("Paper: a row with no such price says why, never a bare none for a position the margin does not cover", () => {
  const held = (szi, more = {}) => ({ coin: "ETH", szi, entry_px: 3000, mark_px: 3000, leverage: 10, cross: true, upnl: 0, ...more });
  const cell = (position, equity) => paperLiquidation("ETH", paperMargins([position], equity, false), () => 25, 2);
  assert.equal(cell(held("1"), 5000).text, "liq none");
  assert.match(cell(held("1"), 5000).title, /would cover the whole position/);
  assert.equal(cell(held("1"), null).text, "liq not known");
  assert.equal(cell(held("10"), 100).text, "liq at once");
  assert.equal(cell(held("-0.001"), 5000).text, "liq none in reach");
  assert.equal(cell(held("1", { mark_px: null }), 1000), null);
  assert.equal(paperLiquidation("BTC", paperMargins([held("1")], 1000, false), () => 25, 2), null);
});
