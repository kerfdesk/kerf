// The sandbox's Tilt Guard against the desk's (crates/hl-engines/src/tilt_tests.rs): the same cases, the same
// words. A streak locks for the cooldown and closing is never asked, the day's limit locks until the day ends,
// the size limit after a loss holds back a larger entry (and is no lock), soft only warns, a flip closes one trade
// and opens the next, a running hard lock can be tightened and not loosened, a lock does not outlive the limit that
// made it, settings out of range are refused in words. Then the guard on the simulated desk: its fills feed it, an
// order that opens exposure is refused while a hard lock runs and one that closes is not, and the settings are kept
// with {"schema_version": 1}. No browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { DEFAULT_CONFIG, SimTilt, TILT_STORAGE_KEY, TiltEngine, checkedConfig, freshState, loadConfig, readConfig } from "../src/demo/tilt.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

const hard = (extra = {}) => ({ ...DEFAULT_CONFIG, mode: "hard", ...extra });
const fill = (coin, isBuy, sz, px, realized, fees, t) => ({ coin, is_buy: isBuy, sz, px, realized, fees, t_ms: t });

/** A round trip on `coin`: buy `sz` at `px`, sell it all with `pnl` realized, $0.01 fee a side. */
function roundTrip(tilt, coin, sz, px, pnl, t) {
  return [...tilt.onFill(fill(coin, true, sz, px, 0, 0.01, t), t), ...tilt.onFill(fill(coin, false, sz, px, pnl, 0.01, t + 1), t + 1)];
}

const locks = (events) => events.filter((event) => event.kind === "locked");

test("off by default, and nothing is refused while off; the day is still counted", () => {
  const tilt = new TiltEngine();
  assert.equal(tilt.config.mode, "off");
  tilt.onTick(T0, 1000);
  for (let i = 0; i < 10; i += 1) roundTrip(tilt, "ETH", 1, 3000, -500, T0 + i * 10);
  assert.deepEqual(tilt.checkEntry(1e9, T0 + 200), { kind: "allow" });
  const view = tilt.view(T0 + 200);
  assert.equal(view.lock, null);
  assert.equal(view.day.trades, 10);
  assert.equal(view.day.losses, 10);
  assert.ok(Math.abs(view.day.net_usd + 5000.2) < 1e-6, String(view.day.net_usd));
});

test("a losing streak starts the cooldown, new entries are refused with the time left, and closing is never asked", () => {
  const tilt = new TiltEngine(hard({ max_consecutive_losses: 3, cooldown_min: 15 }));
  tilt.onTick(T0, 1000);
  assert.deepEqual(roundTrip(tilt, "ETH", 0.01, 3000, -0.5, T0 + 1000), []);
  assert.deepEqual(roundTrip(tilt, "ETH", 0.01, 3000, -0.5, T0 + 2000), []);
  assert.deepEqual(tilt.checkEntry(30, T0 + 2500), { kind: "allow" });
  const events = roundTrip(tilt, "SOL", 0.2, 150, -0.2, T0 + 3000);
  assert.equal(events.length, 1);
  const lock = events[0].lock;
  assert.deepEqual([lock.kind, lock.reason], ["loss_streak", "3 losing trades in a row"]);
  assert.equal(lock.until_ms - lock.since_ms, 15 * MIN);
  const refused = tilt.checkEntry(30, T0 + 3001 + 5 * MIN);
  assert.equal(refused.kind, "refuse");
  assert.match(refused.message, /locked for 10:00 more/);
  assert.match(refused.message, /3 losing trades in a row/);
  assert.match(refused.message, /FLATTEN ALL stay available/);
  assert.match(refused.message, /^Tilt Guard: new entries are locked for 10:00 more \(3 losing trades in a row\)\. Closing positions, reduce-only orders and FLATTEN ALL stay available$/);
  const view = tilt.view(T0 + 3001 + 5 * MIN);
  assert.equal(view.blocked, 1);
  assert.equal(view.lock.left_ms, 10 * MIN);
  assert.equal(view.lock.enforced, true);
  // a fill while locked is taken as any other
  tilt.onFill(fill("BTC", true, 0.001, 60_000, 0, 0.01, T0 + 4000), T0 + 4000);
  // the lock ends by itself, and the streak starts over
  assert.deepEqual(tilt.onTick(lock.until_ms, null), [{ kind: "unlocked", lock: "loss_streak" }]);
  assert.deepEqual(tilt.checkEntry(30, lock.until_ms), { kind: "allow" });
  assert.equal(tilt.view(lock.until_ms).streak.losses, 0);
  assert.equal(tilt.view(lock.until_ms).blocked, 0);
});

