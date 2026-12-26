// The sandbox's second desk and its Copy / Lead (src/demo/desks.ts): the rules of a follower's
// desk for a copied order ($10 minimum, closing part reduce-only, the largest order and the largest
// position), the batching of one burst of fills, the sizing by equity share or by ratio, the loss
// limit, and that the desk on screen really feeds the copy. A copy that did nothing says so in its
// events; nothing here is a success that did not happen. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COPY_BATCH_MS, planCopyOrder, SimDesks, splitFill } from "../src/demo/desks.ts";
import { DemoDesk } from "../src/demo/sim.ts";

const SHOWN = "0x0000000000000000000000000000000000000000";
const B1 = "0x00000000000000000000000000000000000000b1";
const B2 = "0x00000000000000000000000000000000000000b2";

const ETH = { coin: "ETH", name: "ETH", spot: false, bid: 1999, ask: 2001, mid: 2000, d: 2, szDecimals: 4, takerBps: 4.5, builderBps: 0.5 };
const SPOT = { coin: "@107", name: "HYPE/USDC", spot: true, bid: 20, ask: 20.02, mid: 20.01, d: 4, szDecimals: 2, takerBps: 7, builderBps: 0 };

const order = (over = {}) => ({ coin: "ETH", isBuy: true, reduceSz: 0, openSz: 0.1, slippageBps: 30, maxOrderUsd: null, maxPositionUsd: null, source: "copy of 0x0000..00a1 BUY 1 ETH x 0.1000 (fill 1)", ...over });

class Refusal extends Error {
  name = "Refusal";
}

/** SimDesks on a desk on screen that the test moves by hand: the clock, the equity, the touch. */
function rig({ maxDesks = 3, equity = 100_000 } = {}) {
  const state = { now: 1_000_000, equity, quotes: { ETH, "@107": SPOT } };
  const host = {
    now: () => state.now,
    refuse: (message) => {
      throw new Refusal(message);
    },
    shown: () => ({ address: SHOWN, name: "Shown desk", shown: true, account: SHOWN, network: "mainnet", exec_mode: "paper", active: 0, account_value: state.equity, upnl: 0, positions: [], ws_connected: true }),
    quote: (coin) => state.quotes[coin] ?? null,
  };
  const desks = new SimDesks(host, [{ name: "Follower one", address: B1, balance: 5_000 }, { name: "Follower two", address: B2, balance: 25_000 }], maxDesks);
  let tid = 0;
  const rigged = {
    state,
    desks,
    advance(ms) {
      state.now += ms;
      desks.step();
    },
    fill(over = {}) {
      desks.onFill({ tid: (tid += 1), coin: "ETH", isBuy: true, sz: 1, startPosition: 0, timeMs: state.now, spot: false, ...over });
    },
    /** the burst is over: the copy has copied it */
    settle() {
      rigged.advance(COPY_BATCH_MS + 1);
    },
    save(followers, over = {}) {
      return desks.copyConfig({ leader: SHOWN, followers, slippage_bps: 30, ...over });
    },
    status: () => desks.copyAnswer().status,
    row: (address) => desks.list().desks.find((row) => row.address === address),
  };
  return rigged;
}

const fixed = (address, value, over = {}) => ({ address, sizing: { mode: "fixed", value }, enabled: true, ...over });
const equityShare = (address, over = {}) => ({ address, sizing: { mode: "equity" }, enabled: true, ...over });

// ---------------------------------------------------------------------------------------------
// what a follower's desk makes of a copied order

test("a fill splits into what it closed and what it opened", () => {
  const split = (isBuy, sz, startPosition) => Object.values(splitFill({ isBuy, sz, startPosition }));
  assert.deepEqual(split(true, 2, 0), [0, 2], "a fresh long");
  assert.deepEqual(split(true, 1, 3), [0, 1], "added to a long");
  assert.deepEqual(split(false, 1, 3), [1, 0], "part of a long closed");
  assert.deepEqual(split(false, 3, 1), [1, 2], "a long flipped to a short");
  assert.deepEqual(split(true, 0.5, -2), [0.5, 0], "part of a short closed");
  assert.deepEqual(split(true, 3, -2), [2, 1], "a short flipped to a long");
});

