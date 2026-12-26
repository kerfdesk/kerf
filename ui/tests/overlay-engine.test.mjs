// The engine behind the chart's overlays, on a page that is a few plain objects: nothing is read while every overlay is off, each
// overlay takes what it needs from the page, a change of market starts it over, `sync` says whether anything drawn changed, and
// the key levels ask for their hour bars once and say what they could not get.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OverlayEngine, barsOf } from "../src/chartOverlayData.ts";
import { DEFAULT_OVERLAYS, withOverlay } from "../src/chartOverlays.ts";
import { HOUR_MS, DAY_MS } from "../src/keyLevels.ts";

const level = (px, sz) => [String(px), String(sz), 1];
const book = (coin = "ETH", over = {}) => ({ coin, time: 0, bids: [level(99.9, 10), level(99.8, 12), level(99.7, 900), level(99.6, 11)], asks: [level(100.1, 9), level(100.2, 11), level(100.4, 1400), level(100.5, 12)], ...over });
const WALLET = `0x${"ab".repeat(20)}`;
const xray = (coin = "ETH") => ({
  coin,
  mid: 100,
  rows: [{ id: 1, source: "print", coin, t_ms: 1000, seen_ms: 1000, buy: true, px: 100, sz: 5000, usd: 500_000, prints: 1, taker: WALLET, tag: null, maker: null, maker_usd: 0, intent: null, confirmed: true, before_szi: null, after_szi: null }],
  whales: [{ address: WALLET, label: null, kind: "whale", vault: null, account_value: 1e6, read_ms: 1, positions: 1, largest_usd: 1e6, position: { coin, szi: 10, entry_px: 100, position_value: 1_000_000, liquidation_px: 91, leverage: 10, cross: true, unrealized_pnl: 0 } }],
});
const reference = (coin = "ETH", mid = 100.02) => ({ allowed: true, coin, quotes: [{ venue: "Binance", symbol: "X", bid: mid, ask: mid, mid, basis_bps: -2, age_ms: 10, stale: false, state: "live" }] });
const fillRow = { fill: true, t_ms: 2000, coin: "ETH", detail: "BUY 1 @ 100 ($100.00)", result: "maker", m5_bps: 0.5, m30_bps: null };

function page(over = {}) {
  const state = { reads: 0, feed: { book: book(), xray: xray(), reference: reference(), execLog: [fillRow], mid: 100, now: 10_000, ...over }, asked: [] };
  const io = {
    feed: () => {
      state.reads += 1;
      return state.feed;
    },
    namer: (address) => ({ label: `${address.slice(0, 6)}..${address.slice(-2)}`, named: false }),
    ask: (path, body) => {
      state.asked.push([path, body]);
      return state.answer ? state.answer(path, body) : Promise.resolve({});
    },
  };
  return { state, engine: new OverlayEngine(io) };
}

const input = (settings, over = {}) => ({ settings, market: "ETH", intervalMs: 60_000, candles: [{ t: 0, o: 100, h: 101, l: 99, c: 100, v: 1 }], tick: 0.1, visible: [0, 60_000], suppressed: false, feedsOn: true, ...over });
const on = (...ids) => ids.reduce((settings, id) => withOverlay(settings, id, { on: true }), DEFAULT_OVERLAYS);

test("with every overlay off nothing is read from the page and nothing changes", () => {
  const { state, engine } = page();
  assert.equal(engine.sync(input(DEFAULT_OVERLAYS)), false);
  assert.equal(state.reads, 0, "the page is not read");
  assert.deepEqual(engine.notes(), []);
  assert.equal(OverlayEngine.wantsStore(DEFAULT_OVERLAYS), false);
  assert.equal(OverlayEngine.wantsStore(on("fills")), true);
  assert.equal(OverlayEngine.wantsStore(on("levels")), false, "the levels read no store of their own");
});

test("a spread or a replay (suppressed) draws no overlay however they are set", () => {
  const { state, engine } = page();
  assert.equal(engine.sync(input(on("walls", "ghost"), { suppressed: true })), false);
  assert.equal(state.reads, 0);
});

test("walls: the book of this market gives walls and history; the book of another market gives a reason", () => {
  const { state, engine } = page();
  const settings = withOverlay(on("walls"), "walls", { mode: "usd", usd: 50_000 });
  assert.equal(engine.sync(input(settings)), true);
  assert.deepEqual(engine.wallsNow.walls.map((w) => w.px), [99.7, 100.4]);
  assert.equal(engine.walls.runs(0).length, 2);
  assert.deepEqual(engine.notes(), []);
  assert.equal(engine.sync(input(settings)), false, "the same page again: nothing new to draw");
  state.feed.book = book("BTC");
  state.feed.now += 10_000;
  engine.sync(input(settings));
  assert.ok(engine.notes().length === 0 || engine.notes().every((n) => /^walls: /.test(n)));
  engine.walls.clear();
  engine.sync(input(settings));
  assert.match(engine.notes().join(" "), /selected market only \(BTC\)/);
});

test("whale liquidations and bubbles come from X-Ray's view; another market's view gives reasons", () => {
  const { state, engine } = page();
  engine.sync(input(on("liq", "bubbles")));
  assert.equal(engine.liq.tags.length, 1);
  assert.equal(engine.liq.tags[0].px, 91);
  assert.equal(engine.bubbles.length, 1);
  assert.equal(engine.bubbles[0].address, WALLET);
  state.feed.xray = xray("BTC");
  engine.sync(input(on("liq", "bubbles")));
  assert.equal(engine.liq.tags.length, 0);
  assert.match(engine.notes().join(" | "), /whale liq: X-Ray reads the selected market only \(BTC\)/);
});

