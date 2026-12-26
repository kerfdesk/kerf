// The pair form's statistics (`/api/pairs/stats`): the requests of the form and the card's cells
// (src/pairStats.ts), the statistics themselves (src/demo/pairstats.ts: the least-squares beta, the
// spread's z-score, the AR(1) half-life), and the pairs of the sandbox's simulated core with a
// synchronized entry, a dollar-neutral hedge and the z-score that needs matching statistics.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { MIN_POINTS, netFundingApr, pairStats, zAt } from "../src/demo/pairstats.ts";
import { MAX_BARS, MIN_BARS, aprText, barsProblem, betaOf, betaSent, betaText, betaWarning, cardCells, entryOf, estimateRequest, halfLifeText, statsFunding, statsRows, tradedStatsRequest, zAgeText, zText } from "../src/pairStats.ts";
import { pairLedger } from "../src/pairLedger.ts";

const stats = (extra = {}) => ({ interval: "1h", bars: "168", hedge: "beta", beta: "1.2", ...extra });

test("the window is 30 to 360 whole bars", () => {
  assert.equal(MIN_BARS, 30);
  assert.equal(MAX_BARS, 360);
  for (const bars of ["30", "168", "360"]) assert.equal(barsProblem(bars), null, bars);
  for (const bars of ["29", "361", "", "x", "100.5"]) assert.equal(barsProblem(bars), "30 to 360 bars", `"${bars}"`);
});

test("an estimate asks for the least-squares beta, whatever the field holds; dollar-neutral asks for 1", () => {
  assert.deepEqual(estimateRequest("ETH", "BTC", stats()), { leg_a: "ETH", leg_b: "BTC", interval: "1h", bars: 168, hedge: "beta" });
  assert.deepEqual(estimateRequest("ETH", "BTC", stats({ interval: "15m", bars: "96", hedge: "dollar_neutral" })), { leg_a: "ETH", leg_b: "BTC", interval: "15m", bars: 96, hedge: "dollar_neutral" });
  assert.equal(estimateRequest("", "BTC", stats()), null);
  assert.equal(estimateRequest("ETH", "ETH", stats()), null);
  assert.equal(estimateRequest("ETH", "BTC", stats({ bars: "5" })), null);
});

test("the statistics behind a pair's z-score are built with the hedge the pair trades", () => {
  assert.deepEqual(tradedStatsRequest("ETH", "BTC", stats()), { leg_a: "ETH", leg_b: "BTC", interval: "1h", bars: 168, hedge: "beta", beta: 1.2 });
  assert.deepEqual(tradedStatsRequest("ETH", "BTC", stats({ hedge: "dollar_neutral", beta: "9" })), { leg_a: "ETH", leg_b: "BTC", interval: "1h", bars: 168, hedge: "dollar_neutral" });
  // a window that is not valid falls back to the default one: the pair still gets its z-score
  assert.equal(tradedStatsRequest("ETH", "BTC", stats({ bars: "7" })).bars, 168);
  // no beta to build them with
  assert.equal(tradedStatsRequest("ETH", "BTC", stats({ beta: "" })), null);
  assert.equal(tradedStatsRequest("ETH", "BTC", stats({ beta: "-1" })), null);
  assert.equal(tradedStatsRequest("ETH", "ETH", stats()), null);
});

test("what the pair is opened with: 1 for dollar-neutral, else the field", () => {
  assert.equal(betaSent({ hedge: "dollar_neutral", beta: "3" }), 1);
  assert.equal(betaSent({ hedge: "beta", beta: "1.37" }), 1.37);
  assert.equal(betaSent({ hedge: "beta", beta: "" }), 1);
  assert.equal(betaOf("0"), null);
  assert.equal(betaText(1.234567), "1.2346");
  assert.equal(betaText(2), "2");
  assert.equal(betaWarning(1.2), null);
  assert.match(betaWarning(-0.04), /^the estimated beta -0\.04 is not above zero: the legs did not move together over this window/);
  assert.match(betaWarning(0), /not above zero/);
});

