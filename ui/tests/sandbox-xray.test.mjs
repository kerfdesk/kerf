// X-Ray on the sandbox's simulated core: every row of the tape is explained by the simulated
// positions under it, an estimate is confirmed by a read, the zones are the liquidation prices of
// the positions the scanner read, the budget and the queue move, a vault's members show with their
// own labels, a position that crosses its liquidation price is liquidated and said so, and Mirror /
// Fade's Smart Maker is sized and stopped by the simulated engine. No browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { classify } from "../src/demo/xray.ts";
import { planRequest, planStopConfig } from "../src/plan.ts";
import { followOrder, HLP_VAULT } from "../src/xray.ts";

const NOW = 1_795_800_000_000;

/** a desk whose accounts' moves are written down: every order, every change of a position, every read */
function scene(seed = 7, warmupTicks = 2400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const x = sim.xray;
  const trades = [];
  const moves = [];
  const reads = [];
  const fire = x.fire.bind(x);
  x.fire = (account, coin, delta, liquidation, now) => {
    const before = account.pos.get(coin)?.szi ?? 0;
    fire(account, coin, delta, liquidation, now);
    trades.push({ address: account.address, coin, t: now, before, after: account.pos.get(coin)?.szi ?? 0, delta, liquidation });
  };
  const apply = x.apply.bind(x);
  x.apply = (account, coin, delta, px, lot) => {
    moves.push({ address: account.address, coin, t: sim.now, delta, followed: x.followed(coin) });
    apply(account, coin, delta, px, lot);
  };
  const finishRead = x.finishRead.bind(x);
  x.finishRead = (address, now) => {
    reads.push({ address: address.toLowerCase(), t: now });
    finishRead(address, now);
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const t0 = sim.now;
  const xrays = () => messages.filter((message) => message.t === "xray");
  const last = () => xrays().at(-1);
  const ok = (route, body = {}) => {
    const answer = sim.request("POST", route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const jump = (coin, factor) => {
    sim.groups.get(sim.byCoin.get(coin).group).u *= factor;
  };
  return { sim, x, messages, trades, moves, reads, run, xrays, last, ok, jump, t0 };
}

const close = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));

test("the same seed gives the same X-Ray; another gives another", () => {
  const first = scene(7, 800).last();
  const again = scene(7, 800).last();
  assert.deepEqual(again, first);
  assert.notDeepEqual(scene(8, 800).last().rows.map((row) => row.usd), first.rows.map((row) => row.usd));
});

test("every order of the tape was made by an account, and what the row says of its position is that account's position", () => {
  const s = scene();
  // the watch list makes the accounts of the vault and a whale readable at the pace of the desk
  s.ok("/api/xray/watch", { address: HLP_VAULT, label: "HLP", kind: "vault" });
  s.ok("/api/xray/watch", { address: s.x.accounts[0].address, label: "whale 1", kind: "whale" });
  s.run(4800);
  const view = s.last();
  // what was written down starts here: the rows of the warm-up have no order to be checked against
  const prints = view.rows.filter((row) => row.source === "print" && row.t_ms > s.t0);
  assert.ok(prints.length >= 10, `${prints.length} orders on the tape`);
  let checked = 0;
  for (const row of prints) {
    const trade = s.trades.find((t) => t.address === row.taker && t.coin === row.coin && t.t === row.t_ms);
    assert.ok(trade, `row ${row.id} (${row.taker_short} ${row.coin}) is an order of an account`);
    assert.equal(row.buy, trade.delta > 0, "the side");
    assert.ok(close(row.sz, Math.abs(trade.delta), 1e-4), `its size ${row.sz} against ${Math.abs(trade.delta)}`);
    assert.ok(close(row.usd, row.sz * row.px, 1e-9), "usd is size times price");
    assert.ok(row.prints >= 1 && row.prints <= 6);
    if (row.confirmed) {
      assert.ok(close(row.before_szi, trade.before) && close(row.after_szi, trade.after), `row ${row.id}: ${row.before_szi} -> ${row.after_szi} against the account's ${trade.before} -> ${trade.after}`);
      const expected = trade.liquidation && classify(trade.before, trade.after)?.startsWith("close") ? "liquidation" : classify(trade.before, trade.after);
      assert.equal(row.intent, expected, `row ${row.id}'s intent`);
      assert.equal(row.intent_label, { open_long: "OPEN LONG", add_long: "ADD LONG", close_long: "CLOSE LONG", open_short: "OPEN SHORT", add_short: "ADD SHORT", close_short: "CLOSE SHORT", flip: "FLIP / REVERSE", liquidation: "LIQUIDATION" }[row.intent]);
      checked += 1;
    } else if (row.intent === null) {
      assert.deepEqual([row.before_szi, row.after_szi], [null, null], "an account that was not read has no position to show");
    } else {
      // an estimate is the last read and the prints since, with this order on top
      assert.ok(close(row.after_szi - row.before_szi, row.buy ? row.sz : -row.sz, 1e-6), "an estimate moves the position by the order");
      assert.equal(row.intent, classify(row.before_szi, row.after_szi));
    }
  }
  assert.ok(checked >= 5, `${checked} rows were confirmed and checked against the accounts`);
  // a confirmed row of an account the scanner followed from the start measures the true position: no row says what the position was not
  let measured = 0;
  for (const row of view.rows.filter((r) => r.source === "read" && r.t_ms > s.t0)) {
    assert.equal(row.prints, 0);
    assert.equal(row.confirmed, true);
    const reads = s.reads.filter((read) => read.address === row.taker.toLowerCase() && read.t <= row.t_ms).map((read) => read.t);
    const at = reads.lastIndexOf(row.t_ms);
    // the first read written down has no earlier one in the log to compare with
    if (at < 1) continue;
    measured += 1;
    const unseen = s.moves.filter((m) => m.address === row.taker.toLowerCase() && m.coin === row.coin && m.t > reads[at - 1] && m.t <= row.t_ms && !m.followed).reduce((sum, m) => sum + m.delta, 0);
    assert.ok(close(row.after_szi - row.before_szi, unseen, 1e-6), `a read row's change ${row.after_szi - row.before_szi} is what the account did where nothing was followed: ${unseen}`);
  }
  assert.ok(measured >= 1, "a position that moved where the scanner does not follow shows as a row of a read, and is measured against the account's moves");
});

test("an estimate is confirmed by a read: the same row, now with the account's own numbers", () => {
  const s = scene();
  const seen = new Map();
  for (let i = 0; i < 6000; i += 1) {
    s.run(1);
    if (i % 4 !== 0) continue;
    for (const row of s.last().rows) {
      const was = seen.get(row.id);
      if (was && !was.confirmed && row.confirmed) was.later = true;
      if (!was) seen.set(row.id, { confirmed: row.confirmed, later: false, estimated: row.intent !== null });
      else was.confirmed = row.confirmed;
    }
  }
  const became = [...seen.values()].filter((entry) => entry.later);
  assert.ok(became.length >= 5, `${became.length} rows went from an estimate to a confirmed one`);
  assert.ok(became.some((entry) => entry.estimated), "among them rows that were labelled before the read, from the last one");
  assert.ok(became.some((entry) => !entry.estimated), "and rows whose account the scanner met for the first time");
});

test("the zones are the liquidation prices of the positions the scanner read, in zones of 20 bps, longs below the price and shorts above", () => {
  const s = scene();
  s.run(2400);
  s.ok("/api/xray/config", { ...s.last().config, min_position_usd: 10_000 });
  s.x.readAll();
  for (const coin of ["BTC", "ETH", "HYPE"]) {
    s.ok("/api/select", { coin });
    const view = s.last();
    const mid = view.mid;
    assert.equal(view.coin, coin);
    const points = [];
    for (const entry of s.x.tracked.values()) {
      const position = entry.profile?.positions.find((p) => p.coin === coin);
      if (!position || position.liquidation_px === null) continue;
      const long = position.szi > 0;
      if ((long && position.liquidation_px >= mid) || (!long && position.liquidation_px <= mid)) continue;
      if (Math.abs((position.liquidation_px / mid - 1) * 10_000) > 2_500) continue;
      points.push({ px: position.liquidation_px, long, notional: Math.abs(position.szi * mid) });
    }
    points.sort((a, b) => a.px - b.px);
    const groups = [];
    for (const point of points) {
      const last = groups.at(-1);
      if (last && last.long === point.long && point.px - last.hi <= (mid * 20) / 10_000) {
        last.hi = point.px;
        last.notional += point.notional;
        last.wallets += 1;
      } else groups.push({ long: point.long, lo: point.px, hi: point.px, notional: point.notional, wallets: 1 });
    }
    assert.equal(view.magnets.length, groups.length, `${coin}: ${groups.length} zones from ${points.length} positions`);
    for (const [i, magnet] of view.magnets.entries()) {
      const group = groups[i];
      assert.equal(magnet.side, group.long ? "long" : "short");
      assert.ok(close(magnet.lo, group.lo) && close(magnet.hi, group.hi), `${coin}: the zone's prices`);
      assert.ok(close(magnet.notional_usd, group.notional, 1e-9), `${coin}: the zone's notional`);
      assert.equal(magnet.wallets, group.wallets);
      assert.ok(close(magnet.distance_bps, (magnet.px / mid - 1) * 10_000, 1e-9));
      assert.ok(magnet.side === "long" ? magnet.hi < mid : magnet.lo > mid, "longs are liquidated below the price, shorts above");
    }
  }
  // there are zones to see, a long one and a short one among the markets
  const sides = new Set();
  for (const coin of ["BTC", "ETH", "HYPE", "SOL"]) {
    s.ok("/api/select", { coin });
    for (const magnet of s.last().magnets) sides.add(magnet.side);
  }
  assert.deepEqual([...sides].sort(), ["long", "short"]);
});

test("the budget and the queue move; the reads never pass the budget, one every 60 / (budget / 20) seconds at most", () => {
  const s = scene();
  const samples = [];
  const reads = () => s.last().status.stats.reads;
  const start = reads();
  for (let i = 0; i < 960; i += 1) {
    s.run(1);
    if (i % 8 === 0) samples.push(s.x.message().status);
  }
  assert.ok(samples.every((status) => status.used_last_min <= status.budget_per_min && status.used_last_min % 20 === 0), "the weight a minute stays within the budget, 20 a read");
  assert.ok(new Set(samples.map((status) => status.used_last_min)).size >= 3, "the weight used moves");
  assert.ok(new Set(samples.map((status) => status.queue)).size >= 2, "the queue moves");
  assert.ok(samples.some((status) => status.in_flight), "a read is on its way now and then");
  assert.ok(s.x.message().status.stats.reads - start >= 8, "reads are made");
  // a smaller budget is a slower scanner: 40 weight a minute is two reads a minute
  s.ok("/api/xray/config", { ...s.last().config, budget_per_min: 40 });
  s.run(200);
  const from = s.x.message().status.stats.reads;
  s.run(960);
  const slow = s.x.message().status.stats.reads - from;
  assert.ok(slow >= 3 && slow <= 5, `${slow} reads in two minutes at 40 weight a minute: one every 30 s`);
  assert.ok(s.x.message().status.used_last_min <= 40);
  // an HTTP 429 stops the reads for as long as the desk waits, and says so
  const before = s.x.message().status.stats.reads;
  s.x.rateLimit(30_000);
  const paused = s.x.message().status;
  assert.ok(paused.paused_until > s.sim.now, "paused until a time to come");
  assert.equal(paused.stats.rate_limited, 1);
  assert.match(paused.stats.last_error, /429/);
  s.run(160);
  assert.equal(s.x.message().status.stats.reads, before, "no read while it waits");
  s.run(240);
  assert.equal(s.x.message().status.paused_until, null, "it goes on once the time has passed");
  assert.ok(s.x.message().status.stats.reads > before);
});

test("a vault on the watch list shows its members with their own labels, and their orders carry them; a vault that is not one is an error to read", () => {
  const s = scene();
  s.ok("/api/xray/watch", { address: HLP_VAULT, label: "HLP", kind: "vault" });
  s.run(2000);
  const view = s.last();
  const members = view.whales.filter((whale) => whale.vault === HLP_VAULT);
  assert.equal(members.length, 4, "the vault's four member accounts");
  assert.deepEqual(members.map((whale) => whale.label).sort(), ["HLP · 1", "HLP · 2", "HLP · 3", "HLP · 4"]);
  assert.ok(members.every((whale) => whale.kind === null && whale.read_ms !== null), "members are read, and are not entries of the watch list");
  assert.equal(view.whales.find((whale) => whale.address === HLP_VAULT).kind, "vault", "the vault itself is listed, watched");
  assert.ok(view.whales.slice(0, 5).every((whale) => whale.kind !== null || whale.vault !== null), "watched accounts come first");
  assert.ok(view.status.stats.vault_reads >= 1);
  const tagged = view.rows.filter((row) => /^HLP · [1-4]$/.test(row.tag ?? ""));
  assert.ok(tagged.length > 0 || s.trades.some((t) => t.address.includes("d0")), "a member's order shows with its label");
  // renamed: the members follow
  s.ok("/api/xray/watch", { address: HLP_VAULT, label: "Vault", kind: "vault" });
  assert.deepEqual(s.x.message().whales.filter((whale) => whale.vault === HLP_VAULT).map((whale) => whale.label).sort(), ["Vault · 1", "Vault · 2", "Vault · 3", "Vault · 4"]);
  // removed: the members are no longer watched
  s.ok("/api/xray/watch", { address: HLP_VAULT, remove: true });
  assert.ok(s.x.message().whales.every((whale) => whale.vault === null));
  // an address that is no vault
  const other = scene();
  other.ok("/api/xray/watch", { address: "0x00000000000000000000000000000000000000f1", label: "nothing", kind: "vault" });
  other.run(200);
  assert.equal(other.x.message().status.stats.errors, 1);
  assert.match(other.x.message().status.stats.last_error, /no such vault/);
  other.run(1200);
  assert.equal(other.x.message().status.stats.errors, 1, "it is not asked again at once");
});

test("a position the price reaches the liquidation price of is liquidated: the order on the tape is labelled so once the account is read", () => {
  const s = scene();
  const whale = s.x.accounts.find((account) => account.name === "whale 5");
  const coin = "SOL";
  // a long of $5M on isolated margin at the market's top leverage, and an account that sits still
  const entry = s.sim.byCoin.get(coin).mid;
  whale.pos.set(coin, { szi: Number((5_000_000 / entry).toFixed(2)), entry, lev: 20, cross: false });
  whale.nextAt = Infinity;
  // SOL is followed, the whale is watched and read now: its liquidation price is known to the scanner
  s.ok("/api/xray/config", { ...s.last().config, scan_markets: ["BTC", "ETH", "HYPE", "SOL"] });
  s.ok("/api/xray/watch", { address: whale.address, label: "whale 5", kind: "whale" });
  s.run(100);
  s.x.readAll();
  const profile = s.x.tracked.get(whale.address.toLowerCase()).profile;
  const liq = profile.positions.find((p) => p.coin === coin).liquidation_px;
  const mid = s.sim.byCoin.get(coin).mid;
  assert.ok(liq < mid && liq > mid * 0.95, `the liquidation price ${liq} is 2 to 3 percent under ${mid}`);
  const before = s.trades.length;
  s.jump(coin, 0.94);
  s.run(8);
  const order = s.trades.slice(before).find((t) => t.address === whale.address && t.coin === coin && t.liquidation);
  assert.ok(order, "the position was liquidated");
  assert.ok(order.before > 0 && order.after === 0, "closed whole");
  assert.equal(whale.pos.has(coin), false);
  s.run(240);
  const row = s.last().rows.find((r) => r.taker === whale.address && r.coin === coin && r.t_ms === order.t);
  assert.ok(row, "the order is on the tape");
  assert.equal(row.buy, false);
  assert.equal(row.confirmed, true);
  assert.equal(row.intent, "liquidation");
  assert.equal(row.intent_label, "LIQUIDATION");
  assert.ok(close(row.before_szi, order.before) && row.after_szi === 0);
  // and it shows in the zones no more: the position is gone
  s.ok("/api/select", { coin });
  assert.ok(s.last().magnets.every((m) => !(m.side === "long" && m.wallets === 1 && close(m.px, liq, 1e-6))));
});

test("switching X-Ray off stops the reads and the new rows; scan markets are the markets whose prints it follows", () => {
  const s = scene();
  s.run(400);
  const config = s.last().config;
  s.ok("/api/xray/config", { ...config, enabled: false });
  const rows = s.x.message().rows.length;
  const reads = s.x.message().status.stats.reads;
  s.run(2400);
  const off = s.x.message();
  assert.equal(off.status.enabled, false);
  assert.deepEqual(off.scan_markets, [], "no market is followed");
  assert.equal(off.rows.length, rows, "no new row");
  assert.equal(off.status.stats.reads, reads, "no read");
  s.ok("/api/xray/config", { ...config, enabled: true, scan_markets: ["SOL"] });
  assert.deepEqual(s.x.message().scan_markets, ["SOL"]);
  s.run(2400);
  const sol = s.x.message().rows.filter((row) => row.t_ms > s.sim.now - 2400 * 125);
  assert.ok(sol.length > 0 && sol.every((row) => row.coin === "SOL" || row.coin === "HYPE"), "only the scan market and the selected one: " + [...new Set(sol.map((row) => row.coin))].join(","));
});

test("Mirror and Fade against the simulated Smart Maker: the risk sizes the order, the stop goes to the exchange with it", () => {
  const s = scene();
  s.run(40);
  const mid = s.sim.byCoin.get("ETH").mid;
  const market = s.last();
  const known = { coin: "ETH", name: "ETH", sz_decimals: 4, px_max_decimals: 6, kind: "perp" };
  const form = { sizing: "usd", usd: "1000", coins: "", risk: "100", riskPct: "0.5", entryPx: "", stop: "", tpPx: "", leverage: "", offset: 0, maxChase: "50", slice: "", reduceOnly: false, shield: true, stealth: false, split: false, strict: false, stopDraft: { on: false, mode: "pct", stop: "2", tp: "" } };
  for (const [mode, buy] of [["mirror", true], ["fade", true]]) {
    const order = followOrder({ row: { coin: "ETH", buy }, mode, riskText: "25", stopPctText: "0.6", price: mid, market: known, base: form });
    assert.equal(order.ok, true);
    const plan = s.ok("/api/order/plan", planRequest("ETH", order.isBuy, order.form));
    assert.ok(plan.est_max_loss_usd > 24 && plan.est_max_loss_usd <= 25 + 1e-9, `the plan's loss at the stop is the risk: ${plan.est_max_loss_usd}`);
    assert.ok(plan.notional_usd >= 10);
    const stop = planStopConfig(order.form);
    assert.deepEqual(stop, { stop_px: order.stopPx });
    const started = s.ok("/api/chase/start", { coin: "ETH", is_buy: order.isBuy, usd: null, size: Number(plan.size), offset_ticks: 0, max_chase_bps: 50, slice_usd: null, reduce_only: false, shield_enabled: true, exchange_stop: stop, stealth: false, split: false, zero_overfill: false });
    assert.equal(typeof started.id, "number");
    for (let i = 0; i < 2400; i += 1) {
      s.sim.tick();
      if (s.sim.state().chases.every((chase) => chase.outcome)) break;
    }
    const position = s.sim.state().positions.find((p) => p.coin === "ETH");
    assert.ok(position, `${mode}: a position`);
    assert.ok(Number(position.szi) * (order.isBuy ? 1 : -1) > 0, `${mode}: on the side asked`);
    const exchangeStop = s.sim.state().stops.find((entry) => entry.coin === "ETH");
    assert.ok(exchangeStop && exchangeStop.sl, `${mode}: a stop rests`);
    assert.equal(Number(exchangeStop.sl.trigger_px), order.stopPx, `${mode}: at the stop price of the order`);
    // the next one starts from flat
    s.ok("/api/positions/flatten", { coin: "ETH" });
    s.run(40);
    void market;
  }
});

test("an account that is squeezed loses margin until its position is liquidated: it stops trading, the order says so, and its row is a LIQUIDATION once it is read", () => {
  const s = scene();
  const victim = s.x.squeezeNow();
  assert.ok(victim, "a cross-margin whale with a position on a market X-Ray follows");
  const account = s.x.accounts.find((a) => a.address === victim);
  assert.equal(account.cross, true);
  assert.equal(s.x.squeezeNow("0x00000000000000000000000000000000000000ff"), null, "an address the scene has no account for cannot be squeezed");
  const liqAt = (coin) => s.x.liquidationPx(account, coin);
  const coin = [...account.pos.keys()].find((c) => s.x.followed(c));
  const mid = () => s.sim.byCoin.get(coin).mid;
  const farBefore = Math.abs(liqAt(coin) / mid() - 1);
  s.run(60);
  const nearer = account.pos.has(coin) ? Math.abs(liqAt(coin) / mid() - 1) : 0;
  assert.ok(nearer < farBefore, `its liquidation price came toward the mark: ${(farBefore * 100).toFixed(1)}% then ${(nearer * 100).toFixed(1)}%`);
  s.run(260);
  const mine = s.trades.filter((t) => t.address === victim);
  const forced = mine.filter((t) => t.liquidation);
  assert.ok(forced.length >= 1, "it was liquidated");
  assert.ok(forced.every((t) => t.after === 0), "a liquidation closes the position");
  assert.equal(mine.filter((t) => !t.liquidation && t.t >= forced[0].t - 20_000).length, 0, "an account that is losing its margin does not trade");
  s.x.readAll();
  const rows = s.last().rows.filter((row) => row.taker === victim && row.source === "print" && row.confirmed);
  assert.ok(rows.some((row) => row.intent === "liquidation" && row.intent_label === "LIQUIDATION"), `rows: ${rows.map((r) => r.intent).join(", ")}`);
  assert.ok(rows.filter((row) => row.intent === "liquidation").every((row) => row.after_szi === 0));
});

test("the scene squeezes an account by itself, once the first ten minutes are over", () => {
  const s = scene(7, 400);
  s.run(2400);
  assert.equal(s.trades.filter((t) => t.liquidation).length, 0, "nothing is liquidated in the first five minutes");
  s.run(9600);
  assert.ok(s.trades.some((t) => t.liquidation), "a whale was liquidated in the twenty minutes after");
});

test("an order of a vault member is a row of the tape the moment it is made, and says so once the vault is watched", () => {
  const s = scene();
  s.ok("/api/xray/watch", { address: HLP_VAULT, label: "HLP", kind: "vault" });
  s.run(1200);
  const member = s.x.accounts.find((a) => a.role === "member");
  const id = s.x.orderNow(member.address, "HYPE", 450_000, true);
  assert.ok(id, "a row was made");
  const view = s.last();
  s.run(8);
  const row = s.last().rows.find((r) => r.id === id);
  assert.ok(row, "it is on the tape");
  assert.equal(row.taker, member.address);
  assert.match(row.tag, /^HLP · [1-4]$/);
  assert.ok(row.usd > 440_000 && row.usd < 460_000);
  assert.equal(row.buy, true);
  assert.ok(s.last().whales.some((w) => w.address === member.address && w.vault !== null), "the desk named the account a member, which is what makes its orders VAULT on the tape");
  void view;
  // an order that is not an account's, a market it cannot quote, a size that is none
  assert.equal(s.x.orderNow("0x00000000000000000000000000000000000000ff", "HYPE", 450_000, true), null);
  assert.equal(s.x.orderNow(member.address, "NOPE", 450_000, true), null);
  assert.equal(s.x.orderNow(member.address, "HYPE", 0, true), null);
});

test("a position that is turned over is a FLIP, and an order that is not large enough makes no row", () => {
  const s = scene();
  const whale = s.x.accounts.find((a) => a.name === "whale 3");
  s.x.readAll();
  const held = whale.pos.get("HYPE").szi;
  assert.ok(held > 0, "whale 3 is long HYPE");
  const id = s.x.orderNow(whale.address, "HYPE", 14_000_000, false);
  assert.ok(id);
  s.x.readAll();
  const row = s.last().rows.find((r) => r.id === id) ?? s.x.rows.find((r) => r.id === id);
  assert.equal(row.intent, "flip");
  assert.ok(whale.pos.get("HYPE").szi < 0, "and the account is short now");
  assert.equal(s.x.orderNow(whale.address, "HYPE", 20_000, true), null, "an order under the desk's own limit of a wallet nobody watches");
});
