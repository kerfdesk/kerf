// What the positions table and the bottom panel ask of the sandbox's simulated core (src/demo/
// positions.ts): the risk fields of a position, the stress test (the same math as the desk's
// engine), the passive chase close, Reverse, the bulk actions, the basket order and a limit order
// moved to another price.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";
import { adlIndex, maintenanceRate, stressReport } from "../src/demo/positions.ts";

const NOW = 1_795_800_000_000;

function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  sim.attach(() => {});
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const refused = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, false, `${path} should have been refused`);
    assert.equal(answer.status, 400);
    return answer.body.error;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  /** the simulated underlying of a market moves by `factor`; the next ticks follow it */
  const jump = (coin, factor) => {
    sim.groups.get(sim.byCoin.get(coin).group).u *= factor;
  };
  /** a position of about `usd` on a market, filled by a Smart Maker */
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
  const position = (coin) => sim.state().positions.find((p) => p.coin === coin);
  return { sim, post, ok, refused, run, jump, open, position };
}

function assertFinite(value, path = "$") {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) assertFinite(item, `${path}.${key}`);
}

// the math, against the engine's own worked cases (crates/hl-engines/src/stress.rs)

test("stress math: a cross long by hand, the same numbers as the engine", () => {
  // 10 at 100, 20x max: notional 1000, maintenance 2.5%; $100 of equity
  const book = [{ coin: "BTC", size: 10, entry: 100, mark: 100, maxLeverage: 20, cross: true, margin: null }];
  const report = stressReport(100, book, [-5, -10, -15, -25, 15]);
  assert.equal(maintenanceRate(20), 0.025);
  const down5 = report.scenarios[0];
  assert.ok(Math.abs(down5.pnl_change_usd + 50) < 1e-9);
  assert.ok(Math.abs(down5.cross_equity_after_usd - 50) < 1e-9);
  assert.ok(Math.abs(down5.cross_maintenance_after_usd - 23.75) < 1e-9);
  assert.equal(down5.cross_liquidated, false);
  assert.equal(report.scenarios[1].cross_liquidated, true, "-10%: equity 0 against a maintenance of 22.5");
  // 100 + 1000 s = 25 (1 + s): s = -75 / 975
  assert.ok(Math.abs(report.cross_liquidation_shock_pct - (-75 / 975) * 100) < 1e-9);
  assert.ok(Math.abs(report.scenarios[4].pnl_change_usd - 150) < 1e-9 && !report.scenarios[4].cross_liquidated);
});

test("stress math: a hedged book barely moves, an isolated position carries its own margin and cannot lose more", () => {
  const hedged = [
    { coin: "A", size: 10, entry: 100, mark: 100, maxLeverage: 10, cross: true, margin: null },
    { coin: "B", size: -10, entry: 100, mark: 100, maxLeverage: 10, cross: true, margin: null },
  ];
  const flat = stressReport(500, hedged, [-25]);
  assert.ok(Math.abs(flat.scenarios[0].pnl_change_usd) < 1e-9 && !flat.scenarios[0].cross_liquidated);
  // 500 = 100 (1 + s): the maintenance margin grows with the notional, so a rise does it
  assert.ok(Math.abs(flat.cross_liquidation_shock_pct - 400) < 1e-9);

  const isolated = { coin: "ETH", size: 5, entry: 100, mark: 100, maxLeverage: 10, cross: false, margin: 50 };
  const book = [isolated, { coin: "BTC", size: -1, entry: 100, mark: 100, maxLeverage: 50, cross: true, margin: null }];
  const report = stressReport(1000, book, [-10, -15]);
  const eth = report.scenarios[0].positions[0];
  assert.ok(Math.abs(eth.isolated_equity_after_usd) < 1e-9 && eth.liquidated, "-10%: equity 0 under a maintenance of 450 x 5%");
  assert.ok(Math.abs(report.scenarios[0].cross_equity_after_usd - 960) < 1e-9, "the cross part gains on the short");
  assert.equal(report.scenarios[0].cross_liquidated, false);
  assert.ok(Math.abs(report.scenarios[1].account_value_after_usd - report.scenarios[1].cross_equity_after_usd) < 1e-9, "the isolated loss stops at its own equity");
});

test("ADL index: grows with profit and size, a short's price ratio is entry over mark", () => {
  const long = adlIndex(2, 100, 110, 1000);
  assert.ok(Math.abs(long.index - (1.1 * 220) / 1000) < 1e-12 && long.profit);
  const short = adlIndex(-2, 110, 100, 1000);
  assert.ok(Math.abs(short.index - (1.1 * 200) / 1000) < 1e-12 && short.profit);
  assert.equal(adlIndex(2, 110, 100, 1000).profit, false);
  assert.equal(adlIndex(1, 100, 100, 0), null);
  assert.equal(adlIndex(0, 100, 100, 1000), null);
});

