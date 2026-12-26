// The scaled ladder: the choices of its form and the two lines it draws on the candle chart
// (src/ladder.ts, src/chart.ts), and the ladder on the sandbox's simulated core: 2 to 20 orders,
// the linear profile, plain limits, and a grid moved by its bounds (`/api/ladder/move`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveProblem } from "../src/chart.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { MAX_ORDERS, MIN_ORDERS, ORDER_CHOICES, PROFILES, ladderBounds, ladderLevels, ladderMoveBody, levelWeights } from "../src/ladder.ts";

test("the form offers 2 to 20 orders and the linear profile next to the three it had", () => {
  assert.deepEqual(ORDER_CHOICES, [2, 3, 4, 6, 8, 10, 12, 16, 20]);
  assert.equal(MIN_ORDERS, 2);
  assert.equal(MAX_ORDERS, 20);
  assert.deepEqual(
    PROFILES.map((p) => p.value),
    ["flat", "linear", "exponential", "front_loaded"],
  );
  assert.match(PROFILES.find((p) => p.value === "linear").hint, /equal steps/);
});

test("the weights are the core's: linear goes from 1 to the skew in equal steps", () => {
  assert.deepEqual(levelWeights("flat", 4, 3), [1, 1, 1, 1]);
  assert.deepEqual(levelWeights("linear", 4, 4), [1, 2, 3, 4]);
  assert.deepEqual(levelWeights("linear", 2, 3), [1, 3]);
  const exp = levelWeights("exponential", 3, 4);
  assert.deepEqual(exp.map((w) => Number(w.toFixed(9))), [1, 2, 4]);
  assert.deepEqual(levelWeights("front_loaded", 3, 4).map((w) => Number(w.toFixed(9))), [4, 2, 1]);
  // a skew outside 1 to 20 is clamped, a bad one is 3
  assert.deepEqual(levelWeights("linear", 3, 100), [1, 10.5, 20]);
  assert.deepEqual(levelWeights("linear", 3, 0.2), [1, 1, 1]);
  assert.deepEqual(levelWeights("linear", 3, Number.NaN), [1, 2, 3]);
});

const level = (px, state = "resting", extra = {}) => ({ px: String(px), sz: "1", usd: 100, dist_bps: 10, filled: "0", state, oid: 1, message: "", ...extra });
const ladder = (levels, extra = {}) => ({ id: 7, coin: "ETH", is_buy: true, profile: "flat", tp_bps: null, phase: "working", reason: "", levels, tps: [], total_usd: 400, filled_usd: 0, filled_sz: "0", avg_fill_px: null, resting: levels.length, filled_levels: 0, tp_resting: 0, tp_filled: 0, realized_usd: 0, fees_usd: 0, started_ms: 0, finished_ms: null, events: [], ...extra });

test("the two lines stand on the nearest and the deepest level still on the book", () => {
  const grid = ladder([level(100), level(99), level(98), level(97)]);
  assert.deepEqual(ladderBounds(grid), { start: 100, end: 97, open: 4 });
  // a filled level near the market is no longer an end
  const filled = ladder([level(100, "filled", { filled: "1" }), level(99), level(98), level(97)]);
  assert.deepEqual(ladderBounds(filled), { start: 99, end: 97, open: 3 });
  // fewer than two open levels cannot be laid out again
  assert.equal(ladderBounds(ladder([level(100, "filled"), level(99), level(98, "canceled")])), null);
  assert.equal(ladderBounds(ladder([level(100), level(99)], { finished_ms: 5 })), null);
  assert.equal(ladderBounds(ladder([level(100, "canceled"), level(99, "canceled")])), null);
  const lines = ladderLevels("ETH", [grid, ladder([level(50), level(49)], { id: 8, coin: "BTC" })]);
  // every level on the book is a line of its own: the two ends carry the grips, those between are thin and move the whole grid
  assert.deepEqual(
    lines.map((l) => [l.px, l.label, l.tone, l.move.kind, l.move.oid, l.move.long, l.move.other, Boolean(l.thin)]),
    [
      [100, "LADDER #7 START", "ladder", "ladder_start", 7, true, 97, false],
      [99, "$100", "ladder", "ladder_level", 1, true, undefined, true],
      [98, "$100", "ladder", "ladder_level", 1, true, undefined, true],
      [97, "LADDER #7 END", "ladder", "ladder_end", 7, true, 100, false],
    ],
  );
  assert.deepEqual(lines[1].move.grid, { id: 7, start: 100, end: 97, levels: [{ px: 100, sz: 1 }, { px: 99, sz: 1 }, { px: 98, sz: 1 }, { px: 97, sz: 1 }] });
  assert.deepEqual(ladderLevels("ETH", undefined), []);
  // a sell ladder is not long: its levels rest above the market
  assert.equal(ladderLevels("ETH", [ladder([level(101), level(102)], { is_buy: false })])[0].move.long, false);
});

