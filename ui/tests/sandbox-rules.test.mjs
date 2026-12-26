// The sandbox's rule engine: each trigger judged on a reading, the readings in the core's words, ALL and ANY
// with a trigger that has no data, and the edge a rule fires on (crates/hl-engines/src/rules.rs). No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, inWindow, judge, newsMatches } from "../src/demo/rules.ts";

const NOW = Date.UTC(2026, 10, 30, 14, 5, 0);
const readings = (patch = {}) => ({
  mid: 64.123,
  obi: 0.31,
  vpin: 0.71,
  xray: true,
  prints_from: 100_000,
  absorbed: { bid: null, ask: null },
  prints: [],
  zones: [],
  funding_bps_h: 0.125,
  spread_bps: 1.8,
  position: 0,
  upnl: null,
  ...patch,
});
const j = (trigger, patch = {}, news = []) => judge(trigger, readings(patch), NOW, news, "BTC", true);

test("a price trigger is true above or below the mid, and has no data without one", () => {
  assert.deepEqual(j({ kind: "price_above", px: 60 }), { truth: true, reading: "mid 64.12" });
  assert.deepEqual(j({ kind: "price_below", px: 60 }), { truth: false, reading: "mid 64.12" });
  assert.deepEqual(j({ kind: "price_above", px: 60 }, { mid: null }), { truth: null, reading: "mid -" });
});

test("OBI and VPIN read as the core reads them: signed, and VPIN says it has no value yet", () => {
  assert.deepEqual(j({ kind: "obi_above", value: 0.3 }), { truth: true, reading: "OBI +0.31" });
  assert.deepEqual(j({ kind: "obi_below", value: -0.3 }, { obi: -0.42 }), { truth: true, reading: "OBI -0.42" });
  assert.deepEqual(j({ kind: "obi_above", value: 0.3 }, { obi: null }), { truth: null, reading: "OBI -" });
  assert.deepEqual(j({ kind: "vpin_above", value: 0.7 }), { truth: true, reading: "VPIN 0.71" });
  assert.deepEqual(j({ kind: "vpin_above", value: 0.8 }), { truth: false, reading: "VPIN 0.71" });
  assert.deepEqual(j({ kind: "vpin_above", value: 0.6 }, { vpin: null }), { truth: null, reading: "VPIN has no value yet" });
});

test("an absorption counts for five seconds and says which side", () => {
  assert.deepEqual(j({ kind: "absorption", side: "bid" }), { truth: false, reading: "no absorption" });
  assert.deepEqual(j({ kind: "absorption", side: "bid" }, { absorbed: { bid: NOW - 4000, ask: null } }), { truth: true, reading: "absorption at the bid" });
  assert.equal(j({ kind: "absorption", side: "bid" }, { absorbed: { bid: NOW - 6000, ask: null } }).truth, false, "after five seconds it is gone");
  assert.equal(j({ kind: "absorption", side: "ask" }, { absorbed: { bid: NOW - 1000, ask: null } }).truth, false, "the other side is the other side");
  assert.deepEqual(j({ kind: "absorption", side: "any" }, { absorbed: { bid: NOW - 1000, ask: NOW - 2000 } }), { truth: true, reading: "absorption at the bid and the ask" });
});

test("a whale print is the biggest row of the last ten seconds that passes the size, the side and the intents", () => {
  const prints = [
    { buy: true, usd: 300_000, intent: "open_long", at_ms: NOW - 3000 },
    { buy: true, usd: 900_000, intent: "add_long", at_ms: NOW - 12_000 },
    { buy: false, usd: 400_000, intent: "close_long", at_ms: NOW - 1000 },
  ];
  const whale = (side, intents, min = 250_000) => j({ kind: "whale_print", min_usd: min, side, intents }, { prints });
  assert.deepEqual(whale("buy", []), { truth: true, reading: "buy $300k opens a long" }, "the older, larger row is past the window");
  assert.deepEqual(whale("any", []), { truth: true, reading: "sell $400k closes a long" });
  assert.deepEqual(whale("sell", ["open_long"]), { truth: false, reading: "no print" });
  assert.deepEqual(j({ kind: "whale_print", min_usd: 20_000, side: "any", intents: [] }), { truth: false, reading: "no print; X-Ray keeps prints from $100k" }, "a sum X-Ray never shows says so");
  assert.equal(whale("buy", ["open_long"]).truth, true);
  assert.equal(whale("buy", [], 500_000).truth, false);
  assert.deepEqual(j({ kind: "whale_print", min_usd: 250_000, side: "any", intents: [] }, { xray: false, prints }), { truth: null, reading: "X-Ray does not read this market" });
});

