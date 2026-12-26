// v1.2.0, the simulated core in headless Chrome, through the page's own transport (the sandbox the /demo page and every browser test run):
// the hooks on `window.__KERF_SANDBOX__` (`leader`, `rtt`, `stuckExit`, `giveSpot`), and the messages the page really receives:
//   the Shield sequence (on, CANCEL ALL -> paused in the very next state and in the same request's rules push, resume, the leader modes,
//   feeds off), `state.rtt`, `state.stuck_exits`, FLATTEN ALL with foreign spot, `state.positions[].be`, `GET /api/exec-log`, and
//   `state.session.simulated`. The page must take every new field without one console error or uncaught exception.
// The same contracts on a DemoDesk in plain Node are in v120-sandbox-core.test.mjs. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-s");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** every message of the core the page receives from here on, with the parts these tests read */
const record = () =>
  desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    window.__v120 = [];
    const was = box.mangle;
    box.mangle = (message) => {
      if (message.t === "state" || message.t === "rules") {
        const shield = message.shield ? { state: message.shield.state, label: message.shield.label, paused_by: message.shield.paused_by, degraded: message.shield.degraded } : null;
        window.__v120.push({ t: message.t, shield, paused: message.paused, paused_reason: message.paused_reason, rtt: message.rtt, stuck: message.stuck_exits, be: message.positions?.map((p) => ({ coin: p.coin, be: p.be })), total: message.exec_log_total, rows: message.exec_log?.length, simulated: message.session?.simulated, leaders: message.leaders?.feeds });
      }
      return was ? was(message) : message;
    };
  });
const seen = () => desk.page.evaluate(() => window.__v120.slice());
const mark = () => desk.page.evaluate(() => window.__v120.length);
const since = async (from) => (await seen()).slice(from);
const lastOf = async (t) => (await seen()).findLast((m) => m.t === t);

const rule = (patch = {}) => ({
  name: "Anti-Snipe: BTC shock (Binance)",
  coin: "BTC",
  triggers: [{ kind: "reference_move", venue: "binance", coin: "BTC", bps: 15, window_ms: 2000, direction: "either" }],
  actions: [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }],
  cooldown_s: 10,
  max_fires_per_hour: 30,
  max_notional_usd: null,
  live: true,
  ...patch,
});

const open = async () => {
  await desk.open({ width: 1280, height: 720 });
  await record();
};

test("the four hooks are on window.__KERF_SANDBOX__, and a hook that is refused says why", { skip }, async () => {
  await open();
  const kinds = await desk.page.evaluate(() => ["leader", "rtt", "stuckExit", "giveSpot"].map((name) => typeof window.__KERF_SANDBOX__[name]));
  assert.deepEqual(kinds, ["function", "function", "function", "function"]);
  const refused = (code) =>
    desk.page.evaluate(async (source) => {
      try {
        await new Function("box", source)(window.__KERF_SANDBOX__);
        return null;
      } catch (error) {
        return String(error.message ?? error);
      }
    }, code);
  assert.match(await refused(`box.leader({ venue: "kraken", mode: "down" })`), /there is no leader feed on "kraken"/);
  assert.match(await refused(`box.leader({ venue: "coinbase", mode: "fallback" })`), /only a Binance leader has a fallback stream/);
  assert.match(await refused(`box.stuckExit({ coin: "HYPE" })`), /no position on HYPE/);
  assert.match(await refused(`box.giveSpot("HYPE-PERP", 1)`), /there is no spot market/);
  assert.match(await refused(`box.rtt({ ack_ms: 0 })`), /above 0/);
  assert.deepEqual(errors(), []);
});

