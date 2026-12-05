// The breakout entry with an exchange trigger: the form's checks and the request it sends
// (src/entry.ts), how an armed entry reads and what its chart line offers, and the exchange trigger
// on the sandbox's simulated core (src/demo/entries.ts): it rests at once, fires on the first mark
// beyond the level, fills within the cap and arms the exchange stop on the fill.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { DEFAULT_ENTRY_FORM, EXCHANGE_TRIGGER_NOTICE, entryArmedText, entryBlocked, entryChip, entryHint, entryLevels, entryProblems, entryRequest, entrySummary, isExchangeEntry, isOpenEntry, orderText, triggerOf, triggerProblem } from "../src/entry.ts";

const form = (extra = {}) => ({ ...DEFAULT_ENTRY_FORM, level: "25.5", levelFor: "HYPE", ...extra });
const perp = (extra = {}) => ({ coin: "HYPE", spot: false, price: 25.4, stop: null, ...extra });

test("a spot pair has no trigger orders: its entry is always watched by this desk", () => {
  assert.equal(triggerOf({ trigger: "exchange" }, false), "exchange");
  assert.equal(triggerOf({ trigger: "exchange" }, true), "local");
  assert.equal(triggerOf({ trigger: "local" }, false), "local");
  assert.equal(entryRequest(form({ trigger: "exchange" }), perp({ coin: "@107", spot: true, price: 0.2 }))?.trigger, undefined);
});

test("an exchange trigger fires one capped market order: a resting limit needs the local trigger", () => {
  assert.equal(triggerProblem({ trigger: "exchange", style: "ioc" }, false), null);
  assert.match(triggerProblem({ trigger: "exchange", style: "limit" }, false), /^an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger$/);
  assert.equal(triggerProblem({ trigger: "local", style: "limit" }, false), null);
  assert.equal(entryBlocked(form({ trigger: "exchange", style: "limit" }), perp()), "Trigger: an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger.");
  assert.equal(entryBlocked(form({ trigger: "exchange" }), perp()), null);
  // on spot the form is a local one: the style it has is fine
  assert.equal(entryBlocked(form({ trigger: "exchange", style: "limit", level: "0.3", levelFor: "@107" }), perp({ coin: "@107", spot: true, price: 0.2 })), null);
});

test("the request names the exchange trigger and leaves the default out", () => {
  const exchange = entryRequest(form({ trigger: "exchange" }), perp());
  assert.equal(exchange.trigger, "exchange");
  assert.equal(exchange.style, "ioc");
  assert.equal("trigger" in entryRequest(form(), perp()), false, "the core's default is the local trigger");
  assert.equal(entryRequest(form({ trigger: "exchange", style: "limit" }), perp()), null);
  // nothing else of the form changes
  assert.deepEqual(entryProblems(form({ trigger: "exchange" }), perp()), entryProblems(form(), perp()));
});

const snapshot = (extra = {}) => ({
  id: 4,
  coin: "HYPE",
  name: "HYPE",
  trigger: "mark price",
  is_buy: true,
  cross: "up",
  level: "25.5",
  limit_px: "25.6",
  total_sz: "39",
  style: "ioc",
  cap_bps: 20,
  rest_ms: 60000,
  expires_ms: null,
  state: "armed",
  reason: "",
  held: null,
  refusal: null,
  confirm: [0, 0],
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
  trigger_mode: "exchange",
  on_exchange: true,
  events: [],
  ...extra,
});