test("a liquidation zone near the mid: the nearest that is big enough, on the side asked", () => {
  const zones = [
    { longs: true, usd: 2_000_000, distance_bps: -40 },
    { longs: false, usd: 800_000, distance_bps: 25 },
  ];
  const near = (within, min, side) => j({ kind: "magnet_near", within_bps: within, min_usd: min, side }, { zones });
  assert.deepEqual(near(50, 1_000_000, "any"), { truth: true, reading: "longs $2.0M at -40 bps" });
  assert.deepEqual(near(50, 500_000, "shorts"), { truth: true, reading: "shorts $800k at +25 bps" });
  assert.deepEqual(near(30, 1_000_000, "any"), { truth: false, reading: "no zone near" });
  assert.equal(j({ kind: "magnet_near", within_bps: 50, min_usd: 0, side: "any" }, { xray: false, zones }).truth, null);
});

test("funding, spread, P&L, position and the clock", () => {
  assert.deepEqual(j({ kind: "funding_above", bps_per_hour: 0.1 }), { truth: true, reading: "funding bps/h 0.125" });
  assert.equal(j({ kind: "funding_below", bps_per_hour: 0.1 }).truth, false);
  assert.equal(j({ kind: "funding_above", bps_per_hour: 0.1 }, { funding_bps_h: null }).truth, null, "a spot market has no funding");
  assert.deepEqual(j({ kind: "spread_below", bps: 2 }), { truth: true, reading: "spread bps 1.80" });
  assert.deepEqual(j({ kind: "pnl_above", usd: 50 }), { truth: false, reading: "flat" }, "false while flat, not unknown");
  assert.deepEqual(j({ kind: "pnl_above", usd: 50 }, { position: 2, upnl: 120_000 }), { truth: true, reading: "P&L $120k" });
  assert.deepEqual(j({ kind: "pnl_below", usd: -10 }, { position: -1, upnl: -250 }), { truth: true, reading: "P&L -$250" });
  assert.equal(j({ kind: "pnl_below", usd: -10 }, { position: 1, upnl: null }).truth, null);
  assert.deepEqual(j({ kind: "position", state: "flat" }), { truth: true, reading: "flat" });
  assert.deepEqual(j({ kind: "position", state: "long" }, { position: -3 }), { truth: false, reading: "short" });
  assert.deepEqual(j({ kind: "time_between", from: "14:00", to: "15:00" }), { truth: true, reading: "14:05 UTC" });
  assert.equal(inWindow(NOW, "22:00", "06:00"), false);
  assert.equal(inWindow(Date.UTC(2026, 10, 30, 23, 30), "22:00", "06:00"), true, "a window wraps midnight");
  assert.equal(inWindow(Date.UTC(2026, 10, 30, 5, 59), "22:00", "06:00"), true);
  assert.equal(inWindow(Date.UTC(2026, 10, 30, 6, 0), "22:00", "06:00"), false, "the end is outside");
});

test("news counts when a keyword is in the headline (any case) and the market is among the ones it names; an item that names none counts for every market", () => {
  assert.equal(newsMatches(["etf"], "BTC", "Spot Bitcoin ETF approved", ["BTC"]), true);
  assert.equal(newsMatches(["etf"], "BTC", "Spot Bitcoin ETF approved", ["ETH"]), false);
  assert.equal(newsMatches(["etf"], "BTC", "Spot Bitcoin ETF approved", []), true);
  assert.equal(newsMatches(["sec"], "BTC", "Spot Bitcoin ETF approved", []), false);
  const items = [{ id: "n1", t_ms: NOW - 20_000, source: "test", headline: "BTC ETF news", url: null, coins: ["BTC"], matched: [] }];
  const trigger = (windowS) => ({ kind: "news", keywords: ["etf"], window_s: windowS });
  assert.deepEqual(j(trigger(60), {}, items), { truth: true, reading: "news: BTC ETF news" });
  assert.deepEqual(j(trigger(10), {}, items), { truth: false, reading: "no news" }, "outside the window");
  assert.deepEqual(judge(trigger(60), readings(), NOW, items, "BTC", false), { truth: null, reading: "news needs the read-only market feeds" });
  assert.deepEqual(judge({ kind: "position", state: "flat" }, null, NOW, [], "BTC", true), { truth: null, reading: "no data for this market yet" });
});

test("ALL needs every trigger true and one false decides; ANY needs one true; a trigger with no data leaves the answer unknown unless another decides", () => {
  assert.equal(combine("all", [true, true]), true);
  assert.equal(combine("all", [true, false, null]), false);
  assert.equal(combine("all", [true, null]), null);
  assert.equal(combine("any", [false, true, null]), true);
  assert.equal(combine("any", [false, null]), null);
  assert.equal(combine("any", [false, false]), false);
});
