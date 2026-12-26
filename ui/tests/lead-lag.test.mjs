// The Lead-Lag Ghost Line: the gap to Hyperliquid in bps, which venue's quote the line follows, the history it builds while
// the chart is open, and why it is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GHOST_GAP_MS, GHOST_KEEP_MS, GhostSeries, gapBps, ghostReason, ghostTag, pickQuote } from "../src/leadLag.ts";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
const quote = (venue, mid, over = {}) => ({ venue, symbol: "X", bid: mid - 0.1, ask: mid + 0.1, mid, basis_bps: null, age_ms: 50, stale: false, state: "live", ...over });
const view = (quotes, over = {}) => ({ allowed: true, coin: "ETH", quotes, ...over });

test("the gap is Hyperliquid's price over the venue's, in bps: positive when Hyperliquid is the dearer", () => {
  close(gapBps(3501.75, 3500), 5);
  close(gapBps(3498.25, 3500), -5);
  assert.equal(gapBps(100, 100), 0);
  assert.equal(gapBps(null, 100), null);
  assert.equal(gapBps(100, 0), null);
  assert.equal(gapBps(NaN, 100), null);
});

test("auto follows Binance, then Coinbase; a venue chosen by hand is the only one tried", () => {
  const both = view([quote("Coinbase", 3499), quote("Binance", 3500)]);
  assert.equal(pickQuote(both, "ETH", "auto", 3501).venue, "Binance");
  assert.equal(pickQuote(both, "ETH", "coinbase", 3501).venue, "Coinbase");
  assert.equal(pickQuote(view([quote("Coinbase", 3499)]), "ETH", "auto", 3501).venue, "Coinbase");
  assert.equal(pickQuote(view([quote("Coinbase", 3499)]), "ETH", "binance", 3501), null);
});

test("a live quote is taken before a stale one, wherever it comes from", () => {
  const mixed = view([quote("Binance", 3500, { stale: true }), quote("Coinbase", 3499)]);
  const picked = pickQuote(mixed, "ETH", "auto", 3501);
  assert.equal(picked.venue, "Coinbase");
  assert.equal(picked.stale, false);
  const onlyStale = pickQuote(view([quote("Binance", 3500, { stale: true })]), "ETH", "auto", 3501);
  assert.equal(onlyStale.stale, true);
});

test("the core's basis is used when it has one, the chart's own price otherwise", () => {
  assert.equal(pickQuote(view([quote("Binance", 3500, { basis_bps: 7.5 })]), "ETH", "auto", 3501).gapBps, 7.5);
  const own = pickQuote(view([quote("Binance", 3500)]), "ETH", "auto", 3501.75);
  close(own.gapBps, 5);
  assert.equal(pickQuote(view([quote("Binance", 3500)]), "ETH", "auto", null).gapBps, null);
});

test("feeds that are off, another market's feeds, or a venue without a price give no quote", () => {
  assert.equal(pickQuote({ allowed: false }, "ETH", "auto", 1), null);
  assert.equal(pickQuote(undefined, "ETH", "auto", 1), null);
  assert.equal(pickQuote(view([quote("Binance", 3500)], { coin: "BTC" }), "ETH", "auto", 1), null);
  assert.equal(pickQuote(view([quote("Binance", null)]), "ETH", "auto", 1), null);
  assert.equal(pickQuote(view([quote("Binance", 3500, { state: "blocked" })]), "ETH", "auto", 1), null);
  assert.equal(pickQuote(view([quote("Binance", 3500, { state: "absent" })]), "ETH", "auto", 1), null);
});

test("the line says in one line why it is not there", () => {
  assert.match(ghostReason({ feedsOn: false, reference: { allowed: false }, coin: "ETH", quote: null }), /feeds are off \(click Other venues/);
  assert.match(ghostReason({ feedsOn: null, reference: { allowed: false }, coin: "ETH", quote: null }), /feeds are off/);
  assert.match(ghostReason({ feedsOn: true, reference: { allowed: false }, coin: "ETH", quote: null }), /first quote/);
  assert.match(ghostReason({ feedsOn: true, reference: view([], { coin: "BTC" }), coin: "ETH", quote: null }), /selected market only \(BTC\)/);
  assert.match(ghostReason({ feedsOn: true, reference: view([], { none_reason: "a HIP-3 market has no reference symbol" }), coin: "ETH", quote: null }), /HIP-3/);
  assert.match(ghostReason({ feedsOn: true, reference: view([]), coin: "ETH", quote: null }), /no Binance or Coinbase price/);
  assert.match(ghostReason({ feedsOn: true, reference: view([]), coin: "ETH", quote: { venue: "Binance", stale: true } }), /Binance quote is stale/);
  assert.equal(ghostReason({ feedsOn: true, reference: view([]), coin: "ETH", quote: { venue: "Binance", stale: false } }), null);
});

test("the history keeps a point every quarter second and drops what is older than the window", () => {
  const series = new GhostSeries();
  assert.equal(series.push(0, 100), true);
  assert.equal(series.push(GHOST_GAP_MS - 1, 101), false, "too soon");
  assert.equal(series.push(GHOST_GAP_MS, 101), true);
  assert.equal(series.push(NaN, 5), false);
  assert.equal(series.push(1000, -1), false);
  assert.equal(series.size(), 2);
  series.push(GHOST_KEEP_MS + 5_000, 102);
  assert.equal(series.size(), 1, "the first two are older than the window");
  assert.equal(series.last().px, 102);
});

test("a clock that went back starts the line again; a window carries the point before it so the line enters from the edge", () => {
  const series = new GhostSeries();
  for (let t = 0; t <= 5_000; t += 250) series.push(t, 100 + t / 1000);
  series.push(1_000, 50);
  assert.equal(series.size(), 1);
  series.clear();
  for (let t = 0; t <= 5_000; t += 250) series.push(t, 100 + t / 1000);
  const win = series.between(2_000, 3_000);
  assert.equal(win[0].t, 1_750, "the point before the window");
  assert.equal(win[win.length - 1].t, 3_000);
  assert.equal(series.between(9_000, 10_000).length, 1, "only the last point before it");
  assert.equal(new GhostSeries().between(0, 1).length, 0);
});

test("the tag at the end of the line: venue, price, the gap with its sign", () => {
  assert.equal(ghostTag({ venue: "Binance", gapBps: 2.14, stale: false }, "3,512.4"), "Binance 3,512.4 · +2.14 bps");
  assert.equal(ghostTag({ venue: "Coinbase", gapBps: -12.46, stale: false }, "3,512.4"), "Coinbase 3,512.4 · -12.5 bps");
  assert.equal(ghostTag({ venue: "Binance", gapBps: null, stale: true }, "1"), "Binance 1 (stale)");
});
