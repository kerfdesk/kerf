// The price alerts list and form (src/priceAlerts.ts): what the form may send, how the list is
// ordered, how far a level is from the price. Pure functions: no DOM, no React.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_NOTE, alertBody, alertProblem, alertTime, countWaiting, distancePct, resolveMarket, sortAlerts, wayMark, wayWords } from "../src/priceAlerts.ts";

const alert = (id, extra = {}) => ({ id, coin: "BTC", px: 100_000, way: "up", note: "", created_ms: 1000 * id, fired_ms: null, fired_px: null, ...extra });

test("the form needs a market and a price above zero", () => {
  const form = { coin: "BTC", px: "98000", way: "auto", note: "" };
  assert.equal(alertProblem(form), null);
  assert.equal(alertProblem({ ...form, coin: "" }), "choose a market");
  assert.equal(alertProblem({ ...form, coin: "   " }), "choose a market");
  assert.equal(alertProblem({ ...form, px: "" }), "enter a price above zero");
  assert.equal(alertProblem({ ...form, px: "0" }), "enter a price above zero");
  assert.equal(alertProblem({ ...form, px: "-5" }), "enter a price above zero");
  assert.equal(alertProblem({ ...form, px: "abc" }), "enter a price above zero");
  assert.equal(alertProblem({ ...form, px: "Infinity" }), "enter a price above zero");
  assert.equal(alertProblem({ ...form, px: "0.00001234" }), null);
});

test("the request leaves out the direction and the note until they are set", () => {
  assert.deepEqual(alertBody({ coin: " BTC ", px: "98000.5", way: "auto", note: "   " }), { coin: "BTC", px: 98000.5 });
  assert.deepEqual(alertBody({ coin: "@107", px: "64", way: "up", note: "  breakout  " }), { coin: "@107", px: 64, way: "up", note: "breakout" });
  assert.deepEqual(alertBody({ coin: "xyz:NVDA", px: "130", way: "down", note: "" }), { coin: "xyz:NVDA", px: 130, way: "down" });
  // the core keeps this many characters: the form never sends more
  const long = alertBody({ coin: "BTC", px: "1", way: "auto", note: "x".repeat(300) });
  assert.equal(long.note.length, MAX_NOTE);
  assert.equal(MAX_NOTE, 120);
});

test("a market is named by its coin or by its name in the desk, in any case", () => {
  const markets = [
    { coin: "BTC", name: "BTC" },
    { coin: "@107", name: "HYPE/USDC" },
    { coin: "xyz:NVDA", name: "xyz:NVDA" },
    { coin: "HYPE", name: "HYPE" },
  ];
  assert.equal(resolveMarket("BTC", markets), "BTC");
  assert.equal(resolveMarket("btc", markets), "BTC");
  assert.equal(resolveMarket("  hype/usdc ", markets), "@107");
  assert.equal(resolveMarket("@107", markets), "@107");
  assert.equal(resolveMarket("XYZ:nvda", markets), "xyz:NVDA");
  assert.equal(resolveMarket("HYPE", markets), "HYPE");
  assert.equal(resolveMarket("DOGE", markets), null);
  assert.equal(resolveMarket("", markets), null);
  assert.equal(resolveMarket("   ", markets), null);
  // a market without a name is found by its coin
  assert.equal(resolveMarket("ETH", [{ coin: "ETH" }]), "ETH");
});

test("the list: waiting alerts first, the newest on top; fired ones after, the latest to fire on top", () => {
  const list = [alert(1), alert(2, { fired_ms: 5000, fired_px: 100_010 }), alert(3), alert(4, { fired_ms: 9000, fired_px: 99_000, way: "down" }), alert(5)];
  const sorted = sortAlerts(list);
  assert.deepEqual(
    sorted.map((a) => a.id),
    [5, 3, 1, 4, 2],
  );
  // the input is left as it was
  assert.deepEqual(
    list.map((a) => a.id),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(sortAlerts([]), []);
  // the same time: the higher id first
  assert.deepEqual(
    sortAlerts([alert(1, { created_ms: 7 }), alert(2, { created_ms: 7 })]).map((a) => a.id),
    [2, 1],
  );
});

test("how far the price has to go: positive up to a level above it, negative down to one below", () => {
  assert.equal(distancePct({ px: 102 }, 100), 2);
  assert.equal(distancePct({ px: 98 }, 100), -2);
  assert.equal(distancePct({ px: 100 }, 100), 0);
  assert.equal(distancePct({ px: 100 }, null), null);
  assert.equal(distancePct({ px: 100 }, undefined), null);
  assert.equal(distancePct({ px: 100 }, 0), null);
  assert.equal(distancePct({ px: 100 }, NaN), null);
});

test("the count of alerts still waiting, and the words for a direction", () => {
  assert.equal(countWaiting(undefined), 0);
  assert.equal(countWaiting([]), 0);
  assert.equal(countWaiting([alert(1), alert(2, { fired_ms: 3 }), alert(3)]), 2);
  assert.equal(wayWords("up"), "at or above");
  assert.equal(wayWords("down"), "at or below");
  assert.equal(wayMark("up"), "▲");
  assert.equal(wayMark("down"), "▼");
});

test("a time of the list: the clock for today, the date with it for another day", () => {
  const now = new Date(2026, 10, 29, 14, 30, 0).getTime();
  assert.equal(alertTime(new Date(2026, 10, 29, 9, 5, 7).getTime(), now), "09:05:07");
  assert.equal(alertTime(new Date(2026, 10, 29, 0, 0, 0).getTime(), now), "00:00:00");
  assert.equal(alertTime(new Date(2026, 10, 28, 23, 59, 59).getTime(), now), "11-28 23:59:59");
  assert.equal(alertTime(new Date(2025, 11, 31, 8, 0, 0).getTime(), now), "12-31 08:00:00");
});