test("the Shield in the messages the page receives: dry, on, CANCEL ALL pauses it in the very next state, resume, the leader modes, no feeds", { skip }, async () => {
  await open();
  const shieldOf = async () => (await lastOf("state")).shield;
  // the sandbox's switch starts off
  await desk.run(4);
  assert.deepEqual([(await shieldOf()).state, (await shieldOf()).label], ["no_feeds", "Shield BOOK ONLY"]);
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  await desk.run(2);
  assert.equal((await shieldOf()).label, "Shield OFF");
  // a preset on and not armed for live: dry; armed for live: on
  const saved = await desk.post("/api/rules/save", { rule: rule({ live: false }) });
  await desk.run(2);
  assert.deepEqual([(await shieldOf()).label, saved.shield.label], ["Shield DRY (alerts only)", "Shield DRY (alerts only)"]);
  assert.deepEqual([saved.rules[0].state.status, saved.rules[0].state.detail], ["dry", "fires on paper only: not armed for a live desk"]);
  await desk.run(2);
  const dry = (await desk.state()).shield;
  assert.equal(dry.state, "dry");
  const id = (await desk.post("/api/rules/save", { rule: { ...rule({ live: true }), id: saved.rules[0].id } })).rules[0].id;
  await desk.run(3);
  const on = await shieldOf();
  assert.deepEqual([on.state, on.label, on.paused_by, on.degraded], ["on", "Shield ON", null, null]);
  assert.equal((await lastOf("rules")).shield.label, "Shield ON", "the rules push says the same");
  const status = (await desk.post("/api/rules/enable", { id, enabled: true })).rules[0].state;
  assert.equal(status.status, "armed");

  // CANCEL ALL: the rules push and the state push of that very request both say PAUSED, before any tick
  let from = await mark();
  await desk.post("/api/cancel-all", {});
  let sent = await since(from);
  assert.deepEqual(
    sent.map((m) => [m.t, m.shield.state, m.shield.paused_by]),
    sent.map((m) => [m.t, "paused", "CANCEL ALL"]),
    "every message of the request carries the paused shield",
  );
  assert.deepEqual(["rules", "state"].map((t) => sent.some((m) => m.t === t)), [true, true]);
  assert.deepEqual(sent.find((m) => m.t === "rules").paused_reason, "CANCEL ALL paused the rules");
  assert.equal((await desk.state()).shield.label, "Shield PAUSED");
  // the resume is one request, and the shield follows in that request's own pushes
  from = await mark();
  await desk.post("/api/rules/pause", { paused: false });
  sent = await since(from);
  assert.deepEqual(["rules", "state"].map((t) => sent.find((m) => m.t === t)?.shield.state), ["on", "on"]);

  // the leaders: the hook, the rules push and the state push in one call
  from = await mark();
  const degraded = await desk.page.evaluate(() => window.__KERF_SANDBOX__.leader({ venue: "binance", mode: "fallback" }));
  assert.deepEqual([degraded.label, degraded.degraded], ["Shield DEGRADED (fallback)", "fallback"]);
  sent = await since(from);
  assert.deepEqual(["rules", "state"].map((t) => sent.find((m) => m.t === t)?.shield.label), ["Shield DEGRADED (fallback)", "Shield DEGRADED (fallback)"]);
  const feeds = (sent.find((m) => m.t === "rules")).leaders;
  assert.deepEqual([feeds[0].venue, feeds[0].host, feeds[0].time, feeds[0].fallback, feeds[0].line], ["Binance", "stream.binance.com", "local", true, "Leader BTC fallback: stream.binance.com · local time · live"]);
  const down = await desk.page.evaluate(() => window.__KERF_SANDBOX__.leader({ venue: "binance", mode: "down" }));
  assert.deepEqual([down.label, down.degraded, down.leaders[0].host, down.leaders[0].reason], ["Shield DEGRADED (feed down)", "feed_down", null, "disconnected - retrying in 5 s"]);
  assert.equal((await desk.state()).shield.label, "Shield DEGRADED (feed down)");
  const direct = await desk.page.evaluate(() => window.__KERF_SANDBOX__.leader({ venue: "binance", mode: "direct" }));
  assert.equal(direct.label, "Shield ON");
  assert.equal((await desk.state()).shield.leaders[0].line, "Leader BTC: fstream.binance.com · event time E · live");

  // the feeds off: no feeds, whatever the leaders were
  await desk.post("/api/reference-feeds", { enabled: false });
  await desk.run(2);
  assert.deepEqual([(await shieldOf()).label, (await lastOf("rules")).leaders], ["Shield BOOK ONLY", []]);
  assert.deepEqual(errors(), [], "the page took every new field");
});

