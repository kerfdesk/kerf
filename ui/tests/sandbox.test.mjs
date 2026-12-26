// The website sandbox's simulated core (src/demo/sim.ts): determinism by seed and the invariants a
// visitor relies on - a carry is hedged, FLATTEN ALL leaves nothing, a Smart Maker never over-fills.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";

const NOW = 1_795_800_000_000;

/** A desk that records what it streams. */
function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const last = (type) => messages.findLast((message) => message.t === type);
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  /** runs until `done(state)` holds, at most `seconds` of simulated time */
  const until = (done, seconds = 120) => {
    for (let i = 0; i < (seconds * 1000) / TICK_MS; i += 1) {
      sim.tick();
      if (done(sim.state())) return sim.state();
    }
    assert.fail(`not reached within ${seconds} s of simulated time`);
  };
  return { sim, messages, last, post, ok, run, until };
}

/** every number in a message is a real number: no NaN, no Infinity anywhere in what the page draws */
function assertFinite(value, path = "$") {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) assertFinite(item, `${path}.${key}`);
  else assert.notEqual(value, undefined, `${path} is undefined`);
}

test("the same seed gives the same market and the same fills; another seed does not", () => {
  const play = (seed) => {
    const d = desk(seed);
    d.ok("/api/select", { coin: "ETH" });
    d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 2000, offset_ticks: 0, zero_overfill: true });
    d.run(400);
    return JSON.stringify([d.last("book"), d.last("state"), d.last("radar")]);
  };
  assert.equal(play(11), play(11));
  assert.notEqual(play(11), play(12));
});

test("a new page gets the whole desk at once: hello, markets, book, tape, radar and a state", () => {
  const d = desk();
  const types = d.messages.map((message) => message.t);
  for (const type of ["connection", "hello", "extensions", "markets", "mids", "book", "pulse_init", "tape_init", "pair_pulse_init", "radar", "state"]) assert.ok(types.includes(type), `no ${type}`);
  const hello = d.last("hello");
  assert.equal(hello.sandbox, true);
  assert.equal(hello.exec_mode, "paper");
  assert.deepEqual(hello.zero_trust.allowed_hosts, [], "the sandbox may reach no host");
  const names = d.last("markets").markets.map((market) => market.name);
  for (const name of ["HYPE/USDC", "HYPE", "ETH", "BTC", "SOL", "xyz:NVDA"]) assert.ok(names.includes(name), `no ${name} market`);
  d.run(80);
  for (const type of ["book", "pulse", "state", "radar", "mids", "markets"]) assertFinite(d.last(type), type);
  const book = d.last("book");
  assert.equal(book.bids.length, 20);
  assert.ok(Number(book.bids[0][0]) < Number(book.asks[0][0]), "the book is not crossed");
  const radar = d.last("radar");
  assert.ok(radar.radar.arbs.length >= 3 && radar.radar.funding.length > 5 && radar.carry.length === 2);
  assert.equal(radar.carry[0].name, "HYPE/USDC");
});

test("every market on the list has a live book, tape and candles", () => {
  const d = desk();
  for (const coin of ["@107", "HYPE", "ETH", "BTC", "SOL", "xyz:NVDA"]) {
    d.ok("/api/select", { coin });
    d.ok("/api/candles/watch", { coin, interval: "5m", connection: 1 });
    d.run(16);
    assert.equal(d.last("book").coin, coin);
    assert.equal(d.last("state").selected.coin, coin);
    assert.ok(d.last("tape_init").prints.length > 5, `${coin}: an empty tape`);
    const init = d.last("candles_init");
    assert.equal(init.coin, coin);
    assert.equal(init.candles.length, 360);
    for (const candle of init.candles) assert.ok(candle.l <= candle.o && candle.l <= candle.c && candle.h >= candle.o && candle.h >= candle.c && candle.l > 0, `${coin}: a broken candle`);
    assert.equal(d.last("candle").coin, coin);
    assertFinite(d.last("state"), "state");
  }
});

test("Strict Zero-Overfill: a Smart Maker re-prices with cancel + replace and never fills more than its size", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const d = desk(seed);
    const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: seed % 2 === 0, usd: 5000, offset_ticks: 0, max_chase_bps: 500, shield_enabled: true, zero_overfill: true });
    let partial = false;
    const state = d.until((s) => {
      const chase = s.chases.find((c) => c.id === id);
      assert.ok(Number(chase.filled_sz) <= Number(chase.total_sz) + 1e-9, `seed ${seed}: over-filled ${chase.filled_sz} of ${chase.total_sz}`);
      if (chase.progress > 0 && chase.progress < 1) partial = true;
      return chase.outcome !== null;
    });
    const chase = state.chases.find((c) => c.id === id);
    assert.equal(chase.outcome, "done");
    assert.equal(chase.filled_sz, chase.total_sz);
    assert.equal(chase.zero_overfill, true);
    assert.equal(chase.stats.requotes, 0, "no batchModify under Strict Zero-Overfill");
    assert.ok(chase.stats.fills >= 1 && chase.savings.fees_paid_usd > 0);
    assert.ok(partial || chase.stats.fills === 1);
    // the position is exactly the task's size
    const position = state.positions.find((p) => p.coin === "HYPE");
    assert.equal(Math.abs(Number(position.szi)).toFixed(2), Number(chase.total_sz).toFixed(2));
    assert.ok(state.session.savings_usd !== 0, "SESSION FEE SAVINGS moved");
    assert.ok(state.exec_log.some((row) => row.kind === "place" && row.sign_us > 0 && row.ack_ms > 0), "the log carries SIGN and ACK");
  }
});

