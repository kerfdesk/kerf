// The sandbox's Execution Leak Audit (src/demo/tca.ts and its hooks in sim.ts): the answer of
// `GET /api/analytics/tca` is computed from the simulator's own fills, markouts and funding payments,
// with the contract's definitions and sign convention, and agrees with the sandbox's own ANALYTICS and
// journal answers for the same range.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tcaNote, tcaOf, tcaStop } from "../src/demo/tca.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { readTca, tcaCards, leakSentence } from "../src/tca.ts";

const NOW = 1_795_800_000_000;

function desk(seed = 7, onMessage = () => {}) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(onMessage);
  const get = (path) => sim.request("GET", path);
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const tca = (range = "session") => get(`/api/analytics/tca?range=${range}`).body.data;
  return { sim, get, post, ok, run, tca };
}

/** The simulator after trades that open and close positions, a spot buy and a stop that fires. */
function tradedDesk() {
  const d = desk(7);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
  d.run(60);
  d.ok("/api/chase/start", { coin: "ETH", is_buy: false, usd: 2500, offset_ticks: 0 });
  d.run(300);
  d.ok("/api/positions/close", { coin: "ETH", fraction: 1, maker: false });
  d.run(60);
  d.ok("/api/chase/start", { coin: "@107", is_buy: true, usd: 800, offset_ticks: 0 });
  d.run(300);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  d.run(60);
  return d;
}

/** The fills of the simulator's CSV export: the numbers the audit must agree with, read a second way. */
function csvFills(sim) {
  const lines = sim.csv().trimEnd().split("\n");
  const head = lines[0].split(",");
  const col = (name) => head.indexOf(name);
  return lines
    .slice(1)
    .map((line) => line.split(","))
    .filter((row) => row[col("trade_id")] !== "")
    .map((row) => ({
      market: row[col("market")],
      side: row[col("side")],
      price: Number(row[col("price")]),
      size: Number(row[col("size")]),
      usd: Number(row[col("notional_usd")]),
      liquidity: row[col("liquidity")],
      fee: Number(row[col("fee_usd")]),
      builder: row[col("builder_fee_usd")] === "" ? 0 : Number(row[col("builder_fee_usd")]),
      m5: row[col("markout_5s_bps")] === "" ? null : Number(row[col("markout_5s_bps")]),
      m30: row[col("markout_30s_bps")] === "" ? null : Number(row[col("markout_30s_bps")]),
    }));
}

