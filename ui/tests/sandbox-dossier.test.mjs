// The dossier of an account on the sandbox's simulated core (POST /api/xray/dossier, POST /api/xray/alert-next,
// the {"t": "dossier"} push): it answers `loading` at once and `ready` a moment later by the simulated clock, the
// positions first and the trades after, every address the simulated tape shows has two to six positions with
// some liquidation prices close to the mark (and about one address in six holds nothing at all), the request budget (2 a dex, 20, 1 per 20 trades; 240 a minute for
// the scanner and the dossiers together) makes a click that comes too soon wait, a dossier is kept for a minute,
// and an armed alert fires once on the account's next print on a market X-Ray follows. No browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { HLP_VAULT } from "../src/xray.ts";
import { POLL_MAX, readAnswer } from "../src/dossier.ts";

const NOW = 1_795_800_000_000;
const TICK = 125;

function scene(seed = 7, warmupTicks = 2400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const seconds = (s) => run(Math.ceil((s * 1000) / TICK));
  const ask = (address, extra = {}) => {
    const answer = sim.request("POST", "/api/xray/dossier", { address, ...extra });
    return answer;
  };
  const ok = (address, extra = {}) => {
    const answer = ask(address, extra);
    assert.equal(answer.body.ok, true, answer.body.error);
    return answer.body.data;
  };
  const route = (path, body) => sim.request("POST", path, body);
  const pushes = () => messages.filter((message) => message.t === "dossier");
  /** asks and runs the clock until the dossier and its trades are read (the budget may make it wait): the dossier */
  const settle = (address, extra = {}) => {
    ok(address, extra);
    for (let i = 0; i < 400; i += 1) {
      run(8);
      const view = ok(address);
      if (view.state === "ready" && view.dossier?.fills.state === "ready") return view.dossier;
    }
    throw new Error(`${address} was not read in 400 s`);
  };
  return { sim, messages, run, seconds, ask, ok, route, pushes, settle };
}

test("the route answers at once with `loading`, and `ready` follows by the simulated clock, the positions first and the trades after; each part is pushed", () => {
  const s = scene();
  const taker = s.sim.xray.rows.at(-1).taker;
  const first = s.ok(taker);
  assert.deepEqual(Object.keys(first).sort(), ["address", "budget", "dossier", "errors", "retry_ms", "state"]);
  assert.equal(first.address, taker.toLowerCase());
  assert.equal(first.state, "loading");
  assert.equal(first.dossier, null, "nothing was read yet");
  assert.deepEqual(first.budget, { per_min: 240, ttl_ms: 60_000 });
  assert.equal(first.retry_ms, null);
  assert.equal(s.pushes().length, 0);
  // 250 ms later the positions are in, the trades are on their way
  s.run(3);
  const positions = s.pushes().at(-1);
  assert.equal(positions.t, "dossier");
  assert.equal(positions.state, "ready");
  assert.ok(positions.dossier.positions.length >= 2);
  assert.ok(["loading", "waiting"].includes(positions.dossier.fills.state), positions.dossier.fills.state);
  assert.deepEqual(positions.dossier.fills.rows, []);
  s.seconds(1);
  const fills = s.pushes().at(-1);
  assert.equal(fills.state, "ready");
  assert.equal(fills.dossier.fills.state, "ready");
  assert.equal(fills.dossier.fills.rows.length, 60);
  assert.equal(fills.dossier.fills.more, true);
  assert.equal(fills.dossier.fills.window_h, 24);
  assert.equal(s.pushes().length, 2, "one push for each part that was read");
  // the route says the same as the last push, without its tag
  const { t: _tag, ...pushed } = fills;
  const answer = s.ok(taker);
  assert.ok(answer.dossier.age_ms >= pushed.dossier.age_ms, "it only got older");
  assert.deepEqual({ ...answer, dossier: { ...answer.dossier, age_ms: 0 } }, { ...pushed, dossier: { ...pushed.dossier, age_ms: 0 } });
});