test("a plain Smart Maker re-quotes in place and its savings add up", () => {
  const d = desk(21);
  const { id } = d.ok("/api/demo", { coin: "ETH" });
  const state = d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  const chase = state.chases.find((c) => c.id === id);
  assert.equal(chase.outcome, "done");
  const s = chase.savings;
  assert.ok(Math.abs(s.saved_usd - (s.price_saved_usd + s.fee_saved_usd)) < 1e-9);
  assert.ok(Math.abs(s.fee_saved_usd - (s.taker_fee_usd - s.fees_paid_usd)) < 1e-9);
  assert.ok(Math.abs(state.session.savings_usd - s.saved_usd) < 1e-9, "the header's savings are the task's");
  assert.match(s.headline, /^Saved vs Market Taker: [+-]\$\d+\.\d\d \([+-]?\d+\.\d bps\) - no builder fee$/);
  assert.equal(s.builder_fee_usd, 0, "a person's own order");
});

test("Normal rests a tick inside the spread where there is room; asked to join, it stands at the best price", () => {
  for (const join of [false, true]) {
    const d = desk(21);
    const { id } = d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 5000, urgency: "normal", shield_enabled: false, join_best: join });
    const chase = d.sim.chases.find((c) => c.id === id);
    const m = d.sim.byCoin.get("ETH");
    const near = (ticks, px) => Math.abs(d.sim.chaseTarget(chase, m) - px) < m.tick / 2 || assert.fail(`spread of ${ticks}: ${d.sim.chaseTarget(chase, m)} is not ${px}`);
    m.ask = m.bid + 3 * m.tick;
    near(3, join ? m.bid : m.bid + m.tick);
    // a spread of one tick has no room inside: the order stands at the best price
    m.ask = m.bid + m.tick;
    near(1, m.bid);
  }
});

test("Cash & Carry: the spot fills passively, the perp hedge follows at once, the delta stays near zero, Unwind leaves nothing", () => {
  const d = desk(5);
  const preview = d.ok("/api/carry/preview", { spot: "@107", perp: "HYPE", usd: 2000 });
  assert.equal(preview.funds_ok, true);
  const { id } = d.ok("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", long_spread: true, usd_per_leg: 2000, beta: 1, tp_pct: null, sl_pct: null, hedge_slippage_bps: 10, slice_usd: null, close_mode: "taker", shield_enabled: true, funding_guard: { min_net_apr_pct: 0, sustain_ms: 900000 } });
  const open = d.until((s) => {
    const pair = s.pairs.find((p) => p.id === id);
    // never more unhedged than one fill that waits for the venue's $10 minimum
    assert.ok(Math.abs(pair.unhedged_usd) < 12, `unhedged $${pair.unhedged_usd}`);
    return pair.state === "open";
  });
  const pair = open.pairs.find((p) => p.id === id);
  assert.equal(pair.config.kind, "carry");
  assert.ok(pair.hedges >= 1);
  assert.ok(Number(pair.leg_a.position) > 0 && Number(pair.leg_b.position) < 0, "long the spot, short the perp");
  assert.equal(pair.leg_b.position, `-${pair.leg_b.target_sz}`);
  // the spot leg holds the quantity less the fee taken in the token: a delta of cents, not dollars
  assert.ok(Math.abs(pair.unhedged_usd) < 2, `delta $${pair.unhedged_usd}`);
  assert.equal(open.spot.holdings[0].token, "HYPE");
  assert.ok(open.positions.find((p) => p.coin === "HYPE").szi.startsWith("-"));
  assert.equal(pair.funding_guard.tripped, false);
  assertFinite(open, "state");

  d.ok("/api/pairs/close", { id, mode: "taker" });
  d.run(4);
  const closed = d.sim.state();
  assert.equal(closed.pairs.find((p) => p.id === id).state, "closed");
  const left = d.sim.inspect();
  assert.deepEqual(left.positions, {}, "no naked short");
  assert.deepEqual(left.holdings, {}, "no spot left");
  assert.equal(left.orders, 0);
  assert.equal(left.running, 0);
});