// the fields of a position

test("a position carries its margin, leverage, margin mode and ADL index; none of it is invented", () => {
  const d = desk();
  d.open("HYPE", true, 3000);
  d.ok("/api/leverage", { coin: "ETH", leverage: 5, cross: false });
  d.open("ETH", false, 2500);
  const state = d.sim.state();
  assertFinite(state, "state");
  const hype = d.position("HYPE");
  const eth = d.position("ETH");
  assert.equal(hype.leverage, 10);
  assert.equal(hype.cross, true);
  assert.equal(eth.leverage, 5);
  assert.equal(eth.cross, false);
  assert.ok(Math.abs(hype.margin_used - hype.notional / 10) < 1e-9, "margin = notional / leverage");
  assert.ok(Math.abs(eth.margin_used - eth.notional / 5) < 1e-9);
  assert.equal(hype.liquidation_px, null, "a paper session has no liquidation price");
  // the account's value: the paper perps balance with what the positions have realized and gained
  const value = 100_000 + state.positions.reduce((sum, p) => sum + p.realized + p.upnl, 0);
  const expected = adlIndex(Number(hype.szi), hype.entry_px, hype.mark_px, value);
  assert.ok(Math.abs(hype.adl_index - expected.index) < 1e-12);
  assert.equal(hype.adl_rank === null, !expected.profit, "a rank only for a position in profit");
  assert.equal(state.reverses.length, 0);
});

test("the ADL rank orders the positions in profit by index, 1 first; one at a loss has an index and no rank", () => {
  const d = desk(11);
  d.open("HYPE", true, 4000);
  d.open("SOL", true, 1500);
  d.open("ETH", false, 2500);
  // HYPE and SOL rise, ETH (a short) too: its short loses
  d.jump("HYPE", 1.03);
  d.jump("SOL", 1.03);
  d.jump("ETH", 1.03);
  d.run(80);
  const rows = d.sim.state().positions;
  const ranked = rows.filter((p) => p.adl_rank !== null).sort((a, b) => a.adl_rank - b.adl_rank);
  assert.deepEqual(ranked.map((p) => p.adl_rank), [1, 2], "two in profit, ranked 1 and 2");
  assert.ok(ranked[0].adl_index > ranked[1].adl_index, "the larger index first");
  const eth = rows.find((p) => p.coin === "ETH");
  assert.equal(eth.adl_rank, null);
  assert.ok(eth.adl_index > 0);
  assert.ok(eth.upnl < 0);
});

// the stress test request

test("stress: the core's own five scenarios, then the ones asked for; the isolated margin is named with its source", () => {
  const d = desk();
  d.open("HYPE", true, 3000);
  d.ok("/api/leverage", { coin: "ETH", leverage: 5, cross: false });
  d.open("ETH", true, 2500);
  const report = d.ok("/api/positions/stress");
  assertFinite(report, "stress");
  assert.deepEqual(report.scenarios.map((s) => s.shock_pct), [-5, -10, -15, -25, 15]);
  const value = 100_000 + d.sim.state().positions.reduce((sum, p) => sum + p.realized + p.upnl, 0);
  assert.ok(Math.abs(report.account_value_usd - value) < 1e-6);
  assert.equal(report.maintenance_rule, "half of the initial margin at the market's maximum leverage");
  const [hype, eth] = [report.positions.find((p) => p.coin === "HYPE"), report.positions.find((p) => p.coin === "ETH")];
  assert.deepEqual([hype.cross, hype.margin, hype.margin_from], [true, null, "cross"]);
  assert.equal(eth.cross, false);
  assert.equal(eth.margin_from, "the notional at entry over the leverage");
  assert.ok(Math.abs(eth.margin - (Number(d.position("ETH").szi) * d.position("ETH").entry_px) / 5) < 1e-6);
  assert.equal(eth.max_leverage, d.sim.byCoin.get("ETH").maxLeverage);
  const first = report.scenarios[0];
  assert.equal(first.positions.length, 2);
  assert.equal(first.positions.find((p) => p.coin === "HYPE").isolated_equity_after_usd, null);
  assert.ok(first.positions.find((p) => p.coin === "ETH").isolated_equity_after_usd > 0);
  // a position's P&L change is its size x mark x move
  const row = d.position("HYPE");
  assert.ok(Math.abs(first.positions.find((p) => p.coin === "HYPE").pnl_change_usd - Number(row.szi) * row.mark_px * -0.05) < 1e-6);
  // scenarios asked for
  const asked = d.ok("/api/positions/stress", { shocks_pct: [-1, 2.5] });
  assert.deepEqual(asked.scenarios.map((s) => s.shock_pct), [-1, 2.5]);
  // a question: no state follows it
  assert.equal(typeof asked.cross_liquidation_shock_pct === "number" || asked.cross_liquidation_shock_pct === null, true);
});