test("the dossier has the shape of the desk's: the account, the positions with their liquidation and distance, totals, trades, what X-Ray saw, the cost", () => {
  const s = scene();
  const taker = s.sim.xray.rows.at(-1).taker;
  s.ok(taker);
  s.seconds(2);
  const answer = s.ok(taker);
  const read = readAnswer(answer);
  assert.ok(read, "the page reads it");
  const d = answer.dossier;
  assert.deepEqual(Object.keys(d).sort(), ["account_value", "address", "age_ms", "alert_next", "dexs", "errors", "fetched_ms", "fills", "kind", "label", "nearest_liq", "positions", "seen", "short", "totals", "vault", "watched", "weight"].sort());
  assert.equal(d.address, taker.toLowerCase());
  assert.match(d.short, /^0x[0-9a-f]{4}\.\.[0-9a-f]{4}$/);
  assert.equal(d.kind, "wallet");
  assert.deepEqual([d.watched, d.alert_next, d.vault], [false, false, null]);
  assert.ok(d.account_value > 0);
  assert.ok(d.age_ms >= 0 && d.age_ms < 5_000);
  for (const p of d.positions) {
    assert.deepEqual(Object.keys(p).sort(), ["coin", "cross", "dex", "entry_px", "leverage", "liq_distance_pct", "liquidation_px", "mark_px", "name", "side", "szi", "unrealized_pnl", "value_usd"]);
    assert.ok(p.value_usd > 0 && p.mark_px > 0);
    assert.equal(p.side, p.szi > 0 ? "long" : "short");
    assert.ok(Math.abs(p.value_usd - Math.abs(p.szi) * p.mark_px) < 1e-6 * p.value_usd);
    assert.ok(Math.abs(p.unrealized_pnl - (p.mark_px - p.entry_px) * p.szi) < 1e-6 * Math.max(1, Math.abs(p.unrealized_pnl)));
    if (p.liquidation_px !== null) {
      assert.ok(Math.abs(p.liq_distance_pct - ((p.liquidation_px - p.mark_px) / p.mark_px) * 100) < 1e-9, "the distance is signed from the mark");
      // a long is liquidated below the mark, a short above it
      assert.equal(p.liq_distance_pct < 0, p.side === "long");
    } else assert.equal(p.liq_distance_pct, null);
  }
  assert.ok(d.positions.every((p, i, all) => i === 0 || p.value_usd <= all[i - 1].value_usd), "the largest first");
  const long = d.positions.filter((p) => p.szi > 0).reduce((sum, p) => sum + p.value_usd, 0);
  const short = d.positions.filter((p) => p.szi < 0).reduce((sum, p) => sum + p.value_usd, 0);
  assert.ok(Math.abs(d.totals.long_usd - long) < 1e-6 && Math.abs(d.totals.short_usd - short) < 1e-6);
  assert.ok(Math.abs(d.totals.net_usd - (long - short)) < 1e-6);
  assert.equal(d.totals.positions, d.positions.length);
  const nearest = d.positions.filter((p) => p.liq_distance_pct !== null).sort((a, b) => Math.abs(a.liq_distance_pct) - Math.abs(b.liq_distance_pct))[0];
  assert.equal(d.nearest_liq === null, nearest === undefined);
  if (nearest) assert.deepEqual(d.nearest_liq, { coin: nearest.coin, name: nearest.name, distance_pct: nearest.liq_distance_pct });
  assert.ok(d.dexs.includes("") && d.dexs.length >= 2, `the main dex and the others: ${d.dexs}`);
  for (const f of d.fills.rows) {
    assert.deepEqual(Object.keys(f).sort(), ["closed_pnl", "coin", "dir", "fee", "name", "px", "side", "sz", "t_ms", "taker", "usd"]);
    assert.ok(Math.abs(f.usd - f.px * f.sz) < 1e-6 * f.usd);
    assert.ok(f.t_ms <= s.sim.now && f.t_ms > s.sim.now - 24 * 3_600_000, "within the last 24 h");
  }
  assert.ok(d.fills.rows.every((f, i, all) => i === 0 || f.t_ms <= all[i - 1].t_ms), "newest first");
  assert.ok(d.fills.rows.some((f) => /^(Open|Close) (Long|Short)$/.test(f.dir)));
  // the weight: 2 a dex, 20 and 1 per 20 trades
  const trades = Math.ceil(d.weight - 2 * d.dexs.length - 20);
  assert.ok(trades >= 1 && trades <= 100, `${d.weight} weight is ${d.dexs.length} dexs, 20 and ${trades} for the trades`);
  for (const row of d.seen) {
    assert.deepEqual(Object.keys(row).sort(), ["as", "coin", "confirmed", "intent_label", "name", "px", "side", "t_ms", "usd"]);
    assert.ok(["taker", "maker"].includes(row.as));
  }
});