test("the ghost line follows the reference quote, builds its history, starts over for another venue or market and says why it is missing", () => {
  const { state, engine } = page();
  const settings = on("ghost");
  engine.sync(input(settings));
  assert.equal(engine.ghostQuote.venue, "Binance");
  assert.equal(engine.ghost.size(), 1);
  state.feed.now += 1000;
  state.feed.reference = reference("ETH", 100.05);
  assert.equal(engine.sync(input(settings)), true);
  assert.equal(engine.ghost.size(), 2);
  assert.equal(engine.ghost.last().px, 100.05);
  // the feeds go off: no quote and a reason in the words of the page
  state.feed.reference = { allowed: false };
  engine.sync(input(settings, { feedsOn: false }));
  assert.equal(engine.ghostQuote, null);
  assert.match(engine.ghostWhy, /feeds are off \(click Other venues/);
  // another market is another line
  state.feed.reference = reference("ETH");
  engine.sync(input(settings, { market: "BTC" }));
  assert.equal(engine.ghost.size(), 0);
  assert.match(engine.ghostWhy, /selected market only \(ETH\)/);
});

test("the user's fills of this market are arrows with their markouts, and a fill row that is not a fill is left out", () => {
  const { state, engine } = page();
  state.feed.execLog = [fillRow, { ...fillRow, fill: false }, { ...fillRow, coin: "BTC" }];
  engine.sync(input(on("fills")));
  assert.equal(engine.fills.length, 1);
  assert.equal(engine.fills[0].m5, 0.5);
  assert.equal(engine.fills[0].m30, null);
  state.feed.execLog = [];
  engine.sync(input(on("fills")));
  assert.match(engine.notes().join(" "), /fills: none of yours/);
});

test("the key levels ask for the hour bars once, use the answer, and ask again only when it is old", async () => {
  const { state, engine } = page();
  const today = Math.floor(10 * DAY_MS / DAY_MS) * DAY_MS;
  const yesterday = today - DAY_MS;
  const time = [];
  const high = [];
  const low = [];
  for (let h = 0; h < 36; h += 1) {
    time.push(yesterday + h * HOUR_MS);
    high.push(110 + (h % 24));
    low.push(90 + (h % 24));
  }
  state.answer = () => Promise.resolve({ time, high, low, volume: time.map(() => 5) });
  state.feed.now = today + 12 * HOUR_MS;
  const settings = on("levels");
  const candles = Array.from({ length: 30 }, (_, i) => ({ t: today + 11 * HOUR_MS + i * 60_000, o: 100, h: 101 + (i % 3), l: 99, c: 100, v: 1 }));
  engine.sync(input(settings, { candles, visible: null }));
  assert.deepEqual(state.asked, [["/api/script/bars", { coin: "ETH", interval: "1h", bars: 72 }]]);
  assert.match(engine.notes().join(" "), /reading the hour bars/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  engine.sync(input(settings, { candles, visible: null }));
  assert.equal(engine.keys.day.pdh, 133, "yesterday's high from the hour bars");
  assert.equal(engine.keys.day.pdl, 90);
  assert.ok(engine.keys.sessions.length > 0);
  assert.ok(engine.keys.profile);
  engine.sync(input(settings, { candles, visible: null }));
  assert.equal(state.asked.length, 1, "asked once");
  state.feed.now += 6 * 60_000;
  engine.sync(input(settings, { candles, visible: null }));
  assert.equal(state.asked.length, 2, "and again when the answer is five minutes old");
});

test("hour bars the core could not give are said, and what the chart holds is used instead", async () => {
  const { state, engine } = page();
  state.answer = () => Promise.reject(new Error("no such route"));
  const candles = Array.from({ length: 30 }, (_, i) => ({ t: i * 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }));
  state.feed.now = 40 * 60_000;
  engine.sync(input(on("levels"), { candles, visible: [0, 30 * 60_000] }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  engine.sync(input(on("levels"), { candles, visible: [0, 30 * 60_000] }));
  assert.match(engine.notes().join(" | "), /hour bars could not be read \(no such route\)/);
  assert.ok(engine.keys.profile, "the profile of the candles on show needs no hour bar");
  assert.equal(engine.keys.day, null);
});

test("the hour bars of an answer: time, high, low and volume where they are; a row that is not one is dropped", () => {
  assert.deepEqual(barsOf({ time: [1, 2, 3], high: [10, "x", 12], low: [9, 8, 0], volume: [5, 5, 5] }), [{ t: 1, h: 10, l: 9, v: 5 }]);
  assert.deepEqual(barsOf({ time: [1], high: [10], low: [9] }), [{ t: 1, h: 10, l: 9 }]);
  assert.deepEqual(barsOf(null), []);
  assert.deepEqual(barsOf({ time: [1] }), []);
});

test("a change of market starts every overlay over", () => {
  const { state, engine } = page();
  const settings = withOverlay(on("walls", "ghost"), "walls", { mode: "usd", usd: 50_000 });
  engine.sync(input(settings));
  assert.ok(engine.walls.count() > 0 && engine.ghost.size() > 0);
  state.feed.book = book("BTC");
  engine.sync(input(settings, { market: "BTC" }));
  assert.equal(engine.walls.count(), 2, "BTC's own walls, not ETH's history added to");
  assert.equal(engine.ghost.size() <= 1, true);
});