test("the cells: a z-score, a funding rate and the half-life in words", () => {
  assert.equal(zText(1.839), "+1.84");
  assert.equal(zText(-0.004), "+0.00", "never a minus sign on a zero");
  assert.equal(zText(null), "—");
  assert.equal(aprText(8.14), "+8.1% APR");
  assert.equal(aprText(-12), "-12.0% APR");
  assert.equal(aprText(undefined), "—");
  assert.equal(halfLifeText(6.58, "1h"), "6.6 bars (6.6 h)");
  assert.equal(halfLifeText(8, "15m"), "8.0 bars (2.0 h)");
  assert.equal(halfLifeText(null, "1h"), "does not revert");
  assert.equal(zAgeText({ interval: "1h", bars: 168, at_ms: 1000, mean_ratio: 1, half_life_bars: null, correlation: 0.9 }, 1000 + 12 * 60_000), "1h · 168 bars · 12m 0s ago");
  assert.equal(zAgeText(null, 0), "");
});

const estimate = (extra = {}) => ({
  points: 168,
  from_ms: 0,
  to_ms: 1,
  ratio: 0.03781,
  ratio_mean: 0.0372,
  beta: 1.2345,
  correlation: 0.912,
  hedge: 1.2345,
  spread_mean: 0,
  spread_std: 0.01,
  z: 1.84,
  z_now: -0.31,
  half_life_bars: 6.58,
  interval: "1h",
  bars_asked: 168,
  hedge_mode: "beta",
  net_funding_apr_pct: { long_spread: 8.14, short_spread: -8.14 },
  legs: {},
  ...extra,
});

test("an estimate as the form writes it, for the direction chosen", () => {
  assert.deepEqual(statsRows(estimate(), true), { ratio: "0.03781", mean: "0.03720", beta: "1.2345", z: "+1.84", zNow: "-0.31", correlation: "0.91", halfLife: "6.6 bars (6.6 h)", funding: "+8.1% APR", window: "168 1h bars" });
  assert.equal(statsRows(estimate(), false).funding, "-8.1% APR");
  assert.equal(statsFunding(estimate({ net_funding_apr_pct: { long_spread: null, short_spread: 1 } }), true), null);
  assert.equal(statsRows(estimate({ half_life_bars: null, z_now: null }), true).halfLife, "does not revert");
  assert.equal(statsRows(estimate({ z_now: null }), true).zNow, "—");
});

const pair = (extra = {}) => ({
  config: { kind: "spread", leg_a: "ETH", leg_b: "BTC", beta: 1.2 },
  ratio: 0.0378,
  z_score: 1.5,
  z_stats: { interval: "1h", bars: 168, at_ms: 0, mean_ratio: 0.037, half_life_bars: 6.6, correlation: 0.9 },
  net_funding_apr_pct: 4.2,
  net_pnl_usd: 3.5,
  leg_a: { fees_usd: 0.1 },
  leg_b: { fees_usd: 0.1 },
  pnl_usd: 1.5,
  funding_usd: 2,
  ...extra,
});

test("the card: ratio, z with the age of its statistics, combined funding; an old core's card has none", () => {
  const cells = cardCells(pair(), 5 * 60_000);
  assert.equal(cells.ratio, "0.03780");
  assert.equal(cells.z, "+1.50");
  assert.equal(cells.funding, "+4.2% APR");
  assert.match(cells.zTitle, /\(1h · 168 bars · 5m 0s ago\)/);
  const none = cardCells(pair({ ratio: null, z_score: null, z_stats: null, net_funding_apr_pct: null }), 0);
  assert.deepEqual([none.ratio, none.z, none.funding], ["—", "—", "—"]);
  assert.match(none.zTitle, /^no z-score: it needs statistics of these legs built with the beta this pair trades/);
  const older = cardCells({}, 0);
  assert.deepEqual([older.ratio, older.z, older.funding], ["—", "—", "—"]);
  assert.equal(entryOf(pair()), "passive");
  assert.equal(entryOf(pair({ config: { kind: "spread", entry: "synchronized" } })), "synchronized");
  assert.equal(entryOf(pair({ config: { kind: "carry", entry: "synchronized" } })), "passive");
});

