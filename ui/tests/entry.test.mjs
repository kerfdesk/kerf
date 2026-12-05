// The breakout entry: the form's checks and the request it sends (src/entry.ts), its line on the
// candle chart, and the entry on the sandbox's simulated core (src/demo/entries.ts): it waits with
// nothing on the exchange, fires once on a confirmed cross with an order capped from its level, and
// arms its exchange stop on the fill.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveProblem } from "../src/chart.ts";
import { DEFAULT_ENTRY_FORM, crossOf, directionText, entryBlocked, entryChip, entryHint, entryLevels, entryProblems, entryRequest, isOpenEntry, levelAt, levelOf, levelProblem } from "../src/entry.ts";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";

const form = (extra = {}) => ({ ...DEFAULT_ENTRY_FORM, level: "25.5", levelFor: "HYPE", ...extra });
const perp = (extra = {}) => ({ coin: "HYPE", spot: false, price: 25.4, stop: null, ...extra });
const stop = { stop_pct: 2 };

test("a side enters on its breakout direction unless another one is chosen, and a fade says so", () => {
  assert.equal(crossOf({ isBuy: true, cross: null }), "up");
  assert.equal(crossOf({ isBuy: false, cross: null }), "down");
  assert.equal(crossOf({ isBuy: true, cross: "down" }), "down");
  assert.match(directionText(true, "up"), /^breakout: buys/);
  assert.match(directionText(false, "down"), /^breakdown: sells/);
  assert.match(directionText(true, "down"), /^fade: buys .* not a breakout$/);
  assert.match(directionText(false, "up"), /^fade: sells .* not a breakout$/);
});

test("a level already crossed is refused before anything is sent", () => {
  assert.equal(levelProblem("25.5", "up", 25.4), null);
  assert.match(levelProblem("25.4", "up", 25.4), /^crossed already: the mark price is above it/);
  assert.match(levelProblem("25.3", "up", 25.4), /a cross-up level goes higher/);
  assert.equal(levelProblem("25.3", "down", 25.4), null);
  assert.match(levelProblem("25.5", "down", 25.4), /a cross-down level goes lower/);
  assert.match(levelProblem("0.3", "down", 0.29, true), /the book mid is below it/);
  assert.equal(levelProblem("", "up", 25.4), "enter the trigger level");
  assert.equal(levelProblem("0", "up", 25.4), "a price above zero");
  assert.equal(levelProblem("-1", "up", undefined), "a price above zero");
  // no price yet: the core decides
  assert.equal(levelProblem("1", "up", undefined), null);
  // a level typed for another market is not this one's
  assert.equal(levelOf(form(), "ETH"), "");
  assert.equal(levelOf(form(), "HYPE"), "25.5");
});

test("each field is checked against the core's limits", () => {
  assert.deepEqual(entryProblems(form(), perp()), { level: null, size: null, cap: null, rest: null, expiry: null, protect: null });
  assert.equal(entryProblems(form({ usd: "" }), perp()).size, "enter a size");
  assert.equal(entryProblems(form({ usd: "9" }), perp()).size, "min $10 (Hyperliquid)");
  assert.match(entryProblems(form({ sizing: "risk" }), perp()).size, /^Max risk sizes from the exchange stop/);
  assert.equal(entryProblems(form({ sizing: "risk" }), perp({ stop })).size, null);
  assert.equal(entryProblems(form({ sizing: "risk", risk: "0" }), perp({ stop })).size, "enter the dollar risk");
  assert.match(entryProblems(form({ sizing: "risk" }), perp({ spot: true, stop })).size, /not on spot markets/);
  for (const cap of ["0", "0.5", "501", "x"]) assert.equal(entryProblems(form({ cap }), perp()).cap, "1 to 500 bps", `cap "${cap}"`);
  for (const cap of ["", "1", "20", "500"]) assert.equal(entryProblems(form({ cap }), perp()).cap, null);
  // the rest time is a resting limit's only
  assert.equal(entryProblems(form({ rest: "0.5" }), perp()).rest, null);
  assert.equal(entryProblems(form({ style: "limit", rest: "0.5" }), perp()).rest, "1 s to 24 h");
  assert.equal(entryProblems(form({ style: "limit", rest: "86401" }), perp()).rest, "1 s to 24 h");
  assert.equal(entryProblems(form({ expiry: "0.5" }), perp()).expiry, "1 minute or more");
  assert.equal(entryProblems(form({ protectOn: true }), perp()).protect, "it moves the entry's exchange stop: attach one");
  assert.equal(entryProblems(form({ protectOn: true }), perp({ stop })).protect, null);
  assert.equal(entryProblems(form({ protectOn: true, protect: { ...DEFAULT_ENTRY_FORM.protect, trail: "0" } }), perp({ stop })).protect, "Trail distance: 0.05 to 50%");
  assert.equal(entryProblems(form({ protectOn: true }), perp({ spot: true, stop })).protect, "not on spot markets");
});