test("Cash & Carry funding: the perp leg is paid each period, the card, the journal and the CSV add up", () => {
  const d = desk(5);
  const { id } = d.ok("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", long_spread: true, usd_per_leg: 2000, beta: 1, tp_pct: null, sl_pct: null, hedge_slippage_bps: 10, slice_usd: null, close_mode: "taker", shield_enabled: true, funding_guard: null });
  d.until((s) => s.pairs.find((p) => p.id === id).state === "open");
  const paid = d.until((s) => s.pairs.find((p) => p.id === id).funding_payments >= 2, 200);
  const pair = paid.pairs.find((p) => p.id === id);
  assert.ok(pair.held_since_ms > 0 && pair.last_funding_ms > pair.held_since_ms);
  assert.equal(pair.leg_a.funding_usd, 0, "the spot leg is paid nothing");
  assert.equal(pair.funding_usd, pair.leg_b.funding_usd);
  // the short receives a positive rate and pays a negative one
  const rate = d.last("radar").carry.find((row) => row.perp === "HYPE").funding_apr_pct;
  assert.equal(Math.sign(pair.funding_usd), Math.sign(rate));
  // v1.3: the hedge is an IOC, and the builder code rides only on KERF's post-only orders: the perp leg pays the exchange alone
  assert.ok(pair.leg_b.opened_usd > 1900 && pair.leg_b.builder_fees_usd === 0);
  // the journal row of the perp holds the payments; nothing else is short HYPE
  const journal = d.sim.request("GET", "/api/journal?range=session").body.data;
  const hype = journal.rows.find((row) => row.coin === "HYPE");
  assert.ok(Math.abs(hype.funding_usd - pair.funding_usd) < 1e-9);
  assert.ok(Math.abs(journal.total.funding_usd - pair.funding_usd) < 1e-9);
  const rows = d.sim.csv().trim().split("\n");
  const funding = rows.filter((line) => line.includes(",FUNDING,"));
  assert.equal(funding.length, pair.funding_payments);
  assert.ok(funding.every((line) => line.includes(`,engine#${id},FUNDING,,-`) && line.split(",").length === rows[0].split(",").length));
  const summed = funding.reduce((sum, line) => sum + Number(line.split(",").at(-2)), 0);
  assert.ok(Math.abs(summed - pair.funding_usd) < 1e-9);
  // once the carry is closed it is paid nothing more, and keeps what it got
  d.ok("/api/pairs/close", { id, mode: "taker" });
  d.run(600);
  const closed = d.sim.state().pairs.find((p) => p.id === id);
  assert.equal(closed.state, "closed");
  assert.deepEqual([closed.funding_usd, closed.funding_payments], [pair.funding_usd, pair.funding_payments]);
  assertFinite(d.sim.state(), "state");
});

test("FLATTEN ALL: every order and every position is gone, whatever was running", () => {
  const d = desk(9);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, exchange_stop: { stop_pct: 2, tp_pct: 3 }, zero_overfill: false });
  d.ok("/api/chase/start", { coin: "ETH", is_buy: false, usd: 3000, offset_ticks: 0, slice_usd: 500, stealth: true });
  d.ok("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 800, close_mode: "taker" });
  d.ok("/api/pairs/start", { kind: "spread", leg_a: "xyz:NVDA", leg_b: "io:NVDA", long_spread: true, usd_per_leg: 1000, beta: 1 });
  d.ok("/api/ladder/start", { coin: "SOL", is_buy: true, orders: 4, start_bps: 2, end_bps: 30, profile: "exponential", skew: 3, total_usd: 800, tp_bps: 20 });
  d.ok("/api/twap/start", { coin: "BTC", is_buy: true, usd: 4000, duration_min: 1, slice_interval_s: 10, randomize: true, mode: "catch_up" });
  d.ok("/api/oneclick/arm", { on: true });
  d.ok("/api/oneclick/order", { coin: "SOL", is_buy: true, px: 60, usd: 100 });
  d.run(160);
  const before = d.sim.inspect();
  assert.ok(before.orders > 0 && Object.keys(before.positions).length > 0, "something was open");
  assertFinite(d.sim.state(), "state");

  const answer = d.ok("/api/flatten-all", { sell_spot: true });
  assert.ok(answer.engines >= 1);
  d.run(8);
  const after = d.sim.inspect();
  assert.equal(after.orders, 0, "open orders after FLATTEN ALL");
  assert.deepEqual(after.positions, {}, "positions after FLATTEN ALL");
  assert.deepEqual(after.holdings, {}, "spot after FLATTEN ALL");
  assert.equal(after.running, 0, "tasks after FLATTEN ALL");
  const state = d.sim.state();
  assert.equal(state.orders.length, 0);
  assert.equal(state.positions.length, 0);
  assert.equal(state.exposure.gross_usd, 0);
  assert.equal(state.alerts[0].level, "critical");
});

test("CANCEL ALL stops the engines and keeps the exchange stop and the position", () => {
  const d = desk(3);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0, exchange_stop: { stop_pct: 2 } });
  d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  d.ok("/api/oneclick/arm", { on: true });
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: 50, usd: 200 });
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 5 });
  d.run(4);
  const answer = d.ok("/api/cancel-all");
  assert.deepEqual(answer, { engines: 1, orders: 1, epoch: 1 });
  const state = d.sim.state();
  assert.equal(state.orders.length, 1, "only the exchange stop is left");
  assert.equal(state.orders[0].tpsl, "sl");
  assert.equal(state.positions.length, 1);
  assert.equal(state.stops[0].status, "armed");
  // a canceled entry does not come back
  d.run(80);
  assert.equal(d.sim.state().orders.length, 1);
});