test("a win ends the streak and a scratch trade does not count", () => {
  const tilt = new TiltEngine(hard({ max_consecutive_losses: 2 }));
  roundTrip(tilt, "ETH", 0.01, 3000, -0.5, T0);
  roundTrip(tilt, "ETH", 0.01, 3000, 5, T0 + 10);
  assert.equal(tilt.view(T0 + 20).streak.losses, 0);
  roundTrip(tilt, "ETH", 0.01, 3000, -0.5, T0 + 30);
  // exactly zero after fees: neither a win nor a loss
  const events = [...tilt.onFill(fill("ETH", true, 0.01, 3000, 0, 0, T0 + 40), T0 + 40), ...tilt.onFill(fill("ETH", false, 0.01, 3000, 0, 0, T0 + 41), T0 + 41)];
  assert.deepEqual(events, []);
  assert.equal(tilt.view(T0 + 50).streak.losses, 1);
  assert.equal(tilt.view(T0 + 50).lock, null);
});

test("the daily limit (the smaller of the dollars and the percent of the day's first equity) locks until the day ends, at 00:00 UTC", () => {
  const tilt = new TiltEngine(hard({ daily_max_loss_usd: 50, daily_max_loss_pct: 2 }));
  // 2 % of $1,000 = $20: the smaller of the two limits is in force
  tilt.onTick(T0, 1000);
  assert.equal(tilt.view(T0).day.limit_usd, 20);
  assert.deepEqual(roundTrip(tilt, "ETH", 0.1, 3000, -12, T0 + 1000), []);
  const events = roundTrip(tilt, "ETH", 0.1, 3000, -9, T0 + 2000);
  assert.equal(events.length, 1);
  const lock = events[0].lock;
  assert.equal(lock.kind, "daily_loss");
  assert.match(lock.reason, /down \$21\.04/);
  assert.match(lock.reason, /limit of \$20\.00/);
  assert.equal(lock.until_ms, tilt.view(T0 + 3000).day.ends_ms);
  assert.equal(lock.until_ms % 86_400_000, 0, "the day starts at 00:00 UTC");
  assert.equal(tilt.checkEntry(null, T0 + 3000).kind, "refuse");
  // the next day: unlocked, the figures start over, the equity is read again
  const next = tilt.onTick(lock.until_ms, 979);
  assert.deepEqual(next.map((event) => event.kind).sort(), ["day_rolled", "unlocked"]);
  const view = tilt.view(lock.until_ms);
  assert.deepEqual([view.day.net_usd, view.day.trades, view.day.start_equity], [0, 0, 979]);
  assert.deepEqual(tilt.checkEntry(100, lock.until_ms), { kind: "allow" });
});

test("the day can start at another hour", () => {
  const tilt = new TiltEngine(hard({ daily_max_loss_usd: 10, day_start_utc_hour: 8 }));
  tilt.onTick(T0, null);
  const view = tilt.view(T0);
  assert.equal(view.day.start_ms % 86_400_000, 8 * 3_600_000);
  assert.ok(view.day.start_ms <= T0 && T0 < view.day.ends_ms);
  assert.equal(view.day.ends_ms - view.day.start_ms, 86_400_000);
});

test("an entry much larger than the trade that just lost is held back for the window; a size limit is not a lock", () => {
  const tilt = new TiltEngine(hard({ revenge_multiplier: 2, revenge_window_min: 30 }));
  // a win leaves no limit
  roundTrip(tilt, "ETH", 0.1, 3000, 4, T0);
  assert.deepEqual(tilt.checkEntry(5000, T0 + 10), { kind: "allow" });
  // a $300 trade loses: for 30 minutes nothing above $600 goes out
  roundTrip(tilt, "ETH", 0.1, 3000, -4, T0 + 1000);
  assert.deepEqual(tilt.checkEntry(600, T0 + 2000), { kind: "allow" });
  const refused = tilt.checkEntry(601, T0 + 1001 + 10 * MIN);
  assert.equal(refused.kind, "refuse");
  assert.match(refused.message, /\$601\.00, above \$600\.00/);
  assert.match(refused.message, /2x the \$300\.00 trade on ETH/);
  assert.match(refused.message, /20:00 more/);
  const view = tilt.view(T0 + 2000);
  assert.equal(view.revenge.active, true);
  assert.equal(view.revenge.max_entry_usd, 600);
  assert.equal(view.lock, null, "a size limit is not a lock");
  // a size the caller cannot name is not guessed at
  assert.deepEqual(tilt.checkEntry(null, T0 + 2000), { kind: "allow" });
  // after the window the limit is gone
  assert.deepEqual(tilt.checkEntry(9000, T0 + 1001 + 30 * MIN), { kind: "allow" });
  assert.equal(tilt.view(T0 + 1001 + 30 * MIN).revenge.active, false);
});