test("an armed entry is open, says where its trigger rests and carries the notice", () => {
  assert.equal(isOpenEntry({ state: "armed" }), true);
  assert.equal(entryChip(snapshot()), "armed on exchange");
  assert.equal(entryChip(snapshot({ on_exchange: false })), "arming");
  assert.equal(entryChip(snapshot({ state: "fired" })), "fired");
  assert.equal(entryHint(snapshot()), EXCHANGE_TRIGGER_NOTICE);
  assert.match(EXCHANGE_TRIGGER_NOTICE, /^the trigger rests on Hyperliquid and fires there even while KERF is closed; the exchange stop is attached by KERF when it fills, so only while KERF runs$/);
  assert.equal(entryHint(snapshot({ state: "filled" })), null);
  assert.equal(isExchangeEntry(snapshot()), true);
  assert.equal(isExchangeEntry({}), false, "an older core has none");
  assert.equal(orderText(snapshot()), "market trigger on Hyperliquid, capped at 25.6 (20 bps)");
  assert.equal(entrySummary(snapshot()), "BUY 39 when the mark price crosses up 25.5 · market trigger on Hyperliquid, capped at 25.6 (20 bps)");
  const answer = { id: 4, level: "25.5", limit_px: "25.6", size: "39", notional_usd: 994.5, trigger: "mark price", cross: "up", is_buy: true, trigger_mode: "exchange" };
  assert.match(entryArmedText(answer, "HYPE", "ioc"), /^Breakout entry #4 armed on Hyperliquid · BUY 39 HYPE \(\$995\) when the mark price crosses up 25\.5 · market capped at 25\.6 · it fires with this desk closed, its exchange stop is attached only while KERF runs$/);
  assert.match(entryArmedText({ ...answer, trigger_mode: "local" }, "HYPE", "ioc"), /nothing rests on the exchange until then$/);
});

test("an armed entry has a line on the chart, and none to drag: it is canceled and armed again", () => {
  const [line] = entryLevels("HYPE", [snapshot()]);
  assert.equal(line.px, 25.5);
  assert.equal(line.tone, "breakout");
  assert.match(line.label, /^BUY ▲ BREAKOUT · ARMED ON HL · cap 25\.6$/);
  assert.equal(line.move, undefined);
  assert.match(entryLevels("HYPE", [snapshot({ on_exchange: false })])[0].label, /ARMING/);
  // a waiting local entry keeps its handle, a waiting exchange one that is not sent yet has none
  assert.equal(entryLevels("HYPE", [snapshot({ state: "waiting", trigger_mode: "local", on_exchange: false })])[0].move.kind, "entry");
  assert.equal(entryLevels("HYPE", [snapshot({ state: "waiting", on_exchange: false })])[0].move, undefined);
  // an older core's entry has no mode: local
  const { trigger_mode, on_exchange, ...older } = snapshot({ state: "waiting" });
  assert.equal(entryLevels("HYPE", [older])[0].move.kind, "entry");
  assert.deepEqual(entryLevels("ETH", [snapshot()]), []);
  assert.deepEqual(entryLevels("HYPE", [snapshot({ state: "filled" })]), []);
});

// the exchange trigger on the simulated core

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
  const mark = () => sim.state().selected.ctx.mark;
  const jump = (coin, factor) => {
    const market = sim.byCoin.get(coin);
    sim.groups.get(market.group).u *= factor;
  };
  return { sim, post, ok, run, entry, mark, jump };
}

test("sandbox: the preview and the answer carry the mode and the notice", () => {
  const d = desk(41);
  const level = Number((d.mark() * 1.003).toFixed(3));
  const local = d.ok("/api/entry/preview", { coin: "HYPE", is_buy: true, level, usd: 1000 });
  assert.equal(local.trigger_mode, "local");
  assert.equal(local.notice, null);
  assert.equal(local.confirm_readings, 2);
  const exchange = d.ok("/api/entry/preview", { coin: "HYPE", is_buy: true, level, usd: 1000, trigger: "exchange" });
  assert.equal(exchange.trigger_mode, "exchange");
  assert.equal(exchange.notice, EXCHANGE_TRIGGER_NOTICE);
  assert.equal(exchange.confirm_readings, 0, "the confirming readings do not apply");
  assert.equal(d.sim.state().entries.length, 0, "a preview arms nothing");
  const started = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, trigger: "exchange" });
  assert.equal(started.trigger_mode, "exchange");
  assert.equal(started.notice, EXCHANGE_TRIGGER_NOTICE);
});