test("a stop line dragged on the chart moves the exchange stop; a level on the wrong side is refused", () => {
  const d = desk(4);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0, exchange_stop: { stop_pct: 2, tp_pct: 3 } });
  const state = d.until((s) => s.chases.find((c) => c.id === id).outcome !== null && s.orders.length === 2);
  const sl = state.orders.find((o) => o.tpsl === "sl");
  const tp = state.orders.find((o) => o.tpsl === "tp");
  assert.ok(sl.movable && tp.movable);
  const mid = state.selected.ctx.mid;
  const moved = d.ok("/api/orders/move", { coin: "HYPE", kind: "sl", px: mid * 0.99, oid: sl.oid });
  assert.equal(moved.moved, 1);
  const after = d.sim.state();
  const newSl = after.orders.find((o) => o.tpsl === "sl");
  assert.equal(newSl.trigger_px, moved.px);
  assert.notEqual(newSl.oid, sl.oid, "a moved stop is a new order on the exchange");
  assert.equal(after.stops[0].sl.trigger_px, moved.px);
  assert.ok(Math.abs(Number(moved.px) / (mid * 0.99) - 1) < 1e-4);
  const refused = d.post("/api/orders/move", { coin: "HYPE", kind: "sl", px: mid * 1.01, oid: newSl.oid });
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.error, /a long's stop must stay below the price/);
  const tpMoved = d.ok("/api/orders/move", { coin: "HYPE", kind: "tp", px: mid * 1.02, oid: tp.oid });
  assert.equal(d.sim.state().stops[0].tp.trigger_px, tpMoved.px);
});

const THIRDS = [
  { pct: 0.05, share_pct: 30 },
  { pct: 0.1, share_pct: 30 },
  { pct: 0.15, share_pct: 40 },
];

/** A long of about $3,000 HYPE with a wide stop and a ladder of three rungs close to the price. */
function laddered(seed) {
  const d = desk(seed);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: 0, exchange_stop: { stop_pct: 5, tp_ladder: THIRDS } });
  const state = d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  return { d, state };
}

const held = (state) => Math.abs(Number(state.positions.find((p) => p.coin === "HYPE")?.szi ?? 0));

test("a take-profit ladder fires rung by rung and the stop shrinks after each", () => {
  const { d, state } = laddered(1);
  const rungs = state.orders.filter((o) => o.tpsl === "tp");
  assert.deepEqual(
    rungs.map((o) => o.rung).sort((a, b) => a.index - b.index),
    [
      { index: 0, of: 3, share_pct: 30 },
      { index: 1, of: 3, share_pct: 30 },
      { index: 2, of: 3, share_pct: 40 },
    ],
  );
  assert.ok(rungs.every((o) => o.movable && o.reduce_only && o.owner === `stop#${state.stops[0].engine_id}`));
  assert.equal(state.stops[0].tp, null, "with a ladder the rungs are all in tp_ladder");
  assert.deepEqual(state.stops[0].tp_ladder.map((r) => r.state), ["armed", "armed", "armed"]);
  const before = held(state);
  let done = 0;
  const after = d.until((s) => {
    // at every step: one stop for the whole position, the rungs never above it
    const left = held(s);
    if (left > 0) {
      const sl = s.orders.filter((o) => o.tpsl === "sl");
      assert.equal(sl.length, 1);
      assert.equal(Number(sl[0].sz), left);
      const resting = s.orders.filter((o) => o.tpsl === "tp").reduce((sum, o) => sum + Number(o.sz), 0);
      assert.ok(resting <= left + 1e-9, `rungs ${resting} on a position of ${left}`);
      done = Math.max(done, s.stops[0].tp_ladder.filter((r) => r.state === "done").length);
    }
    return left === 0;
  });
  assert.equal(done, 2, "the first two rungs fired on their own, the last one closed the rest");
  assert.ok(before > 0);
  assert.equal(after.orders.length, 0, "nothing rests once the position is closed");
  const texts = after.exec_log.map((row) => row.detail).join("\n");
  assert.match(texts, /take-profit rung 1 of 3 fired/);
  assert.match(texts, /take-profit rung 3 of 3 fired/);
});

test("one rung is moved or removed alone; the others and the stop stay", () => {
  const { d, state } = laddered(3);
  const tps = () => d.sim.state().orders.filter((o) => o.tpsl === "tp");
  const [first, second, third] = state.orders.filter((o) => o.tpsl === "tp").sort((a, b) => a.rung.index - b.rung.index);
  const sl = state.orders.find((o) => o.tpsl === "sl");
  const mid = state.selected.ctx.mid;
  const moved = d.ok("/api/orders/move", { coin: "HYPE", kind: "tp", px: mid * 1.01, oid: second.oid });
  assert.equal(moved.moved, 1);
  const afterMove = tps();
  assert.deepEqual(afterMove.map((o) => o.oid).filter((oid) => oid === first.oid || oid === third.oid).sort(), [first.oid, third.oid].sort());
  const newSecond = afterMove.find((o) => o.rung.index === 1);
  assert.notEqual(newSecond.oid, second.oid);
  assert.equal(newSecond.trigger_px, moved.px);
  assert.equal(d.sim.state().orders.find((o) => o.tpsl === "sl").oid, sl.oid, "the stop did not move");
  // the x on a rung removes that rung, its share stays under the stop
  d.ok("/api/orders/cancel", { coin: "HYPE", oid: first.oid });
  const left = d.sim.state();
  assert.deepEqual(left.stops[0].tp_ladder.map((r) => r.share_pct), [30, 40]);
  assert.equal(left.orders.filter((o) => o.tpsl === "tp").length, 2);
  assert.ok(left.orders.some((o) => o.tpsl === "sl" && o.oid === sl.oid));
  assert.deepEqual(left.orders.filter((o) => o.tpsl === "tp").map((o) => o.rung.of), [2, 2]);
});