test("every address the simulated tape shows has two to six positions across markets (or none at all), and some are liquidated close to the mark", () => {
  const s = scene(7, 4800);
  // the tape's takers and makers, as the page can click them
  const addresses = new Set();
  for (const row of s.sim.xray.rows) {
    addresses.add(row.taker.toLowerCase());
    if (row.maker) addresses.add(row.maker.toLowerCase());
  }
  assert.ok(addresses.size >= 8, `${addresses.size} addresses on the tape`);
  let near = 0;
  let none = 0;
  let flat = 0;
  for (const address of addresses) {
    // one at a time: the budget waits for a click that comes too soon
    s.ok(address, { refresh: true });
    s.seconds(14);
    const d = s.ok(address).dossier;
    assert.ok(d, address);
    if (d.positions.length === 0) {
      // an address that holds nothing: its account still has a value and a day of trades
      flat += 1;
      assert.ok(d.account_value > 0, `${address} has a value`);
      continue;
    }
    assert.ok(d.positions.length >= 2 && d.positions.length <= 6, `${address}: ${d.positions.length} positions`);
    assert.ok(new Set(d.positions.map((p) => p.coin)).size === d.positions.length, "on different markets");
    assert.ok(d.fills.rows.length > 0 && d.weight > 0);
    near += d.positions.filter((p) => p.liq_distance_pct !== null && Math.abs(p.liq_distance_pct) < 10).length;
    none += d.positions.filter((p) => p.liquidation_px === null).length;
  }
  assert.ok(near >= 3, `${near} positions with a liquidation price within 10 % of the mark`);
  assert.ok(none >= 0);
  assert.ok(flat < addresses.size / 2, `${flat} of ${addresses.size} addresses hold nothing`);
});

test("about one address in six holds nothing: its dossier is a calm empty book with a value and the trades of the day", () => {
  const s = scene();
  const flat = "0x000000000000000000000000000000000000f001";
  const holds = "0x000000000000000000000000000000000000f000";
  const empty = s.settle(flat);
  assert.deepEqual(empty.positions, []);
  assert.deepEqual(empty.totals, { long_usd: 0, short_usd: 0, net_usd: 0, unrealized_pnl: 0, positions: 0 });
  assert.equal(empty.nearest_liq, null);
  assert.ok(empty.account_value >= 20_000 && empty.account_value < 1_000_000, `${empty.account_value}`);
  assert.ok(empty.fills.rows.length > 0, "its trades of the day are there");
  assert.equal(empty.kind, "wallet");
  const busy = s.settle(holds);
  assert.ok(busy.positions.length >= 2);
  // the same address is flat on every read
  assert.deepEqual(s.settle(flat, { refresh: true }).positions, []);
  // roughly a sixth of the addresses of a made-up crowd, not none and not most
  let flats = 0;
  for (let i = 0; i < 60; i += 1) {
    const address = `0x${"0".repeat(36)}f0${String(i).padStart(2, "0")}`;
    if (s.settle(address).positions.length === 0) flats += 1;
  }
  assert.ok(flats >= 4 && flats <= 20, `${flats} of 60 hold nothing`);
});