test("an open is sent as an IOC within the cap, a size under $10 is not sent and says so", () => {
  const plan = planCopyOrder(order({ openSz: 0.1 }), 0, ETH);
  assert.deepEqual([plan.reduce, plan.open, plan.skipped], [0, 0.1, []]);
  assert.equal(plan.limitPx, 2007, "a buy: 30 bps beyond the ask");
  assert.equal(planCopyOrder(order({ isBuy: false }), 0, ETH).limitPx, 1993.0, "a sell: 30 bps under the bid");
  const small = planCopyOrder(order({ openSz: 0.004 }), 0, ETH);
  assert.deepEqual([small.open, small.skipped], [0, ["an open of 0.004 ($8.00) is under the $10 minimum"]]);
  assert.equal(planCopyOrder(order({ openSz: 0.005 }), 0, ETH).open, 0.005, "$10 exactly is enough");
  assert.equal(planCopyOrder(order({ openSz: 0.123456789 }), 0, ETH).open, 0.1234, "rounded down to the lot, never up");
});

test("the closing part only reduces: never more than the follower holds, and a small close that is not the whole position is dropped", () => {
  // the follower is short 0.5: a buy of 0.3 reduces, a buy of 2 only closes the 0.5 it holds
  assert.deepEqual([planCopyOrder(order({ reduceSz: 0.3, openSz: 0 }), -0.5, ETH).reduce], [0.3]);
  assert.equal(planCopyOrder(order({ reduceSz: 2, openSz: 0 }), -0.5, ETH).reduce, 0.5);
  // holding nothing on that side: nothing to reduce, and the opening part still goes
  const flat = planCopyOrder(order({ reduceSz: 0.3, openSz: 0.1 }), 0, ETH);
  assert.deepEqual([flat.reduce, flat.open, flat.skipped], [0, 0.1, ["nothing to reduce: the follower holds no position on that side"]]);
  const wrongSide = planCopyOrder(order({ reduceSz: 0.3, openSz: 0 }), 0.5, ETH);
  assert.equal(wrongSide.reduce, 0, "a buy cannot reduce a long");
  // $8 of a $2000 position is under $10 and not all of it: dropped; the whole of a small position is fine
  const dust = planCopyOrder(order({ reduceSz: 0.004, openSz: 0 }), -1, ETH);
  assert.deepEqual([dust.reduce, dust.skipped], [0, ["a close of 0.004 ($8.00) is under $10 and not the whole position"]]);
  assert.equal(planCopyOrder(order({ reduceSz: 0.004, openSz: 0 }), -0.004, ETH).reduce, 0.004);
});

test("an open is cut to the largest order and the largest position", () => {
  const byOrder = planCopyOrder(order({ openSz: 1, maxOrderUsd: 500 }), 0, ETH);
  assert.deepEqual([byOrder.open, byOrder.skipped], [0.25, ["clipped by the largest order of $500.00: 0.25 instead of 1"]]);
  // the closing part counts against the largest order: $200 of a $500 order is spent on it
  const both = planCopyOrder(order({ reduceSz: 0.1, openSz: 1, maxOrderUsd: 500 }), -0.1, ETH);
  assert.deepEqual([both.reduce, both.open], [0.1, 0.15]);
  // the follower is long 0.1 ($200) and may hold $500: room for 0.15 more
  const byPosition = planCopyOrder(order({ openSz: 1, maxPositionUsd: 500 }), 0.1, ETH);
  assert.deepEqual([byPosition.open, byPosition.skipped], [0.15, ["clipped by the largest position of $500.00: 0.15 instead of 1"]]);
  // a position that is full takes nothing, and the order is left with nothing to send
  const full = planCopyOrder(order({ openSz: 1, maxPositionUsd: 500 }), 0.25, ETH);
  assert.equal(full.open, 0);
  // a cut that leaves under $10 is dropped, with both reasons
  const tiny = planCopyOrder(order({ openSz: 1, maxOrderUsd: 12 }), 0, ETH);
  assert.equal(tiny.open, 0.006, "$12 of ETH, on the lot grid");
  const under = planCopyOrder(order({ openSz: 1, maxOrderUsd: 9 }), 0, ETH);
  assert.equal(under.open, 0);
  assert.match(under.skipped.join(" | "), /clipped by the largest order of \$9\.00: 0\.0045 instead of 1 \| an open of 0\.0045 \(\$9\.00\) is under the \$10 minimum/);
});

