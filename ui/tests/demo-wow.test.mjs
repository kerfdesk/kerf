// The public demo's "wow" start without a browser (src/demo/wow.ts): which address asks for it, the settings it writes only where
// the visitor has none, and the preset Live R:R box (where it stands, and that a visitor's own drawings win over it).
// Run: node --test tests/demo-wow.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOverlays } from "../src/chartOverlays.ts";
import { drawingsKey, parseDrawings } from "../src/drawings.ts";
import { WOW_BOX_ID, applyWowBox, applyWowSettings, isPublicDemo, presetAccountWanted, wowBox, wowOverlayText, wowSettings, wowWanted } from "../src/demo/wow.ts";

/** A storage like the browser's: a map, and one that refuses every write. */
function memory(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => void map.set(k, String(v)), removeItem: (k) => void map.delete(k) };
}
const refusing = () => ({ getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} });

test("the website's /demo is the public demo; ?wow=1 asks for the wow start anywhere and ?wow=0 refuses it on /demo", () => {
  for (const path of ["/demo", "/demo/", "/demo.html"]) assert.equal(isPublicDemo(path), true, path);
  for (const path of ["/", "/sandbox.html", "/demo/x", "/demos"]) assert.equal(isPublicDemo(path), false, path);
  assert.equal(wowWanted("", "/demo"), true, "the demo's default");
  assert.equal(wowWanted("?wow=0", "/demo/"), false, "refused on the demo");
  assert.equal(wowWanted("", "/"), false, "the tests' sandbox keeps its plain defaults");
  assert.equal(wowWanted("?seed=42&frozen=1", "/"), false);
  assert.equal(wowWanted("?seed=42&wow=1", "/"), true, "asked for by the address");
  assert.equal(wowWanted("?wow=yes", "/"), false, "only 1 asks");
});

test("the preset Simulated account is the public demo's default: ?account=1 asks for it anywhere, ?account=0 refuses it on /demo, the tests' sandbox has none", () => {
  for (const path of ["/demo", "/demo/", "/demo.html"]) assert.equal(presetAccountWanted("", path), true, path);
  assert.equal(presetAccountWanted("?wow=0", "/demo"), true, "the wow start and the account are two choices");
  assert.equal(presetAccountWanted("?account=0", "/demo/"), false, "refused on the demo");
  for (const search of ["", "?seed=42&frozen=1", "?wow=1", "?account=yes"]) assert.equal(presetAccountWanted(search, "/"), false, `${search || "(none)"} at the root: the sandbox of the tests has no account`);
  assert.equal(presetAccountWanted("?seed=42&account=1", "/"), true, "asked for by the address");
  assert.equal(presetAccountWanted("?account=1", "/demo"), true);
});

test("the wow start turns on the reference feeds, Walls, Ghost and Whales, and nothing else of the chart", () => {
  const keys = wowSettings().map(([key]) => key);
  assert.deepEqual(keys, ["kerf.demo.feeds", "kerf.chart.overlays", "kerf.pulseChart", "kerf.perpPulse"]);
  assert.equal(wowSettings()[0][1], "on");
  const overlays = parseOverlays(wowOverlayText());
  assert.equal(overlays.walls.on, true);
  assert.equal(overlays.ghost.on, true);
  assert.equal(overlays.bubbles.on, true);
  assert.equal(overlays.liq.on, false, "Whale Liq stays off");
  assert.equal(overlays.fills.on, false, "My Fills stays off (a visitor has none yet)");
  assert.equal(overlays.levels.on, false, "Levels stay off");
});