test("a ladder the core would refuse is refused in its words", () => {
  const d = desk(2);
  const refused = d.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0, exchange_stop: { stop_pct: 2, tp_ladder: [{ pct: 1, share_pct: 60 }, { pct: 2, share_pct: 50 }] } });
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.error, /shares add up to 110%/);
  const both = d.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0, exchange_stop: { stop_pct: 2, tp_pct: 3, tp_ladder: THIRDS } });
  assert.match(both.body.error, /not both/);
});

test("a trail that starts at once moves the stop only tighter, a move per cooldown at most", () => {
  const d = desk(7);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 2000, offset_ticks: 0, exchange_stop: { stop_pct: 2 } });
  d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  const protector = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "trail", activate_pct: 0, trail_pct: 0, trail_bps: 15, min_step_bps: 5, cooldown_ms: 3000 } });
  assert.equal(protector.badge, "TRAILING", "no activation: it trails from now");
  let last = null;
  let lastAt = null;
  let moves = 0;
  let t = 0;
  d.until((s) => {
    t += TICK_MS;
    const sl = s.orders.find((o) => o.tpsl === "sl");
    const p = s.protectors.find((x) => x.coin === "HYPE");
    if (!sl || !p || p.finished_ms !== null) return true;
    const px = Number(sl.trigger_px);
    if (last !== null && px !== last) {
      assert.ok(px > last, `the stop loosened: ${last} -> ${px}`);
      if (lastAt !== null) assert.ok(t - lastAt >= 3000, `two moves ${t - lastAt} ms apart`);
      lastAt = t;
      moves += 1;
    }
    last = px;
    return moves >= 2;
  }, 600);
  assert.ok(moves >= 2);
});

test("CANCEL ALL keeps the stop, its rungs and the trail; FLATTEN ALL ends all three", () => {
  const { d } = laddered(3);
  d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 } });
  const before = d.sim.state().orders.map((o) => o.oid).sort();
  d.ok("/api/cancel-all");
  const state = d.sim.state();
  assert.deepEqual(state.orders.map((o) => o.oid).sort(), before, "the stop and the rungs rest on");
  assert.equal(state.orders.filter((o) => o.tpsl === "tp" && o.rung).length, 3);
  const protector = state.protectors.find((p) => p.coin === "HYPE");
  assert.equal(protector.finished_ms, null, "the trail keeps watching");
  assert.equal(protector.badge, "TRAIL ARMED");
  d.run(8);
  assert.equal(d.sim.state().protectors.find((p) => p.coin === "HYPE").finished_ms, null);
  d.ok("/api/flatten-all", { sell_spot: true });
  d.run(8);
  assert.equal(d.sim.inspect().orders, 0, "FLATTEN ALL takes every rung");
  assert.equal(d.sim.state().protectors.filter((p) => p.coin === "HYPE" && p.finished_ms === null).length, 0, "and ends the trail");
});

test("the x on the stop removes the whole stop: its take-profit and every rung", () => {
  for (const exchange_stop of [{ stop_pct: 5, tp_pct: 3 }, { stop_pct: 5, tp_ladder: THIRDS }]) {
    const d = desk(3);
    const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: 0, exchange_stop });
    const state = d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
    assert.ok(state.orders.some((o) => o.tpsl === "tp"), "a take-profit rests");
    const sl = state.orders.find((o) => o.tpsl === "sl");
    d.ok("/api/orders/cancel", { coin: "HYPE", oid: sl.oid });
    const after = d.sim.state();
    assert.deepEqual(after.orders, [], `nothing of the stop is left (${JSON.stringify(exchange_stop)})`);
    assert.equal(d.sim.inspect().orders, 0);
    assert.equal(after.positions.length, 1, "the position stays");
  }
});

test("what the sandbox does not have is refused in the desk's own error envelope, never thrown", () => {
  const d = desk();
  for (const path of ["/api/accounts/select", "/api/onboarding/submit", "/api/extensions/config", "/api/nope"]) {
    const answer = d.post(path, { anything: 1 });
    assert.equal(answer.body.ok, false, path);
    assert.match(answer.body.error, /not available in the sandbox/, path);
  }
  assert.match(d.post("/api/select", { coin: "NOPE" }).body.error, /unknown market NOPE/);
  assert.match(d.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 5 }).body.error, /minimum value of \$10/);
  assert.match(d.post("/api/chase/start", { coin: "@107", is_buy: false, usd: 500 }).body.error, /no spot shorts/);
  assert.equal(d.sim.request("GET", "/api/journal?range=session").body.ok, true);
  // QUIT ENGINE stops this simulated core; the page then starts a new one
  assert.deepEqual(d.ok("/api/quit"), { stopping: true });
  assert.equal(d.sim.stopped, true);
  assert.equal(d.post("/api/select", { coin: "ETH" }).body.ok, false);
});