test("stress: a position big enough for the account is liquidated by a big enough move, and the move is the one the lines meet at", () => {
  const d = desk();
  // 8 orders of $250k on BTC: the paper balance is $100k
  for (let i = 0; i < 2; i += 1) d.open("BTC", true, 240_000);
  const row = d.position("BTC");
  assert.ok(row.notional > 400_000, `${row.notional}`);
  const report = d.ok("/api/positions/stress", { shocks_pct: [-5, -60] });
  assert.equal(report.scenarios[1].cross_liquidated, true, "-60% takes the whole account");
  assert.equal(report.scenarios[0].cross_liquidated, false);
  const move = report.cross_liquidation_shock_pct;
  assert.ok(move < 0 && move > -100, `${move}`);
  // at that move equity and maintenance are equal
  const at = d.ok("/api/positions/stress", { shocks_pct: [move] }).scenarios[0];
  assert.ok(Math.abs(at.cross_equity_after_usd - at.cross_maintenance_after_usd) < 1e-4 * at.cross_maintenance_after_usd, `${at.cross_equity_after_usd} against ${at.cross_maintenance_after_usd}`);
});

test("stress: what the core refuses, the sandbox refuses in the same words", () => {
  const d = desk();
  assert.equal(d.refused("/api/positions/stress", { shocks_pct: [] }), "1 to 12 scenarios");
  assert.equal(d.refused("/api/positions/stress", { shocks_pct: Array.from({ length: 13 }, (_, i) => i) }), "1 to 12 scenarios");
  assert.match(d.refused("/api/positions/stress", { shocks_pct: [-100] }), /^-100%: a move of every mark between -100% and \+1000%/);
  assert.match(d.refused("/api/positions/stress", { shocks_pct: [1001] }), /1001%/);
  // no position: an answer with no rows, not an error
  const flat = d.ok("/api/positions/stress");
  assert.deepEqual(flat.positions, []);
  assert.equal(flat.cross_liquidation_shock_pct, null);
  assert.equal(flat.scenarios[0].cross_margin_ratio, null);
  assert.equal(flat.scenarios[0].pnl_change_usd, 0);
});

// the passive chase close

test("chase close: a reduce-only Smart Maker of the share, with its escalation, answered as the core answers", () => {
  const d = desk();
  const before = d.open("HYPE", true, 3000);
  const answer = d.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 0.5 });
  assert.equal(answer.escalate_bps, 30, "the default");
  assert.equal(Number(answer.size), Number((Math.floor((Math.abs(Number(before.szi)) * 0.5) / 0.01 + 1e-9) * 0.01).toFixed(2)), "half, down to the lot");
  const chase = d.sim.state().chases.find((c) => c.id === answer.id);
  assert.ok(chase, "the answer's id is the Smart Maker's");
  assert.equal(chase.reduce_only, true);
  assert.equal(chase.is_buy, false, "closing a long sells");
  assert.equal(chase.total_sz, answer.size);
  // the escalation as asked, and the whole position for 1
  d.ok("/api/cancel-all");
  const whole = d.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 1, escalate_bps: 12 });
  assert.equal(whole.size, before.szi);
  assert.equal(whole.escalate_bps, 12);
});

test("chase close: refused for what the core refuses, and one at a time per market", () => {
  const d = desk();
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 1 }), /^no position on this market$/);
  assert.match(d.refused("/api/positions/chase-close", { coin: "NOPE", fraction: 1 }), /unknown market/);
  d.open("HYPE", true, 3000);
  // the core's close_size: the same words as a market close of a share
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 0 }), /^close between 1% and 100% of the position$/);
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 1.5 }), /^close between 1% and 100% of the position$/);
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 0.5, escalate_bps: 1 }), /2 to 500 bps/);
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 0.5, escalate_bps: 501 }), /2 to 500 bps/);
  d.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 0.5, escalate_bps: 500 });
  assert.match(d.refused("/api/positions/chase-close", { coin: "HYPE", fraction: 0.25 }), /a passive close is working on it/);
  assert.match(d.refused("/api/positions/reverse", { coin: "HYPE" }), /a passive close is working on it/);
  // a part under $10 is refused, as the table's own close refuses it: the core's words, before anything is sent to the exchange
  const small = desk(3);
  small.open("DOGE", true, 12);
  assert.match(small.refused("/api/positions/chase-close", { coin: "DOGE", fraction: 0.25 }), /^25% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share$/);
});