test("what a follower's desk refuses outright: a spot market, an empty order, a cap outside 1 to 500 bps", () => {
  assert.throws(() => planCopyOrder(order({ coin: "@107" }), 0, SPOT), /^Error: HYPE\/USDC: spot fills are not copied$/);
  assert.throws(() => planCopyOrder(order({ openSz: 0, reduceSz: 0 }), 0, ETH), /^Error: ETH: nothing to copy$/);
  assert.throws(() => planCopyOrder(order({ openSz: -1 }), 0, ETH), /nothing to copy/);
  assert.throws(() => planCopyOrder(order({ slippageBps: 0 }), 0, ETH), /^Error: the slippage cap of a copied order is 1 to 500 bps$/);
  assert.throws(() => planCopyOrder(order({ slippageBps: 501 }), 0, ETH), /slippage cap/);
});

// ---------------------------------------------------------------------------------------------
// the desks

test("a desk in the background: started in PAPER next to the one on screen, once, within the cap, and not stopped while it is in the copy", () => {
  const r = rig({ maxDesks: 3 });
  assert.deepEqual(r.desks.list().desks.map((row) => [row.name, row.shown]), [["Shown desk", true]]);
  assert.throws(() => r.desks.start({ address: SHOWN }), /^Refusal: that account is the one on screen$/);
  r.desks.start({ address: B1 });
  assert.deepEqual(r.desks.list().desks.map((row) => row.name), ["Shown desk", "Follower one"]);
  const row = r.row(B1);
  assert.deepEqual([row.exec_mode, row.network, row.active, row.account_value, row.upnl, row.positions, row.copy_lead, row.ws_connected], ["paper", "mainnet", 0, 5000, 0, [], false, true]);
  assert.throws(() => r.desks.start({ address: B1 }), /^Refusal: a desk of 0x0000\.\.00b1 runs already$/);
  r.desks.start({ address: B2 });
  assert.equal(r.desks.list().desks.length, 3);
  assert.throws(() => r.desks.start({ address: "0x00000000000000000000000000000000000000c9" }), /^Refusal: at most 3 desks run at once \(each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address\): stop one in the desks list$/, "the cap before the account is looked up, as the core does");
  r.desks.stop({ address: B2 });
  assert.throws(() => r.desks.start({ address: "0x00000000000000000000000000000000000000c9" }), /^Refusal: 0x00000000000000000000000000000000000000c9 is not a saved account$/);
  assert.throws(() => r.desks.stop({ address: B2 }), /^Refusal: no desk of that account runs in the background$/);
  assert.throws(() => r.desks.stop({ address: SHOWN }), /no desk of that account runs in the background/, "the desk on screen is not stopped from the list");
  r.save([fixed(B1, 1)]);
  r.desks.copyStart();
  assert.throws(() => r.desks.stop({ address: B1 }), /^Refusal: that desk takes part in the copy: stop the copy first$/);
  assert.equal(r.desks.list().desks[0].copy_lead, true, "the leader says so in its row");
  assert.deepEqual(r.desks.copyStop(), { stopped: true });
  assert.deepEqual(r.desks.stop({ address: B1 }), { stopped: B1 });
});

