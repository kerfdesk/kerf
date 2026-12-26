// The newcomer's second look at Bots (23.12, look-131 part N2): what the screen said that was not so.
//   1. The sandbox's journal showed fills while Position, P&L, Fills, "Filled as maker" and Cost said nothing had happened: the figures
//      of a sandbox bot are now counted from the same made-up events that its journal and Orders in flight show.
//   3. The sample bot refused beside the person's own Paper position: the reason is read from the desk's words for the sample's row,
//      with the press that closes the position and starts.
//   4. A bot made in the sandbox had no checklist ("0 of 6" over nothing): it has the six items of every bot.
//   6. A line of the journal changed its price under an old time: an event keeps what it was first told with. Orders in flight offers
//      every market the bots have orders on (the component; its browser test is v131-bots-n2-visual).
//   7. Activity's choice of lines: fills and refusals first, the orders and cancels a press away.
//   8. The lane of the list names Hyperliquid only when a bot is in Live on a real desk.
// Pure: no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { journalLines, onTheirWay } from "../src/botsLook.ts";
import { activityRows, hiddenLines, LINES_NAME, readLines, refusedRows, shownActivity } from "../src/botsPanels.ts";
import { sampleHeld, sampleHeldLine, sampleHeldPress } from "../src/connectBot.ts";
import { SimBotsDesk } from "../src/demo/botsDesk.ts";

const LOOK = { hideUsd: false, now: 0 };
const refuse = (m, status) => {
  throw Object.assign(new Error(m), { status });
};
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

/** A sandbox desk on a clock and a price the test moves. */
function sandbox(empty, mids = { ETH: 2000, BTC: 60_000, SOL: 150 }) {
  const world = { now: 1_800_000_000_000, mids, held: {} };
  const desk = new SimBotsDesk({ now: () => world.now, mid: (coin) => world.mids[coin] ?? null, position: (coin) => world.held[coin] ?? 0, refuse }, empty);
  const state = () => desk.request("GET", "/api/bots/state", {});
  const row = (id) => state().bots.find((b) => b.id === id);
  /** the page asks once a second while it is open */
  const watch = (seconds, each = () => {}) => {
    for (let s = 0; s < seconds; s += 1) {
      world.now += 1_000;
      each(state());
    }
  };
  return { world, desk, state, row, watch };
}

test("1: the sample bot's Position, P&L, Fills, maker share and Cost are what its fills add up to", () => {
  const { world, desk, row, watch } = sandbox(true);
  const made = desk.request("POST", "/api/bots/sample", {});
  const id = made.bot.id;
  // nothing has happened yet: nothing is claimed
  assert.deepEqual([row(id).state.markets, row(id).state.costs, row(id).state.day.pnl_usd], [[], null, 0]);
  // every fill the page was ever told, by its number: the journal's lines
  const seen = new Map();
  let longAtSomeLook = false;
  watch(120, (state) => {
    const b = state.bots.find((x) => x.id === id);
    for (const p of b.state.flow) if (p.kind === "fill") seen.set(p.seq, p);
    const fills = [...seen.values()].sort((x, y) => x.seq - y.seq);
    // the figures of this look against the fills told up to this look
    const net = fills.reduce((s, p) => s + (p.buy ? 1 : -1) * Number(p.sz), 0);
    const held = Number(b.state.markets[0]?.position ?? 0);
    assert.ok(near(held, net), `the position ${held} is the fills' net ${net}`);
    assert.equal(b.state.costs?.fills ?? 0, fills.length, "Fills is the number of fills in the journal");
    if (held !== 0) {
      longAtSomeLook = true;
      assert.ok(near(b.state.markets[0].position_usd, Math.round(held * world.mids.ETH * 100) / 100), "the position is worth its size at the mid");
      assert.equal(b.state.held.positions.join(), "ETH", "and Stop says it is there");
    }
    // the market drifts while the bot quotes it
    world.mids.ETH = 2000 + Math.round(Math.sin(world.now / 9_000) * 300) / 100;
  });
  const b = row(id);
  const fills = [...seen.values()].sort((x, y) => x.seq - y.seq);
  assert.ok(fills.length >= 8, `the sample was filled ${fills.length} times in two minutes`);
  assert.ok(longAtSomeLook, "between a buy and the sale after it the bot holds a position");
  // a fill that closed tells what it made after its fee; the one before it opened and tells nothing. The day is their sum less the
  // opening fills' fees
  let day = 0;
  let fee = 0;
  let volume = 0;
  let entry = null;
  for (const p of fills) {
    const worth = Number(p.px) * Number(p.sz);
    const paid = worth * 0.00015;
    fee += paid;
    volume += worth;
    assert.equal(p.maker, true);
    if (p.buy) {
      assert.equal(p.pnl, undefined, "a fill that opened made nothing yet");
      entry = Number(p.px);
      day -= paid;
    } else {
      assert.ok(near(p.pnl, (Number(p.px) - entry) * Number(p.sz) - paid, 1e-6), `the close made the price's move less its fee: ${JSON.stringify(p)}`);
      day += p.pnl;
    }
  }
  assert.ok(near(b.state.day.pnl_usd, Math.round(day * 100) / 100, 0.011), `Today ${b.state.day.pnl_usd} is the fills' ${day}`);
  assert.ok(near(b.state.day.fee_usd, Math.round(fee * 100) / 100, 0.011));
  assert.ok(near(b.state.costs.volume_usd, volume, 0.011));
  assert.equal(b.state.costs.maker.volume_usd, b.state.costs.volume_usd, "every fill of the quoter made liquidity");
  assert.equal(b.state.costs.fee_bps, 1.5);
  // the cost after 30 s is known 30 s after the first fill, and is the fee less the markout, as on the desk
  assert.equal(b.state.costs.cost_after_30s_bps, Math.round((b.state.costs.fee_bps - b.state.costs.markout_30s_bps) * 10) / 10);
  // the journal's lines are those fills: one line a fill
  const lines = journalLines(b, LOOK).filter((l) => / filled/.test(l.title));
  assert.ok(lines.length > 0 && lines.every((l) => /^ETH (buy|sell) filled · maker$/.test(l.title)), JSON.stringify(lines.map((l) => l.title)));
});