test("chase close: once the book runs against the position the rest goes out as a reduce-only IOC", () => {
  const d = desk(5);
  const before = d.open("HYPE", true, 3000);
  const answer = d.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 1, escalate_bps: 20 });
  // the market falls 1%: far beyond 20 bps against a long
  d.jump("HYPE", 0.99);
  d.run(8);
  const state = d.sim.state();
  const chase = state.chases.find((c) => c.id === answer.id);
  assert.equal(chase.outcome, "canceled");
  assert.match(chase.reason, /^escalated: the book ran 20 bps against the position/);
  assert.equal(d.position("HYPE"), undefined, "everything the chase had not filled went out as an IOC: flat");
  assert.ok(state.exec_log.some((row) => row.kind === "escalate" && /reduce-only IOC/.test(row.detail)));
  assert.ok(state.exec_log.some((row) => row.kind === "ioc" && /reduce-only/.test(row.detail) && /SELL/.test(row.detail)));
  assert.ok(Number(before.szi) > 0);
  // nothing is left working
  assert.equal(d.sim.inspect().running, 0);
});

test("chase close: a book that stays near is not escalated; a close that fills ends it; CANCEL ALL ends it without an IOC", () => {
  const calm = desk(9);
  calm.open("HYPE", true, 2000);
  const answer = calm.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 1, escalate_bps: 500 });
  for (let i = 0; i < 4000 && calm.position("HYPE"); i += 1) calm.run(1);
  assert.equal(calm.position("HYPE"), undefined, "the passive close filled");
  assert.equal(calm.sim.state().chases.find((c) => c.id === answer.id).outcome, "done");
  assert.ok(!calm.sim.state().exec_log.some((row) => row.kind === "escalate"), "no escalation: the book never ran 500 bps");

  const stopped = desk(9);
  const held = stopped.open("HYPE", true, 2000);
  const second = stopped.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 1, escalate_bps: 20 });
  stopped.ok("/api/cancel-all");
  stopped.jump("HYPE", 0.98);
  stopped.run(10);
  assert.equal(stopped.sim.state().chases.find((c) => c.id === second.id).outcome, "canceled");
  assert.equal(stopped.position("HYPE").szi, held.szi, "no escalation after CANCEL ALL: the position is as it was");
  assert.ok(!stopped.sim.state().exec_log.some((row) => row.kind === "escalate"));
  assert.equal(stopped.sim.inspect().running, 0);
});

// Reverse

test("reverse: closes, then opens the other side for the size that was closed, one step at a time", () => {
  const d = desk();
  const before = d.open("HYPE", true, 3000);
  const answer = d.ok("/api/positions/reverse", { coin: "HYPE" });
  assert.deepEqual(answer.stop_carried, false);
  const seen = [];
  for (let i = 0; i < 20; i += 1) {
    d.run(1);
    const reverse = d.sim.state().reverses.find((r) => r.id === answer.id);
    if (seen.at(-1) !== reverse.state) seen.push(reverse.state);
    if (reverse.state === "done") break;
  }
  assert.deepEqual(seen, ["closing", "opening", "done"], "a reverse is working for a moment, then over");
  const reverse = d.sim.state().reverses.find((r) => r.id === answer.id);
  assert.equal(reverse.coin, "HYPE");
  assert.equal(reverse.was_long, true);
  assert.equal(reverse.position_sz, before.szi);
  assert.equal(reverse.closed_sz, before.szi);
  assert.equal(reverse.opened_sz, before.szi);
  assert.equal(reverse.reason, "");
  assert.ok(reverse.events.length >= 3 && reverse.events.every((e) => typeof e.t_ms === "number" && e.text));
  const after = d.position("HYPE");
  assert.equal(after.szi, `-${before.szi}`, "the same size on the other side");
  // two IOCs, both selling, the close reduce-only
  const iocs = d.sim.state().exec_log.filter((row) => row.kind === "ioc" && row.owner === `reverse#${answer.id}`);
  assert.equal(iocs.length, 2);
  assert.ok(iocs.some((row) => /reduce-only/.test(row.detail)) && iocs.every((row) => /SELL/.test(row.detail)));
  // and back
  const again = d.ok("/api/positions/reverse", { coin: "HYPE" });
  d.run(10);
  assert.equal(d.sim.state().reverses.find((r) => r.id === again.id).was_long, false);
  assert.equal(d.position("HYPE").szi, before.szi);
});