test("the copy needs a running desk for the leader and for every follower that is on; a follower that is off may have none", () => {
  const r = rig();
  r.save([fixed(B1, 1), fixed(B2, 1, { enabled: false })]);
  assert.throws(() => r.desks.copyStart(), /^Refusal: no desk of the follower 0x0000\.\.00b1 runs: start it in the background first$/);
  r.desks.start({ address: B1 });
  const status = r.desks.copyStart();
  assert.deepEqual(status.followers.map((f) => f.address), [B1], "the follower that is off and has no desk is not listed");
  assert.equal(status.events[0].text, "copying 0x0000..0000 to 1 follower(s)");
  r.desks.copyStop();
  // a leader that is a background desk needs that desk
  r.desks.copyConfig({ leader: B2, followers: [fixed(B1, 1)] });
  assert.throws(() => r.desks.copyStart(), /^Refusal: no desk of the leader 0x0000\.\.00b2 runs: show it or start it in the background$/);
  assert.equal(r.desks.copyConfig({ leader: B2, followers: [fixed(B1, 1)] }).slippage_bps, 30, "the slippage cap is 30 bps when the settings do not say");
});

test("settings of another shape than the core reads are refused, and what is refused changes nothing", () => {
  const r = rig();
  const kept = r.save([fixed(B1, 1)]);
  for (const body of [{}, { leader: SHOWN }, { leader: SHOWN, followers: [{ address: B1 }] }, { leader: SHOWN, followers: [{ address: B1, sizing: { mode: "fixed" } }] }, { leader: SHOWN, followers: [7] }]) {
    assert.throws(() => r.desks.copyConfig(body), /^Refusal: the copy settings are not in the form the desk reads/, JSON.stringify(body));
  }
  assert.throws(() => r.save([fixed(B1, 0)]), /a fixed multiplier is from 0.01 to 10/);
  assert.deepEqual(r.desks.copyAnswer().config, kept);
});

// ---------------------------------------------------------------------------------------------
// the copy

test("the leader's fills are mirrored at the follower's share of the equity, and one burst of fills is one order", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.save([equityShare(B1)]);
  r.desks.copyStart();
  // three fills of one IOC within a few ms: $5000 of equity over $100000 is a ratio of 0.05
  r.fill({ sz: 4 });
  r.advance(40);
  r.fill({ sz: 4, startPosition: 4 });
  r.advance(40);
  r.fill({ sz: 2, startPosition: 8 });
  assert.equal(r.status().followers[0].copied, 0, "the burst is not over yet");
  r.settle();
  const status = r.status();
  assert.equal(status.fills, 3);
  assert.deepEqual([status.followers[0].copied, status.followers[0].skipped, status.followers[0].failed], [1, 0, 0]);
  assert.equal(status.followers[0].last, 'sent [{"limit_px":"2007","reduce_only":false,"size":"0.5"}]', "10 ETH x 0.05, as one order");
  assert.deepEqual(r.row(B1).positions, [{ coin: "ETH", szi: "0.5", upnl: -0.5 }]);
  assert.equal(status.events[0].kind, "copied");
  assert.equal(status.events[0].follower, B1);
  // the follower's equity moved by the touch and the fee, and the status says where it started
  assert.equal(status.followers[0].equity_start, 5000);
  assert.ok(Math.abs(status.followers[0].equity_now - 5000) < 2, `${status.followers[0].equity_now}`);
  // a fill after a pause is its own order, and the other side starts a new one at once
  r.advance(500);
  r.fill({ sz: 10, isBuy: false, startPosition: 10 });
  r.fill({ sz: 5, isBuy: true, startPosition: 0 });
  r.settle();
  const after = r.status();
  assert.equal(after.followers[0].copied, 3);
  assert.equal(after.fills, 5);
  assert.equal(after.events.filter((event) => event.kind === "copied").length, 4, "the start line and three orders");
  // the share is read at every fill: the follower is a few cents down by now, so its ratio is a hair under 0.05
  const [held] = r.row(B1).positions;
  assert.ok(Math.abs(Number(held.szi) - 0.25) < 0.001, `closed, then 5 x 0.05 bought: ${held.szi}`);
  assert.match(after.followers[0].last, /"reduce_only":false,"size":"0\.2/);
});

