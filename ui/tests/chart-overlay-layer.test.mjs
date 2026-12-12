// The overlay layer's layout, on its own (no browser): a chart that has no candles draws nothing and throws nothing, also when its candles
// are taken from the layer in the middle of a layout. The library calls the chart back while the layer asks it for a coordinate (a range
// that moved makes the chart hand the layer its new candles), and a chart that had candles when the frame began can have none before it
// ends; the Ghost line then read the first candle of an empty array (TypeError: Cannot read properties of undefined (reading 't')). The
// page's side of it, one chart to two with the overlays on, is chart-overlays-two-charts.test.mjs.
//
// The layer imports its neighbours without a file extension, which node does not resolve, so it is bundled the way the page's own build
// does it (vite, one file in memory) and imported from there.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { build } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let OverlayLayer;

before(async () => {
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    root: UI,
    build: { write: false, minify: false, lib: { entry: path.join(UI, "src/chartOverlayLayer.ts"), formats: ["es"], fileName: "layer" } },
  });
  const code = (Array.isArray(bundle) ? bundle[0] : bundle).output[0].code;
  ({ OverlayLayer } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`));
});

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
const candlesOf = (count) => Array.from({ length: count }, (_, i) => ({ t: NOW - (count - 1 - i) * MINUTE }));
const SETTINGS = { v: 1, walls: { on: false }, liq: { on: false }, ghost: { on: true, venue: "auto" }, bubbles: { on: false }, fills: { on: false }, levels: { on: false }, top: { on: false } };

/** The part of the Ghost series the layer reads, with `count` readings a few seconds apart ending now. */
function ghostOf(count) {
  const points = Array.from({ length: count }, (_, i) => ({ t: NOW - (count - 1 - i) * 5_000, px: 100 + i * 0.01 }));
  return { size: () => points.length, between: (from, to) => points.filter((p) => p.t >= from && p.t <= to), last: () => points[points.length - 1] ?? null };
}

const QUOTE = { venue: "Binance", mid: 100.05, gapBps: 2.1, stale: false };

/**
 * A layer attached to a chart and a series that are plain objects: a pane of 800 x 400 px, a price scale of 4 px a cent, a time scale of 10 px
 * a bar. `onCoordinate(layer, n)` runs at each ask of the chart for the x of a bar (the n-th of the frame): what the library's own callbacks do mid-layout.
 */
function attach({ candles, engine, onCoordinate }) {
  const layer = new OverlayLayer();
  let asked = 0;
  const timeScale = {
    logicalToCoordinate: (logical) => {
      asked += 1;
      onCoordinate?.(layer, asked);
      return 100 + logical * 10;
    },
  };
  const chart = { paneSize: () => ({ width: 800, height: 400 }), timeScale: () => timeScale };
  const series = { priceToCoordinate: (price) => 200 - (price - 100) * 400 };
  layer.attached({ chart, series, requestUpdate: () => {} });
  layer.view.settings = SETTINGS;
  layer.view.engine = engine;
  layer.view.candles = candles;
  layer.view.interval = MINUTE;
  layer.view.now = NOW;
  return layer;
}

const engineOf = (over = {}) => ({ walls: { runs: () => [] }, wallsNow: null, liq: null, ghost: ghostOf(8), ghostQuote: QUOTE, bubbles: [], fills: [], keys: null, ...over });

test("with candles the Ghost line is laid out (the setup of the tests below reaches it)", () => {
  const layer = attach({ candles: candlesOf(30), engine: engineOf() });
  layer.updateAllViews();
  assert.ok(layer.geo.ghost && layer.geo.ghost.length > 1, "the Ghost line has its points");
  assert.ok(layer.geo.ghostEnd, "and its end");
  assert.ok(layer.geo.rail.some((item) => item.kind === "ghost"), "and its tag on the rail");
});

test("a chart with no candles yet, the Ghost line holding points, draws nothing and throws nothing", () => {
  const layer = attach({ candles: [], engine: engineOf() });
  assert.doesNotThrow(() => layer.updateAllViews());
  assert.equal(layer.geo.ghost, null, "no Ghost line");
  assert.deepEqual(layer.geo.rail, [], "no tag");
});

test("candles taken from the layer in the middle of its layout throw nothing; the next frame is the empty chart's", () => {
  const layer = attach({
    candles: candlesOf(30),
    engine: engineOf(),
    // the library tells the chart its range moved while the layer asks for a coordinate: the chart hands the layer the candles it has now
    onCoordinate: (self, n) => {
      if (n === 1) self.view.candles = [];
    },
  });
  assert.doesNotThrow(() => layer.updateAllViews());
  assert.doesNotThrow(() => layer.updateAllViews());
  assert.equal(layer.geo.ghost, null, "the frame after is the empty chart's: no Ghost line");
  assert.deepEqual(layer.geo.rail, [], "and no tag");
});

test("the Ghost line switched off in the middle of the layout (its quote gone) throws nothing", () => {
  const engine = engineOf();
  const layer = attach({
    candles: candlesOf(30),
    engine,
    // asks 1 and 2 are the layer's own (the width of a bar); the third is the first of the Ghost line's points
    onCoordinate: (self, n) => {
      if (n === 3) engine.ghostQuote = null;
    },
  });
  assert.doesNotThrow(() => layer.updateAllViews());
});