test("a dragged end names the new grid: the other end stays where it is", () => {
  assert.deepEqual(ladderMoveBody({ kind: "ladder_start", oid: 7, other: 97 }, 99.5), { id: 7, start_px: 99.5, end_px: 97 });
  assert.deepEqual(ladderMoveBody({ kind: "ladder_end", oid: 7, other: 100 }, 95), { id: 7, start_px: 100, end_px: 95 });
});

test("a ladder end is refused on the wrong side of the market, and on the other end, before anything is sent", () => {
  assert.equal(moveProblem("ladder_start", true, 99, 100, 95), null);
  assert.equal(moveProblem("ladder_end", true, 94, 100, 99), null);
  assert.equal(moveProblem("ladder_start", true, 100, 100, 95), "a buy ladder's levels must stay below the last price");
  assert.equal(moveProblem("ladder_end", true, 101, 100, 95), "a buy ladder's levels must stay below the last price");
  assert.equal(moveProblem("ladder_start", false, 100, 100, 105), "a sell ladder's levels must stay above the last price");
  assert.equal(moveProblem("ladder_end", false, 106, 100, 101), null);
  assert.equal(moveProblem("ladder_start", true, 95, 100, 95), "the two ends of a ladder must be at different prices");
  assert.equal(moveProblem("ladder_start", true, 0, 100, 95), "the price must be above zero");
  // the other kinds are as they were
  assert.equal(moveProblem("limit", true, 99, 100), null);
  assert.match(moveProblem("sl", true, 101, 100), /must stay below the price$/);
});

// the ladder on the simulated core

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
  const ladders = () => sim.state().ladders;
  const book = (coin = "ETH") => {
    const m = sim.byCoin.get(coin);
    return { bid: m.bid, ask: m.ask, tick: m.tick, mid: (m.bid + m.ask) / 2 };
  };
  return { sim, post, ok, run, ladders, book };
}

const grid = (d, extra = {}) => ({ coin: "ETH", is_buy: true, total_usd: 4000, orders: 4, start_bps: 20, end_bps: 120, profile: "flat", skew: 3, ...extra });

test("sandbox: a ladder of 2 to 20 orders, never 1 and never 21", () => {
  const d = desk(31);
  for (const orders of [2, 16, 20]) {
    const preview = d.ok("/api/ladder/preview", grid(d, { orders, total_usd: 20_000 }));
    assert.equal(preview.levels.length, orders, `${orders} orders`);
    const started = d.ok("/api/ladder/start", grid(d, { orders, total_usd: 20_000 }));
    assert.equal(d.ladders().find((l) => l.id === started.id).levels.length, orders);
  }
  for (const orders of [1, 0, 21, 100]) {
    const answer = d.post("/api/ladder/preview", grid(d, { orders }));
    assert.equal(answer.body.ok, false, `${orders} orders`);
    assert.equal(answer.body.error, "number of orders must be between 2 and 20");
  }
  // a grid whose levels would be under $10 is refused with the reason
  assert.match(d.post("/api/ladder/start", grid(d, { orders: 20, total_usd: 150 })).body.error, /^level 1 would be \$\d\.\d\d - every order needs at least \$10; raise the total or use fewer orders$/);
});

test("sandbox: the linear profile grows in equal steps from the nearest level to the deepest", () => {
  const d = desk(32);
  const preview = d.ok("/api/ladder/preview", grid(d, { orders: 5, total_usd: 30_000, profile: "linear", skew: 4 }));
  const usd = preview.levels.map((l) => l.usd);
  const steps = usd.slice(1).map((value, i) => value - usd[i]);
  const first = steps[0];
  assert.ok(first > 0, "each level larger than the one before");
  for (const step of steps) assert.ok(Math.abs(step - first) < first * 0.02, `equal steps: ${steps.join(", ")}`);
  assert.ok(Math.abs(usd[4] / usd[0] - 4) < 0.1, `deepest over nearest is the skew: ${usd[4] / usd[0]}`);
  const flat = d.ok("/api/ladder/preview", grid(d, { orders: 5, total_usd: 30_000, profile: "flat" }));
  assert.ok(Math.max(...flat.levels.map((l) => l.usd)) / Math.min(...flat.levels.map((l) => l.usd)) < 1.01);
  const started = d.ok("/api/ladder/start", grid(d, { orders: 5, total_usd: 30_000, profile: "linear", skew: 4 }));
  const snapshot = d.ladders().find((l) => l.id === started.id);
  assert.equal(snapshot.profile, "linear");
  assert.ok(snapshot.events.some((e) => /Linear/.test(e.text)));
});