test("the closing part of the leader's fill is reduce-only on the follower, the opening part is a new position", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.save([fixed(B1, 0.5)]);
  r.desks.copyStart();
  r.fill({ sz: 4 });
  r.settle();
  assert.deepEqual(r.row(B1).positions.map((p) => p.szi), ["2"]);
  // the leader sells 6 against a long of 4: closes 4, opens a short of 2; the follower closes 2 and opens a short of 1
  r.fill({ sz: 6, isBuy: false, startPosition: 4 });
  r.settle();
  assert.equal(r.status().followers[0].last, 'sent [{"limit_px":"1993","reduce_only":true,"size":"2"},{"limit_px":"1993","reduce_only":false,"size":"1"}]');
  assert.deepEqual(r.row(B1).positions.map((p) => p.szi), ["-1"]);
});

test("a copied order that cannot be sent is skipped with the reason, and the others are not held up", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.desks.start({ address: B2 });
  r.save([fixed(B1, 0.01), fixed(B2, 1)]);
  r.desks.copyStart();
  r.fill({ sz: 0.4 });
  r.settle();
  const [one, two] = r.status().followers;
  assert.deepEqual([one.copied, one.skipped, one.failed], [0, 1, 0]);
  assert.equal(one.last, 'nothing sent: ["an open of 0.004 ($8.00) is under the $10 minimum"]');
  assert.deepEqual([two.copied, two.skipped], [1, 0]);
  assert.deepEqual(r.row(B1).positions, [], "nothing was bought for the first");
  assert.deepEqual(r.row(B2).positions.map((p) => p.szi), ["0.4"]);
  assert.deepEqual(r.status().events.slice(0, 2).map((event) => [event.kind, event.follower]), [["copied", B2], ["skipped", B1]]);
  // a largest order that cuts it to nothing, and a market the desk does not know
  r.desks.copyStop();
  r.save([fixed(B1, 1, { max_order_usd: 5 })]);
  r.desks.copyStart();
  r.fill({ sz: 1 });
  r.settle();
  assert.equal(r.status().followers[0].last, 'nothing sent: ["clipped by the largest order of $5.00: 0.0025 instead of 1","an open of 0.0025 ($5.00) is under the $10 minimum"]');
  r.fill({ coin: "NOPE" });
  r.settle();
  assert.deepEqual(r.status().events[0].kind, "failed");
  assert.equal(r.status().events[0].text, "unknown market NOPE");
  assert.equal(r.status().followers[0].failed, 1);
});

test("without an equity to size by, the order is skipped and says so; a spot fill is noted and not copied", () => {
  const r = rig({ equity: null });
  r.desks.start({ address: B1 });
  r.save([equityShare(B1)]);
  r.desks.copyStart();
  r.fill();
  r.settle();
  assert.equal(r.status().followers[0].last, "the equity of the leader or of this follower is not known yet");
  assert.equal(r.status().followers[0].skipped, 1);
  r.state.equity = 100_000;
  r.fill({ coin: "@107", sz: 5, spot: true });
  r.settle();
  const events = r.status().events;
  assert.deepEqual([events[0].kind, events[0].follower, events[0].text], ["skipped", "", "@107: spot fills are not copied"]);
  assert.equal(r.status().followers[0].skipped, 1, "no follower was asked about it");
  assert.equal(r.status().fills, 2);
});