test("the journal and the CSV account for every fill once", () => {
  const d = desk(8);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  d.run(300);
  const state = d.sim.state();
  const journal = d.sim.request("GET", "/api/journal?range=session").body.data;
  assert.equal(journal.total.trades, state.session.fills);
  assert.ok(Math.abs(journal.total.volume_usd - state.session.volume_usd) < 1e-6);
  assert.ok(Math.abs(journal.total.fees_usd - state.session.fees_usd) < 1e-9);
  assert.ok(Math.abs(journal.total.net_pnl_usd - (journal.total.realized_pnl_usd - journal.total.fees_usd + journal.total.funding_usd)) < 1e-9);
  const rows = d.sim.csv().trim().split("\n");
  assert.equal(rows.filter((line) => !line.includes(",FUNDING,")).length, 1 + state.session.fills);
  assert.ok(state.session.scorecard.markouts_5s === state.session.fills, "markouts arrive for every fill");
  assertFinite(journal, "journal");
});

// ---------------------------------------------------------------------------------------------
// Auto-BE: the fee breakeven plus the offset, a trigger in bps, the first take-profit, the gap guard

/** a position of about $3,000 on HYPE with a wide stop (and the given take-profit ladder), a long or a short */
function positionWith(seed, isBuy, ladder = null) {
  const d = desk(seed);
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: isBuy, usd: 3000, offset_ticks: 0, exchange_stop: { stop_pct: 5, ...(ladder ? { tp_ladder: ladder } : {}) } });
  d.until((s) => s.chases.find((c) => c.id === id).outcome !== null);
  const market = d.sim.byCoin.get("HYPE");
  const entry = d.sim.state().positions.find((p) => p.coin === "HYPE").entry_px;
  /** the simulated underlying of the market moves to `price` (the next ticks follow it) */
  const moveTo = (price) => {
    d.sim.groups.get(market.group).u *= price / market.mid;
  };
  const protector = () => d.sim.state().protectors.find((p) => p.coin === "HYPE");
  const stopPx = () => Number(d.sim.state().orders.find((o) => o.tpsl === "sl")?.trigger_px);
  return { d, market, entry, moveTo, protector, stopPx };
}

/** where the stop goes, from the formula: the entry, the round-trip fees (the taker rate both ways: a stop carries no builder code, v1.3), then the offset */
function breakeven(market, isLong, entry, offsetBps) {
  const fee = market.takerBps / 10_000;
  return isLong ? ((entry * (1 + fee)) / (1 - fee)) * (1 + offsetBps / 10_000) : ((entry * (1 - fee)) / (1 + fee)) * (1 - offsetBps / 10_000);
}

test("Auto-BE: a trigger in bps, the stop at the fee breakeven plus the offset, rounded toward profit", () => {
  for (const isLong of [true, false]) {
    const { d, market, entry, moveTo, protector, stopPx } = positionWith(isLong ? 5 : 6, isLong);
    const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0, trigger_bps: 25, offset_bps: 40, cooldown_ms: 3000 } });
    const raw = breakeven(market, isLong, entry, 40);
    assert.equal(armed.trigger, "profit");
    assert.ok(Math.abs(armed.trigger_px - entry * (isLong ? 1.0025 : 0.9975)) < 1e-9, "the trigger is 25 bps of the entry toward profit");
    assert.ok(isLong ? armed.breakeven_px >= raw && armed.breakeven_px < raw + market.tick : armed.breakeven_px <= raw && armed.breakeven_px > raw - market.tick, `${armed.breakeven_px} is ${raw} on the tick grid toward profit`);
    assert.equal(armed.badge, "BE ARMED");
    assert.match(armed.message, /once the mark reaches/);
    // the mark does not get there yet: nothing moves
    const before = stopPx();
    moveTo(entry * (isLong ? 1.001 : 0.999));
    d.run(8);
    assert.equal(protector().finished_ms, null);
    assert.equal(stopPx(), before);
    // it does: the stop goes to the breakeven, once
    moveTo(entry * (isLong ? 1.02 : 0.98));
    d.until(() => protector().finished_ms !== null, 30);
    assert.equal(protector().badge, "BE DONE");
    assert.equal(protector().stop_px, armed.breakeven_px);
    assert.equal(stopPx(), armed.breakeven_px);
    assert.ok(isLong ? stopPx() > before : stopPx() < before, "the stop moved toward profit");
    assert.match(protector().message, /^stop moved to breakeven /);
  }
});

test("Auto-BE: without an offset the stop is exactly the fee breakeven, and the fees are the market's taker rate both ways", () => {
  const { d, market, entry, moveTo, protector } = positionWith(7, true);
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1, offset_bps: null, cooldown_ms: 3000 } });
  const raw = breakeven(market, true, entry, 0);
  assert.ok(armed.breakeven_px >= raw && armed.breakeven_px < raw + market.tick);
  assert.ok(Math.abs(armed.trigger_px - entry * 1.01) < 1e-9);
  // 0 and null are the same
  const zero = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1, offset_bps: 0, cooldown_ms: 3000 } });
  assert.equal(zero.breakeven_px, armed.breakeven_px);
  moveTo(entry * 1.03);
  d.until(() => protector().finished_ms !== null, 30);
  assert.equal(protector().stop_px, armed.breakeven_px);
});