test("state.rtt, state.stuck_exits, state.session.simulated and the fee tier through the page's transport", { skip }, async () => {
  await open();
  await desk.run(4);
  const state = () => lastOf("state");
  assert.equal((await state()).simulated, true);
  const fast = (await state()).rtt;
  assert.deepEqual([fast.high, fast.text, fast.ack_samples, fast.ws_samples], [false, null, 20, 10]);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt({ ack_ms: 980 }));
  assert.deepEqual([(await state()).rtt.high, (await state()).rtt.text], [true, "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses"]);
  await desk.run(16);
  assert.equal((await state()).rtt.high, true, "it holds while the sandbox runs");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt({ ack_ms: null }));
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt({ ws_ms: 640 }));
  assert.deepEqual([(await state()).rtt.high, (await state()).rtt.shown_ms], [true, 640]);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt(null));
  assert.equal((await state()).rtt.high, false);

  // a stuck exit of an open position, with its critical alert; the position closes and it goes
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300 });
  await desk.run(2);
  const position = (await desk.state()).positions.find((p) => p.coin === "HYPE");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.stuckExit({ coin: "HYPE", what: "Chase + IOC" }));
  const [stuck] = (await state()).stuck;
  const text = `HYPE: Chase + IOC was cut short by STALE_FEED with ${position.szi} still open - close it at market or FLATTEN ALL`;
  assert.deepEqual([stuck.text, stuck.coin, stuck.what, stuck.why, stuck.auto, stuck.szi], [text, "HYPE", "Chase + IOC", "STALE_FEED", false, position.szi]);
  assert.ok((await desk.state()).alerts.some((a) => a.level === "critical" && a.message === text), "the critical alert has the same text");
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
  await desk.run(2);
  assert.deepEqual((await state()).stuck, []);
  assert.equal(((await desk.state()).stuck_exits ?? []).length, 0);

  // the fee tier the Setup card reads is marked simulated
  const tier = await desk.page.evaluate(async () => (await window.__KERF_SANDBOX__.transport.fetch("/api/fee-tier")).json());
  assert.equal(tier.ok, true);
  assert.equal(tier.data.simulated, true);
  assert.deepEqual(errors(), []);
});

test("BE: the stop the position carries is the stop the click sets; the exec log answers 1000 rows by number", { skip }, async () => {
  await open();
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(4);
  const position = () => desk.state().then((s) => s.positions.find((p) => p.coin === "HYPE"));
  let be = (await position()).be;
  assert.deepEqual([be.ok, typeof be.problem], [false, "string"]);
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    sim.groups.get(sim.byCoin.get("HYPE").group).u *= 1.02;
  });
  await desk.run(10);
  be = (await position()).be;
  assert.deepEqual([be.ok, be.problem], [true, null]);
  const clicked = await desk.post("/api/positions/breakeven", { coin: "HYPE" });
  assert.equal(clicked.stop_px, be.stop_px);
  const stop = (await desk.state()).stops.find((s) => s.coin === "HYPE");
  assert.equal(Number(stop.sl.trigger_px), be.stop_px);
  assert.deepEqual((await lastOf("state")).be.find((p) => p.coin === "HYPE").be, (await position()).be, "the page received the same figure");

  // the log: rows by number; the state carries the newest 120
  for (let i = 0; i < 30; i += 1) await desk.post("/api/flatten/config", { unwind_spot: i % 2 === 0 });
  const answer = await desk.page.evaluate(async () => (await window.__KERF_SANDBOX__.transport.fetch("/api/exec-log?limit=1000")).json());
  assert.equal(answer.ok, true);
  assert.deepEqual(Object.keys(answer.data).sort(), ["rows", "total"]);
  assert.equal(answer.data.rows.length, answer.data.total);
  assert.ok(answer.data.rows.every((row, i) => Number.isInteger(row.seq) && (i === 0 || row.seq === answer.data.rows[i - 1].seq - 1)));
  const state = await lastOf("state");
  assert.equal(state.total, answer.data.total);
  assert.equal(state.rows, Math.min(120, answer.data.total));
  assert.deepEqual(errors(), []);
});

test("FLATTEN ALL through the page's transport: foreign spot stays, spot_unhedged is told, the plan is in the state", { skip }, async () => {
  await open();
  await desk.post("/api/order/market", { coin: "PURR", is_buy: false, usd: 200 });
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.giveSpot("PURR/USDC", 500));
  await desk.run(2);
  const plan = (await desk.state()).flatten.spot_plan;
  assert.deepEqual(plan.carry_legs, []);
  assert.deepEqual(plan.unhedged.map((u) => [u.coin, u.sz, u.pair_id, u.perp]), [["PURR/USDC", "500", null, "PURR"]]);
  const answer = await desk.post("/api/flatten-all", { sell_spot: true });
  await desk.run(20);
  assert.deepEqual([answer.pairs_closing, answer.spot_unwinding, answer.spot_unhedged, "spot_naked" in answer], [0, 0, 1, false]);
  const held = (await desk.state()).spot.holdings.find((h) => h.token === "PURR");
  assert.equal(held.total, 500, "the foreign spot is still in the wallet");
  assert.equal((await desk.state()).positions.length, 0);
  assert.deepEqual(errors(), []);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await desk.page.screenshot(path.join(SHOTS, "v120-sandbox-core-flatten.png"));
  }
});