test("the ledger's net is the core's own net PnL when it sends one", () => {
  const withNet = pairLedger(pair(), 0);
  assert.equal(withNet.netUsd, 3.5);
  const { net_pnl_usd, ...older } = pair();
  assert.equal(pairLedger(older, 0).netUsd, 3.5, "pnl 1.5 plus funding 2");
});

// the statistics themselves

/** A deterministic stream of numbers in (-0.5, 0.5). */
function noise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}

/** Leg B a random walk; leg A moves `beta` times B's log returns plus a spread that reverts with `phi` per bar. */
function series(n, beta, phi, seed) {
  const next = noise(seed);
  let lb = Math.log(100);
  let x = 0;
  const a = [];
  const b = [];
  for (let i = 0; i < n; i += 1) {
    lb += next() * 0.02;
    x = phi * x + next() * 0.004;
    const t = i * 3_600_000;
    a.push({ t, c: Math.exp(3 + beta * lb + x) });
    b.push({ t, c: Math.exp(lb) });
  }
  return { a, b };
}

test("stats: the beta and the correlation come from the log returns", () => {
  const { a, b } = series(360, 1.5, 0.9, 7);
  const result = pairStats(a, b, null);
  assert.equal(result.points, 360);
  assert.ok(Math.abs(result.beta - 1.5) < 0.1, `beta ${result.beta}`);
  assert.ok(result.correlation > 0.9, `correlation ${result.correlation}`);
  assert.equal(result.hedge, result.beta, "no hedge given: the estimate");
  assert.equal(result.from_ms, 0);
  assert.equal(result.to_ms, 359 * 3_600_000);
  assert.ok(Math.abs(result.ratio - a[359].c / b[359].c) < 1e-12);
});

test("stats: the z-score is the last close's distance from the spread's mean, and the hedge is the one given", () => {
  const { a, b } = series(200, 1, 0.8, 11);
  const result = pairStats(a, b, 1);
  assert.equal(result.hedge, 1);
  const spread = a.map((p, i) => Math.log(p.c) - Math.log(b[i].c));
  const mean = spread.reduce((sum, s) => sum + s, 0) / spread.length;
  const std = Math.sqrt(spread.reduce((sum, s) => sum + (s - mean) ** 2, 0) / (spread.length - 1));
  assert.ok(Math.abs(result.spread_mean - mean) < 1e-12 && Math.abs(result.spread_std - std) < 1e-12);
  assert.ok(Math.abs(result.z - (spread[199] - mean) / std) < 1e-9);
  assert.ok(Math.abs(zAt(result, a[199].c, b[199].c) - result.z) < 1e-9, "at the last close's prices z_now is z");
  // leg A two spreads above the mean at B's last price
  const up = Math.exp(result.spread_mean + 2 * result.spread_std + Math.log(b[199].c));
  assert.ok(Math.abs(zAt(result, up, b[199].c) - 2) < 1e-9);
  assert.equal(zAt(result, 0, 1), null);
  // another hedge is another spread: the same closes, another z
  assert.notEqual(pairStats(a, b, 2).z, result.z);
});

test("stats: a spread that reverts has a half-life, a walk that does not has none or a much longer one", () => {
  const reverting = pairStats(series(360, 1, 0.9, 3).a, series(360, 1, 0.9, 3).b, 1);
  assert.ok(reverting.half_life_bars > 4 && reverting.half_life_bars < 10, `${reverting.half_life_bars}`);
  const walking = pairStats(series(360, 1, 1, 3).a, series(360, 1, 1, 3).b, 1);
  assert.ok(walking.half_life_bars === null || walking.half_life_bars > 2 * reverting.half_life_bars, `${walking.half_life_bars} against ${reverting.half_life_bars}`);
});