test("the arm button names the first problem", () => {
  assert.equal(entryBlocked(form(), perp({ coin: "" })), "Pick a market on the left first.");
  assert.equal(entryBlocked(form(), perp()), null);
  assert.equal(entryBlocked(form({ level: "" }), perp()), "Level: enter the trigger level.");
  assert.match(entryBlocked(form({ level: "25", usd: "" }), perp()), /^Level: crossed already/);
  assert.equal(entryBlocked(form({ usd: "", cap: "0" }), perp()), "Size: enter a size.");
  assert.equal(entryBlocked(form({ cap: "0" }), perp()), "Slippage cap: 1 to 500 bps.");
});

test("the request carries the form: empty optional fields go as null", () => {
  assert.deepEqual(entryRequest(form(), perp()), {
    coin: "HYPE",
    is_buy: true,
    level: 25.5,
    cross: "up",
    usd: 1000,
    risk_usd: null,
    style: "ioc",
    cap_bps: null,
    rest_s: null,
    expires_in_s: null,
    exchange_stop: null,
    protect: null,
  });
  const body = entryRequest(form({ isBuy: false, cross: "up", level: "25.5", sizing: "risk", risk: "40", style: "limit", cap: "35", rest: "90", expiry: "30", protectOn: true }), perp({ stop }));
  assert.deepEqual(body, {
    coin: "HYPE",
    is_buy: false,
    level: 25.5,
    cross: "up",
    usd: null,
    risk_usd: 40,
    style: "limit",
    cap_bps: 35,
    rest_s: 90,
    expires_in_s: 1800,
    exchange_stop: { stop_pct: 2 },
    protect: { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 },
  });
  // spot: never a stop, never a protector
  assert.equal(entryRequest(form({ level: "0.3", levelFor: "@107" }), perp({ coin: "@107", spot: true, price: 0.29, stop })).exchange_stop, null);
  // nothing while a field would be refused
  assert.equal(entryRequest(form({ level: "25.3" }), perp()), null);
  assert.equal(entryRequest(form({ style: "limit", rest: "0" }), perp()), null);
});

test("a level from the mark lands on the market's grid, on the side of the cross", () => {
  assert.equal(levelAt(25.4, "up", 0.5, 2), "25.527");
  assert.equal(levelAt(25.4, "down", 1, 2), "25.146");
  assert.equal(levelAt(97_812, "up", 0.25, 5), "98057");
  assert.equal(levelAt(0, "up", 1, 2), "");
});

const snapshot = (extra = {}) => ({
  id: 7,
  coin: "HYPE",
  name: "HYPE",
  trigger: "mark price",
  is_buy: true,
  cross: "up",
  level: "25.5",
  limit_px: "25.551",
  total_sz: "39.21",
  style: "ioc",
  cap_bps: 20,
  rest_ms: 60000,
  expires_ms: null,
  state: "waiting",
  reason: "",
  held: null,
  refusal: null,
  confirm: [0, 2],
  last_px: 25.4,
  filled_sz: "0",
  avg_px: null,
  partial: false,
  created_ms: 0,
  fired_ms: null,
  finished_ms: null,
  rest_until_ms: null,
  bracket: null,
  risk_usd: null,
  restored: false,
  events: [],
  ...extra,
});