test("the same address is the same account: its made-up book does not change between reads, only the marks move", () => {
  const s = scene();
  const address = "0x00000000000000000000000000000000000000ab";
  s.ok(address);
  s.seconds(2);
  const a = s.ok(address).dossier;
  s.seconds(70);
  s.ok(address);
  s.seconds(2);
  const b = s.ok(address, { refresh: false }).dossier;
  assert.deepEqual(a.positions.map((p) => [p.coin, p.szi, p.entry_px, p.leverage, p.cross]), b.positions.map((p) => [p.coin, p.szi, p.entry_px, p.leverage, p.cross]));
  assert.deepEqual(a.fills.rows.slice(-10).map((f) => [f.coin, f.px, f.sz]), b.fills.rows.slice(-10).map((f) => [f.coin, f.px, f.sz]));
  // a fresh desk makes the same account of the same address
  const other = scene();
  other.ok(address);
  other.seconds(2);
  assert.deepEqual(other.ok(address).dossier.positions.map((p) => [p.coin, p.szi]), a.positions.map((p) => [p.coin, p.szi]));
});

test("a dossier is kept for a minute: asking again costs nothing; Refresh reads again and what was read stays meanwhile", () => {
  const s = scene();
  const address = s.sim.xray.accounts[1].address;
  s.ok(address);
  s.seconds(2);
  const first = s.ok(address);
  assert.equal(first.state, "ready");
  const weight = first.dossier.weight;
  s.seconds(20);
  const again = s.ok(address);
  assert.equal(again.state, "ready");
  assert.equal(again.dossier.weight, weight, "no read was made");
  assert.equal(again.dossier.fetched_ms, first.dossier.fetched_ms);
  assert.ok(again.dossier.age_ms >= 19_000, `${again.dossier.age_ms} ms old`);
  // a refresh: the old dossier stays on the answer while the new read runs
  const refreshed = s.ok(address, { refresh: true });
  assert.equal(refreshed.state, "loading");
  assert.ok(refreshed.dossier, "what was read before stays");
  assert.equal(refreshed.dossier.fetched_ms, first.dossier.fetched_ms);
  s.seconds(2);
  const done = s.ok(address);
  assert.equal(done.state, "ready");
  assert.ok(done.dossier.fetched_ms > first.dossier.fetched_ms);
  // after a minute the kept one is read again by the next ask
  s.seconds(61);
  assert.equal(s.ok(address).state, "loading");
});

test("many clicks in a row wait for room in the 240 a minute budget, never more than 4 at once, and the scanner stands back", () => {
  const s = scene();
  const addresses = Array.from({ length: 12 }, (_, i) => `0x${"0".repeat(36)}f0${String(i).padStart(2, "0")}`.slice(0, 42));
  const asked = [];
  let refusal = null;
  for (const address of addresses) {
    const answer = s.ask(address);
    if (!answer.body.ok) {
      refusal = answer.body.error;
      break;
    }
    asked.push(answer.body.data);
  }
  assert.equal(asked.length, 4, "four at once");
  assert.equal(refusal, "4 dossiers are being read already: this one in a moment");
  // run the clock: they are read in turn as the budget has room; the weight of the last minute never passes 240
  let waited = false;
  let peak = 0;
  for (let i = 0; i < 200; i += 1) {
    s.run(2);
    const status = s.sim.xray.message().status;
    peak = Math.max(peak, status.used_last_min);
    for (const address of addresses.slice(0, 4)) {
      const view = s.ok(address);
      if (view.state === "waiting" || view.dossier?.fills.state === "waiting") {
        waited = true;
        assert.ok(view.retry_ms >= 1, "it says how long");
      }
    }
  }
  assert.ok(peak <= 240, `${peak} weight in a minute`);
  assert.ok(waited, "a click that came too soon waited for room");
  for (const address of addresses.slice(0, 4)) assert.equal(s.ok(address).state, "ready");
  // the next four fit once the first are read
  for (const address of addresses.slice(4, 8)) assert.equal(s.ask(address).body.ok, true);
});