test("sandbox: plain limits are placed like post-only orders and a level through the market is refused either way", () => {
  const d = desk(33);
  const post = d.ok("/api/ladder/start", grid(d));
  const limit = d.ok("/api/ladder/start", grid(d, { limit: true }));
  const text = (id) => d.ladders().find((l) => l.id === id).events.find((e) => e.kind === "start").text;
  assert.match(text(post.id), /4 post-only orders/);
  assert.match(text(limit.id), /4 limit orders/);
  const batches = d.sim.state().exec_log.filter((row) => row.kind === "batch");
  assert.ok(batches.some((row) => row.owner === `ladder#${post.id}` && / Alo /.test(row.detail)));
  assert.ok(batches.some((row) => row.owner === `ladder#${limit.id}` && / Gtc /.test(row.detail)));
  const { ask } = d.book();
  const through = d.post("/api/ladder/start", grid(d, { limit: true, start_px: ask * 1.01, end_px: ask * 0.98, start_bps: 0, end_bps: 0 }));
  assert.equal(through.body.ok, false);
  assert.match(through.body.error, /^a buy ladder rests below the market: the first level would cross the best ask$/);
});

test("sandbox: moving the bounds pulls the open levels and lays what is left out again between the new ones", () => {
  const d = desk(34);
  const { bid } = d.book();
  const start0 = Number((bid * 0.998).toFixed(2));
  const end0 = Number((bid * 0.99).toFixed(2));
  const started = d.ok("/api/ladder/start", grid(d, { orders: 4, total_usd: 4000, start_px: start0, end_px: end0, start_bps: 0, end_bps: 0, profile: "linear", skew: 2, tp_bps: 15 }));
  const old = () => d.ladders().find((l) => l.id === started.id);
  assert.equal(old().resting, 4);
  const start1 = Number((bid * 0.995).toFixed(2));
  const end1 = Number((bid * 0.97).toFixed(2));
  const answer = d.ok("/api/ladder/move", { id: started.id, start_px: start1, end_px: end1 });
  assert.deepEqual(answer, { id: started.id, asked: started.id, moving: true });
  // the old entries are off the book at once, the new grid only after a moment
  assert.equal(old().resting, 0);
  assert.equal(old().phase, "pulled");
  assert.equal(d.sim.state().orders.filter((o) => o.owner === `ladder#${started.id}`).length, 0);
  assert.equal(d.ladders().length, 1, "the two grids never rest at the same time");
  d.run(8);
  assert.equal(d.ladders().length, 1);
  d.run(8);
  assert.equal(d.ladders().length, 2, "the new grid is up");
  const fresh = d.ladders().find((l) => l.id !== started.id);
  assert.equal(fresh.levels.length, 4);
  assert.equal(fresh.profile, "linear");
  assert.equal(fresh.tp_bps, 15);
  assert.equal(fresh.resting, 4);
  const prices = fresh.levels.map((l) => Number(l.px));
  assert.ok(Math.abs(prices[0] - start1) < 0.11 && Math.abs(prices[3] - end1) < 0.11, `${prices} between ${start1} and ${end1}`);
  assert.ok(Math.abs(fresh.total_usd - old().total_usd) < old().total_usd * 0.01, "what was not filled goes out again");
  assert.ok(d.sim.state().exec_log.some((row) => row.kind === "ladder" && row.result === "moved" && row.detail.includes(`ladder#${fresh.id} works the rest`)));
  // the bounds the chart draws are the new ones
  const bounds = ladderBounds(fresh);
  assert.ok(Math.abs(bounds.start - start1) < 0.11 && Math.abs(bounds.end - end1) < 0.11);
});

test("sandbox: a move that cannot be done says so and changes nothing, and a late one is an alert", () => {
  const d = desk(35);
  const { bid } = d.book();
  const started = d.ok("/api/ladder/start", grid(d, { orders: 4, total_usd: 4000 }));
  const refused = (body) => d.post("/api/ladder/move", { id: started.id, ...body }).body.error;
  assert.equal(refused({ start_px: 0, end_px: 99 }), "the start of the grid must be a price");
  assert.equal(refused({ start_px: bid * 0.99, end_px: bid * 0.99 }), "start and end are the same price - give the ladder a range");
  assert.equal(d.post("/api/ladder/move", { id: 999, start_px: bid * 0.99, end_px: bid * 0.98 }).body.error, "no such ladder");
  assert.equal(d.ladders().find((l) => l.id === started.id).resting, 4, "nothing was pulled");
  // pulled: no entries left on the book to move
  d.ok("/api/ladder/pull", { id: started.id });
  assert.equal(refused({ start_px: bid * 0.99, end_px: bid * 0.98 }), "this ladder has no entries left on the book to move");
  // a grid that would cross the book when it goes out is an alert, and the old entries stay off the book
  const second = d.ok("/api/ladder/start", grid(d, { orders: 4, total_usd: 4000 }));
  d.ok("/api/ladder/move", { id: second.id, start_px: bid * 1.02, end_px: bid * 0.98 });
  d.run(16);
  assert.equal(d.ladders().length, 2, "no new grid");
  assert.ok(d.sim.state().alerts.some((a) => a.level === "critical" && a.message.startsWith(`ladder#${second.id}: grid not moved`)));
});