test("1: the sample's end closes what it holds with a fill, and its Stop does the same", () => {
  const { world, desk, row, watch } = sandbox(true);
  const id = desk.request("POST", "/api/bots/sample", {}).bot.id;
  // to a moment between its buy and the sale after it
  let b = row(id);
  for (let s = 0; s < 60 && Number(b.state.markets[0]?.position ?? 0) === 0; s += 1) {
    world.now += 1_000;
    b = row(id);
  }
  assert.equal(b.state.markets[0].position, "0.02");
  const before = b.state.costs.fills;
  desk.request("POST", `/api/bots/${id}/stop`, { flatten: true, keep_reduce_only: false });
  watch(3);
  b = row(id);
  assert.deepEqual(b.state.markets, [], "flat after its end");
  assert.equal(b.state.costs.fills, before + 1, "the close is a fill of its own");
  // each fill has its receipt in the bot's events, as on the desk: the journal keeps it after the orders around it have gone
  assert.equal(b.state.events.filter((e) => e.event === "fill_receipt").length, before + 1);
  const close = b.state.flow.filter((p) => p.kind === "fill").at(-1);
  assert.deepEqual([close.buy, close.sz, close.maker, typeof close.pnl], [false, "0.02", false, "number"], "a sale at the market that tells what it made");
  assert.equal(b.state.orders.length, 0);
  // and it stays so
  watch(30);
  assert.equal(row(id).state.costs.fills, before + 1);
});