test("soft mode warns and refuses nothing", () => {
  const tilt = new TiltEngine(hard({ mode: "soft", max_consecutive_losses: 1 }));
  const events = roundTrip(tilt, "ETH", 0.01, 3000, -1, T0);
  assert.equal(locks(events).length, 1);
  assert.equal(tilt.view(T0 + 10).lock.enforced, false);
  assert.equal(tilt.checkEntry(30, T0 + 10).kind, "warn");
  assert.equal(tilt.view(T0 + 20).blocked, 0);
});

test("a flip closes one trade and opens the next", () => {
  const tilt = new TiltEngine(hard({ max_consecutive_losses: 5 }));
  tilt.onFill(fill("ETH", true, 1, 3000, 0, 1, T0), T0);
  // sells 3: closes the long of 1 at a loss and opens a short of 2
  tilt.onFill(fill("ETH", false, 3, 2990, -10, 3, T0 + 1), T0 + 1);
  let view = tilt.view(T0 + 2);
  assert.equal(view.day.trades, 1);
  assert.equal(view.streak.losses, 1);
  // the short of 2 closes in profit: the streak ends
  tilt.onFill(fill("ETH", true, 2, 2950, 80, 2, T0 + 3), T0 + 3);
  view = tilt.view(T0 + 4);
  assert.deepEqual([view.day.trades, view.day.wins, view.streak.losses], [2, 1, 0]);
  assert.ok(Math.abs(view.day.net_usd - 64) < 1e-9, String(view.day.net_usd));
});

test("a running hard lock can be tightened but not loosened, in the core's words", () => {
  const config = hard({ max_consecutive_losses: 1, cooldown_min: 30 });
  const tilt = new TiltEngine(config);
  roundTrip(tilt, "ETH", 0.01, 3000, -1, T0);
  assert.notEqual(tilt.view(T0 + 10).lock, null);
  const refusals = [];
  for (const loosen of [{ ...config, mode: "off" }, { ...config, mode: "soft" }, { ...config, max_consecutive_losses: 2 }, { ...config, max_consecutive_losses: null }, { ...config, cooldown_min: 5 }, { ...config, day_start_utc_hour: 3 }]) {
    assert.throws(() => tilt.setConfig(loosen, T0 + 10), (error) => {
      refusals.push(error.message);
      return /can be tightened, not loosened/.test(error.message);
    });
  }
  assert.ok(refusals[4].startsWith("Tilt Guard is locked for 30:00 more"), refusals[4]);
  assert.match(refusals[4], /: the cooldown can be tightened, not loosened, until the lock ends$/);
  assert.notEqual(tilt.view(T0 + 20).lock, null);
  // tighter is taken at once
  tilt.setConfig({ ...config, daily_max_loss_usd: 25, cooldown_min: 60 }, T0 + 30);
  // after the lock anything goes again
  const end = tilt.view(T0 + 30).lock.until_ms;
  tilt.onTick(end, null);
  tilt.setConfig({ ...DEFAULT_CONFIG }, end + 1);
  assert.equal(tilt.config.mode, "off");
});