const FIRST_RUNGS = [
  { pct: 0.3, share_pct: 30 },
  { pct: 3, share_pct: 70 },
];

test("Auto-BE after TP1 alone: no trigger level, the stop stays until the first rung fills, then goes to breakeven", () => {
  const { d, market, entry, moveTo, protector, stopPx } = positionWith(8, true, FIRST_RUNGS);
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0, offset_bps: null, after_tp1: true, cooldown_ms: 3000 } });
  assert.equal(armed.trigger, "tp1");
  assert.equal(armed.trigger_px, null);
  assert.equal(typeof armed.breakeven_px, "number");
  assert.match(armed.message, /^breakeven stop for the long HYPE as soon as its first take-profit fills$/);
  const before = stopPx();
  // the mark above the breakeven but short of the first rung: nothing fires without it
  moveTo(entry * 1.002);
  d.run(40);
  assert.equal(protector().finished_ms, null);
  assert.equal(stopPx(), before);
  // the first rung fills: the stop goes to the breakeven at once (the mark has room), the second rung stays
  moveTo(entry * 1.006);
  d.until((s) => s.stops[0].tp_ladder.some((rung) => rung.state === "done"), 30);
  d.run(2);
  assert.equal(protector().badge, "BE DONE");
  assert.equal(stopPx(), armed.breakeven_px);
  assert.ok(armed.breakeven_px >= breakeven(market, true, entry, 0));
  assert.equal(d.sim.state().orders.filter((o) => o.tpsl === "tp").length, 1, "the second rung rests on");
  assert.ok(protector().events.some((e) => e.kind === "start" && e.text === "breakeven triggered: the first take-profit filled"));
});

test("Auto-BE after TP1 with a profit trigger too: whichever comes first", () => {
  const { d, entry, moveTo, protector } = positionWith(9, true, FIRST_RUNGS);
  // a trigger far above the first rung: the rung comes first
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 2, offset_bps: null, after_tp1: true, cooldown_ms: 3000 } });
  assert.equal(armed.trigger, "profit_or_tp1");
  assert.ok(Math.abs(armed.trigger_px - entry * 1.02) < 1e-9);
  assert.match(armed.message, /once the mark reaches .+ or its first take-profit fills$/);
  moveTo(entry * 1.006);
  d.until(() => protector().finished_ms !== null, 30);
  assert.equal(protector().badge, "BE DONE");
  assert.equal(d.sim.state().stops[0].tp_ladder.filter((rung) => rung.state === "done").length, 1, "it fired on the first rung, the trigger was never reached");
  // a trigger just above the entry and a rung far away: the profit comes first
  const second = positionWith(10, true, [{ pct: 3, share_pct: 100 }]);
  second.d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0.5, offset_bps: null, after_tp1: true, cooldown_ms: 3000 } });
  second.moveTo(second.entry * 1.01);
  second.d.until(() => second.protector().finished_ms !== null, 30);
  assert.equal(second.protector().badge, "BE DONE");
  assert.equal(second.d.sim.state().stops[0].tp_ladder.filter((rung) => rung.state === "done").length, 0);
});

test("Auto-BE waits for the mark to clear the breakeven: a stop is never put on the wrong side of the mark", () => {
  // 100 bps beyond the fees: the stop would stand about 1.1% above the entry, and the first rung fires at 0.3%
  const { d, market, entry, moveTo, protector, stopPx } = positionWith(11, true, FIRST_RUNGS);
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0, offset_bps: 100, after_tp1: true, cooldown_ms: 3000 } });
  assert.ok(armed.breakeven_px > entry * 1.01);
  const before = stopPx();
  moveTo(entry * 1.005);
  d.until((s) => s.stops[0].tp_ladder.some((rung) => rung.state === "done"), 30);
  d.run(8);
  const waiting = protector();
  assert.equal(waiting.finished_ms, null, "it keeps watching");
  assert.equal(waiting.badge, "BE ARMED");
  assert.equal(waiting.message, `waiting for the mark to clear breakeven at ${armed.breakeven_px}`);
  assert.equal(stopPx(), before, "the stop did not move");
  assert.ok(market.mid < armed.breakeven_px);
  // the mark gets past it: the stop goes there
  moveTo(entry * 1.02);
  d.until(() => protector().finished_ms !== null, 30);
  assert.equal(protector().badge, "BE DONE");
  assert.equal(stopPx(), armed.breakeven_px);
});

test("Auto-BE: an entry added to moves the trigger and the breakeven", () => {
  const { d, market, entry, protector } = positionWith(12, true);
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1, offset_bps: null, cooldown_ms: 3000 } });
  // the position is added to at a higher price
  d.sim.positions.get("HYPE").entry = entry * 1.004;
  d.run(2);
  assert.ok(Math.abs(protector().entry_px - entry * 1.004) < 1e-9);
  assert.ok(protector().trigger_px > armed.trigger_px && protector().breakeven_px > armed.breakeven_px);
  assert.ok(Math.abs(protector().trigger_px - entry * 1.004 * 1.01) < 1e-9);
  assert.ok(protector().breakeven_px >= breakeven(market, true, entry * 1.004, 0));
  assert.ok(protector().events.some((e) => e.kind === "sync" && /^entry moved from /.test(e.text)));
});