test("the settings are written only where the visitor has none, and a storage that refuses writes is no failure", () => {
  const fresh = memory();
  assert.deepEqual(applyWowSettings(fresh), ["kerf.demo.feeds", "kerf.chart.overlays", "kerf.pulseChart", "kerf.perpPulse"]);
  assert.equal(fresh.map.get("kerf.demo.feeds"), "on");
  assert.equal(fresh.map.get("kerf.pulseChart"), "candles", "the chart opens on its candles, where the overlays are");
  const kept = memory({ "kerf.pulseChart": "pulse" });
  assert.ok(!applyWowSettings(kept).includes("kerf.pulseChart") && kept.map.get("kerf.pulseChart") === "pulse", "a visitor who chose the pulse chart keeps it");
  // a visitor who turned the feeds off and chose their own overlays on an earlier visit keeps both
  const own = memory({ "kerf.demo.feeds": "off", "kerf.chart.overlays": '{"v":1}' });
  assert.deepEqual(applyWowSettings(own), ["kerf.pulseChart", "kerf.perpPulse"], "the chart's candles and the folded Perp Pulse are the presets that were missing");
  assert.equal(own.map.get("kerf.demo.feeds"), "off");
  assert.equal(own.map.get("kerf.chart.overlays"), '{"v":1}');
  // an empty value is nothing of the visitor's
  const empty = memory({ "kerf.demo.feeds": "" });
  assert.deepEqual(applyWowSettings(empty), ["kerf.demo.feeds", "kerf.chart.overlays", "kerf.pulseChart", "kerf.perpPulse"]);
  assert.deepEqual(applyWowSettings(refusing()), []);
});

test("the preset box is a long from the mark, ten bars back to three ahead, with its stop under the entry and its target above", () => {
  const now = Date.UTC(2026, 11, 2, 12, 34, 56);
  const snap = (px) => Number(px.toPrecision(5));
  const box = wowBox(25.1234, now, 60_000, snap);
  assert.ok(box);
  assert.equal(box.id, WOW_BOX_ID);
  assert.equal(box.kind, "long");
  const start = Math.floor((now - 10 * 60_000) / 60_000) * 60_000;
  assert.equal(box.a.t, start, "starts on a bar, ten bars back");
  assert.equal(box.b.t, start + 13 * 60_000, "ends three bars after the newest");
  assert.equal(box.a.px, snap(25.1234), "the entry is the mark on the market's grid");
  // the stop is the box's second corner, one percent under; the one target two R above takes the whole position
  assert.ok(box.b.px < box.a.px, `stop under the entry: ${box.b.px}`);
  assert.ok(Math.abs((box.a.px - box.b.px) / box.a.px - 0.01) < 0.001, "about one percent away");
  assert.equal(box.rr.targets.length, 1);
  assert.ok(box.rr.targets[0].px > box.a.px && box.rr.targets[0].share === 100, `target over the entry: ${JSON.stringify(box.rr)}`);
  for (const bad of [[0, now, 60_000], [-1, now, 60_000], [25, Number.NaN, 60_000], [25, now, 0]]) assert.equal(wowBox(bad[0], bad[1], bad[2], snap), null, `no box for ${bad}`);
});

test("the box goes on the chart of the market the desk starts on, renews an old preset, and never covers a visitor's own drawings", () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const desk = (coin, mark) => ({ state: () => ({ selected: { coin, ctx: { mark } } }) });
  const store = memory();
  assert.equal(applyWowBox(desk("HYPE", 30.5), now, store), true);
  const drawn = parseDrawings(store.map.get(drawingsKey("HYPE")));
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0].id, WOW_BOX_ID);
  // the next visit: the old preset's time would be off the chart, so it is renewed
  assert.equal(applyWowBox(desk("HYPE", 31), now + 3_600_000, store), true);
  assert.ok(parseDrawings(store.map.get(drawingsKey("HYPE")))[0].a.t > drawn[0].a.t, "renewed at the new time");
  // a drawing of the visitor's own: left alone
  const own = memory({ [drawingsKey("HYPE")]: JSON.stringify([{ id: "mine", kind: "hline", a: { t: now, px: 30 } }]) });
  assert.equal(applyWowBox(desk("HYPE", 30.5), now, own), false);
  assert.match(own.map.get(drawingsKey("HYPE")), /"mine"/);
  // something unreadable is left alone too; no market or no mark: nothing
  assert.equal(applyWowBox(desk("HYPE", 30.5), now, memory({ [drawingsKey("HYPE")]: "{not json" })), false);
  assert.equal(applyWowBox(desk("", 30.5), now, memory()), false);
  assert.equal(applyWowBox(desk("HYPE", 0), now, memory()), false);
  assert.equal(applyWowBox({ state: () => null }, now, memory()), false);
  assert.equal(applyWowBox(desk("HYPE", 30.5), now, refusing()), false);
});