test("1: a seeded bot's figures move with each fill the page is told, from what its row started with", () => {
  const { row, watch } = sandbox(false);
  const start = row(3);
  // what the list starts with is in the row's figures already
  assert.deepEqual([start.state.costs.fills, start.state.day.pnl_usd, start.state.markets[0].position, start.state.markets[0].position_usd], [140, 3.1, "64.0", 4600]);
  assert.equal(start.state.costs.maker.volume_usd, Math.round(540_000 * 0.9));
  const known = new Set(start.state.flow.map((p) => p.seq));
  const fresh = new Map();
  watch(90, (state) => {
    const b = state.bots.find((x) => x.id === 3);
    for (const p of b.state.flow) if (p.kind === "fill" && !known.has(p.seq)) fresh.set(p.seq, p);
    const fills = [...fresh.values()];
    assert.equal(b.state.costs.fills, 140 + fills.length, "Fills grows by the fills told");
    const net = fills.reduce((s, p) => s + (p.buy ? 1 : -1) * Number(p.sz), 0);
    assert.ok(near(Number(b.state.markets[0]?.position ?? 0), 64 + net, 1e-6), "the position moves by their net");
  });
  const end = row(3);
  const fills = [...fresh.values()].sort((x, y) => x.seq - y.seq);
  assert.ok(fills.length >= 10, `${fills.length} fills in a minute and a half`);
  // a fill against the position closed something and tells what it made; one with it opened and tells nothing. Today is their sum less
  // the opening fills' fees
  let pos = 64;
  let day = 3.1;
  let fee = 81;
  let volume = 540_000;
  let closing = 0;
  for (const p of fills) {
    const worth = Number(p.px) * Number(p.sz);
    const paid = worth * (p.maker ? 0.00015 : 0.00045);
    const closes = pos !== 0 && pos > 0 !== p.buy;
    assert.equal(typeof p.pnl === "number", closes, `only a fill that closed tells a result: ${JSON.stringify(p)} at ${pos}`);
    // owner 23.12: a drawn bot's fill is $2,000 to $6,000, and what it made is 5 to 20 bps of what it closed
    assert.ok(worth > 1_900 && worth < 6_000, `a fill of ${Math.round(worth)} dollars: ${JSON.stringify(p)}`);
    if (closes) {
      const bps = (Math.abs(p.pnl) / (Number(p.px) * Math.min(Math.abs(pos), Number(p.sz)))) * 10_000;
      assert.ok(bps > 4.9 && bps < 20.1, `${p.pnl} is ${bps.toFixed(1)} bps of what it closed: ${JSON.stringify(p)}`);
    }
    closing += closes ? 1 : 0;
    day += closes ? p.pnl : -paid;
    fee += paid;
    volume += worth;
    pos = Math.round((pos + (p.buy ? 1 : -1) * Number(p.sz)) * 1e8) / 1e8;
    // a buy is under the mid and a sale over it
    assert.ok(p.buy ? Number(p.px) < 150 : Number(p.px) > 150, JSON.stringify(p));
  }
  assert.ok(closing >= 3 && closing < fills.length, `${closing} of ${fills.length} closed`);
  assert.ok(Math.abs(pos - 64) <= 40, `the position stays within a fill of what the bot had: ${pos}`);
  assert.ok(near(end.state.day.pnl_usd, Math.round(day * 100) / 100, 0.011), `Today ${end.state.day.pnl_usd} against ${day}`);
  assert.ok(near(end.state.day.fee_usd, Math.round(fee * 100) / 100, 0.011));
  assert.ok(near(end.state.costs.volume_usd, Math.round(volume), 1));
  assert.ok(near(end.state.day.all_pnl_usd, Math.round(day * 100) / 100, 0.011), "all time moved by the same sum");
  // the day's line on the row ends at Today
  assert.equal(end.state.spark.at(-1)[1], end.state.day.pnl_usd);
  // a clock that stands still changes nothing: the same look, the same figures
  assert.deepEqual(row(3).state.costs, end.state.costs);
});

test("1: a seeded bot a person stopped sends nothing more and its figures stand", () => {
  const { desk, row, watch } = sandbox(false);
  watch(20);
  desk.request("POST", "/api/bots/2/stop", { flatten: false });
  const at = row(2);
  assert.deepEqual(at.state.orders, [], "its orders are off");
  const stopped = at.state.now_ms;
  watch(60);
  const later = row(2);
  assert.deepEqual([later.state.costs.fills, later.state.day.pnl_usd, later.state.markets], [at.state.costs.fills, at.state.day.pnl_usd, at.state.markets]);
  assert.ok(later.state.flow.every((p) => p.at_ms <= stopped), "and its list has no event after the stop");
  watch(60);
  // the events of before leave the list as they did, and nothing comes after them
  assert.equal(row(2).state.flow.length, 0);
  assert.ok(row(2).state.events.filter((e) => e.event === "fill_receipt").every((e) => e.at_ms <= stopped));
  // Stop and close: flat
  desk.request("POST", "/api/bots/2/resume", {});
  desk.request("POST", "/api/bots/2/stop", { flatten: true });
  assert.deepEqual(row(2).state.markets, []);
});