test("Auto-BE: the configs the core refuses are refused in its words, and the protector that stands stays", () => {
  const { d, protector } = positionWith(13, true);
  d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0.8, offset_bps: null, cooldown_ms: 3000 } });
  const stands = JSON.stringify(protector().config);
  const refuse = (protect) => {
    const answer = d.post("/api/positions/protect", { coin: "HYPE", protect });
    assert.equal(answer.body.ok, false, JSON.stringify(protect));
    assert.equal(answer.status, 400);
    return answer.body.error;
  };
  const be = (fields) => ({ mode: "auto_be", trigger_pct: 0, offset_bps: null, cooldown_ms: 3000, ...fields });
  assert.equal(refuse(be({ trigger_pct: 1, trigger_bps: 100 })), "set the breakeven trigger in percent or in bps, not both");
  assert.equal(refuse(be({ trigger_pct: 100.5 })), "the breakeven trigger must be between 0.01 and 100%");
  assert.equal(refuse(be({ trigger_pct: 0.001 })), "the breakeven trigger must be between 0.01 and 100%");
  assert.equal(refuse(be({ trigger_pct: -1 })), "the breakeven trigger must be between 0.01 and 100%");
  assert.equal(refuse(be({ trigger_bps: 0.5 })), "the breakeven trigger must be between 1 and 10000 bps");
  assert.equal(refuse(be({ trigger_bps: 10001 })), "the breakeven trigger must be between 1 and 10000 bps");
  assert.equal(refuse(be({})), "set the breakeven trigger (a profit in percent or bps), or after TP1");
  assert.equal(refuse(be({ after_tp1: false })), "set the breakeven trigger (a profit in percent or bps), or after TP1");
  assert.equal(refuse(be({ trigger_pct: 1, offset_bps: 500.5 })), "the breakeven offset must be between 0 and 500 bps");
  assert.equal(refuse(be({ trigger_pct: 1, offset_bps: -1 })), "the breakeven offset must be between 0 and 500 bps");
  assert.equal(JSON.stringify(protector().config), stands, "a refused config leaves the one that stands");
  // the edges pass
  for (const protect of [be({ trigger_pct: 0.01 }), be({ trigger_pct: 100 }), be({ trigger_bps: 1 }), be({ trigger_bps: 10000, offset_bps: 500 }), be({ after_tp1: true }), be({ trigger_bps: 40, after_tp1: true, offset_bps: 0 })]) {
    d.ok("/api/positions/protect", { coin: "HYPE", protect });
  }
  // the core looks at the config before the position
  assert.equal(d.post("/api/positions/protect", { coin: "ETH", protect: be({ trigger_pct: 1, trigger_bps: 100 }) }).body.error, "set the breakeven trigger in percent or in bps, not both");
  assert.equal(d.post("/api/positions/protect", { coin: "ETH", protect: be({ trigger_pct: 1 }) }).body.error, "no position on this market");
});

test("Auto-BE: a short's trigger stays below 100%, and an entry with a bad config is refused when it is armed", () => {
  const { d } = positionWith(14, false);
  assert.equal(d.post("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 100, offset_bps: null, cooldown_ms: 3000 } }).body.error, "a short's trigger must be below 100%");
  assert.equal(d.post("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0, trigger_bps: 10000, offset_bps: null, cooldown_ms: 3000 } }).body.error, "a short's trigger must be below 100%");
  const level = Number((d.sim.byCoin.get("HYPE").mid * 1.002).toFixed(3));
  const entry = (protect) => d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 500, cap_bps: 60, exchange_stop: { stop_pct: 1.5 }, protect });
  assert.equal(entry({ mode: "auto_be", trigger_pct: 0, offset_bps: null, cooldown_ms: 3000 }).body.error, "set the breakeven trigger (a profit in percent or bps), or after TP1");
  assert.equal(entry({ mode: "auto_be", trigger_pct: 1, offset_bps: 900, cooldown_ms: 3000 }).body.error, "the breakeven offset must be between 0 and 500 bps");
  assert.equal(entry({ mode: "auto_be", trigger_pct: 0, after_tp1: true, offset_bps: 20, cooldown_ms: 3000 }).body.ok, true);
});

test("a trail that follows from the start has no trigger level; one with an activation has", () => {
  const { d, entry } = positionWith(15, true);
  const atOnce = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "trail", activate_pct: 0, trail_pct: 0, trail_bps: 40, min_step_bps: 5, cooldown_ms: 3000 } });
  assert.deepEqual([atOnce.trigger, atOnce.trigger_px, atOnce.breakeven_px, atOnce.badge], ["at_once", null, null, "TRAILING"]);
  const later = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 } });
  assert.deepEqual([later.trigger, later.breakeven_px, later.badge], ["activation", null, "TRAIL ARMED"]);
  assert.ok(Math.abs(later.trigger_px - entry * 1.01) < 1e-9);
});