test("stats: only common closes count, and too few or no movement is refused with the reason", () => {
  const { a, b } = series(60, 1, 0.8, 5);
  // B misses every third close, A has a bad price at one of them
  const gappy = b.filter((_, i) => i % 3 !== 0);
  const bad = a.map((p, i) => (i === 1 ? { t: p.t, c: Number.NaN } : p));
  assert.equal(pairStats(bad, gappy, null).points, 39);
  assert.equal(MIN_POINTS, 30);
  assert.throws(() => pairStats(a.slice(0, 20), b.slice(0, 20), null), /^Error: 20 candles of the two markets line up, at least 30 are needed$/);
  const flat = a.map((p) => ({ t: p.t, c: 100 }));
  assert.throws(() => pairStats(flat, b, null), /one of the markets did not move over the window: no hedge ratio/);
  assert.throws(() => pairStats(a, b, Number.POSITIVE_INFINITY), /the hedge ratio is not a number/);
});

test("stats: funding is B's rate times the hedge less A's for a long spread, the reverse for a short one", () => {
  assert.ok(Math.abs(netFundingApr(true, 1.5, 0.00001, 0.00002) - (1.5 * 0.00002 - 0.00001) * 24 * 365 * 100) < 1e-9);
  assert.ok(Math.abs(netFundingApr(false, 1.5, 0.00001, 0.00002) + netFundingApr(true, 1.5, 0.00001, 0.00002)) < 1e-9);
});

// the pairs of the simulated core

const NOW = 1_795_800_000_000;

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const pair = (id) => sim.state().pairs.find((p) => p.id === id);
  return { sim, post, ok, run, pair };
}

const legs = { leg_a: "ETH", leg_b: "BTC" };

test("sandbox: /api/pairs/stats computes the statistics of the sandbox's own candles", () => {
  const d = desk(51);
  const answer = d.ok("/api/pairs/stats", { ...legs, interval: "1h", bars: 120 });
  assert.equal(answer.points, 120);
  assert.equal(answer.interval, "1h");
  assert.equal(answer.bars_asked, 120);
  assert.equal(answer.hedge_mode, "beta");
  assert.equal(answer.hedge, answer.beta, "no beta given: the estimate");
  for (const key of ["from_ms", "to_ms", "ratio", "ratio_mean", "correlation", "spread_mean", "spread_std", "z", "z_now", "half_life_bars", "net_funding_apr_pct", "legs"]) assert.ok(key in answer, key);
  assert.ok(Number.isFinite(answer.z) && Number.isFinite(answer.z_now));
  assert.deepEqual(Object.keys(answer.net_funding_apr_pct), ["long_spread", "short_spread"]);
  assert.equal(answer.legs.leg_a.coin, "ETH");
  assert.equal(answer.legs.leg_b.spot, false);
  assert.ok(answer.correlation >= -1 && answer.correlation <= 1);
  // it is the statistics of those candles: the same call again is the same answer
  assert.deepEqual(d.ok("/api/pairs/stats", { ...legs, interval: "1h", bars: 120 }).beta, answer.beta);
  // 15 minute candles, a window clamped to the 360 the sandbox keeps, dollar-neutral builds with 1
  assert.equal(d.ok("/api/pairs/stats", { ...legs, interval: "15m", bars: 999 }).points, 360);
  const neutral = d.ok("/api/pairs/stats", { ...legs, hedge: "dollar_neutral", beta: 7 });
  assert.equal(neutral.hedge, 1);
  assert.equal(neutral.hedge_mode, "dollar_neutral");
  assert.equal(d.ok("/api/pairs/stats", { ...legs, hedge: "beta", beta: 0.8 }).hedge, 0.8);
});