test("6: an event keeps the price it was first told with while the market moves on", () => {
  const { world, desk, row, watch } = sandbox(true);
  // the newcomer's case: the account holds ETH, so the bot of all markets places on BTC
  world.held = { ETH: 0.03 };
  const id = desk.request("POST", "/api/bots", { name: "bot-1", coins: [] }).bot.id;
  world.now += 10_000;
  const first = row(id);
  assert.deepEqual([first.state.flow.length, first.state.flow[0].coin, first.state.orders[0].coin], [1, "BTC", "BTC"]);
  const told = first.state.flow[0];
  assert.equal(told.px, "59976");
  watch(180, () => {
    world.mids.BTC += 7;
  });
  const later = row(id);
  assert.deepEqual(later.state.flow, [told], "one order, sent once: the line of the journal is the same line");
  assert.equal(later.state.orders[0].px, told.px, "and it rests at the price it was placed at");
  assert.equal(later.state.orders[0].t_ms, told.at_ms);
  // the sample's quotes move with the market, each event at the price of its own moment
  world.held = {};
  const sample = desk.request("POST", "/api/bots/sample", {}).bot.id;
  const pinned = new Map();
  watch(40, (state) => {
    world.mids.ETH += 1.5;
    for (const p of state.bots.find((b) => b.id === sample).state.flow) {
      if (pinned.has(p.seq)) assert.deepEqual(p, pinned.get(p.seq), "an event told once is told the same again");
      else pinned.set(p.seq, p);
    }
  });
  const prices = new Set([...pinned.values()].filter((p) => p.kind === "order" && p.buy).map((p) => p.px));
  assert.ok(prices.size > 5, "the bids were placed at the prices of their moments");
  // a fill is at the price its order rested at
  for (const p of [...pinned.values()].filter((x) => x.kind === "fill")) {
    const order = pinned.get(p.seq - 4 + (p.buy ? 1 : 2));
    if (order) assert.equal(p.px, order.px, "a fill is at its order's price");
  }
});

