import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLayout, captureLayout, layoutBytes, MAX_LAYOUT_BYTES, readLayout } from "../src/layouts.ts";

const view = (extra = {}) => ({
  tab: "smart",
  coin: "BTC",
  chartMode: "candles",
  chartLayout: "4",
  interval: "5m",
  cells: [
    { coin: "ETH", interval: "1m" },
    { coin: "", interval: "15m" },
    { coin: "xyz:NVDA", interval: "1h" },
  ],
  bottomTab: "positions",
  bottomHeight: "tall",
  marketTab: "crypto",
  favorites: true,
  domView: "dom",
  ...extra,
});

const listed = (...coins) => (coin) => coins.includes(coin);
const noSetters = () => {
  const none = () => {};
  return { tab: none, selectMarket: none, chartMode: none, chartLayout: none, interval: none, cells: none, bottomTab: none, bottomHeight: none, marketTab: none, favorites: none, domView: none };
};

const spreadOf = (over = {}) => ({ legB: "BTC", mode: "ratio", beta: 1, z: 50, ...over });
const book = { templates: [{ name: "Heavy", style: { color: "#c9aa7c", width: 3, dash: "dashed", label: true } }], defaults: { trend: { color: "#8fc9b0", width: 2, dash: "solid", label: true } } };

test("the spreads of the charts and the looks of the drawing tools are part of a layout only when there are any", () => {
  assert.ok(!("spreads" in captureLayout(view()).charts) && !("styles" in captureLayout(view()).charts), "a layout without them is what it was");
  assert.ok(!("spreads" in captureLayout(view({ spreads: [null, null, null, null] })).charts));
  assert.ok(!("styles" in captureLayout(view({ styles: { templates: [], defaults: {} } })).charts));
  const layout = captureLayout(view({ spreads: [spreadOf(), null, spreadOf({ mode: "diff", beta: 0.05 })], styles: book }));
  assert.equal(layout.charts.spreads.length, 4);
  assert.deepEqual(layout.charts.spreads[1], null);
  assert.deepEqual(layout.charts.styles, book);
  assert.ok(layoutBytes(layout) < MAX_LAYOUT_BYTES / 4);
});

test("what is captured of the spreads and the looks is applied, and what does not read as either is left out", () => {
  const stored = JSON.parse(JSON.stringify(captureLayout(view({ spreads: [spreadOf(), null, null, null], styles: book }))));
  const spreads = [];
  const styles = [];
  const set = noSetters();
  const done = applyLayout(stored, { ...set, spreads: (value) => spreads.push(value), styles: (value) => styles.push(value) }, listed("BTC", "ETH", "xyz:NVDA"));
  assert.equal(done.ok, true);
  assert.deepEqual(spreads, [[spreadOf(), null, null, null]]);
  assert.deepEqual(styles, [book]);
  assert.deepEqual(applyLayout({ v: 1, charts: { styles: book } }, { ...set, styles: () => {} }, listed()), { ok: true, applied: ["charts"], skipped: [] });
  // a page that has neither setter breaks nothing
  assert.equal(applyLayout(stored, set, listed("BTC", "ETH", "xyz:NVDA")).ok, true);
  const odd = readLayout({ v: 1, charts: { spreads: [{ legB: "", mode: "ratio" }, "x", null], styles: { templates: [{ name: "", style: {} }], defaults: { circle: {} } } } });
  assert.deepEqual(odd.layout.charts.spreads, [null, null, null, null]);
  assert.ok(!("styles" in odd.layout.charts), "looks that are none are not kept");
  assert.ok(!("spreads" in readLayout({ v: 1, charts: { spreads: "nope" } }).layout.charts));
});