test("reverse: Keep stop moves the stop and the take-profit to the new side at the same distances; without it the new position has none", () => {
  const d = desk();
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: -1, max_chase_bps: 500, exchange_stop: { stop_pct: 2, tp_pct: 3 } });
  for (let i = 0; i < 2400 && !d.position("HYPE"); i += 1) d.run(1);
  d.run(200);
  const entry = d.position("HYPE").entry_px;
  const levels = () => Object.fromEntries(d.sim.state().orders.filter((o) => o.tpsl).map((o) => [o.tpsl, Number(o.trigger_px)]));
  assert.ok(levels().sl < entry && levels().tp > entry, "a long's stop under, its take-profit over");
  const answer = d.ok("/api/positions/reverse", { coin: "HYPE", keep_stop: true });
  assert.equal(answer.stop_carried, true);
  d.run(10);
  const reverse = d.sim.state().reverses[0];
  assert.equal(reverse.state, "done");
  assert.equal(reverse.reason, "exchange stop moved to the new side");
  const short = d.position("HYPE");
  assert.ok(Number(short.szi) < 0);
  const moved = levels();
  const pct = (px) => (Math.abs(px - short.entry_px) / short.entry_px) * 100;
  assert.ok(moved.sl > short.entry_px && moved.tp < short.entry_px, "a short's stop over, its take-profit under");
  assert.ok(Math.abs(pct(moved.sl) - 2) < 0.01 && Math.abs(pct(moved.tp) - 3) < 0.01, `${pct(moved.sl)} and ${pct(moved.tp)}`);
  // without Keep stop: reversed again, the stop does not come along
  d.ok("/api/positions/reverse", { coin: "HYPE", keep_stop: false });
  d.run(10);
  assert.equal(d.sim.state().reverses[0].reason, "");
  assert.deepEqual(levels(), {}, "no stop on the new position");
  // Keep stop with no stop to keep says so
  d.ok("/api/positions/reverse", { coin: "HYPE", keep_stop: true });
  d.run(10);
  assert.equal(d.sim.state().reverses[0].reason, "there was no exchange stop to move");
});

test("reverse: what it refuses, one reverse per market, and what CANCEL ALL does to one that has not opened", () => {
  const d = desk();
  assert.match(d.refused("/api/positions/reverse", { coin: "HYPE" }), /^no position on this market$/);
  assert.match(d.refused("/api/positions/reverse", { coin: "@107" }), /spot market/);
  d.open("HYPE", true, 3000);
  assert.match(d.refused("/api/positions/reverse", { coin: "HYPE", slippage_bps: 0 }), /above 0 and at most 500 bps/);
  assert.match(d.refused("/api/positions/reverse", { coin: "HYPE", slippage_bps: 501 }), /above 0 and at most 500 bps/);
  const before = d.position("HYPE");
  const answer = d.ok("/api/positions/reverse", { coin: "HYPE", slippage_bps: 500 });
  assert.match(d.refused("/api/positions/reverse", { coin: "HYPE" }), /a reverse is working on it/);
  // CANCEL ALL before the close went out: nothing is closed, nothing is opened
  assert.equal(d.ok("/api/cancel-all").engines >= 1, true, "the reverse counts among the engines it stopped");
  d.run(20);
  const reverse = d.sim.state().reverses.find((r) => r.id === answer.id);
  assert.equal(reverse.state, "failed");
  assert.equal(reverse.reason, "stopped by CANCEL ALL / FLATTEN ALL");
  assert.equal(reverse.closed_sz, "0");
  assert.equal(d.position("HYPE").szi, before.szi);
  // free again, and a reverse stopped between the close and the open keeps what it closed
  const next = d.ok("/api/positions/reverse", { coin: "HYPE" });
  d.run(3);
  assert.equal(d.sim.state().reverses.find((r) => r.id === next.id).state, "opening");
  d.ok("/api/cancel-all");
  const stopped = d.sim.state().reverses.find((r) => r.id === next.id);
  assert.deepEqual([stopped.state, stopped.closed_sz, stopped.opened_sz], ["failed", before.szi, "0"]);
  assert.equal(d.position("HYPE"), undefined, "the close went out: flat");
});

test("reverse: a size under $10 when the close fills is not reopened, and the result says why", () => {
  const d = desk(3);
  d.open("DOGE", true, 10.5);
  d.jump("DOGE", 0.9);
  const answer = d.ok("/api/positions/reverse", { coin: "DOGE" });
  d.run(20);
  const reverse = d.sim.state().reverses.find((r) => r.id === answer.id);
  assert.equal(reverse.state, "done");
  assert.equal(reverse.opened_sz, "0");
  assert.ok(Number(reverse.closed_sz) > 0);
  assert.match(reverse.reason, /is under the \$10 minimum: not reopened$/);
  assert.equal(d.position("DOGE"), undefined);
});