test("a lock does not outlive the limit that made it", () => {
  const soft = { ...DEFAULT_CONFIG, mode: "soft", daily_max_loss_usd: 10 };
  let tilt = new TiltEngine(soft);
  roundTrip(tilt, "ETH", 0.1, 3000, -25, T0);
  assert.notEqual(tilt.view(T0 + 10).lock, null);
  assert.equal(tilt.checkEntry(null, T0 + 10).kind, "warn");
  // hard, but with no daily limit: nothing to lock on
  const events = tilt.setConfig({ ...DEFAULT_CONFIG, mode: "hard", max_consecutive_losses: 5 }, T0 + 20);
  assert.deepEqual(events, [{ kind: "unlocked", lock: "daily_loss" }]);
  assert.equal(tilt.view(T0 + 30).lock, null);
  assert.deepEqual(tilt.checkEntry(100, T0 + 30), { kind: "allow" });
  // the other way: soft with the limit, then hard with the same limit - the lock holds, is enforced now, began when it began and is not announced again
  tilt = new TiltEngine(soft);
  roundTrip(tilt, "ETH", 0.1, 3000, -25, T0);
  const since = tilt.view(T0 + 10).lock.since_ms;
  assert.deepEqual(tilt.setConfig({ ...soft, mode: "hard" }, T0 + 5000), []);
  const lock = tilt.view(T0 + 5010).lock;
  assert.equal(lock.enforced, true);
  assert.equal(lock.since_ms, since);
  assert.equal(tilt.checkEntry(null, T0 + 5010).kind, "refuse");
  // a soft streak lock under a shorter cooldown that has already passed ends at once
  const streak = { ...DEFAULT_CONFIG, mode: "soft", max_consecutive_losses: 1, cooldown_min: 30 };
  tilt = new TiltEngine(streak);
  roundTrip(tilt, "ETH", 0.01, 3000, -1, T0);
  assert.notEqual(tilt.view(T0 + 10).lock, null);
  const later = T0 + 10 * MIN;
  assert.deepEqual(tilt.setConfig({ ...streak, cooldown_min: 5 }, later), [{ kind: "unlocked", lock: "loss_streak" }]);
  assert.equal(tilt.view(later).lock, null);
  // ... and under a longer one it runs from when it began
  tilt = new TiltEngine(streak);
  roundTrip(tilt, "ETH", 0.01, 3000, -1, T0);
  const began = tilt.view(T0 + 10).lock.since_ms;
  tilt.setConfig({ ...streak, cooldown_min: 60 }, later);
  const longer = tilt.view(later).lock;
  assert.deepEqual([longer.since_ms, longer.until_ms], [began, began + 60 * MIN]);
  // switched off: the soft lock goes, and that is said once
  assert.deepEqual(tilt.setConfig({ ...DEFAULT_CONFIG }, later + 1), [{ kind: "unlocked", lock: "loss_streak" }]);
  assert.equal(tilt.view(later + 2).lock, null);
  assert.deepEqual(tilt.setConfig({ ...DEFAULT_CONFIG }, later + 3), []);
});

test("settings out of range are refused in words, and a file is read leniently", () => {
  const bad = [
    [{ ...hard(), daily_max_loss_usd: 0.5 }, "the daily loss limit is between $1 and $10000000"],
    [{ ...hard(), daily_max_loss_usd: NaN }, "the daily loss limit is between $1 and $10000000"],
    [{ ...hard(), daily_max_loss_usd: 10_000_001 }, "the daily loss limit is between $1 and $10000000"],
    [{ ...hard(), daily_max_loss_pct: 150 }, "the daily loss limit in percent is between 0.1 and 100"],
    [{ ...hard(), max_consecutive_losses: 0 }, "the losing streak limit is between 1 and 50 trades"],
    [{ ...hard(), revenge_multiplier: 0.5 }, "the size multiplier after a loss is between 1 and 20"],
    [{ ...hard(), revenge_window_min: 0 }, "the size limit after a loss holds for 1 to 1440 minutes"],
    [{ ...hard(), cooldown_min: 5000 }, "the cooldown is between 1 and 1440 minutes"],
    [{ ...hard(), day_start_utc_hour: 24 }, "the day starts at an hour between 0 and 23 (UTC)"],
  ];
  for (const [config, words] of bad) assert.equal(checkedConfig(config), words, JSON.stringify(config));
  assert.equal(checkedConfig(hard()), null);
  // unknown keys are ignored, a missing one is its default
  assert.deepEqual(readConfig({ mode: "hard", cooldown_min: 45, new_key: 1 }), { ...DEFAULT_CONFIG, mode: "hard", cooldown_min: 45 });
  assert.deepEqual(readConfig(null), DEFAULT_CONFIG);
  assert.throws(() => readConfig({ mode: "loud" }), /mode is off, soft or hard/);
  assert.throws(() => readConfig({ cooldown_min: "ten" }), /cooldown_min is not a number/);
  // a guard made with a bad config starts off
  assert.equal(new TiltEngine(hard({ cooldown_min: 0 })).config.mode, "off");
});