const close = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} against ${b}`);

/** every number in an answer is a real number (or a null the journal could not give) */
function assertFinite(value, path = "$") {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) if (item !== null) assertFinite(item, `${path}.${key}`);
}

// the definitions, on records made by hand

const market = (over = {}) => ({ spot: false, takerBps: 4.5, makerBps: 1.5, builderBps: 0.5, ...over });
const record = (over = {}) => ({ t: 1000, coin: "HYPE", isBuy: true, px: 100, sz: 10, usd: 1000, liquidity: "maker", fee: 0.2, builder: 0.05, m5: null, m30: null, ...over });
const source = (fills, over = {}) => ({ fills, fundings: [], market: () => market(), from_ms: 0, to_ms: 10_000, ...over });

test("adverse selection: the markout of the maker fills, signed as a cost, in bps of the fills measured", () => {
  const a = tcaOf(
    source([
      // bought at 100, the mid fell 2 bps after 5 s and 5 bps after 30 s: against us
      record({ m5: -2, m30: -5 }),
      // sold, the mid fell 3 bps in our favour after 30 s; not measured at 5 s yet
      record({ isBuy: false, m30: 3 }),
      // not measured at all
      record(),
    ]),
    "session",
  ).adverse;
  assert.equal(a.maker_fills, 3);
  assert.deepEqual([a.measured_5s, a.measured_30s], [1, 2]);
  close(a.cost_5s_usd, 0.2, 1e-12, "5 s");
  close(a.cost_5s_bps, 2, 1e-9, "5 s bps");
  // 0.5 lost and 0.3 gained over $2000 measured
  close(a.cost_30s_usd, 0.2, 1e-12, "30 s");
  close(a.cost_30s_bps, 1, 1e-9, "30 s bps");
});

test("a taker fill's markout is not adverse selection, and nothing measured is null, not zero", () => {
  const a = tcaOf(source([record({ liquidity: "taker", m5: -9, m30: -9 }), record()]), "session").adverse;
  assert.equal(a.maker_fills, 1);
  assert.deepEqual([a.measured_5s, a.measured_30s], [0, 0]);
  assert.deepEqual([a.cost_5s_usd, a.cost_5s_bps, a.cost_30s_usd, a.cost_30s_bps], [null, null, null, null]);
});

test("slippage: a taker fill against the mid at the moment of the fill, in bps of the fills measured", () => {
  const buy = record({ liquidity: "taker", px: 100.05, sz: 10, usd: 1000.5 });
  const sell = record({ liquidity: "taker", isBuy: false, px: 99.9, sz: 10, usd: 999 });
  // gained: a buy below the mid
  const gain = record({ liquidity: "taker", px: 99.99, sz: 10, usd: 999.9 });
  for (const fill of [buy, sell, gain]) tcaNote(fill, 100);
  const s = tcaOf(source([buy, sell, gain]), "session").slippage;
  assert.equal(s.taker_fills, 3);
  // 0.5 + 1.0 - 0.1
  close(s.slippage_usd, 1.4, 1e-9, "slippage");
  close(s.slippage_bps, (1.4 / (1000.5 + 999 + 999.9)) * 10_000, 1e-9, "slippage bps");
  assert.equal(s.stops, 0);
  assert.equal(s.stop_overrun_usd, null);
  // a taker fill the simulator did not note has nothing to be measured against
  const none = tcaOf(source([record({ liquidity: "taker" })]), "session").slippage;
  assert.deepEqual([none.taker_fills, none.slippage_usd, none.slippage_bps], [0, null, null]);
});

test("stop overrun: the fill of a stop-loss against its trigger, and a stop is not counted as slippage too", () => {
  const long = record({ liquidity: "taker", isBuy: false, px: 98.8, sz: 10, usd: 988 });
  const short = record({ liquidity: "taker", isBuy: true, px: 101.5, sz: 4, usd: 406 });
  const rung = record({ liquidity: "taker", isBuy: false, px: 104.9, sz: 5, usd: 524.5 });
  for (const fill of [long, short, rung]) tcaNote(fill, 100);
  tcaStop(long, 99, "sl");
  tcaStop(short, 101, "sl");
  // a take-profit is a stop of the exchange too, but not a stop-loss: measured as slippage
  tcaStop(rung, 105, "tp");
  const s = tcaOf(source([long, short, rung]), "session").slippage;
  assert.equal(s.stops, 2);
  // a long's stop at 99 filled at 98.8: 0.2 x 10; a short's at 101 filled at 101.5: 0.5 x 4
  close(s.stop_overrun_usd, 2 + 2, 1e-9, "overrun");
  close(s.stop_overrun_bps, (4 / (988 + 406)) * 10_000, 1e-9, "overrun bps");
  assert.equal(s.taker_fills, 1);
  // the take-profit sold at 104.9 against a mid of 100: a gain of 4.9 x 5
  close(s.slippage_usd, -(104.9 - 100) * 5, 1e-9, "the take-profit");
  assert.ok(s.slippage_usd < 0);
});

test("fees: paid, maker share, what the maker fills saved, what the VIP tier saved, the all-taker reference", () => {
  const maker = record({ usd: 1000, fee: 0.15 + 0.05, builder: 0.05 });
  const taker = record({ liquidity: "taker", usd: 500, fee: 0.225 + 0.025, builder: 0.025 });
  // a spot buy pays its fee in the token and no builder fee
  const spot = record({ coin: "@107", usd: 200, fee: 0.14, builder: 0, liquidity: "taker" });
  const f = tcaOf(source([maker, taker, spot], { market: (coin) => (coin === "@107" ? market({ spot: true, takerBps: 7, makerBps: 4 }) : market()) }), "session");
  close(f.volume_usd, 1700, 1e-9, "volume");
  close(f.fees.paid_usd, 0.2 + 0.25 + 0.14, 1e-12, "paid");
  close(f.fees.paid_bps, ((0.2 + 0.25 + 0.14) / 1700) * 10_000, 1e-9, "paid bps");
  close(f.fees.builder_paid_usd, 0.075, 1e-12, "builder");
  assert.deepEqual([f.fees.maker_volume_usd, f.fees.taker_volume_usd], [1000, 700]);
  close(f.fees.maker_pct, (1000 / 1700) * 100, 1e-9, "maker share");
  // the maker fill at the taker rate (a taker order carries no builder code), minus all it paid, KERF's fee included:
  // 1000 x 4.5 bps - (0.15 + 0.05)
  close(f.fees.maker_saved_usd, 0.25, 1e-12, "maker saved");
  // the Standard builder fee is the one charged: nothing saved by a tier
  close(f.fees.vip_saved_usd, 0, 1e-12, "vip saved");
  // all taker: 1000 x 4.5 bps + 500 x 4.5 bps + 200 x 7 bps (a taker order carries no builder code)
  close(f.fees.taker_only_usd, 0.45 + 0.225 + 0.14, 1e-12, "taker only");
  // a lower builder fee than the Standard one is the VIP tier's saving
  const pro = tcaOf(source([record({ usd: 1000, builder: 0.02 })]), "session");
  close(pro.fees.vip_saved_usd, 0.03, 1e-12, "pro tier");
});

test("funding: net as cash flow, paid and received, and the cost in bps of the traded volume", () => {
  const f = tcaOf(source([record({ usd: 2000 })], { fundings: [{ t: 500, usdc: -0.3 }, { t: 600, usdc: 0.1 }, { t: 700, usdc: -0.1 }, { t: 99_999, usdc: -50 }] }), "session").funding;
  close(f.net_usd, -0.3, 1e-12, "net");
  close(f.paid_usd, 0.4, 1e-12, "paid");
  close(f.received_usd, 0.1, 1e-12, "received");
  // a cost: more was paid than received
  close(f.cost_bps, (0.3 / 2000) * 10_000, 1e-9, "cost bps");
  // no fills, so no volume to measure it over: the bps is not known
  assert.equal(tcaOf(source([], { fundings: [{ t: 500, usdc: -0.3 }] }), "session").funding.cost_bps, null);
});

test("the main leak is the largest positive cost, the first of equals, and none when nothing is positive", () => {
  const withMarkout = (m30, extra = {}) => source([record({ m5: m30, m30, usd: 1000 })], extra);
  // fees 0.25 against an adverse cost of 0.5
  assert.deepEqual(tcaOf(withMarkout(-5), "session").main_leak.key, "adverse");
  assert.equal(tcaOf(withMarkout(-5), "session").main_leak.usd, 0.5);
  close(tcaOf(withMarkout(-5), "session").main_leak.bps, 5, 1e-9, "bps of the leak");
  // adverse is a gain: the fees are the leak
  assert.equal(tcaOf(withMarkout(5), "session").main_leak.key, "fees");
  // funding paid beyond everything else
  const funding = tcaOf(withMarkout(0, { fundings: [{ t: 500, usdc: -4 }] }), "session").main_leak;
  assert.equal(funding.key, "funding");
  assert.equal(funding.usd, 4);
  // funding received is a gain, not a leak
  assert.equal(tcaOf(withMarkout(0, { fundings: [{ t: 500, usdc: 40 }] }), "session").main_leak.key, "fees");
  // a rebate: fees are negative, nothing is positive
  const rebate = tcaOf(source([record({ fee: -0.1, builder: 0 })]), "session").main_leak;
  assert.deepEqual(rebate, { key: "none", usd: null, bps: null });
  // no fills: none, whatever funding there is
  assert.equal(tcaOf(source([], { fundings: [{ t: 500, usdc: -4 }] }), "session").main_leak.key, "none");
  // a stop that overran beyond all the rest
  const stop = record({ liquidity: "taker", isBuy: false, px: 90, sz: 10, usd: 900 });
  tcaNote(stop, 100);
  tcaStop(stop, 99, "sl");
  assert.equal(tcaOf(source([stop]), "session").main_leak.key, "stop_overrun");
});

test("an empty session: counts of zero, costs null, no leak", () => {
  const a = tcaOf(source([]), "session");
  assert.equal(a.fills, 0);
  assert.equal(a.volume_usd, 0);
  assert.equal(a.fees.paid_bps, null);
  assert.equal(a.fees.maker_pct, null);
  assert.equal(a.adverse.cost_30s_usd, null);
  assert.equal(a.slippage.slippage_usd, null);
  assert.equal(a.main_leak.key, "none");
  assertFinite(a);
  assert.equal(leakSentence(readTca(a)), "Not enough fills yet");
});

test("a range keeps the records inside it, and an unknown word falls back to the session", () => {
  const fills = [record({ t: 500 }), record({ t: 5000 }), record({ t: 20_000 })];
  assert.equal(tcaOf(source(fills, { from_ms: 1000, to_ms: 10_000 }), "7d").fills, 1);
  assert.equal(tcaOf(source(fills), "all").range, "all");
  assert.equal(tcaOf(source(fills), " 30D ").range, "30d");
  assert.equal(tcaOf(source(fills), "week").range, "session");
  assert.equal(tcaOf(source(fills), null).range, "session");
});

// the sandbox's own fills

test("a fresh sandbox answers an empty audit, not a broken one", () => {
  const d = desk(3);
  const response = d.get("/api/analytics/tca");
  assert.equal(response.status, 200);
  const a = response.body.data;
  assert.equal(a.range, "session");
  assert.equal(a.fills, 0);
  assert.equal(a.main_leak.key, "none");
  assert.equal(a.fees.paid_usd, 0);
  assert.equal(a.adverse.cost_30s_usd, null);
  assert.equal(a.slippage.slippage_usd, null);
  assertFinite(a);
});

test("the route reads its range like the ANALYTICS route and refuses in the same words", () => {
  const d = desk(3);
  const refused = d.get("/api/analytics/tca?range=week");
  assert.equal(refused.status, 400);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.error, d.get("/api/analytics?range=week").body.error);
  assert.equal(refused.body.error, "unknown range 'week' (session, today, 7d, 30d or all)");
  assert.equal(d.get("/api/analytics/tca").body.data.range, "session");
  assert.equal(d.get("/api/analytics/tca?range=%20ALL%20").body.data.range, "all");
  for (const range of ["session", "7d", "30d", "all"]) assert.equal(d.tca(range).range, range);
});

test("the audit agrees with the sandbox's ANALYTICS and journal answers, range by range", () => {
  const d = tradedDesk();
  const journal = d.get("/api/journal?range=session").body.data.total;
  for (const range of ["session", "7d", "30d", "all"]) {
    const a = d.tca(range);
    const analytics = d.get(`/api/analytics?range=${range}`).body.data;
    assert.equal(a.range, range);
    assert.equal(a.fills, analytics.metrics.fills, range);
    close(a.volume_usd, analytics.metrics.volume_usd, 1e-6, `${range} volume`);
    close(a.fees.paid_usd, analytics.metrics.fees_usd, 1e-9, `${range} fees`);
    close(a.fees.maker_pct, analytics.metrics.maker_pct, 1e-9, `${range} maker share`);
    close(a.funding.net_usd, analytics.metrics.funding_usd, 1e-12, `${range} funding`);
    assert.equal(a.from_ms, analytics.from_ms);
    assert.equal(a.to_ms, analytics.to_ms);
  }
  const a = d.tca("session");
  assert.ok(a.fills >= 5, `${a.fills} fills`);
  close(a.fees.builder_paid_usd, journal.builder_fees_usd, 1e-9, "builder fees");
  close(a.fees.paid_bps, (a.fees.paid_usd / a.volume_usd) * 10_000, 1e-9, "paid bps");
  assertFinite(a);
});

test("the audit's numbers are the simulated fills', read a second way (the CSV export)", () => {
  const d = tradedDesk();
  const a = d.tca("session");
  const fills = csvFills(d.sim);
  assert.equal(fills.length, a.fills);
  const maker = fills.filter((fill) => fill.liquidity === "maker");
  const taker = fills.filter((fill) => fill.liquidity === "taker");
  assert.ok(maker.length >= 2 && taker.length >= 2, `${maker.length} maker and ${taker.length} taker fills`);
  const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
  // fees and volume by liquidity
  close(a.fees.paid_usd, sum(fills, (r) => r.fee), 1e-4, "paid");
  close(a.fees.maker_volume_usd, sum(maker, (r) => r.usd), 0.01 * fills.length, "maker volume");
  close(a.fees.taker_volume_usd, sum(taker, (r) => r.usd), 0.01 * fills.length, "taker volume");
  close(a.fees.maker_volume_usd + a.fees.taker_volume_usd, a.volume_usd, 1e-6, "the two add up");
  // the sandbox's HYPE, ETH and spot @107 all pay 3 bps more as a taker than as a maker; what the resting fills saved is
  // that, less KERF's fee on them (the builder code rides on the algorithms' post-only orders alone)
  close(a.fees.maker_saved_usd, a.fees.maker_volume_usd * 0.0003 - a.fees.builder_paid_usd, 1e-9, "maker saved");
  assert.ok(a.fees.maker_saved_usd > 0);
  // the Standard tier is what the sandbox charges
  assert.equal(a.fees.vip_saved_usd, 0);
  assert.ok(a.fees.taker_only_usd > a.fees.paid_usd, "the all-taker reference costs more than what was paid");
  // adverse selection: the markouts of the maker fills in the CSV, signed as a cost
  const measured = (key) => maker.filter((r) => r[key] !== null);
  assert.equal(a.adverse.maker_fills, maker.length);
  assert.equal(a.adverse.measured_5s, measured("m5").length);
  assert.equal(a.adverse.measured_30s, measured("m30").length);
  assert.ok(a.adverse.measured_30s >= 1, "some maker fills are old enough to be measured at 30 s");
  const cost = (key) => -sum(measured(key), (r) => (r[key] / 10_000) * r.usd);
  const volume = (key) => sum(measured(key), (r) => r.usd);
  close(a.adverse.cost_5s_usd, cost("m5"), 0.01, "5 s cost");
  close(a.adverse.cost_30s_usd, cost("m30"), 0.01, "30 s cost");
  close(a.adverse.cost_30s_bps, (cost("m30") / volume("m30")) * 10_000, 0.05, "30 s bps");
});

test("a taker fill is measured against the mid: half the spread, at the touch", () => {
  // the book the simulator last streamed for HYPE: the touch a taker order fills at
  const books = new Map();
  const d = desk(7, (message) => message.t === "book" && books.set(message.coin, message));
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  assert.equal(d.tca().slippage.taker_fills, 0, "an open by a maker order is not a taker fill");
  const book = books.get("HYPE");
  const hype = { bid: Number(book.bids[0][0]), ask: Number(book.asks[0][0]) };
  assert.ok(hype.ask > hype.bid);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  const a = d.tca();
  assert.equal(a.slippage.taker_fills, 1);
  const filled = csvFills(d.sim).filter((fill) => fill.liquidity === "taker");
  assert.equal(filled.length, 1);
  const fill = filled[0];
  assert.equal(fill.side, "SELL");
  // a sell at the bid, against the mid of the book: half the spread, a cost
  const half = ((hype.ask - hype.bid) / 2) * fill.size;
  assert.ok(a.slippage.slippage_usd > 0, "a cost");
  close(a.slippage.slippage_usd, half, half * 0.05 + 1e-9, "half the spread");
  // the CSV rounds the notional to cents
  close(a.slippage.slippage_bps, (a.slippage.slippage_usd / fill.usd) * 10_000, 1e-3, "bps of the fill");
  assert.ok(a.slippage.slippage_bps > 0 && a.slippage.slippage_bps < 10, `${a.slippage.slippage_bps} bps`);
});

test("a stop-loss that fires is measured against its trigger, and is not slippage as well", () => {
  const d = desk(7);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  d.ok("/api/positions/stop", { coin: "HYPE", stop_pct: 0.03 });
  assert.equal(d.tca().slippage.stops, 0, "armed, not fired");
  for (let i = 0; i < 4000 && d.tca().slippage.stops === 0; i += 1) d.run(1);
  const a = d.tca();
  assert.equal(a.slippage.stops, 1, "the stop fired");
  assert.equal(a.slippage.taker_fills, 0, "its fill is not counted as slippage too");
  assert.ok(a.slippage.stop_overrun_usd >= 0, "a stop fills at the touch, beyond its trigger");
  assert.ok(a.slippage.stop_overrun_bps >= 0);
  assert.ok(a.slippage.stop_overrun_bps < 60, `${a.slippage.stop_overrun_bps} bps`);
  assert.equal(a.slippage.slippage_usd, null);
  assertFinite(a);
});

test("the audit moves with the visitor: a fill changes the numbers", () => {
  const d = desk(11);
  assert.equal(d.tca().fills, 0);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1200, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  const open = d.tca();
  assert.ok(open.fills >= 1);
  const paid = open.fees.paid_usd;
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  const closed = d.tca();
  assert.equal(closed.fills, open.fills + 1);
  assert.ok(closed.fees.paid_usd > paid);
  assert.ok(closed.fees.taker_volume_usd > open.fees.taker_volume_usd);
  assert.ok(closed.fees.maker_pct < open.fees.maker_pct);
});

test("what the page makes of the sandbox's answer: cards, bars and one sentence", () => {
  const d = tradedDesk();
  const raw = d.tca("session");
  const view = readTca(raw);
  assert.equal(view.fills, raw.fills);
  const cards = tcaCards(view);
  assert.equal(cards.length, 4);
  assert.equal(cards.filter((c) => c.main).length, 1);
  const sentence = leakSentence(view);
  assert.match(sentence, /^Main leak this session: .+, \$\d/);
  const shown = cards.flatMap((c) => c.rows.map((r) => `${r.value} ${r.bps ?? ""} ${r.hint}`)).join(" ");
  assert.ok(!/NaN|undefined|null|Infinity/.test(`${sentence} ${shown}`));
  // the biggest cost has the longest bar: a full one
  const fractions = cards.flatMap((c) => c.rows.filter((r) => r.bar).map((r) => r.bar.fraction));
  assert.equal(Math.max(...fractions), 1);
  assert.ok(fractions.every((f) => f >= 0 && f <= 1));
});