test("sandbox: an exchange trigger rests at once, fires on the first mark beyond the level and arms the stop on the fill", () => {
  const d = desk(42);
  const level = Number((d.mark() * 1.002).toFixed(3));
  const started = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1500, cap_bps: 60, trigger: "exchange", exchange_stop: { stop_pct: 2, tp_pct: 3 } });
  let e = d.entry(started.id);
  assert.equal(e.state, "armed");
  assert.equal(e.trigger_mode, "exchange");
  assert.equal(e.on_exchange, true);
  assert.deepEqual(e.confirm, [0, 0]);
  assert.equal(e.events[0].kind, "placed");
  assert.match(e.events[0].text, /^trigger sent to Hyperliquid: BUY [\d.]+ when the mark crosses up [\d.]+: a trigger on Hyperliquid, market capped at/);
  d.run(8);
  assert.equal(d.entry(started.id).state, "armed", "still armed below the level");
  assert.equal(d.sim.state().positions.length, 0);
  // the mark goes 0.4 % up: through the level, within the cap: one reading is enough
  d.jump("HYPE", 1.004);
  d.run(1);
  e = d.entry(started.id);
  assert.ok(["fired", "filled"].includes(e.state), `${e.state}: ${e.reason}`);
  d.run(5);
  e = d.entry(started.id);
  assert.equal(e.state, "filled", e.reason);
  assert.ok(Number(e.avg_px) <= Number(e.limit_px), `filled at ${e.avg_px}, beyond the cap ${e.limit_px}`);
  assert.equal(e.on_exchange, true);
  assert.ok(e.events.some((ev) => ev.kind === "fired" && /^the trigger fired on Hyperliquid \(the mark crossed [\d.]+ up\): BUY [\d.]+ at market, capped at/.test(ev.text)));
  const state = d.sim.state();
  assert.equal(state.positions.find((p) => p.coin === "HYPE").szi, e.total_sz);
  assert.equal(state.orders.filter((o) => o.tpsl === "sl").length, 1, "the exchange stop is on the fill");
  assert.ok(state.orders.some((o) => o.tpsl === "tp"));
});

test("sandbox: a trigger on the wrong side of the market, a resting limit and a spot pair are refused", () => {
  const d = desk(43);
  const price = d.mark();
  const refused = (body) => {
    const answer = d.post("/api/entry/start", { coin: "HYPE", is_buy: true, usd: 1000, trigger: "exchange", ...body });
    assert.equal(answer.body.ok, false, JSON.stringify(body));
    return answer.body.error;
  };
  assert.match(refused({ level: price * 1.01, style: "limit" }), /^an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger$/);
  assert.match(refused({ level: price * 0.99 }), /^the price \(.*\) is already at or above the level \(.*\): a cross-up entry is armed from below its level$/);
  assert.match(refused({ coin: "@107", level: 99 }), /^Hyperliquid has no trigger orders on spot pairs: use the local trigger$/);
  assert.match(refused({ level: price * 1.01, trigger: "market" }), /^unknown trigger 'market' \(local or exchange\)$/);
  assert.equal(d.sim.state().entries.length, 0);
});

test("sandbox: an armed trigger cannot be moved, only canceled, and CANCEL ALL stops it", () => {
  const d = desk(44);
  const price = d.mark();
  const a = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((price * 1.01).toFixed(3)), usd: 1000, trigger: "exchange" });
  const move = d.post("/api/entry/move", { id: a.id, level: Number((price * 1.02).toFixed(3)) });
  assert.equal(move.body.ok, false);
  assert.equal(move.body.error, "this trigger rests on Hyperliquid: cancel it and arm a new one at the new level");
  assert.equal(d.entry(a.id).level, a.level, "the level did not move");
  d.ok("/api/entry/cancel", { id: a.id });
  assert.equal(d.entry(a.id).state, "canceled");
  assert.equal(d.entry(a.id).reason, "canceled by the user");
  d.jump("HYPE", 1.03);
  d.run(8);
  assert.equal(d.sim.state().positions.length, 0, "a canceled trigger never fires");
  const b = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((d.mark() * 1.05).toFixed(3)), usd: 1000, trigger: "exchange" });
  const all = d.ok("/api/cancel-all");
  assert.ok(all.engines >= 1);
  assert.equal(d.entry(b.id).state, "canceled");
  // a local entry still moves, as before
  const local = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((d.mark() * 1.02).toFixed(3)), usd: 1000 });
  assert.equal(d.entry(local.id).state, "waiting");
  assert.equal(d.entry(local.id).trigger_mode, "local");
  assert.equal(d.entry(local.id).on_exchange, false);
  d.ok("/api/entry/move", { id: local.id, level: Number((d.mark() * 1.03).toFixed(3)) });
});

test("sandbox: an exchange trigger expires and is canceled when its level is not crossed in time", () => {
  const d = desk(45);
  const a = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level: Number((d.mark() * 1.05).toFixed(3)), usd: 1000, trigger: "exchange", expires_in_s: 2 });
  assert.equal(d.entry(a.id).state, "armed");
  d.run(24);
  assert.equal(d.entry(a.id).state, "expired");
  assert.equal(d.entry(a.id).reason, "expired: the level was not crossed in time - its trigger was canceled");
});
