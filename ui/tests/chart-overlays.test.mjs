// The overlay buttons' settings: off on a fresh profile, read leniently, held to their bounds, and kept in this browser
// across a reload (the store is imported twice over a fake storage: the second import is the page after a reload).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_OVERLAYS, LIMITS, OVERLAY_IDS, OVERLAY_INFO, formatOverlays, onOverlays, parseOverlays, toggled, withOverlay } from "../src/chartOverlays.ts";

test("a fresh profile has every overlay off, with the thresholds the popovers start from", () => {
  const fresh = parseOverlays("");
  assert.deepEqual(fresh, DEFAULT_OVERLAYS);
  assert.deepEqual(onOverlays(fresh), []);
  for (const id of OVERLAY_IDS) assert.equal(fresh[id].on, false, `${id} is off`);
  assert.equal(fresh.walls.mode, "median");
  assert.equal(fresh.ghost.venue, "auto");
  for (const id of OVERLAY_IDS) assert.ok(OVERLAY_INFO[id].label && OVERLAY_INFO[id].title, `${id} has its words`);
});

test("a stored text that is damaged, of another version or of the wrong kinds is the default, never an error", () => {
  assert.deepEqual(parseOverlays("{not json"), DEFAULT_OVERLAYS);
  assert.deepEqual(parseOverlays("[1,2]"), DEFAULT_OVERLAYS);
  assert.deepEqual(parseOverlays(JSON.stringify({ v: 2, walls: { on: true } })), DEFAULT_OVERLAYS);
  const odd = parseOverlays(JSON.stringify({ v: 1, walls: { on: "yes", mode: "huge", usd: "a lot", median: null }, liq: 5, ghost: { venue: "kraken" }, bubbles: { minUsd: NaN } }));
  assert.deepEqual(odd, DEFAULT_OVERLAYS);
});

test("thresholds are held to their bounds, a count is a whole number", () => {
  const low = parseOverlays(JSON.stringify({ v: 1, walls: { usd: 1, median: 0.1 }, liq: { minUsd: -5, count: 0.4 }, bubbles: { minUsd: 0 } }));
  assert.equal(low.walls.usd, LIMITS.wallUsd.min);
  assert.equal(low.walls.median, LIMITS.wallMedian.min);
  assert.equal(low.liq.minUsd, LIMITS.liqUsd.min);
  assert.equal(low.liq.count, LIMITS.liqCount.min);
  assert.equal(low.bubbles.minUsd, LIMITS.bubbleUsd.min);
  const high = parseOverlays(JSON.stringify({ v: 1, walls: { usd: 9e15, median: 5000 }, liq: { minUsd: 9e15, count: 99.6 } }));
  assert.equal(high.walls.usd, LIMITS.wallUsd.max);
  assert.equal(high.walls.median, LIMITS.wallMedian.max);
  assert.equal(high.liq.count, LIMITS.liqCount.max);
  assert.ok(Number.isInteger(high.liq.count));
});

test("switching one overlay on changes only that overlay, and the text round-trips", () => {
  const on = toggled(DEFAULT_OVERLAYS, "ghost");
  assert.deepEqual(onOverlays(on), ["ghost"]);
  assert.deepEqual(onOverlays(toggled(on, "ghost")), []);
  assert.deepEqual(onOverlays(toggled(on, "walls", true)), ["walls", "ghost"]);
  const set = withOverlay(withOverlay(on, "walls", { mode: "usd", usd: 500_000 }), "bubbles", { on: true, minUsd: 2_000_000 });
  assert.deepEqual(parseOverlays(formatOverlays(set)), set);
  assert.equal(set.walls.usd, 500_000);
  assert.equal(on.walls.usd, DEFAULT_OVERLAYS.walls.usd, "the settings before are not changed");
});

/** a localStorage that remembers, standing in for the browser's */
function fakeStorage() {
  const items = new Map();
  return { getItem: (key) => (items.has(key) ? items.get(key) : null), setItem: (key, value) => items.set(key, String(value)), removeItem: (key) => items.delete(key), items };
}

test("the choice is kept in this browser and is the same after a reload", async () => {
  const storage = fakeStorage();
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  const first = await import("../src/chartOverlayStore.ts?first");
  assert.deepEqual(onOverlays(first.overlaysNow()), [], "nothing is on in a fresh profile");
  const heard = [];
  const stop = first.subscribeOverlays(() => heard.push(onOverlays(first.overlaysNow()).join(",")));
  first.toggleOverlay("walls");
  first.setOverlay("walls", { mode: "usd", usd: 750_000 });
  first.toggleOverlay("levels", true);
  stop();
  assert.deepEqual(heard, ["walls", "walls", "walls,levels"], "a listener is told after each change");
  assert.ok(storage.items.get("kerf.chart.overlays"), "it is written to the browser's storage");
  const same = first.overlaysNow();
  assert.equal(first.overlaysNow(), same, "the same object while nothing changes");
  const reloaded = await import("../src/chartOverlayStore.ts?second");
  const after = reloaded.overlaysNow();
  assert.deepEqual(onOverlays(after), ["walls", "levels"]);
  assert.equal(after.walls.mode, "usd");
  assert.equal(after.walls.usd, 750_000);
  delete globalThis.localStorage;
});

test("a browser that refuses storage still gives the defaults and keeps the choice for the page", async () => {
  const refusing = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: refusing, configurable: true, writable: true });
  const store = await import("../src/chartOverlayStore.ts?refused");
  assert.deepEqual(onOverlays(store.overlaysNow()), []);
  store.toggleOverlay("fills");
  assert.deepEqual(onOverlays(store.overlaysNow()), ["fills"], "kept for this page");
  delete globalThis.localStorage;
});

test("a threshold is typed the way a trader writes it: 250k, 1.5m, $2,000,000", async () => {
  const { parseAmount, amountText } = await import("../src/chartOverlays.ts");
  assert.equal(parseAmount("250000"), 250_000);
  assert.equal(parseAmount("250k"), 250_000);
  assert.equal(parseAmount(" 1.5M "), 1_500_000);
  assert.equal(parseAmount("$2,000,000"), 2_000_000);
  assert.equal(parseAmount("3b"), 3e9);
  assert.equal(parseAmount(".5m"), 500_000);
  for (const bad of ["", "k", "-5", "0", "abc", "1x", "1.2.3", "Infinity"]) assert.equal(parseAmount(bad), null, JSON.stringify(bad));
  assert.equal(parseAmount("8", true), 8);
  assert.equal(parseAmount("8k", true), null, "a multiple takes no suffix");
  assert.equal(amountText(250_000), "250k");
  assert.equal(amountText(1_500_000), "1.5m");
  assert.equal(amountText(2e9), "2b");
  assert.equal(amountText(900), "900");
  assert.equal(parseAmount(amountText(1_234_567)), 1_230_000, "written short, it reads back to what was shown");
});