test("4: a bot made in the sandbox has the six items of every bot's checklist, nothing passed that it has not done", () => {
  const { desk, row } = sandbox(true);
  const mine = desk.request("POST", "/api/bots", { name: "bot-1", coins: [] }).bot.id;
  const sample = desk.request("POST", "/api/bots/sample", {}).bot.id;
  for (const id of [mine, sample]) {
    const list = row(id).checklist;
    assert.equal(list.green, false);
    assert.deepEqual(list.items.map((i) => i.n), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(list.items.filter((i) => i.ok).map((i) => i.n), [4], "no refusal by its limits yet; the rest is to do");
  }
});

test("7: Activity starts with fills and refusals; the orders and cancels the bots sent are a press away and counted", () => {
  const flow = [
    { seq: 1, at_ms: 1_000, kind: "order", coin: "ETH", buy: true, px: "1999", sz: "0.02" },
    { seq: 2, at_ms: 2_000, kind: "cancel", coin: "ETH", buy: true },
    { seq: 3, at_ms: 3_000, kind: "order", coin: "ETH", buy: false, px: "2001", sz: "0.02" },
    { seq: 4, at_ms: 4_000, kind: "fill", coin: "ETH", buy: false, px: "2001", sz: "0.02", maker: true, pnl: 0.03 },
  ];
  const journal = [
    { at_ms: 2_500, kind: "refusal", rule: "max_order", text: "limit max_order: this order is worth $120, above the $50 limit of this bot" },
    { at_ms: 500, kind: "event", rule: "world", text: "moved REPLAY → PAPER" },
    { at_ms: 2_700, kind: "rejected", rule: "exchange", text: "Post only order would have immediately matched" },
  ];
  const bot = { id: 7, name: "quoter-eth", mode: "paper", coins: ["ETH"], limits: {}, journal, state: { events: [], flow, now_ms: 5_000, markets: [], day: {} } };
  const all = activityRows([bot], LOOK);
  // newest first: the fill, the sale's order, the exchange's rejection, KERF's refusal, the cancel, the bid's order, the desk's event
  assert.deepEqual(all.map((r) => r.sent), [false, true, false, false, true, true, false]);
  assert.deepEqual(all.filter((r) => r.sent).map((r) => r.what), ["ETH sell order sent", "cancel sent", "ETH buy order sent"]);
  assert.deepEqual([all[0].what, all[2].what, all[3].refusal, all[6].what], ["ETH sell filled · maker", "rejected, simulated", true, "moved REPLAY → PAPER"]);
  // the order Pause all held back is among the refusals too (it was "rejected by the exchange", and in no count)
  const paused = { ...bot, journal: [{ at_ms: 3_000, kind: "refusal", rule: "pause", text: "bots_paused: PAUSE BOTS holds the bots, no new order until RESUME BOTS" }] };
  assert.deepEqual(refusedRows(activityRows([paused], LOOK)).map((r) => r.what), ["✕ stopped by Pause all · order"]);
  const first = shownActivity(all, readLines(null));
  assert.deepEqual(first.rows.map((r) => r.what), all.filter((r) => !r.sent).map((r) => r.what));
  assert.equal(first.rows.length, 4, "the fill, the refusal, the exchange's rejection and the desk's event");
  assert.equal(first.hidden, 3);
  assert.equal(hiddenLines(3), "3 orders and cancels not shown");
  assert.equal(hiddenLines(1), "1 order or cancel not shown");
  const whole = shownActivity(all, "all");
  assert.deepEqual([whole.rows.length, whole.hidden], [7, 0]);
  // a cancel and what became of it, confirmed, late or not yet known, is no fill and no refusal; a stop of the bot stays
  const cancel = { event: "exit_report", kind: "cancel", orders_canceled: 1 };
  const events = [{ ...cancel, at_ms: 4_100, confirmed: true }, { ...cancel, at_ms: 4_200, confirmed: false }, { event: "exit_report", kind: "exit", at_ms: 4_400, confirmed: true, orders_canceled: 1 }];
  const quoting = activityRows([{ ...bot, journal: [{ at_ms: 4_300, kind: "late", rule: "cancel", text: "already filled" }], state: { ...bot.state, events, flow: [] } }], LOOK);
  assert.deepEqual(quoting.map((r) => r.what), ["stopped · confirmed, simulated", "cancel came late", "cancel not confirmed yet", "cancel · confirmed, simulated"]);
  assert.deepEqual(shownActivity(quoting, "fills").rows.map((r) => r.what), ["stopped · confirmed, simulated"]);
  assert.equal(shownActivity(quoting, "fills").hidden, 3);
  // what is kept: the choice a person made; anything else is the start
  assert.deepEqual([readLines("all"), readLines("fills"), readLines("x"), readLines(undefined)], ["all", "fills", "fills", "fills"]);
  assert.deepEqual(LINES_NAME, { fills: "Fills and refusals", all: "Everything" });
  // the bot's own journal on its card is whole as before: the choice is the common log's
  assert.equal(journalLines(bot, LOOK).filter((l) => l.sent).length, 3);
});

test("3: the sample's refusal beside a person's position is a sentence for its row, with the press that sets it right", () => {
  const words = "the PAPER account is long 0.0299 ETH, and that is not the sample bot's: a bot opens nothing beside it. Close that position, then start the sample";
  const held = sampleHeld(new Error(words));
  assert.deepEqual(held, { side: "long", size: "0.0299", coin: "ETH" });
  assert.equal(sampleHeldLine(held), "Not started: you are long 0.0299 ETH in Paper, and a bot opens nothing beside your position.");
  assert.equal(sampleHeldLine(held, true), "Not started: you are long ETH in Paper, and a bot opens nothing beside your position.", "no size when the amounts are hidden");
  assert.equal(sampleHeldPress(held), "Close ETH and start");
  assert.deepEqual(sampleHeld(new Error(words.replace("long 0.0299", "short 2"))), { side: "short", size: "2", coin: "ETH" });
  // another refusal stays the desk's own words at the foot
  for (const other of ["the automation API is off: switch it on in Setup -> Extensions & API first", "grid-eth trades ETH in PAPER already, and a market is one bot's: the sample bot runs when no PAPER bot has ETH", ""]) assert.equal(sampleHeld(new Error(other)), null);
  assert.equal(sampleHeld(null), null);
  // the sandbox refuses in the desk's words, so the page reads the same thing from both
  const { world, desk } = sandbox(true);
  world.held = { ETH: -0.5 };
  assert.throws(
    () => desk.request("POST", "/api/bots/sample", {}),
    (e) => e.status === 409 && sampleHeld(e)?.side === "short" && sampleHeld(e).size === "0.5" && sampleHeld(e).coin === "ETH",
  );
  world.held = {};
  assert.equal(desk.request("POST", "/api/bots/sample", {}).coin, "ETH", "with the position closed it starts");
});

test("8: the lane of the list names Hyperliquid only for a bot in Live on a real desk", () => {
  assert.equal(onTheirWay([{ mode: "paper" }, { mode: "live" }], false), "Orders on their way to Hyperliquid");
  assert.equal(onTheirWay([{ mode: "paper" }, { mode: "replay" }], false), "Orders on their way, simulated");
  assert.equal(onTheirWay([], false), "Orders on their way, simulated");
  // the sandbox's bots are made up, the one marked Live too
  assert.equal(onTheirWay([{ mode: "live" }], true), "Orders on their way, simulated");
});

test("1: a fill stays in the bot's journal by its receipt after the orders around it have gone, and a new run of the sample has new numbers", () => {
  const { world, desk, row, watch } = sandbox(true);
  const id = desk.request("POST", "/api/bots/sample", {}).bot.id;
  watch(100);
  const b = row(id);
  const receipts = b.state.events.filter((e) => e.event === "fill_receipt");
  assert.equal(receipts.length, b.state.costs.fills, "every fill counted has its receipt");
  assert.ok(receipts.length >= 7);
  // the list itself is the last rounds only, as before: the tape of Orders in flight has the fills of now
  assert.ok(b.state.flow.filter((p) => p.kind === "fill").length <= 2);
  // the journal has one line a fill: a fill still in the list is told by its receipt, not twice
  const lines = journalLines(b, LOOK, 500).filter((l) => / filled/.test(l.title));
  assert.equal(lines.length, receipts.length);
  assert.ok(lines.every((l) => /^ETH (buy|sell) filled · maker$/.test(l.title) && /^0\.02 · oid \d+ · fee\u00a01\.5\u00a0bps$/.test(l.sub)), JSON.stringify(lines[0]));
  // Activity has them with their prices, newest first
  const rows = activityRows([b], LOOK).filter((r) => !r.sent);
  assert.equal(rows.length, receipts.length);
  assert.ok(rows.every((r) => Number(r.price) > 1990 && Number(r.price) < 2010), JSON.stringify(rows[0]));
  // its ten minutes end; started again, its events are numbered after the last run's: the page takes an event with an old number for old
  world.now += 600_000;
  const ended = row(id);
  const last = Math.max(...ended.state.flow.map((p) => p.seq));
  assert.equal(desk.request("POST", "/api/bots/sample", {}).bot.id, id, "the same bot again");
  watch(20);
  const again = row(id).state.flow.filter((p) => p.at_ms > ended.state.now_ms);
  assert.ok(again.length > 0 && again.every((p) => p.seq > last), "a new run's events come after the last run's");
});

// The live pass of RC10 (23.12, the sample bot in Paper): the buy of 19:47:45 stood at 19:47:50 in Activity, over the "stopped by a person" of
// 19:47:48, because the desk writes the receipt with the 5 s markout. The figures below are that desk's own.
test("a fill stands at the time it was made, not at its receipt's: nothing is drawn over a Stop that came after it", () => {
  const { desk, row } = sandbox(true);
  const id = desk.request("POST", "/api/bots", { name: "bot-1", coins: ["ETH"] }).bot.id;
  const b = row(id);
  const made = 1_798_055_265_263;
  const receipt = { event: "fill_receipt", coin: "ETH", side: "B", px: 1514.8, sz: 0.033, oid: 1092, tid: 29, liquidity: "maker", fee_bps: 1.5, time: made, markout_30s_bps: null };
  const events = [
    { at_ms: made + 2_893, event: "stopped", by: "a person", flatten: false, keep_reduce_only: true },
    { ...receipt, at_ms: made + 5_014 },
    { ...receipt, at_ms: made + 30_008, markout_30s_bps: -0.4 },
  ];
  const lines = (list) => journalLines({ ...b, journal: [], chaos_journal: [], state: { ...b.state, flow: [], events: list } }, LOOK, 50).map((l) => [l.at - made, l.title]);
  assert.deepEqual(lines(events), [[2_893, "stopped by a person"], [0, "ETH buy filled · maker"]]);
  // a receipt of an exchange whose clock is ahead of this computer stands where it was written, never in the future
  assert.deepEqual(lines([{ ...receipt, at_ms: made - 200 }]), [[-200, "ETH buy filled · maker"]]);
});