test("a dossier that waits says `waiting` with the seconds, and the answer's retry_ms is when room frees up", () => {
  const s = scene();
  // fill the minute: the scanner is working (up to 200) and four dossiers add theirs
  const addresses = Array.from({ length: 4 }, (_, i) => `0x${"0".repeat(36)}d0${String(i).padStart(2, "0")}`.slice(0, 42));
  for (const address of addresses) s.ok(address);
  s.run(3);
  const states = addresses.map((address) => s.ok(address));
  const waiting = states.filter((view) => view.state === "waiting" || view.dossier?.fills.state === "waiting");
  assert.ok(waiting.length >= 1, "at least one of four waits");
  const view = waiting[0];
  assert.ok(view.retry_ms >= 1 && view.retry_ms <= 60_000, `${view.retry_ms} ms`);
  assert.equal(POLL_MAX, 40);
});

test("an address that is not one is refused in words; a failed read says why and the page can ask again", () => {
  const s = scene();
  assert.equal(s.ask("0x12").body.error, "0x12 is not an address: an address is 0x and 40 hex digits");
  assert.equal(s.ask("").body.error, "(empty) is not an address: an address is 0x and 40 hex digits");
  assert.equal(s.ask(undefined).body.ok, false);
  s.sim.xray.failDossiers(true);
  const address = "0x00000000000000000000000000000000000000bb";
  assert.equal(s.ok(address).state, "loading");
  s.seconds(1);
  // the push says so; asking a failed dossier again starts a new read, as at the desk
  const failed = s.pushes().at(-1);
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.errors, ["main: Hyperliquid answered 429"]);
  assert.equal(failed.dossier, null);
  assert.equal(s.ok(address).state, "loading");
  s.seconds(1);
  assert.equal(s.pushes().at(-1).state, "failed");
  s.sim.xray.failDossiers(false);
  assert.equal(s.ok(address, { refresh: true }).state, "loading");
  s.seconds(2);
  assert.equal(s.ok(address).state, "ready");
});

test("what X-Ray saw of the account, and the kind of the account: a wallet, a vault, a member of one", () => {
  const s = scene(7, 4800);
  const whale = s.sim.xray.accounts[0];
  const d = s.settle(whale.address);
  const mine = s.sim.xray.rows.filter((row) => row.taker.toLowerCase() === whale.address.toLowerCase() || row.maker?.toLowerCase() === whale.address.toLowerCase());
  assert.ok(mine.length > 0);
  assert.equal(d.seen.length, Math.min(20, mine.length));
  assert.ok(d.seen.every((row, i, all) => i === 0 || row.t_ms <= all[i - 1].t_ms), "newest first");
  // the account's own orders are the newest trades of its book
  assert.ok(whale.fills.length > 0, "the simulated account traded");
  assert.deepEqual(d.fills.rows.slice(0, 3).map((f) => [f.t_ms, f.coin, f.side]), whale.fills.slice(0, 3).map((f) => [f.t_ms, f.coin, f.side]));
  // a watched vault and its members
  s.route("/api/xray/watch", { address: HLP_VAULT, label: "HLP", kind: "vault" });
  const vault = s.settle(HLP_VAULT);
  assert.equal(vault.kind, "vault");
  assert.equal(vault.watched, true);
  assert.equal(vault.label, "HLP");
  assert.ok(vault.positions.length >= 2, "the members' positions, added up");
  assert.ok(vault.positions.every((p) => p.liquidation_px === null && p.liq_distance_pct === null), "a vault has no liquidation price");
  const member = s.sim.xray.accounts.find((a) => a.role === "member");
  // the scanner learns who the vault's members are by reading the vault
  for (let i = 0; i < 200 && !s.sim.xray.message().whales.some((w) => w.vault !== null); i += 1) s.seconds(1);
  const m = s.settle(member.address);
  assert.equal(m.kind, "vault_member");
  assert.equal(m.vault, HLP_VAULT);
  assert.match(m.label, /^HLP · \d$/);
});