test("a waiting entry is a line on its market's chart that drags to a new level; nothing else is", () => {
  const entries = [
    snapshot(),
    snapshot({ id: 8, is_buy: false, cross: "up", level: "26", limit_px: "25.948" }),
    snapshot({ id: 9, state: "filled" }),
    snapshot({ id: 10, coin: "ETH", name: "ETH" }),
    snapshot({ id: 11, restored: true, level: "25.6" }),
  ];
  const levels = entryLevels("HYPE", entries);
  assert.deepEqual(
    levels.map((l) => [l.px, l.label, l.tone, l.move ?? null]),
    [
      [25.5, "BUY ▲ BREAKOUT · cap 25.551", "breakout", { kind: "entry", oid: 7, long: true }],
      [26, "SELL ▲ FADE · cap 25.948", "breakout", { kind: "entry", oid: 8, long: true }],
      // restored after a restart: drawn, but not moved before the core has checked it
      [25.6, "BUY ▲ BREAKOUT · cap 25.551", "breakout", null],
    ],
  );
  assert.deepEqual(entryLevels("HYPE", undefined), []);
  // a cross-up level stays above the price, a cross-down one below it
  assert.equal(moveProblem("entry", true, 25.6, 25.4), null);
  assert.equal(moveProblem("entry", true, 25.3, 25.4), "a cross-up entry's level must stay above the price");
  assert.equal(moveProblem("entry", false, 25.6, 25.4), "a cross-down entry's level must stay below the price");
  assert.equal(moveProblem("entry", false, 25.3, 25.4), null);
});

test("the card names the state, the confirmation count and what holds the entry", () => {
  assert.equal(entryChip(snapshot()), "waiting");
  assert.equal(entryChip(snapshot({ confirm: [1, 2] })), "confirming 1/2");
  assert.equal(entryChip(snapshot({ held: "market data is stale (no market data for 7 s)" })), "held");
  assert.equal(entryChip(snapshot({ restored: true })), "checking");
  assert.equal(entryChip(snapshot({ state: "missed" })), "missed");
  assert.equal(entryHint(snapshot()), null);
  assert.equal(entryHint(snapshot({ held: "market data is stale (no market data for 7 s)" })), "readings do not count: market data is stale (no market data for 7 s)");
  assert.equal(entryHint(snapshot({ refusal: "HIP-3 Guard has paused HYPE" })), "a cross now would not be sent: HIP-3 Guard has paused HYPE");
  assert.match(entryHint(snapshot({ restored: true })), /^restored after a restart: the first live mark price decides/);
  assert.equal(entryHint(snapshot({ state: "filled", held: "x" })), null);
  for (const state of ["waiting", "fired", "resting", "closing"]) assert.equal(isOpenEntry({ state }), true, state);
  for (const state of ["filled", "unfilled", "canceled", "expired", "missed", "failed", "interrupted"]) assert.equal(isOpenEntry({ state }), false, state);
});

// the sandbox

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
  const entry = (id) => sim.state().entries.find((e) => e.id === id);
  const mark = (coin = "HYPE") => sim.request("POST", "/api/entry/preview", { coin, is_buy: true, level: 1e9, usd: 1000 }).body.data?.price ?? sim.state().selected.ctx.mark;
  /** The simulated underlying of a market jumps by `factor` (its walk goes on from there). */
  const jump = (coin, factor) => {
    const market = sim.byCoin.get(coin);
    sim.groups.get(market.group).u *= factor;
  };
  const entryOrders = (id) => sim.state().exec_log.filter((row) => row.owner === `entry#${id}` && (row.kind === "ioc" || row.kind === "place"));
  return { sim, post, ok, run, entry, mark, jump, entryOrders };
}