test("reverse: finished ones are kept for a while, newest first, and the list is bounded", () => {
  const d = desk();
  d.open("HYPE", true, 2000);
  for (let i = 0; i < 12; i += 1) {
    d.ok("/api/positions/reverse", { coin: "HYPE" });
    d.run(10);
  }
  const list = d.sim.state().reverses;
  assert.equal(list.length, 8);
  assert.ok(list.every((r) => r.state === "done"));
  assert.ok(list[0].id > list[1].id, "newest first");
  assertFinite(d.sim.state(), "state");
});

// bulk actions

test("bulk: close losers closes what is below zero, close winners what is above, each as the table's own close", () => {
  const d = desk(21);
  d.open("HYPE", true, 3000);
  d.open("SOL", true, 2000);
  d.open("ETH", false, 2500);
  d.jump("HYPE", 1.02);
  d.jump("SOL", 0.98);
  d.jump("ETH", 1.02);
  d.run(80);
  const rows = Object.fromEntries(d.sim.state().positions.map((p) => [p.coin, p]));
  assert.ok(rows.HYPE.upnl > 0 && rows.SOL.upnl < 0 && rows.ETH.upnl < 0, "a winner and two losers");
  const losers = d.ok("/api/positions/bulk", { action: "close_losers" });
  assert.equal(losers.action, "close losers");
  assert.deepEqual(losers.closed.map((c) => c.coin).sort(), ["ETH", "SOL"]);
  assert.deepEqual(losers.skipped, []);
  const sol = losers.closed.find((c) => c.coin === "SOL");
  assert.equal(sol.name, "SOL");
  assert.ok(sol.upnl < 0);
  assert.equal(sol.result.size, rows.SOL.szi, "the whole position");
  d.run(2);
  assert.deepEqual(d.sim.state().positions.map((p) => p.coin), ["HYPE"], "only the winner is left");
  const winners = d.ok("/api/positions/bulk", { action: "close_winners", maker: true });
  assert.deepEqual(winners.closed.map((c) => c.coin), ["HYPE"]);
  assert.ok(d.sim.state().chases.some((c) => c.coin === "HYPE" && c.reduce_only && !c.outcome), "maker: a reduce-only Smart Maker, not an IOC");
  assert.ok(d.sim.state().exec_log.some((row) => row.kind === "bulk" && /^close winners: 1 position closing as a maker, 0 left alone$/.test(row.detail)));
});

test("bulk: trim closes a share of every position; one whose share is under $10 is left alone with the reason", () => {
  const d = desk(21);
  d.open("HYPE", true, 3000);
  d.open("DOGE", true, 30);
  const hype = d.position("HYPE");
  const trim = d.ok("/api/positions/bulk", { action: "trim", fraction: 0.25 });
  assert.equal(trim.action, "trim 25%");
  assert.deepEqual(trim.closed.map((c) => c.coin), ["HYPE"]);
  assert.equal(Number(trim.closed[0].result.size), Number((Math.floor((Math.abs(Number(hype.szi)) * 0.25) / 0.01 + 1e-9) * 0.01).toFixed(2)));
  assert.equal(trim.skipped.length, 1);
  assert.equal(trim.skipped[0].coin, "DOGE");
  assert.match(trim.skipped[0].why, /^25% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share$/);
  d.run(2);
  assert.ok(Math.abs(Number(d.position("HYPE").szi)) < Math.abs(Number(hype.szi)));
});