test("a follower past its loss limit opens nothing more and still closes with the leader; the others go on", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.desks.start({ address: B2 });
  r.save([fixed(B1, 1, { kill_loss_usd: 0.5 }), fixed(B2, 1)]);
  r.desks.copyStart();
  r.fill({ sz: 1 });
  r.settle();
  assert.equal(r.status().followers[0].copied, 1, "the first order goes: nothing was lost yet");
  // bought at the ask of 2001 with the mid at 2000, and the taker fee (a copied order carries no builder code): more than $0.50 down
  r.fill({ sz: 1, startPosition: 1 });
  r.settle();
  const [one, two] = r.status().followers;
  assert.match(one.stopped, /^equity fell \$1\.90 since copying started \(limit \$0\.50\)$/);
  assert.equal(one.copied, 1, "no second order");
  assert.equal(two.copied, 2);
  const stopped = r.status().events.find((event) => event.kind === "stopped");
  assert.deepEqual([stopped.follower, stopped.text], [B1, one.stopped]);
  // it opens nothing more: later entries are not asked of it, and it is not counted as skipped
  r.fill({ sz: 1, startPosition: 2 });
  r.settle();
  assert.deepEqual([r.status().followers[0].copied, r.status().followers[0].skipped, r.status().followers[1].copied], [1, 0, 3]);
  // the leader turns over in one order: the follower's position closes with it, and only that
  r.fill({ sz: 5, isBuy: false, startPosition: 3 });
  r.settle();
  const last = r.status().followers[0];
  assert.equal(last.copied, 2, "the close is copied");
  assert.match(last.last, /"reduce_only":true,"size":"1"/);
  assert.doesNotMatch(last.last, /"reduce_only":false/, "nothing opened on the other side");
});

test("a follower that is switched off is listed as out, and gets nothing", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.desks.start({ address: B2 });
  r.save([fixed(B1, 1), fixed(B2, 1, { enabled: false })]);
  const started = r.desks.copyStart();
  assert.equal(started.followers[1].stopped, "switched off in the settings");
  r.fill();
  r.settle();
  assert.deepEqual(r.row(B2).positions, []);
  assert.equal(r.status().followers[1].copied, 0);
  assert.equal(r.status().events.filter((event) => event.follower === B2).length, 0);
});

test("only a copy that runs and a leader that is on screen see the fills; stopping ends it; the events keep the newest 100", () => {
  const r = rig();
  r.desks.start({ address: B1 });
  r.save([fixed(B1, 1)]);
  r.fill();
  r.settle();
  assert.deepEqual(r.row(B1).positions, [], "no copy yet: a fill of the leader is nobody's business");
  r.desks.copyStart();
  r.fill();
  r.settle();
  assert.equal(r.status().followers[0].copied, 1);
  // 120 orders: the list is capped at 100 and the newest is first
  for (let i = 0; i < 120; i += 1) {
    r.advance(300);
    r.fill({ startPosition: 1 + i });
    r.settle();
  }
  assert.equal(r.status().events.length, 100);
  assert.equal(r.status().followers[0].copied, 121);
  assert.ok(r.status().events[0].t_ms >= r.status().events[99].t_ms);
  assert.deepEqual(r.desks.copyStop(), { stopped: true });
  assert.equal(r.status(), null);
  assert.deepEqual(r.desks.copyStop(), { stopped: false });
  r.fill();
  r.settle();
  assert.equal(r.row(B1).positions[0].szi, "121", "nothing after the stop");
  // a copy whose leader is a desk in the background never sees a fill of the desk on screen
  r.desks.copyConfig({ leader: B1, followers: [fixed(B2, 1)] });
  r.desks.start({ address: B2 });
  r.desks.copyStart();
  r.fill();
  r.settle();
  assert.equal(r.status().fills, 0);
  assert.deepEqual(r.row(B2).positions, []);
});

// ---------------------------------------------------------------------------------------------
// the simulated core with its desks