test("sandbox: an entry waits with nothing on the exchange, fires once on the cross and arms its stop", () => {
  const d = desk(11);
  const price = d.mark();
  const level = Number((price * 1.002).toFixed(3));
  const started = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1500, cap_bps: 60, exchange_stop: { stop_pct: 2, tp_pct: 3 } });
  assert.equal(started.trigger, "mark price");
  assert.equal(started.natural, true);
  d.run(8);
  let e = d.entry(started.id);
  assert.equal(e.state, "waiting");
  assert.equal(d.sim.state().orders.length, 0, "nothing rests before the cross");
  assert.equal(d.sim.state().positions.length, 0);
  // the mark goes 0.4 % up: through the level, within the 60 bps cap
  d.jump("HYPE", 1.004);
  d.run(6);
  e = d.entry(started.id);
  assert.equal(e.state, "filled", e.reason);
  assert.ok(Number(e.avg_px) <= Number(e.limit_px), `filled at ${e.avg_px}, beyond the cap ${e.limit_px}`);
  assert.equal(d.entryOrders(started.id).length, 1);
  const state = d.sim.state();
  const position = state.positions.find((p) => p.coin === "HYPE");
  assert.equal(position.szi, e.total_sz);
  const sl = state.orders.find((o) => o.tpsl === "sl");
  assert.ok(sl, "the exchange stop rests");
  assert.equal(sl.sz, e.total_sz);
  assert.ok(state.orders.some((o) => o.tpsl === "tp"));
  assert.ok(state.alerts.some((a) => a.message.startsWith(`entry#${started.id}: the price crossed`)));
  // the price falls back and crosses again: done is done
  d.jump("HYPE", 0.99);
  d.run(8);
  d.jump("HYPE", 1.012);
  d.run(8);
  assert.equal(d.entryOrders(started.id).length, 1);
  assert.equal(d.sim.state().positions.find((p) => p.coin === "HYPE").szi, e.total_sz);
});

test("sandbox: one reading through the level does not fire, two 300 ms apart do", () => {
  const d = desk(12);
  const price = d.mark();
  const { id } = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.003).toFixed(3)), usd: 1000, cap_bps: 80 });
  // a spike for one reading, and back
  d.jump("HYPE", 1.006);
  d.run(1);
  assert.equal(d.entry(id).confirm[0], 1);
  d.jump("HYPE", 1 / 1.006);
  d.run(1);
  assert.deepEqual([d.entry(id).state, d.entry(id).confirm[0]], ["waiting", 0]);
  // through it and staying there: not before 300 ms of readings
  d.jump("HYPE", 1.006);
  d.run(Math.floor(300 / TICK_MS));
  assert.equal(d.entry(id).state, "waiting");
  d.run(2);
  assert.equal(d.entry(id).state, "filled", d.entry(id).reason);
  assert.equal(d.entryOrders(id).length, 1);
});

test("sandbox: a gap far through the level takes nothing beyond the cap; a resting limit waits there and is canceled after its time", () => {
  const d = desk(13);
  const price = d.mark();
  const level = Number((price * 1.002).toFixed(3));
  const ioc = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, cap_bps: 5 });
  const limit = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, cap_bps: 5, style: "limit", rest_s: 2 });
  d.jump("HYPE", 1.03);
  d.run(6);
  const gone = d.entry(ioc.id);
  assert.equal(gone.state, "unfilled");
  assert.equal(gone.reason, `nothing to take within the cap (${gone.limit_px}): not chased`);
  assert.ok(d.entryOrders(ioc.id)[0].result === "no liquidity within the cap");
  // the limit rests at the capped price, a price from the level, not from the mark
  const resting = d.entry(limit.id);
  assert.equal(resting.state, "resting");
  const order = d.sim.state().orders.find((o) => o.owner === `entry#${limit.id}`);
  assert.equal(order.px, String(Number(resting.limit_px)));
  assert.equal(d.sim.state().positions.length, 0);
  d.run(Math.ceil(2000 / TICK_MS) + 1);
  const over = d.entry(limit.id);
  assert.equal(over.state, "unfilled");
  assert.match(over.reason, /^nothing filled at .* within 2 s: the order was canceled$/);
  assert.equal(d.sim.state().orders.length, 0);
  assert.equal(d.sim.inspect().running, 0);
});