test("sandbox: /api/pairs/stats refuses what the core refuses", () => {
  const d = desk(52);
  const refused = (body) => d.post("/api/pairs/stats", body).body.error;
  assert.equal(refused({ leg_a: "ETH", leg_b: "ETH" }), "the two legs must be different markets");
  assert.equal(refused({ ...legs, interval: "5m" }), "pair statistics use 15m or 1h candles");
  assert.equal(refused({ ...legs, beta: -1 }), "beta must be a positive number");
  assert.equal(refused({ ...legs, beta: 0 }), "beta must be a positive number");
  assert.match(refused({ leg_a: "@107", leg_b: "ETH" }), /is a spot pair: pair statistics are for two perps$/);
  assert.equal(refused({ leg_a: "ETH", leg_b: "nowhere" }), "unknown market nowhere");
});

test("sandbox: a pair gets a z-score only from statistics built with the beta it trades", () => {
  const d = desk(53);
  const sizeA = { ...legs, long_spread: true, usd_per_leg: 2000, tp_pct: null, sl_pct: null, close_mode: "taker", funding_guard: null };
  const first = d.ok("/api/pairs/start", { kind: "spread", ...sizeA, beta: 1.3 });
  assert.equal(d.pair(first.id).z_score, null, "no statistics yet");
  assert.equal(d.pair(first.id).z_stats, null);
  d.ok("/api/pairs/close", { id: first.id, mode: "taker" });
  // statistics with another beta do not describe this pair's spread
  d.ok("/api/pairs/stats", { ...legs, hedge: "beta", beta: 0.9 });
  const second = d.ok("/api/pairs/start", { kind: "spread", ...sizeA, beta: 1.3 });
  assert.equal(d.pair(second.id).z_score, null);
  d.ok("/api/pairs/close", { id: second.id, mode: "taker" });
  // with the beta the pair trades they do
  const stats = d.ok("/api/pairs/stats", { ...legs, hedge: "beta", beta: 1.3, interval: "15m", bars: 96 });
  const third = d.ok("/api/pairs/start", { kind: "spread", ...sizeA, beta: 1.3 });
  const card = d.pair(third.id);
  assert.ok(Number.isFinite(card.z_score));
  assert.equal(card.z_stats.interval, "15m");
  assert.equal(card.z_stats.bars, 96);
  assert.equal(card.z_stats.at_ms, d.sim.now);
  assert.equal(card.z_stats.correlation, stats.correlation);
  assert.equal(card.z_stats.mean_ratio, stats.ratio_mean);
  assert.equal(card.z_stats.half_life_bars, stats.half_life_bars);
  // the card's z is the statistics' own at the pair's mids
  const a = d.sim.byCoin.get("ETH");
  const b = d.sim.byCoin.get("BTC");
  const expected = zAt(stats, (a.bid + a.ask) / 2, (b.bid + b.ask) / 2);
  assert.ok(Math.abs(card.z_score - expected) < 1e-9, `${card.z_score} against ${expected}`);
});

test("sandbox: the card carries the ratio, the combined funding and the net PnL", () => {
  const d = desk(54);
  const started = d.ok("/api/pairs/start", { kind: "spread", ...legs, long_spread: true, usd_per_leg: 2000, beta: 1.5, close_mode: "taker" });
  d.run(40);
  const card = d.pair(started.id);
  const a = d.sim.byCoin.get("ETH");
  const b = d.sim.byCoin.get("BTC");
  assert.ok(Math.abs(card.ratio - (a.bid + a.ask) / (b.bid + b.ask)) < 1e-9);
  assert.ok(Math.abs(card.net_funding_apr_pct - netFundingApr(true, 1.5, a.funding, b.funding)) < 1e-9);
  assert.equal(card.net_pnl_usd, card.pnl_usd + card.funding_usd);
  assert.equal(card.config.entry, "passive");
  assert.equal("hedge" in card.config, false, "the core keeps the beta, not the word");
  assert.equal(card.config.beta, 1.5);
  for (const value of [card.ratio, card.net_funding_apr_pct, card.net_pnl_usd]) assert.ok(Number.isFinite(value));
});