test("bulk: a leg of a running pair, a market with a reverse or a passive close working are left alone, and say why", () => {
  const d = desk(21);
  d.ok("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 2000, close_mode: "taker", funding_guard: null });
  for (let i = 0; i < 4000 && !d.position("HYPE"); i += 1) d.run(1);
  d.run(100);
  d.open("ETH", true, 2500);
  d.open("SOL", true, 2000);
  d.ok("/api/positions/reverse", { coin: "ETH" });
  d.ok("/api/positions/chase-close", { coin: "SOL", fraction: 0.5, escalate_bps: 500 });
  const trim = d.ok("/api/positions/bulk", { action: "trim", fraction: 0.5 });
  assert.deepEqual(trim.closed, []);
  const why = Object.fromEntries(trim.skipped.map((s) => [s.coin, s.why]));
  assert.match(why.HYPE, /^a leg of a running pair: closing it alone would unhedge the other leg - close the pair from its card/);
  assert.equal(why.ETH, "a reverse is working on it");
  assert.equal(why.SOL, "a passive close is working on it");
});

test("bulk: what it refuses", () => {
  const d = desk();
  assert.match(d.refused("/api/positions/bulk", { action: "close_everything" }), /close_losers, close_winners or trim/);
  assert.match(d.refused("/api/positions/bulk", { action: "trim" }), /^trim: give the share/);
  assert.match(d.refused("/api/positions/bulk", { action: "trim", fraction: 1 }), /between 0 and 100% of every position/);
  assert.match(d.refused("/api/positions/bulk", { action: "trim", fraction: 0 }), /between 0 and 100%/);
  // with nothing open it answers with nothing in it
  const none = d.ok("/api/positions/bulk", { action: "close_losers" });
  assert.deepEqual([none.closed, none.skipped], [[], []]);
});

// the basket

test("basket: the total split by weight, an IOC on every leg within the slippage cap", () => {
  const d = desk();
  const answer = d.ok("/api/basket", { legs: [{ coin: "ETH", is_buy: true, weight: 2 }, { coin: "BTC", is_buy: false }, { coin: "SOL", is_buy: true, weight: 1 }], total_usd: 4000, slippage_bps: 40 });
  assert.deepEqual(answer.legs.map((l) => [l.coin, l.is_buy, l.usd]), [["ETH", true, 2000], ["BTC", false, 1000], ["SOL", true, 1000]]);
  for (const leg of answer.legs) {
    assert.ok(Number(leg.size) > 0 && leg.limit_px && leg.id === undefined && leg.error === undefined, JSON.stringify(leg));
    assert.equal(leg.name, leg.coin);
  }
  // the limit is the touch moved 40 bps through it
  const eth = d.sim.byCoin.get("ETH");
  assert.ok(Math.abs(Number(answer.legs[0].limit_px) / eth.ask - 1.004) < 2 * eth.tick / eth.ask, `${answer.legs[0].limit_px} against ask ${eth.ask}`);
  const btc = d.sim.byCoin.get("BTC");
  assert.ok(Math.abs(Number(answer.legs[1].limit_px) / btc.bid - 0.996) < 2 * btc.tick / btc.bid);
  d.run(2);
  const state = d.sim.state();
  assert.ok(Number(d.position("ETH").szi) > 0 && Number(d.position("BTC").szi) < 0 && Number(d.position("SOL").szi) > 0, "each leg is a position on its side");
  // each leg is about its share
  for (const [coin, usd] of [["ETH", 2000], ["BTC", 1000], ["SOL", 1000]]) assert.ok(Math.abs(d.position(coin).notional - usd) / usd < 0.02, `${coin}: ${d.position(coin).notional}`);
  assert.ok(state.exec_log.some((row) => row.kind === "basket" && row.detail === "basket of 3 legs, $4000.00 - an IOC on each within 40 bps"));
  assertFinite(state, "state");
});

test("basket: a Smart Maker on every leg, one each", () => {
  const d = desk();
  const answer = d.ok("/api/basket", { legs: [{ coin: "ETH", is_buy: true }, { coin: "SOL", is_buy: false }], total_usd: 2000, maker: true });
  assert.ok(answer.legs.every((l) => Number.isInteger(l.id) && l.limit_px === undefined && l.error === undefined));
  const chases = d.sim.state().chases;
  for (const leg of answer.legs) {
    const chase = chases.find((c) => c.id === leg.id);
    assert.equal(chase.coin, leg.coin);
    assert.equal(chase.is_buy, leg.is_buy);
    assert.equal(chase.total_sz, leg.size);
  }
  assert.ok(d.sim.state().exec_log.some((row) => row.kind === "basket" && /a Smart Maker on each$/.test(row.detail)));
});

test("basket: one refused leg refuses the whole basket, and nothing is sent", () => {
  const d = desk();
  const before = JSON.stringify(d.sim.inspect());
  const legs = (...rest) => rest.map(([coin, is_buy, weight]) => ({ coin, is_buy, weight }));
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true]), total_usd: 1000 }), "a basket has 2 to 6 legs, this one 1");
  assert.equal(d.refused("/api/basket", { legs: legs(...[1, 2, 3, 4, 5, 6, 7].map(() => ["ETH", true])), total_usd: 1000 }), "a basket has 2 to 6 legs, this one 7");
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true], ["ETH", false]), total_usd: 1000 }), "ETH is in the basket twice");
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true, 0], ["BTC", true]), total_usd: 1000 }), "ETH: a weight is a positive number");
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true, -1], ["BTC", true]), total_usd: 1000 }), "ETH: a weight is a positive number");
  assert.match(d.refused("/api/basket", { legs: legs(["ETH", true], ["NOPE", true]), total_usd: 1000 }), /unknown market NOPE/);
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true], ["BTC", true]), total_usd: 0 }), "enter the basket's total in USD");
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true], ["BTC", true]), total_usd: 1000, slippage_bps: 0 }), "the slippage cap is 1 to 500 bps");
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true], ["BTC", true]), total_usd: 1000, slippage_bps: 501 }), "the slippage cap is 1 to 500 bps");
  // the second leg gets $5 of $100: the first would have been fine, and is not sent
  assert.equal(d.refused("/api/basket", { legs: legs(["ETH", true, 19], ["BTC", true, 1]), total_usd: 100 }), "BTC: $5.00 of the basket is below the $10 minimum order");
  // no short on spot: HYPE/USDC is not held
  assert.match(d.refused("/api/basket", { legs: legs(["ETH", true], ["@107", false]), total_usd: 1000 }), /^HYPE\/USDC: 0 free and this leg sells [\d.]+ - there is no short on spot/);
  assert.equal(JSON.stringify(d.sim.inspect()), before, "no order, no position, no fill from a refused basket");
  assert.equal(d.sim.state().positions.length, 0);
});