test("the state is a plain view the page reads: finite numbers, a day that contains now, a lock that ends later", () => {
  const tilt = new TiltEngine(hard({ max_consecutive_losses: 2, revenge_multiplier: 2 }), freshState());
  let now = T0;
  for (let i = 0; i < 60; i += 1) {
    now += 7 * MIN;
    tilt.onTick(now, 500 + i);
    roundTrip(tilt, i % 2 ? "ETH" : "SOL", 0.5, 100 + i, i % 3 === 0 ? 2 : -3, now);
    // the round trip's last fill is at now + 1
    const at = now + 2;
    const view = tilt.view(at);
    assert.ok(Number.isFinite(view.day.net_usd));
    assert.ok(view.day.start_ms <= at && at < view.day.ends_ms);
    assert.ok(view.day.wins + view.day.losses <= view.day.trades);
    if (view.lock) assert.ok(view.lock.until_ms > at && view.lock.since_ms <= at);
    assert.ok(!/NaN|Infinity/.test(JSON.stringify(view)));
  }
});

// the guard on the simulated desk

const NOW = 1_795_800_000_000;

function sandbox(config = {}, seed = 7) {
  const memory = new Map();
  const storage = { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const ok = (route, body = {}) => {
    const answer = sim.request("POST", route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const refused = (route, body = {}) => {
    const answer = sim.request("POST", route, body);
    assert.equal(answer.body.ok, false, `${route} should have been refused`);
    return answer.body.error;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  if (Object.keys(config).length) ok("/api/tilt/config", { ...DEFAULT_CONFIG, ...config });
  return { sim, messages, ok, refused, run, storage, memory };
}

test("the desk's own fills feed the guard: a losing round trip is a losing trade, and the state push carries the view", () => {
  const s = sandbox({ mode: "hard", max_consecutive_losses: 1, cooldown_min: 20 });
  const lost = s.sim.simulateLosingTrade();
  assert.ok(lost.lossUsd > 1, `a loss of ${lost.lossUsd}`);
  const view = s.sim.request("GET", "/api/tilt").body.data;
  assert.equal(view.mode, "hard");
  assert.equal(view.paper, true);
  assert.equal(view.note, null);
  assert.equal(view.lock.kind, "loss_streak");
  assert.equal(view.lock.enforced, true);
  assert.ok(Math.abs(view.lock.left_ms - 20 * MIN) < 5_000);
  assert.deepEqual([view.day.trades, view.day.losses, view.streak.losses, view.streak.max], [1, 1, 1, 1]);
  assert.ok(view.day.net_usd < -1);
  assert.equal(s.sim.state().tilt.lock.kind, "loss_streak", "the state push has it too");
  // the log and an alert say so, once
  assert.ok(s.sim.state().exec_log.some((row) => row.owner === "tilt" && /new entries are locked for 20:00/.test(row.detail)));
  assert.ok(s.sim.state().exec_log.some((row) => row.owner === "sandbox" && /SIMULATED losing trade/.test(row.detail)));
  const alerts = s.sim.state().alerts.filter((a) => /Tilt Guard/.test(a.message));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].level, "critical");
});

test("while a hard lock runs an order that opens exposure is refused with the guard's words, and one that closes is not", () => {
  const s = sandbox({ mode: "hard", max_consecutive_losses: 1, cooldown_min: 20 });
  s.sim.simulateLosingTrade();
  const words = /^Tilt Guard: new entries are locked for \d\d:\d\d more \(1 losing trade in a row\)\. Closing positions, reduce-only orders and FLATTEN ALL stay available$/;
  for (const [route, body] of [
    ["/api/chase/start", { coin: "ETH", is_buy: true, usd: 100 }],
    ["/api/chase/start", { coin: "xyz:NVDA", is_buy: true, usd: 3000, split: true }],
    ["/api/twap/start", { coin: "ETH", is_buy: true, usd: 100, duration_min: 5 }],
    ["/api/ladder/start", { coin: "ETH", is_buy: true, total_usd: 2000, orders: 5, start_bps: 5, end_bps: 50 }],
    ["/api/order/market", { coin: "ETH", is_buy: true, usd: 100 }],
    ["/api/demo", { coin: "ETH" }],
  ]) {
    const error = s.refused(route, body);
    if (route === "/api/demo") continue;
    assert.match(error, words, `${route} ${JSON.stringify(body)}: ${error}`);
  }
  s.ok("/api/oneclick/arm", { on: true });
  const m = s.sim.state().selected.ctx.mid;
  assert.match(s.refused("/api/oneclick/order", { coin: s.sim.state().selected.coin, is_buy: true, px: m * 0.99, usd: 100 }), words);
  assert.match(s.refused("/api/entry/start", { coin: "ETH", is_buy: true, level: String(s.sim.byCoin.get("ETH").mid * 1.01), usd: 100 }), words);
  assert.match(s.refused("/api/iceberg/start", { coin: "ETH", is_buy: true, px: s.sim.byCoin.get("ETH").bid * 0.99, total_sz: 0.1, display_sz: 0.05 }), words);
  assert.match(s.refused("/api/pairs/start", { leg_a: "ETH", leg_b: "BTC", usd_per_leg: 100 }), words);
  assert.match(s.refused("/api/basket", { legs: [{ coin: "ETH", is_buy: true }, { coin: "BTC", is_buy: true }], total_usd: 200 }), words);
  // what the refusals counted
  assert.ok(s.sim.state().tilt.blocked >= 8, `${s.sim.state().tilt.blocked} blocked`);
  assert.match(s.sim.state().tilt.last_block, words);
  assert.ok(s.sim.state().exec_log.some((row) => row.owner === "tilt" && row.result === "refused" && row.ok === false));
  // closing, and a reduce-only order, are never refused: open nothing and close nothing, but the routes of a close are asked
  assert.match(s.refused("/api/positions/close", { coin: "ETH", fraction: 1 }), /^no position on this market$/, "closing is not held back by the guard: it is refused for having nothing to close");
  assert.match(s.refused("/api/order/market", { coin: "ETH", is_buy: false, usd: 100, reduce_only: true }), /^no position on this market to reduce on that side$/);
  s.ok("/api/cancel-all");
  s.ok("/api/flatten-all", {});
});

test("a position can be closed and flattened while the guard is locked, and a sell of spot tokens is never asked", () => {
  const s = sandbox();
  s.ok("/api/order/market", { coin: "ETH", is_buy: true, usd: 200 });
  assert.ok(s.sim.inspect().positions.ETH > 0, "the account is long ETH");
  s.ok("/api/tilt/config", { ...DEFAULT_CONFIG, mode: "hard", max_consecutive_losses: 1, cooldown_min: 20 });
  s.sim.simulateLosingTrade();
  assert.equal(s.sim.state().tilt.lock.enforced, true);
  assert.match(s.refused("/api/order/market", { coin: "ETH", is_buy: true, usd: 100 }), /^Tilt Guard: new entries are locked/);
  // against the position and no larger than it: reduces, so it goes
  const held = s.sim.inspect().positions.ETH;
  const sold = s.ok("/api/order/market", { coin: "ETH", is_buy: false, size: held / 2 });
  assert.equal(sold.side, "sell");
  assert.equal(s.ok("/api/positions/close", { coin: "ETH", fraction: 0.5 }).size !== undefined, true);
  s.ok("/api/positions/close", { coin: "ETH", fraction: 1 });
  assert.equal(s.sim.inspect().positions.ETH, undefined, "closed");
});

test("soft mode warns once and lets the order out; hard refuses a size over the cap after a loss", () => {
  const soft = sandbox({ mode: "soft", max_consecutive_losses: 1 });
  soft.sim.simulateLosingTrade();
  assert.equal(soft.sim.state().tilt.lock.enforced, false);
  soft.ok("/api/order/market", { coin: "ETH", is_buy: true, usd: 100 });
  soft.ok("/api/order/market", { coin: "ETH", is_buy: false, usd: 100 });
  const notes = soft.sim.state().alerts.filter((a) => /soft mode: the order went out/.test(a.message));
  assert.equal(notes.length, 1, "the same warning is not repeated within 30 s");
  assert.equal(soft.sim.state().tilt.blocked, 0);
  // the size limit: a $500 trade lost 1 %; twice its size is the most an entry may be
  const cap = sandbox({ mode: "hard", revenge_multiplier: 2, revenge_window_min: 30 });
  cap.sim.simulateLosingTrade();
  const view = cap.sim.state().tilt;
  assert.equal(view.lock, null);
  assert.equal(view.revenge.active, true);
  assert.ok(view.revenge.max_entry_usd > 900 && view.revenge.max_entry_usd < 1100, `${view.revenge.max_entry_usd}`);
  assert.match(cap.refused("/api/order/market", { coin: "ETH", is_buy: true, usd: 2000 }), /^Tilt Guard: this entry is \$\d+\.\d\d, above \$\d+\.\d\d - 2x the \$\d+\.\d\d trade on \w+ that just lost\. Larger sizes are held back for \d\d:\d\d more$/);
  cap.ok("/api/order/market", { coin: "ETH", is_buy: true, usd: 800 });
});

test("the settings: the same object in and out, refusals in the core's words, tighten-only while a hard lock runs, kept with schema_version 1", () => {
  const s = sandbox();
  assert.deepEqual(s.sim.request("GET", "/api/tilt").body.data.config, DEFAULT_CONFIG);
  const saved = s.ok("/api/tilt/config", { ...DEFAULT_CONFIG, mode: "hard", daily_max_loss_usd: 40, max_consecutive_losses: 1, cooldown_min: 30 });
  assert.equal(saved.mode, "hard");
  assert.equal(saved.config.daily_max_loss_usd, 40);
  assert.equal(s.refused("/api/tilt/config", { ...DEFAULT_CONFIG, daily_max_loss_usd: 0 }), "the daily loss limit is between $1 and $10000000");
  assert.equal(s.refused("/api/tilt/config", { ...DEFAULT_CONFIG, cooldown_min: 1441 }), "the cooldown is between 1 and 1440 minutes");
  assert.equal(s.sim.state().tilt.config.daily_max_loss_usd, 40, "a refused change changes nothing");
  s.sim.simulateLosingTrade();
  assert.match(s.refused("/api/tilt/config", { ...DEFAULT_CONFIG, mode: "off" }), /^Tilt Guard is locked for \d+:\d\d more: the mode can be tightened, not loosened, until the lock ends$/);
  assert.match(s.refused("/api/tilt/config", { ...saved.config, cooldown_min: 5 }), /: the cooldown can be tightened, not loosened, until the lock ends$/);
  s.ok("/api/tilt/config", { ...saved.config, cooldown_min: 90, daily_max_loss_usd: 30 });
  assert.equal(s.sim.state().tilt.config.cooldown_min, 90);
  // the settings are kept in the browser's storage with a version; the day's figures are not
  const tilt = new SimTilt({ now: () => NOW, refuse: (m) => { throw new Error(m); }, equity: () => 1000, position: () => 0, isSpot: () => false, log: () => {}, alert: () => {}, storage: s.storage });
  tilt.configure({ ...DEFAULT_CONFIG, mode: "soft", daily_max_loss_pct: 3 });
  assert.deepEqual(JSON.parse(s.memory.get(TILT_STORAGE_KEY)), { schema_version: 1, config: { ...DEFAULT_CONFIG, mode: "soft", daily_max_loss_pct: 3 } });
  const again = new SimTilt({ now: () => NOW, refuse: () => { throw new Error("no"); }, equity: () => 1000, position: () => 0, isSpot: () => false, log: () => {}, alert: () => {}, storage: s.storage });
  assert.equal(again.view().config.daily_max_loss_pct, 3);
  assert.equal(again.view().lock, null);
  // a damaged or foreign file is the default, never a throw
  for (const text of ["{ not json", "null", "[]", JSON.stringify({ schema_version: 2, config: { mode: "hard" } }), JSON.stringify({ schema_version: 1, config: { mode: "loud" } }), JSON.stringify({ schema_version: 1, config: { mode: "hard", cooldown_min: 0 } }), JSON.stringify({ schema_version: 1, config: { cooldown_min: "x" } })]) {
    assert.deepEqual(loadConfig({ getItem: () => text, setItem: () => {} }), DEFAULT_CONFIG, text);
  }
  assert.deepEqual(loadConfig(null), DEFAULT_CONFIG);
  assert.deepEqual(loadConfig({ getItem: () => null, setItem: () => {} }), DEFAULT_CONFIG);
});

test("the lock ends with its time: the desk says so, the view loses the lock, and entries are open again", () => {
  const s = sandbox({ mode: "hard", max_consecutive_losses: 1, cooldown_min: 1 });
  s.sim.simulateLosingTrade();
  assert.equal(s.sim.state().tilt.lock.enforced, true);
  // a minute and a bit of simulated time
  s.run(Math.ceil(61_000 / 125) + 4);
  const view = s.sim.state().tilt;
  assert.equal(view.lock, null);
  assert.equal(view.streak.losses, 0, "the streak that tripped is spent");
  assert.ok(s.sim.state().exec_log.some((row) => row.owner === "tilt" && /the cooldown is over - new entries are open again/.test(row.detail)));
  s.ok("/api/order/market", { coin: "ETH", is_buy: true, usd: 100 });
});

test("the last trade allowed in a day locks new ones when it opens, until the day ends (as tilt_tests.rs has it)", () => {
  const tilt = new TiltEngine(hard({ max_trades_day: 2 }));
  tilt.onTick(T0, null);
  roundTrip(tilt, "ETH", 1, 3000, 5, T0);
  assert.deepEqual(tilt.checkEntry(100, T0 + 5), { kind: "allow" });
  const events = tilt.onFill(fill("BTC", true, 0.1, 90_000, 0, 0.01, T0 + 10), T0 + 10);
  assert.deepEqual([locks(events)[0].lock.kind, locks(events)[0].lock.reason], ["trade_count", "2 trades opened today, the limit is 2"]);
  tilt.onFill(fill("BTC", true, 0.1, 90_000, 0, 0.01, T0 + 11), T0 + 11);
  const view = tilt.view(T0 + 12);
  assert.deepEqual([view.day.opened, view.day.max_trades], [2, 2]);
  assert.equal(tilt.checkEntry(100, T0 + 12).kind, "refuse");
  assert.throws(() => tilt.setConfig(hard({ max_trades_day: 3 }), T0 + 13), /the limit of trades a day can be tightened/);
  assert.ok(tilt.onTick(view.day.ends_ms, null).some((event) => event.kind === "unlocked" && event.lock === "trade_count"));
});

test("the closing time comes once a day, keeps new entries out until it ends, and counts from the next day when set too late", () => {
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  const at = day + (21 * 60 + 30) * MIN;
  const config = hard({ close_at_utc_min: 21 * 60 + 30 });
  const run = (from) => {
    const tilt = new TiltEngine();
    tilt.onTick(from, null);
    tilt.setConfig(config, from);
    return tilt;
  };
  const tilt = run(day + 60 * MIN);
  assert.equal(tilt.view(at - 1).day.closes_ms, at);
  assert.deepEqual(tilt.onTick(at - 1, null), []);
  assert.deepEqual(tilt.onFill(fill("ETH", true, 1, 3000, 0, 0, at), at), []);
  const events = tilt.onTick(at, null);
  assert.deepEqual(events.map((event) => event.kind), ["closing_time", "locked"]);
  assert.deepEqual([events[0].positions, events[0].late, events[1].lock.until_ms], [true, false, day + 86_400_000]);
  assert.deepEqual(tilt.onTick(at + 100, null), []);
  assert.throws(() => tilt.setConfig(hard({ close_at_utc_min: 22 * 60 }), at + 200), /the closing time can be tightened/);
  assert.deepEqual(tilt.onTick(day + 86_400_000, null).map((event) => event.kind), ["day_rolled", "unlocked"]);
  assert.deepEqual(run(at + 60 * MIN).onTick(at + 60 * MIN + 1, null), []);
  assert.equal(run(day + 60 * MIN).onTick(at + 60 * MIN, null)[0].late, true);
});

test("the simulated desk is flat after a hard closing time, and keeps its position in soft mode", () => {
  for (const mode of ["hard", "soft"]) {
    const asked = [];
    let now = Math.floor(T0 / 86_400_000) * 86_400_000 + 60 * MIN;
    const said = [];
    const tilt = new SimTilt({ now: () => now, refuse: (message) => { throw new Error(message); }, equity: () => 1000, position: () => 1, isSpot: () => false, log: (owner, kind, coin, detail, result) => said.push(result), alert: () => {}, close: (positions) => asked.push(positions), storage: null });
    tilt.configure({ ...DEFAULT_CONFIG, mode, close_at_utc_min: 120, close_positions: false });
    now += 60 * MIN;
    tilt.tick();
    assert.deepEqual(asked, mode === "hard" ? [false] : []);
    assert.ok(said.includes(mode === "hard" ? "sent" : "warned"));
  }
});