test("sandbox: a synchronized entry takes both legs in the same step", () => {
  const d = desk(55);
  const started = d.ok("/api/pairs/start", { kind: "spread", ...legs, long_spread: true, usd_per_leg: 3000, beta: 1.4, entry: "synchronized", close_mode: "taker" });
  const card = d.pair(started.id);
  assert.equal(card.config.entry, "synchronized");
  assert.equal(card.state, "open", "no chase: both legs are in");
  assert.equal(card.leg_a.position, card.leg_a.target_sz);
  assert.equal(card.leg_b.position, `-${card.leg_b.target_sz}`);
  assert.equal(card.chase.phase, "done");
  assert.ok(card.events.some((e) => e.kind === "entry" && /^synchronized entry: IOC BUY [\d.]+ ETH and IOC SELL [\d.]+ BTC sent in the same step, within 10 bps of the best$/.test(e.text)));
  assert.equal(d.sim.state().orders.filter((o) => o.owner.startsWith("pair#")).length, 0, "nothing rests: no passive leg");
  const ios = d.sim.state().exec_log.filter((row) => row.owner === `pair#${started.id}` && row.kind === "ioc");
  assert.ok(ios.length >= 2, `${ios.length} IOCs`);
  // a short spread sells A and buys B
  const short = d.ok("/api/pairs/start", { kind: "spread", leg_a: "SOL", leg_b: "ETH", long_spread: false, usd_per_leg: 2000, beta: 1, entry: "synchronized", close_mode: "taker" });
  const shortCard = d.pair(short.id);
  assert.ok(Number(shortCard.leg_a.position) < 0 && Number(shortCard.leg_b.position) > 0);
  // the unwind is the card's close
  d.ok("/api/pairs/close", { id: started.id, mode: "taker" });
  assert.equal(d.pair(started.id).state, "closed");
});

test("sandbox: a dollar-neutral pair sizes leg B at the notional of leg A and reads a beta of 1", () => {
  const d = desk(56);
  const started = d.ok("/api/pairs/start", { kind: "spread", ...legs, long_spread: true, usd_per_leg: 4000, beta: 3.7, hedge: "dollar_neutral", entry: "synchronized", close_mode: "taker" });
  const card = d.pair(started.id);
  assert.equal(Number(card.config.beta), 1);
  assert.equal(card.config.beta, 1, "the beta given is ignored");
  const a = d.sim.byCoin.get("ETH");
  const b = d.sim.byCoin.get("BTC");
  const notionalA = Math.abs(Number(card.leg_a.position)) * ((a.bid + a.ask) / 2);
  const notionalB = Math.abs(Number(card.leg_b.position)) * ((b.bid + b.ask) / 2);
  assert.ok(Math.abs(notionalB / notionalA - 1) < 0.03, `B ${notionalB} against A ${notionalA}`);
  // a z-score needs statistics with the hedge of 1
  d.ok("/api/pairs/stats", { ...legs, hedge: "dollar_neutral" });
  const second = d.ok("/api/pairs/start", { kind: "spread", ...legs, long_spread: true, usd_per_leg: 4000, beta: 3.7, hedge: "dollar_neutral", close_mode: "taker" });
  assert.ok(Number.isFinite(d.pair(second.id).z_score));
});

test("sandbox: the entry and hedge modes are checked, and a carry is always passive", () => {
  const d = desk(57);
  const spread = { kind: "spread", ...legs, long_spread: true, usd_per_leg: 2000, beta: 1 };
  assert.equal(d.post("/api/pairs/start", { ...spread, entry: "fast" }).body.error, "unknown entry 'fast' (passive or synchronized)");
  assert.equal(d.post("/api/pairs/start", { ...spread, hedge: "gamma" }).body.error, "unknown hedge 'gamma' (beta or dollar_neutral)");
  const carry = d.post("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, entry: "synchronized" });
  assert.equal(carry.body.ok, false);
  assert.match(carry.body.error, /^a carry is entered passively/);
  const passive = d.ok("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, close_mode: "taker", funding_guard: null });
  assert.equal(d.pair(passive.id).config.entry, "passive");
  assert.equal(d.pair(passive.id).z_score, null);
  assert.ok(Number.isFinite(d.pair(passive.id).net_funding_apr_pct));
});