test("basket: a market-data outage refuses it too, and the spot buys need the USDC", () => {
  const d = desk();
  d.ok("/api/drill/reconnect", {});
  assert.match(d.refused("/api/basket", { legs: [{ coin: "ETH", is_buy: true }, { coin: "BTC", is_buy: true }], total_usd: 1000 }), /market data is stale/);
  const e = desk();
  assert.match(e.refused("/api/basket", { legs: [{ coin: "@107", is_buy: true }, { coin: "ETH", is_buy: true }], total_usd: 40_000 }), /^not enough USDC on spot: \$10000\.00 free, the spot buys of this basket need \$\d+\.\d\d/);
  // within the wallet it goes, spot and perp together
  const spot = e.ok("/api/basket", { legs: [{ coin: "@107", is_buy: true }, { coin: "ETH", is_buy: true }], total_usd: 2000 });
  assert.equal(spot.legs.length, 2);
  e.run(2);
  assert.ok(e.sim.inspect().holdings.HYPE > 0 && e.sim.inspect().positions.ETH > 0);
});

// a limit order moved on the DOM ladder

test("a limit order of the ladder moves to another price: cancel and place post-only, refused where it would cross", () => {
  const d = desk();
  const m = d.sim.byCoin.get("HYPE");
  const px = Number((m.bid - 5 * m.tick).toFixed(m.d));
  d.ok("/api/oneclick/arm", { on: true });
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px, usd: 100 });
  const order = d.sim.state().orders.find((o) => o.coin === "HYPE" && !o.tpsl);
  assert.equal(order.movable, true);
  assert.equal(Number(order.px), px);
  const target = Number((m.bid - 2 * m.tick).toFixed(m.d));
  const moved = d.ok("/api/orders/move", { coin: "HYPE", kind: "limit", px: target, oid: order.oid });
  assert.deepEqual([moved.kind, Number(moved.px), moved.moved], ["limit", target, 1]);
  const orders = d.sim.state().orders.filter((o) => o.coin === "HYPE" && !o.tpsl);
  assert.equal(orders.length, 1, "the old order is gone");
  assert.equal(Number(orders[0].px), target);
  assert.equal(orders[0].sz, order.sz, "with what the old one had left");
  assert.ok(d.sim.state().exec_log.some((row) => row.kind === "modify" && /was /.test(row.detail)));
  // a price that would cross the book is refused and the order stays
  const crossing = d.post("/api/orders/move", { coin: "HYPE", kind: "limit", px: m.ask + m.tick, oid: orders[0].oid });
  assert.equal(crossing.body.ok, false);
  assert.match(crossing.body.error, /a buy limit must stay below the last price/);
  assert.equal(Number(d.sim.state().orders.find((o) => o.coin === "HYPE" && !o.tpsl).px), target);
  // an order that is not there
  assert.match(d.refused("/api/orders/move", { coin: "HYPE", kind: "limit", px: target, oid: 99999 }), /nothing to move/);
  // and the right click on its row cancels it
  assert.deepEqual(d.ok("/api/oneclick/cancel-level", { coin: "HYPE", px: target }), { canceled: 1 });
});

test("the same seed gives the same state with the new fields, and the stream stays finite", () => {
  const play = (seed) => {
    const d = desk(seed);
    d.open("HYPE", true, 3000);
    d.ok("/api/positions/reverse", { coin: "HYPE", keep_stop: true });
    d.run(40);
    const state = d.sim.state();
    assertFinite(state, "state");
    return JSON.stringify([state.positions, state.reverses]);
  };
  assert.equal(play(4), play(4));
  assert.notEqual(play(4), play(5));
  assert.ok(TICK_MS > 0);
});