test("alert-next arms an alert, adds an unwatched account to the watch list, fires once on the account's next print as an alert with the signal sound, and clears itself", () => {
  const s = scene(7, 2400);
  const whale = s.sim.xray.accounts[0];
  const address = whale.address;
  assert.equal(s.route("/api/xray/alert-next", { address, on: false }).body.error, `${address} is not on the watch list`);
  assert.match(s.route("/api/xray/alert-next", { address: "0x12", on: true }).body.error, /not an address/);
  assert.match(s.route("/api/xray/alert-next", { address }).body.error, /needs `on`/);
  const armed = s.route("/api/xray/alert-next", { address, on: true, label: "Big whale" });
  assert.equal(armed.body.ok, true);
  assert.deepEqual(Object.keys(armed.body.data).sort(), ["address", "alert_next", "config"]);
  assert.equal(armed.body.data.address, address);
  assert.equal(armed.body.data.alert_next, true);
  const entry = armed.body.data.config.watch.find((w) => w.address === address);
  assert.deepEqual([entry.label, entry.kind, entry.alert_next], ["Big whale", "whale", true], "an unwatched account joined the list");
  // the X-Ray push carries the flag
  assert.equal(s.messages.findLast((m) => m.t === "xray").config.watch.find((w) => w.address === address).alert_next, true);
  const before = s.sim.state().alerts.length;
  // run until the account trades on a followed market
  let fired = [];
  for (let i = 0; i < 20_000 && fired.length === 0; i += 1) {
    s.run(8);
    fired = s.sim.state().alerts.filter((a) => / just traded: /.test(a.message));
  }
  assert.equal(fired.length, 1, "announced once");
  const alert = fired[0];
  assert.equal(alert.sound, "signal");
  assert.equal(alert.level, "info");
  assert.match(alert.message, /^0x0000\.\.[0-9a-f]{4} \(Big whale\) just traded: (BUY|SELL) [\d.]+ \w+ @ [\d.]+ \(\$\d+\) as (taker|maker)$/);
  assert.equal(s.sim.state().alerts.length, before + 1);
  assert.equal(s.messages.findLast((m) => m.t === "xray").config.watch.find((w) => w.address === address).alert_next, false, "the flag cleared itself");
  // and it does not fire again
  s.seconds(600);
  assert.equal(s.sim.state().alerts.filter((a) => / just traded: /.test(a.message)).length, 1);
  // disarming a watched account works; arming it again and disarming it
  assert.equal(s.route("/api/xray/alert-next", { address, on: true }).body.data.config.watch.find((w) => w.address === address).alert_next, true);
  assert.equal(s.route("/api/xray/alert-next", { address, on: false }).body.data.alert_next, false);
});

test("an account that is watched and armed shows both on its dossier; the label is the watch list's", () => {
  const s = scene();
  const address = s.sim.xray.accounts[2].address;
  s.route("/api/xray/watch", { address, label: "HYPE whale" });
  s.route("/api/xray/alert-next", { address, on: true });
  s.ok(address);
  s.seconds(2);
  const d = s.ok(address).dossier;
  assert.deepEqual([d.watched, d.alert_next, d.label], [true, true, "HYPE whale"]);
  s.route("/api/xray/alert-next", { address, on: false });
  assert.equal(s.ok(address).dossier.alert_next, false);
  s.route("/api/xray/watch", { address, remove: true });
  assert.equal(s.ok(address).dossier.watched, false);
});
