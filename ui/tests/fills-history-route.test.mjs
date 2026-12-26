// The sandbox's answer to `GET /api/fills/history` and `GET /api/positions/breakeven` (src/demo/stageC.ts), against the shapes and the
// words of the core (crates/kerf/src/core_fill_history.rs, core_breakeven.rs): about forty fills of the market over the last days at
// prices inside the bars of the chart, the same list for the same seed, this session's fills in it once, and the BE preview that places
// nothing and names the stop the button then places. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { paidEntryRate } from "../src/demo/stageC.ts";

const NOW = 1_795_800_000_000;
const HOUR = 3_600_000;

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const get = (route) => sim.request("GET", route);
  const post = (route, body = {}) => sim.request("POST", route, body);
  const read = (route) => {
    const answer = get(route);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const ok = (route, body = {}) => {
    const answer = post(route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const open = (coin, isBuy, usd) => {
    ok("/api/chase/start", { coin, is_buy: isBuy, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
    for (let i = 0; i < 2400; i += 1) {
      sim.tick();
      if (sim.state().chases.every((c) => c.outcome)) break;
    }
    const position = sim.state().positions.find((p) => p.coin === coin);
    assert.ok(position, `no position on ${coin}`);
    return position;
  };
  return { sim, get, post, read, ok, run, open };
}

test("about forty fills of the last days, oldest first, once each, at prices inside the bars of the chart", () => {
  const d = desk();
  const history = d.read("/api/fills/history?coin=HYPE");
  assert.deepEqual(Object.keys(history).sort(), ["account", "coin", "fills", "from_ms", "note", "source", "truncated"]);
  assert.equal(history.source, "exchange");
  assert.equal(history.truncated, false);
  assert.match(history.note, /^simulated: /);
  assert.equal(history.from_ms, NOW + 0 - 30 * 24 * HOUR + (d.sim.now - NOW), "the last 30 days");
  assert.ok(history.fills.length >= 34 && history.fills.length <= 42, `${history.fills.length} fills`);
  assert.deepEqual(history.fills.map((f) => f.t_ms), history.fills.map((f) => f.t_ms).sort((a, b) => a - b));
  assert.equal(new Set(history.fills.map((f) => f.id)).size, history.fills.length);
  // each fill sits in the hourly bar of the chart that holds its time, between its low and its high
  const bars = new Map(d.sim.candlesOf("HYPE", "1h").map((bar) => [bar.t, bar]));
  const tick = d.sim.byCoin.get("HYPE").tick;
  for (const fill of history.fills) {
    const bar = bars.get(Math.floor(fill.t_ms / HOUR) * HOUR);
    assert.ok(bar, `no bar of the chart at ${new Date(fill.t_ms).toISOString()}`);
    assert.ok(fill.px >= bar.l - tick && fill.px <= bar.h + tick, `${fill.px} outside ${bar.l}..${bar.h}`);
    assert.ok(fill.sz > 0 && fill.fee_usd >= 0 && Number.isFinite(fill.closed_pnl));
    assert.equal(fill.session, false);
    assert.match(fill.id, /^\d+$/);
  }
  // not in the last few minutes, and not in the future
  assert.ok(history.fills.every((f) => f.t_ms < d.sim.now - 9 * 60_000));
});

test("a position is opened, added to and closed the way the exchange lists it: the direction, the closed P&L, a maker's fee below a taker's", () => {
  const d = desk();
  const fills = d.read("/api/fills/history?coin=HYPE").fills;
  let held = 0;
  for (const fill of fills) {
    const signed = fill.side === "buy" ? fill.sz : -fill.sz;
    const closes = held !== 0 && Math.sign(held) !== Math.sign(signed);
    assert.equal(fill.dir, closes ? (held > 0 ? "Close Long" : "Close Short") : signed > 0 ? "Open Long" : "Open Short", JSON.stringify(fill));
    assert.equal(fill.closed_pnl !== 0 || !closes, true, "only a close carries a closed P&L");
    if (!closes) assert.equal(fill.closed_pnl, 0);
    held = Math.round((held + signed) * 1e8) / 1e8;
    assert.ok(Math.abs(held) < 1e12);
  }
  assert.ok(fills.some((f) => f.dir.startsWith("Close")), "closes");
  assert.ok(fills.some((f) => f.dir.startsWith("Open")), "opens");
  const market = d.sim.byCoin.get("HYPE");
  for (const fill of fills) {
    const notional = fill.px * fill.sz;
    const bps = (fill.fee_usd / notional) * 10_000;
    // v1.3: the builder code rides only on the post-only orders KERF's algorithms place, so a taker fill pays the exchange alone
    const expected = fill.maker ? market.makerBps + market.builderBps : market.takerBps;
    assert.ok(Math.abs(bps - expected) < 0.05 + 1e-6 * 10_000, `${bps} bps against ${expected} (${fill.maker ? "maker" : "taker"})`);
  }
  assert.ok(fills.some((f) => f.maker) && fills.some((f) => !f.maker), "both kinds of fill");
});

test("the same list every time for the same seed and the same market, another one for another market or seed", () => {
  const d = desk(7);
  const first = d.read("/api/fills/history?coin=HYPE").fills;
  d.run(40);
  assert.deepEqual(d.read("/api/fills/history?coin=HYPE").fills, first, "the clock moving on a little does not move the past");
  assert.deepEqual(desk(7).read("/api/fills/history?coin=HYPE").fills, first, "the same seed, the same desk");
  assert.notDeepEqual(desk(8).read("/api/fills/history?coin=HYPE").fills, first, "another seed");
  assert.notDeepEqual(d.read("/api/fills/history?coin=ETH").fills.map((f) => f.t_ms), first.map((f) => f.t_ms), "another market");
});

test("a spot pair is listed too, with the names of spot fills", () => {
  const d = desk();
  const spot = d.sim.markets.find((m) => m.spot);
  assert.ok(spot, "the sandbox has a spot pair");
  const history = d.read(`/api/fills/history?coin=${encodeURIComponent(spot.coin)}`);
  assert.equal(history.coin, spot.coin);
  assert.ok(history.fills.length >= 20, `${history.fills.length}`);
  assert.ok(history.fills.every((f) => f.dir === "Buy" || f.dir === "Sell"));
  // a spot pair only ever buys what it later sells: never a short
  let held = 0;
  for (const fill of history.fills) {
    held += fill.side === "buy" ? fill.sz : -fill.sz;
    assert.ok(held > -1e-6, "no spot short");
  }
});

test("this session's fills are in the list once, marked, with the direction and the closed P&L of the fill", () => {
  const d = desk(21);
  const before = d.read("/api/fills/history?coin=HYPE");
  assert.ok(before.fills.every((f) => !f.session));
  const position = d.open("HYPE", true, 3000);
  const after = d.read("/api/fills/history?coin=HYPE");
  const mine = after.fills.filter((f) => f.session);
  assert.ok(mine.length >= 1, "the fills of the session");
  assert.equal(after.fills.length, before.fills.length + mine.length, "none of them was counted twice");
  assert.equal(new Set(after.fills.map((f) => f.id)).size, after.fills.length);
  assert.ok(mine.every((f) => f.side === "buy" && f.dir === "Open Long" && f.closed_pnl === 0 && f.oid !== null));
  assert.ok(Math.abs(mine.reduce((sum, f) => sum + f.sz, 0) - Number(position.szi)) < 1e-6 * Math.max(1, Number(position.szi)));
  // the session's fills are the newest, and the history's are kept as they were
  assert.deepEqual(after.fills.filter((f) => !f.session), before.fills);
  assert.ok(mine[0].t_ms >= before.fills.at(-1).t_ms);
  // the same fills as the page's execution log has them
  const logged = d.sim.state().exec_log.filter((row) => row.fill && row.coin === "HYPE");
  assert.equal(logged.length, mine.length);
  // closing it is a close with a closed P&L
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  d.run(4);
  const closed = d.read("/api/fills/history?coin=HYPE").fills.filter((f) => f.session);
  assert.ok(closed.some((f) => f.side === "sell" && f.dir === "Close Long"), JSON.stringify(closed.map((f) => f.dir)));
});

test("the refusals are the core's: a market it does not know, no market named", () => {
  const d = desk();
  const unknown = d.get("/api/fills/history?coin=NOPE");
  assert.deepEqual([unknown.status, unknown.body.ok, unknown.body.error], [400, false, "unknown market NOPE"]);
  const none = d.get("/api/fills/history");
  assert.deepEqual([none.status, none.body.ok], [400, false]);
  assert.match(none.body.error, /missing field `coin`/);
  const empty = d.get("/api/positions/breakeven");
  assert.deepEqual([empty.status, empty.body.ok], [400, false]);
  const nope = d.get("/api/positions/breakeven?coin=NOPE");
  assert.deepEqual([nope.status, nope.body.error], [400, "unknown market NOPE"]);
  // a read changes nothing: no state follows it
  const sim = d.sim;
  sim.dirty = false;
  d.read("/api/fills/history?coin=HYPE");
  d.read("/api/positions/breakeven?coin=HYPE");
  assert.equal(sim.dirty, false);
});

test("the BE preview places nothing and is the stop the button places once the position is far enough in profit", () => {
  const d = desk(21);
  const none = d.read("/api/positions/breakeven?coin=HYPE");
  assert.deepEqual([none.ok, none.problem, none.entry_px, none.stop_px, none.buffer_bps, none.entry_fee_known], [false, "no position on this market", 0, 0, 0, false]);
  const market = d.sim.byCoin.get("HYPE");
  // v1.3: a stop and a market order carry no builder code: the taker rate is the exchange's own
  const taker = market.takerBps;
  assert.ok(Math.abs(none.round_trip_bps - 2 * taker) < 1e-9, "with no position, a taker both ways");
  assert.equal(none.fee_tier, "standard");
  assert.equal(none.builder_bps, 0);

  d.open("HYPE", true, 4000);
  const stops = d.sim.state().stops.length;
  const log = d.sim.state().exec_log.length;
  const flat = d.read("/api/positions/breakeven?coin=HYPE");
  assert.equal(d.sim.state().stops.length, stops, "a preview places no stop");
  assert.equal(d.sim.state().exec_log.length, log, "and writes nothing");
  assert.equal(flat.ok, false);
  assert.match(flat.problem, /^the long is not far enough in profit for a breakeven stop: breakeven after fees is /);
  assert.ok(flat.stop_px > flat.entry_px && flat.buffer_bps > 0, "the level is shown even when it cannot be placed");
  assert.equal(d.post("/api/positions/breakeven", { coin: "HYPE" }).body.error, flat.problem, "the button refuses with the same words");
  // the opening fills are the session's: what they paid is the way in, a maker's fee when they were makers
  assert.equal(flat.entry_fee_known, true);
  assert.ok(Math.abs(flat.exit_fee_bps - taker) < 1e-9);
  assert.ok(Math.abs(flat.round_trip_bps - (flat.entry_fee_bps + flat.exit_fee_bps)) < 0.01);

  d.sim.groups.get(market.group).u *= 1.01;
  d.run(80);
  const ready = d.read("/api/positions/breakeven?coin=HYPE");
  assert.deepEqual([ready.ok, ready.problem], [true, null]);
  assert.ok(Math.abs((ready.stop_px / ready.entry_px - 1) * 10_000 - ready.buffer_bps) < 1e-6);
  const placed = d.ok("/api/positions/breakeven", { coin: "HYPE" });
  assert.equal(placed.stop_px, ready.stop_px);
  assert.equal(placed.buffer_bps, ready.buffer_bps);
  assert.equal(placed.round_trip_bps, ready.round_trip_bps);
  assert.equal(placed.fee_tier, "standard");
  assert.equal(d.sim.state().stops[0].sl.trigger_px, String(ready.stop_px), "the stop that rests is the one the preview named");
});

test("a short's stop is below its entry, and a position from before the session is given the taker fee", () => {
  const d = desk(21);
  const position = d.open("HYPE", false, 4000);
  assert.ok(position.szi < 0);
  const market = d.sim.byCoin.get("HYPE");
  d.sim.groups.get(market.group).u *= 0.99;
  d.run(80);
  const ready = d.read("/api/positions/breakeven?coin=HYPE");
  assert.equal(ready.ok, true, JSON.stringify(ready));
  assert.ok(ready.stop_px < ready.entry_px);
  // the session's fills forgotten: the position is from before it
  d.sim.fills.length = 0;
  const before = d.read("/api/positions/breakeven?coin=HYPE");
  assert.equal(before.entry_fee_known, false);
  const taker = market.takerBps;
  assert.ok(Math.abs(before.entry_fee_bps - taker) < 1e-9, "the dearest case: a taker fill at the standard tier");
});

test("the fee the opening fills paid: the newest fills on the side, back to the size held", () => {
  const fill = (id, isBuy, sz, usd, fee) => ({ id, t: id, px: usd / sz, sz, usd, isBuy, fee, realized: 0, liquidity: "maker" });
  // a $1,000 maker fill (2.0 bps) and a $1,000 taker fill (5.0 bps)
  const two = [fill(1, true, 2, 1000, 0.2), fill(2, true, 2, 1000, 0.5)];
  assert.ok(Math.abs(paidEntryRate(two, true, 4) * 10_000 - 3.5) < 1e-9);
  assert.ok(Math.abs(paidEntryRate(two, true, 2) * 10_000 - 5) < 1e-9, "only the newest makes up a position of its size");
  assert.ok(Math.abs(paidEntryRate([fill(1, true, 10, 5000, 1)], true, 4) * 10_000 - 2) < 1e-9, "a fill that is more than the position counts for what is held");
  // the sells and another side are no part of a long's entry; what the session does not explain is unknown
  const mixed = [fill(1, true, 1, 500, 0.1), fill(2, false, 1, 500, 0.1)];
  assert.equal(paidEntryRate(mixed, true, 2), null);
  assert.notEqual(paidEntryRate(mixed, true, 1), null);
  assert.notEqual(paidEntryRate(mixed, false, 1), null);
  assert.equal(paidEntryRate([], true, 1), null);
  assert.equal(paidEntryRate(two, true, 0), null);
});