function core() {
  const sim = new DemoDesk({ seed: 21, now: 1_795_800_000_000, warmupTicks: 400 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const ok = (path, body = {}) => {
    const answer = sim.request("POST", path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, messages, ok, run, get: (path) => sim.request("GET", path).body.data };
}

test("the desk on screen feeds the copy: its own fills reach the follower's desk, which holds them", () => {
  const c = core();
  c.ok("/api/desks/start", { address: B1 });
  c.ok("/api/copy/config", { leader: SHOWN, followers: [fixed(B1, 0.5)], slippage_bps: 50 });
  c.ok("/api/copy/start");
  c.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 2400 && !c.sim.state().chases.every((chase) => chase.outcome); i += 1) c.run(1);
  c.run(8);
  const mine = c.sim.state().positions.find((p) => p.coin === "HYPE");
  assert.ok(mine, "the desk on screen opened a position");
  const rows = c.get("/api/desks").desks;
  const theirs = rows[1].positions.find((p) => p.coin === "HYPE");
  assert.ok(theirs, JSON.stringify(rows[1]));
  assert.ok(Math.abs(Number(theirs.szi) - Number(mine.szi) * 0.5) <= Number(mine.szi) * 0.02, `${theirs.szi} is half of ${mine.szi}`);
  assert.ok(rows[1].account_value < 5_000, "the follower paid the taker fee");
  // closing it on screen closes it there, reduce-only
  c.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  c.run(12);
  assert.deepEqual(c.get("/api/desks").desks[1].positions, []);
  const status = c.get("/api/copy").status;
  assert.ok(status.events.some((event) => event.kind === "copied" && /"reduce_only":true/.test(event.text)));
  assert.ok(status.followers[0].copied >= 2);
});

test("the list is pushed once a second and when it changes; the sandbox lists the accounts that can run a desk, and its own is not one of them", () => {
  const c = core();
  const pushes = () => c.messages.filter((message) => message.t === "desks");
  assert.equal(pushes().length, 1, "the first list comes with the connection");
  c.run(8);
  assert.equal(pushes().length, 2, "then once a second of the simulated clock (8 ticks)");
  c.ok("/api/desks/start", { address: B1 });
  assert.equal(pushes().length, 3, "a start is heard at once");
  assert.equal(pushes().at(-1).desks.length, 2);
  c.ok("/api/desks/stop", { address: B1 });
  assert.equal(pushes().at(-1).desks.length, 1);
  assert.equal(pushes().at(-1).copy, null);
  // saving the settings changes no desk: no push, no new state
  const before = c.messages.length;
  c.ok("/api/copy/config", { leader: SHOWN, followers: [fixed(B1, 1)] });
  assert.equal(c.messages.length, before);
  // the sandbox lists the accounts that can run a desk, and the account on screen is not saved
  const hello = c.messages.find((message) => message.t === "hello");
  assert.deepEqual(hello.accounts.map((account) => account.name), ["Example follower", "Example hedge"]);
  assert.equal(hello.account, null);
  const row = c.get("/api/desks").desks[0];
  assert.deepEqual([row.name, row.address, row.shown, row.network, row.exec_mode], ["Sandbox paper account", SHOWN, true, "mainnet", "paper"]);
  assert.equal(row.account_value, 100_000);
});

test("the on-screen row counts the engines at work and lists the positions it holds", () => {
  const c = core();
  c.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 2000, offset_ticks: 4, max_chase_bps: 500 });
  const busy = c.get("/api/desks").desks[0];
  assert.equal(busy.active, 1);
  assert.deepEqual(busy.positions, []);
  c.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 2000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 2400 && !c.sim.state().chases.every((chase) => chase.outcome); i += 1) c.run(1);
  const row = c.get("/api/desks").desks[0];
  assert.equal(row.positions.length, 1);
  assert.equal(row.positions[0].coin, "ETH");
  assert.ok(Number(row.positions[0].szi) > 0);
  assert.ok(Number.isFinite(row.positions[0].upnl) && Number.isFinite(row.upnl));
});