test("sandbox: CANCEL ALL drops a waiting entry for good, the card's cancel and dismiss work", () => {
  const d = desk(14);
  const price = d.mark();
  const first = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.002).toFixed(3)), usd: 1000 });
  const second = d.ok("/api/entry/start", { coin: "HYPE", is_buy: false, level: Number((price * 0.998).toFixed(3)), usd: 1000 });
  assert.equal(d.sim.inspect().running, 2);
  d.ok("/api/entry/cancel", { id: second.id });
  assert.deepEqual([d.entry(second.id).state, d.entry(second.id).reason], ["canceled", "canceled by the user"]);
  assert.match(d.post("/api/entry/cancel", { id: second.id }).body.error, /already finished/);
  const answer = d.ok("/api/cancel-all");
  assert.equal(answer.engines, 1);
  assert.deepEqual([d.entry(first.id).state, d.entry(first.id).reason], ["canceled", "stopped by CANCEL ALL / FLATTEN ALL"]);
  d.jump("HYPE", 1.01);
  d.run(16);
  assert.equal(d.entryOrders(first.id).length, 0, "a canceled entry never fires");
  assert.equal(d.sim.state().positions.length, 0);
  d.ok("/api/dismiss", { id: first.id });
  assert.equal(d.entry(first.id), undefined);
});

test("sandbox: a crossed level is refused, a waiting entry moves, spot has no stop and no short", () => {
  const d = desk(15);
  const price = d.mark();
  const refused = d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 0.999).toFixed(3)), usd: 1000 });
  assert.match(refused.body.error, /is already at or above the level .*: a cross-up entry is armed from below its level$/);
  assert.match(d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.01).toFixed(3)), usd: 5 }).body.error, /at least \$10/);
  assert.match(d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.01).toFixed(3)), usd: 100, cap_bps: 0 }).body.error, /between 1 and 500 bps/);
  assert.match(d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.01).toFixed(3)), risk_usd: 20 }).body.error, /^Max Risk sizes the entry from its exchange stop/);
  const { id } = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.01).toFixed(3)), usd: 1000 });
  const moved = d.ok("/api/entry/move", { id, level: price * 1.02 });
  assert.equal(d.entry(id).level, moved.level);
  assert.ok(Math.abs(Number(moved.level) / (price * 1.02) - 1) < 1e-3);
  assert.match(d.post("/api/entry/move", { id, level: price * 0.99 }).body.error, /a cross-up entry is armed from below its level/);
  // spot: the book mid crosses, an exchange stop is refused, a sell needs the tokens now
  const spotMid = d.mark("@107");
  assert.match(d.post("/api/entry/start", { coin: "@107", is_buy: true, level: spotMid * 1.01, usd: 500, exchange_stop: { stop_pct: 2 } }).body.error, /not available on a spot market \(HYPE\/USDC\)/);
  assert.match(d.post("/api/entry/start", { coin: "@107", is_buy: false, level: spotMid * 0.99, usd: 500 }).body.error, /^HYPE\/USDC: 0 HYPE free and this entry sells .* - there is no short on spot$/);
  const spot = d.ok("/api/entry/start", { coin: "@107", is_buy: true, level: spotMid * 1.01, usd: 500 });
  assert.equal(spot.trigger, "book mid");
});

test("sandbox: Auto-BE / trailing goes on the position once the entry's stop rests", () => {
  const d = desk(16);
  const price = d.mark();
  const protect = { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 };
  assert.match(d.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.002).toFixed(3)), usd: 1000, protect }).body.error, /attach a stop-loss/);
  const { id } = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.002).toFixed(3)), usd: 1000, cap_bps: 60, exchange_stop: { stop_pct: 1.5 }, protect });
  assert.equal(d.sim.state().protectors.length, 0);
  d.jump("HYPE", 1.004);
  d.run(6);
  assert.equal(d.entry(id).state, "filled", d.entry(id).reason);
  const state = d.sim.state();
  assert.equal(state.orders.filter((o) => o.tpsl === "sl").length, 1, "one stop for the position");
  assert.deepEqual(
    state.protectors.map((p) => [p.coin, p.mode]),
    [["HYPE", "trail"]],
  );
});
