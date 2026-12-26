// The cells and the scope of the BOTS screen read sums the way the core sends them: decimal strings for a position, a day under $10
// with its cents, a limit in $, and in share mode a limit as "set" with no dots.
import assert from "node:assert/strict";
import { test } from "node:test";
import { atWork, cells, clientWord, deskNow, flightMarket, foldRoutine, steadyOrder, gateTiles, journalLines, readsText, scope, shareFigures } from "../src/botsLook.ts";

const row = (over = {}) => ({
  id: 1, name: "mm", mode: "paper", coins: ["ETH"], max_order_usd: 15, max_leverage: 0,
  limits: { max_position_usd: 200, max_total_usd: 0, max_day_loss_usd: 50, day_loss: "cancel", silence_s: 60, silence: "close" },
  state: {
    markets: [{ coin: "ETH", position: "-0.056", position_usd: "-87.276", worst_usd: "87.276", buys: "0", sells: "0", outside: "0", held: false }],
    day: { pnl_usd: -0.0283, all_pnl_usd: -0.0283, fee_usd: 0.03, funding_usd: 0, lost_usd: 0.0283, stopped: false },
    costs: { volume_usd: 236.7, cost_after_30s_bps: 2.67, maker: { volume_usd: 236.7 }, taker: { volume_usd: 0 } },
    orders_min: 14,
  },
  ...over,
});
const look = { hideUsd: false, now: Date.now() };

test("a position the core sends as a decimal string reads in $, and a day under $10 keeps its cents", () => {
  const c = cells(row(), "on line", look);
  assert.equal(c.position, "−$87");
  assert.equal(c.pnl, "−$0.03");
  assert.equal(c.maker, "100%");
});

test("a cost a hair below nothing is 0.0, without a minus; one that rounds to a figure keeps it", () => {
  const cost = (bps) => cells(row({ state: { ...row().state, costs: { ...row().state.costs, cost_after_30s_bps: bps } } }), "on line", look).cost;
  assert.equal(cost(-0.03), "0.0");
  assert.equal(cost(-0.06), "-0.1");
  assert.equal(cost(2.67), "2.7");
});

test("a limit reads in $; in share mode it reads set, never dots or the word hidden", () => {
  const plain = Object.fromEntries(scope(row(), look).map((l) => [l.k, l.v]));
  assert.equal(plain["max order"], "$15");
  assert.equal(plain["max position"], "$200");
  assert.match(plain["day loss"], /^\$50 → /);
  // a limit under a dollar is its cents, on the card and in the journal (it read "$1 → close" and "lost 0.5104080192378717 of 0.5")
  const small = row({ limits: { ...row().limits, max_day_loss_usd: 0.5 } });
  assert.match(scope(small, look).find((l) => l.k === "day loss").v, /^\$0\.50 → /);
  const events = [{ event: "day_loss", at_ms: Date.now(), lost_usd: 0.5104080192378717, limit_usd: 0.5, day_pnl_usd: -0.51 }];
  assert.equal(journalLines({ ...small, journal: [], state: { ...row().state, flow: [], events } }, look)[0].sub, "lost $0.51 · limit $0.50");
  const shared = scope(row(), { ...look, hideUsd: true }).map((l) => l.v).join(" ");
  assert.doesNotMatch(shared, /•|hidden|\$\d/);
  assert.match(shared, /\bset\b/);
});

test("the exchange's own no to an order is not a refusal of KERF: rejected by the exchange, in a few words", () => {
  const journal = [
    { at_ms: 2, kind: "rejected", rule: "exchange", text: "Post only order would have immediately matched, bbo was 66.4@66.41." },
    { at_ms: 1, kind: "refusal", rule: "markets", text: "limit markets: ETH is not in the markets of this bot (BTC)" },
  ];
  const of = (mode) => journalLines({ ...row({ mode }), journal, state: { ...row().state, flow: [], events: [] } }, look);
  const lines = of("live");
  const rejected = lines.find((l) => l.title === "rejected by the exchange");
  assert.ok(rejected, JSON.stringify(lines));
  assert.equal(rejected.sub, "post-only would cross (book 66.4 / 66.41)");
  assert.ok(lines.some((l) => /refused · ETH order/.test(l.title)));
  // in Paper and Replay the desk's simulator plays the exchange, and the line says so (a newcomer read "the exchange" beside "nothing
  // reaches Hyperliquid")
  for (const mode of ["paper", "replay"]) assert.deepEqual(of(mode).map((l) => l.title).filter((t) => /^rejected/.test(t)), ["rejected, simulated"], mode);
});

test("the desk's own no that is no limit is a refusal with its words and no rule's name (an order it could not read, KERF closing)", () => {
  const journal = [
    { at_ms: 2, kind: "refusal", rule: "refused", text: "KERF is closing: nothing new is sent" },
    { at_ms: 1, kind: "refusal", rule: "max_order", text: "limit max_order: this order is worth $45.00, above the $20.00 limit of this bot" },
  ];
  const lines = journalLines({ ...row(), journal, state: { ...row().state, flow: [], events: [] } }, look);
  assert.deepEqual(lines.map((l) => [l.title, l.sub]), [
    ["✕ refused · order", "never sent · KERF is closing: nothing new is sent"],
    ["✕ refused · order · rule “max order”", "never sent · this order is worth $45.00, above the $20.00 limit of this bot"],
  ]);
});

test("the order Pause all held back is the desk's own no, by its name; what Pause all took off is told as that, not as a stop", () => {
  const journal = [{ at_ms: 4, kind: "refusal", rule: "pause", text: "bots_paused: PAUSE BOTS holds the bots, no new order until RESUME BOTS" }];
  const events = [
    { at_ms: 2, event: "taken_off", why: "pause", closes: false },
    { at_ms: 3, event: "exit_report", kind: "exit", confirmed: true, flatten: false, keep_reduce_only: true, orders_canceled: 1 },
    { at_ms: 1, event: "taken_off", why: "silence", closes: true },
  ];
  const lines = journalLines({ ...row(), journal, state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(lines.map((l) => [l.at, l.title, l.sub]), [
    [4, "✕ stopped by Pause all · order", "never sent · no new order until Resume all"],
    [3, "entries taken off · confirmed, simulated", "1 order canceled · stops and exits stay"],
    [2, "held by Pause all", "its resting entries are taken off · stops and exits stay"],
    [1, "taken off the market", "silence"],
  ]);
});

test("a stop kept over a restart and a close the exchange refused are lines of the journal in the desk's words", () => {
  const events = [
    { at_ms: 3, event: "close_refused", coin: "ETH", szi: "0.4", account: "0", counted: false, text: "ema: the exchange refused the closing order as one that would increase the position, and the account holds nothing there: the bot's count is set to nothing" },
    { at_ms: 2, event: "stopped", by: "a person", before_restart: true },
    { at_ms: 1, event: "stopped", by: "a person", flatten: false },
  ];
  const lines = journalLines({ ...row(), journal: [], state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(lines.map((l) => [l.title, l.sub, l.ink]), [
    ["✕ close refused · ETH", events[0].text, "amber"],
    ["stopped by a person before the restart", "still stopped · Resume lets it trade again", "fg"],
    ["stopped by a person", "orders canceled", "fg"],
  ]);
});

test("the journal says what Chaos threw in and how the bot met it", () => {
  const chaos_journal = [
    { at_ms: 9, situation: "info429", world: "paper", ok: true, what: "asked again 1.4 s after the 429" },
    { at_ms: 5, situation: "info429", world: "paper" },
    { at_ms: 4, situation: "drop", world: "paper", ok: false, what: "not subscribed again within 30 s of the drop" },
    { at_ms: 3, situation: "drop", world: "paper" },
  ];
  const lines = journalLines({ ...row(), journal: [], chaos_journal, state: { ...row().state, flow: [], events: [] } }, look);
  assert.deepEqual(lines.map((l) => [l.title, l.sub, l.ink]), [
    ["✓ passed · 429 on a read", "asked again 1.4 s after the 429", "lime"],
    ["Chaos: a read was answered 429", "", "sky"],
    ["✕ failed · dropped socket", "not subscribed again within 30 s of the drop", "amber"],
    ["Chaos: the bot's sockets were dropped", "", "sky"],
  ]);
});

test("a bot's own cancel is not told as a stop; a stop says how many orders, in the singular too", () => {
  const events = [
    { at_ms: 3, event: "exit_report", kind: "cancel", confirmed: true, orders: 1, orders_canceled: 1 },
    { at_ms: 2, event: "exit_report", kind: "exit", confirmed: true, flatten: true, orders_canceled: 1 },
  ];
  const lines = journalLines({ ...row({ mode: "live" }), journal: [], state: { ...row().state, flow: [], events } }, look);
  const cancel = lines.find((l) => l.at === 3);
  const stop = lines.find((l) => l.at === 2);
  assert.equal(cancel.title, "cancel · confirmed by the exchange");
  assert.equal(cancel.sub, "1 order canceled");
  assert.equal(stop.title, "stopped · confirmed by the exchange");
  assert.equal(stop.sub, "1 order canceled, position closed · nothing left");
  // a bot in Paper: the simulator confirmed it, and the line does not name the exchange
  const paper = journalLines({ ...row(), journal: [], state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(paper.map((l) => l.title), ["cancel · confirmed, simulated", "stopped · confirmed, simulated"]);
});

test("a stop the exchange has not confirmed says what is still there, never that the position is closed (LEDGER 101)", () => {
  const exit = (left, over = {}) => ({ at_ms: 2, event: "exit_report", kind: "exit", confirmed: false, flatten: true, keep_reduce_only: false, orders_canceled: 0, left: { orders: 0, positions: [], spot: [], ...left }, ...over });
  const said = (event) => journalLines({ ...row({ mode: "live" }), journal: [], state: { ...row().state, flow: [], events: [event] } }, look)[0];
  const line = said(exit({ orders: 1, positions: [{ coin: "BTC", szi: "0.02" }] }));
  assert.equal(line.title, "stop not confirmed yet");
  assert.equal(line.ink, "amber");
  assert.equal(line.sub, "0 orders canceled · 1 order still rests · position still open on BTC");
  assert.equal(said(exit({ spot: [{ coin: "HYPE/USDC", szi: "3" }] }, { orders_canceled: 2 })).sub, "2 orders canceled · spot tokens still held: HYPE/USDC");
  // the desk's report of before says no `left`: the line promises nothing
  assert.equal(said(exit({}, { left: undefined })).sub, "0 orders canceled");
});

test("a cancel after the fill is a dim line, cancel came late, never rejected", () => {
  const journal = [{ at_ms: 5, kind: "late", rule: "exchange", text: "Order was never placed, already canceled, or filled. asset=0" }];
  const lines = journalLines({ ...row(), journal, state: { ...row().state, flow: [], events: [] } }, look);
  const late = lines.find((l) => l.at === 5);
  assert.deepEqual({ ink: late.ink, title: late.title, sub: late.sub }, { ink: "dim", title: "cancel came late", sub: "the order was already filled or canceled" });
  assert.ok(!lines.some((l) => /rejected/.test(l.title)));
});

test("Connect a bot: the Freqtrade change parses as JSON, and with the token shown short no line is longer than the card", async () => {
  const { changeText, clientChange } = await import("../src/connectBot.ts");
  const url = "http://127.0.0.1:8787/hl/0123456789abcdef0123456789abcdef";
  const plus = clientChange("freqtrade", url).filter((l) => l.mark === "+").map((l) => l.text);
  const parsed = JSON.parse(`{${plus.join("\n")}}`);
  assert.equal(parsed.api.public, url);
  assert.equal(parsed.api.private, url);
  assert.equal(parsed.api.ws.public, "ws://127.0.0.1:8787/hl/0123456789abcdef0123456789abcdef/ws");
  const short = (t) => t.split("0123456789abcdef0123456789abcdef").join("0123…cdef");
  // the card holds about 64 characters of a line ("+ " included): the longest is the Freqtrade socket's (bots-visual measures every tab)
  for (const kind of ["freqtrade", "ccxt", "sdk", "ts", "other"])
    for (const l of clientChange(kind, url)) assert.ok((l.mark === "#" ? 0 : 2) + short(l.text).length <= 66, `${kind}: ${short(l.text)}`);
  // LEDGER 123: no line of a change stands for something left out ("ccxt.hyperliquid({...})" was the CCXT tab's first line, 9fe069b; the tab makes the exchange in full now):
  // what is shown is what is copied, and three dots are no code
  for (const kind of ["freqtrade", "ccxt", "sdk", "ts", "other"])
    for (const l of clientChange(kind, url)) assert.doesNotMatch(l.text, /\.\.\.|\u2026/, `${kind}: ${l.text}`);
  // what CCXT's and the TS SDK's lines copy is code that runs: a dict and two transports
  const code = (kind) => changeText(clientChange(kind, url));
  const made = `ex = ccxt.hyperliquid({\n    "walletAddress": "0x" + "0" * 39 + "1",\n    "privateKey": "0x" + "0" * 63 + "1",\n    "options": {"fetchMarkets": {"types": ["swap"]}}})\n`;
  assert.equal(code("ccxt"), `${made}ex.urls["api"] = {\n    "public": "${url}",\n    "private": "${url}"}`);
  assert.equal(code("ts"), `new HttpTransport({\n  apiUrl: "${url}" })\nnew WebSocketTransport({\n  url: "ws://127.0.0.1:8787/hl/0123456789abcdef0123456789abcdef/ws" })`);
});

test("a stop and close with no order to take off says position closed, never 0 orders canceled", () => {
  const events = [{ at_ms: 2, event: "exit_report", kind: "exit", confirmed: true, flatten: true, orders_canceled: 0 }];
  const lines = journalLines({ ...row(), journal: [], state: { ...row().state, flow: [], events } }, look);
  assert.equal(lines.find((l) => l.at === 2).sub, "position closed · nothing left");
});

test("the routine requests the door ignored are one grey line, folded by default, in the place of the newest of them (owner 20.12)", () => {
  const journal = [
    { at_ms: 100, kind: "info", rule: "ignored", text: "approveBuilderFee ignored: KERF keeps the key · not counted as a refusal" },
    { at_ms: 200, kind: "info", rule: "ignored", text: "setReferrer ignored: KERF keeps the key · not counted as a refusal" },
    { at_ms: 300, kind: "event", rule: "world", text: "moved to LIVE · checklist 1 of 6 (advice)" },
  ];
  const lines = journalLines({ ...row(), journal, state: { ...row().state, flow: [], events: [] } }, look);
  const shut = foldRoutine(lines, false);
  assert.deepEqual(shut.map((l) => l.title), ["moved to LIVE · checklist 1 of 6 (advice)", "2 routine requests ignored"]);
  assert.deepEqual(shut[1].fold, { n: 2, open: false });
  const open = foldRoutine(lines, true);
  assert.deepEqual(open.map((l) => l.title), ["moved to LIVE · checklist 1 of 6 (advice)", "2 routine requests ignored", "setReferrer ignored", "approveBuilderFee ignored"]);
  assert.equal(foldRoutine(lines.filter((l) => !l.routine), false).length, 1);
});

test("(RC7 «A») the bot's reads by way: the card's line and the IP WEIGHT tile's note count the socket and REST apart", () => {
  assert.equal(readsText(undefined), "stream 0 · REST 0");
  assert.equal(readsText({ stream: 1200, rest: 4, endpoint: 0 }), "stream 1,200 · REST 4");
  assert.equal(readsText({ stream: 3, rest: 1, endpoint: 2 }), "stream 3 · REST 1 · endpoint 2");
  const reads = (stream, rest) => ({ all: { stream, rest, endpoint: 0 }, minute: { stream, rest, endpoint: 0 }, by_kind: [] });
  const tiles = gateTiles([row({ reads: reads(10, 1) }), row({ id: 2, reads: reads(5, 2) })], undefined, { weight_60s: 300, weight_cap: 1200 });
  const weight = tiles.find((t) => t.key === "weight");
  // a number stays with its word when the note wraps: a no-break space between them
  assert.match(weight.note, /\nbot reads\/min stream\u00a015 · REST\u00a03$/);
  const withNode = gateTiles([], undefined, { weight_60s: 0, weight_cap: 1200, endpoints: [{ host: "node.lan:3001", used_60s: 120, budget: 600 }] });
  assert.match(withNode.find((t) => t.key === "weight").note, /\nnode.lan:3001 120 \/ 600$/, "a read endpoint is a line of its own");
  assert.match(weight.note, /^desk reserve /);
});

test("the cost of the bots with a fill and no figure yet is not said to be of no fills", () => {
  const cost = (costs) => gateTiles([row({ state: { ...row().state, costs } })], undefined, undefined).find((t) => t.key === "cost");
  const said = (costs) => { const t = cost(costs); return [t.value, t.note]; };
  assert.deepEqual(said({ fills: 2, volume_usd: 100, cost_after_30s_bps: null }), ["not yet", "known 30 s after a fill"]);
  assert.deepEqual(said({ fills: 0, volume_usd: 0, cost_after_30s_bps: null }), ["no fills", "no market orders"]);
  assert.equal(cost({ fills: 2, volume_usd: 100, cost_after_30s_bps: 2.67 }).value, "2.7 bps");
});

test("a gateway with no traffic or a figure not measured says it in words in every tile value and note, never a dash", () => {
  const nothing = { overhead_p50_us: null, overhead_p95_us: null, upstream_p50_ms: null, upstream_p95_ms: null, waits_p95_ms: null, waits: 0, requests: 0 };
  for (const door of [undefined, {}, nothing]) {
    const tiles = gateTiles([row()], door, { weight_60s: 72, weight_cap: 1200, hits: 0 });
    for (const t of tiles) assert.doesNotMatch(`${t.value} ${t.note}`, /[—–…]|\s-\s/, `${t.key}: ${t.value} / ${t.note}`);
    const by = Object.fromEntries(tiles.map((t) => [t.key, t]));
    assert.deepEqual([by.overhead.value, by.overhead.note, by.overhead.bar], ["no traffic", "not measured yet", 0]);
    // the round trip's note has a second line that says whose answers it timed (no bot in Live: KERF's own, in Paper)
    assert.deepEqual([by.trip.value, by.trip.note.split("\n")[0], by.trip.bar], ["no traffic", "not measured yet", 0]);
    assert.match(by.trip.note.split("\n")[1] ?? "", /^KERF's own answers to orders and cancels in Paper and Replay: no bot is in Live/);
    assert.deepEqual([by["429"].value, by["429"].note], ["0", "no door waits yet"]);
  }
  // a figure the door did measure is still shown, and a p95 it has not got yet is a word beside a p50 it has
  const half = gateTiles([row()], { overhead_p50_us: 820, overhead_p95_us: null, upstream_p50_ms: 274, upstream_p95_ms: 410, waits_p95_ms: 160 }, undefined);
  const by = Object.fromEntries(half.map((t) => [t.key, t]));
  assert.deepEqual([by.overhead.value, by.overhead.note], ["0.82 ms", "not measured yet"]);
  assert.deepEqual([by.trip.value, by.trip.note.split("\n")[0]], ["274 ms", "p95 410 ms"]);
  assert.equal(by["429"].note, "door waits p95 160 ms");
  // a bot with no cost yet in share mode: the card's tile says none, not a dash
  assert.equal(shareFigures(row({ state: { ...row().state, costs: undefined } })).cost, "none");
});

test("the bots screen reads the server's times against the desk's clock, not the browser's (film v4: a clock minutes off said 0 filled, last min)", () => {
  const row = (now_ms) => ({ id: 1, name: "a", state: now_ms === null ? undefined : { now_ms } });
  // the browser's clock 150 s ahead of the desk: the snapshot came at page time 1_000_150_000, its server time 1_000_000_000
  const at = 1_000_150_000;
  assert.equal(deskNow([row(1_000_000_000), row(999_999_000)], at, at + 2_000), 1_000_002_000, "the newest server time, moved on by the page's 2 s since");
  assert.equal(deskNow([row(1_000_000_000)], at, at - 5), 1_000_000_000, "never back before the snapshot");
  assert.equal(deskNow([row(null)], at, at + 2_000), at + 2_000, "no server time: the page's");
  assert.equal(deskNow([], 0, 42), 42);
  // what it changes: a request 1.5 s before the snapshot is 1.5 s old, not 151.5 s
  const look = { hideUsd: false, now: deskNow([row(1_000_000_000)], at, at) };
  assert.equal(look.now - 999_998_500, 1_500);
});

test("the market chips of Orders in flight keep their places once shown: a new one joins at the end, one that left goes (film v4: they moved under the pointer)", () => {
  assert.deepEqual(steadyOrder([], ["SOL", "HYPE", "ETH"]), ["SOL", "HYPE", "ETH"], "the first time: busiest first");
  assert.deepEqual(steadyOrder(["SOL", "HYPE", "ETH"], ["ETH", "HYPE", "SOL"]), ["SOL", "HYPE", "ETH"], "a new rank moves nothing");
  assert.deepEqual(steadyOrder(["SOL", "HYPE", "ETH"], ["DOGE", "ETH", "SOL", "XRP"]), ["SOL", "ETH", "DOGE", "XRP"], "HYPE left; DOGE and XRP join at the end in their rank");
});

test("Orders in flight opens where the bots work: the market the book shows if they work there, else the one with the most at work", () => {
  const work = (n) => (c) => n[c] ?? 0;
  assert.equal(flightMarket("HYPE", ["BTC", "HYPE", "ETH"], work({ BTC: 9, HYPE: 1 })), "HYPE", "the person's own market stands");
  assert.equal(flightMarket("ETH", ["BTC", "SOL", "HYPE", "ETH"], work({ SOL: 1, HYPE: 6 })), "HYPE", "nothing on ETH: the most at work, not the first that has some");
  assert.equal(flightMarket("SOL", ["BTC", "HYPE"], work({})), "BTC", "none anywhere: the first of the ranked");
  assert.equal(flightMarket(null, [], work({})), null);
});

test("a market whose quotes are being moved at this moment is still at work", () => {
  const order = (coin, at_ms) => ({ kind: "order", coin, at_ms });
  const rows = [
    { state: { now_ms: 20_000, orders: [], flow: [order("HYPE", 15_000), order("HYPE", 15_010), order("HYPE", 15_020), order("HYPE", 9_000), { kind: "refusal", coin: "ETH", at_ms: 19_900 }] } },
    { state: { now_ms: 20_000, orders: [{ coin: "SOL" }], flow: [order("SOL", 19_000)] } },
    { state: null },
  ];
  assert.equal(atWork(rows, "HYPE"), 3, "taken off for the next round: the last round counts, an older one does not");
  assert.equal(atWork(rows, "SOL"), 1, "an order that rests is not counted twice");
  assert.equal(atWork(rows, "ETH"), 0, "a refusal is no order");
});

test("v1.3.1: what KERF took off after the bot's position was gone is one line: which orders, and why", () => {
  const why = "this bot holds nothing on this market and none of its orders can open there: an order that only closes would close what somebody else holds";
  const stop = { coin: "ETH", side: "A", limitPx: "1890", sz: "0.5", oid: 7, reduceOnly: true, isTrigger: true, triggerPx: "1900", orderType: "Stop Market", tif: "Gtc" };
  const target = { coin: "ETH", side: "A", limitPx: "2150", sz: "0.5", oid: 8, reduceOnly: true, isTrigger: false, triggerPx: "0", orderType: "Limit", tif: "Gtc" };
  const events = [
    { event: "leftovers", at_ms: 5, coin: "ETH", orders: [stop, target], why },
    { event: "leftovers", at_ms: 4, coin: "xyz:NVDA", orders: [{ ...target, coin: "xyz:NVDA", side: "B", limitPx: "118.2", sz: "3" }], why },
  ];
  const journal = [{ at_ms: 3, kind: "event", rule: "sample", text: "the sample bot ran its time: its orders are off and its position is closed" }];
  const lines = journalLines({ ...row(), journal, state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(
    lines.map((l) => [l.title, l.sub, l.ink]),
    [
      ["KERF took off 2 closing orders on ETH", "sell 0.5 stop market at 1900, sell 0.5 order at 2150 · the bot holds nothing on ETH now: left resting, they would close a position that is not the bot's", "amber"],
      ["KERF took off a closing order on xyz:NVDA", "buy 3 order at 118.2 · the bot holds nothing on xyz:NVDA now: left resting, it would close a position that is not the bot's", "amber"],
      // the desk's own sample bot says a whole sentence, with no rule's name before it
      ["the sample bot ran its time: its orders are off and its position is closed", "", "dim"],
    ],
  );
  // the whole event stays behind Copy, the desk's own reason included
  assert.ok(lines[0].raw.includes(why));
});

test("v1.3.1: a closing order KERF made smaller, and one it could not, each is a line: which order, to what, and why", () => {
  const WHY = "this bot holds less on this market than this order would close: the rest of it would close what somebody else holds";
  const was = { coin: "ETH", side: "A", limitPx: "1890", sz: "6", oid: 7, reduceOnly: true, isTrigger: true, triggerPx: "1900", orderType: "Stop Market", tif: "Gtc" };
  const events = [
    { event: "resize_failed", at_ms: 6, coin: "ETH", order: was, sz: "4", error: "Order could not be modified", why: `${WHY}. KERF could not make it smaller and has left it as it is: make it smaller, or cancel it and place it again` },
    { event: "resized", at_ms: 5, coin: "ETH", was, sz: "4", oid: 7, why: WHY },
  ];
  const lines = journalLines({ ...row(), journal: [], state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(
    lines.map((l) => [l.title, l.sub, l.ink]),
    [
      [
        "A closing order on ETH is larger than what the bot holds",
        "sell 6 stop market at 1900, the bot holds 4 · KERF could not make it smaller (Order could not be modified): make it smaller, or cancel it and place it again. If it fills, it closes a part of what you hold there",
        "red",
      ],
      ["KERF made a closing order smaller on ETH", "sell 6 stop market at 1900, now 4 · the bot holds no more on ETH: the rest of it would close a position that is not the bot's", "amber"],
    ],
  );
  assert.ok(lines[1].raw.includes(WHY));
});

// LEDGER 115 and 118 (23.12): the fields of the core's events against the lines of the journal. The core writes `resized` in two forms
// (core_bot_oversize.rs): made smaller (`sz`, `oid`), and taken off whole (`"sz":"0","canceled":true`), which read "made smaller, now 0";
// `no_stop` carries `position` and `stops` (core_bot_safety.rs) and had no words of its own.
test("a closing order KERF took off whole is said to be taken off, and no_stop says what the bot holds and what its own stops cover", () => {
  const WHY = "this bot holds less on this market than this order would close: the rest of it would close what somebody else holds";
  const was = { coin: "ETH", side: "A", limitPx: "2100", sz: "4", oid: 9, reduceOnly: true, isTrigger: false, triggerPx: "0", orderType: "Limit", tif: "Gtc" };
  const events = [
    { event: "no_stop", at_ms: 8, coin: "ETH", position: "4", stops: "1.5" },
    { event: "no_stop", at_ms: 7, coin: "xyz:NVDA", position: "3", stops: "0" },
    { event: "resized", at_ms: 6, coin: "ETH", was, sz: "0", canceled: true, why: WHY },
  ];
  const lines = journalLines({ ...row(), journal: [], state: { ...row().state, flow: [], events } }, look);
  assert.deepEqual(
    lines.map((l) => [l.title, l.sub, l.ink]),
    [
      ["its stop-losses are smaller than its position on ETH", "the bot holds 4, its own stop-losses cover 1.5 · a stop of another bot or of yours is not counted", "amber"],
      ["no stop-loss on xyz:NVDA", "the bot holds 3, its own stop-losses cover none of it · a stop of another bot or of yours is not counted", "amber"],
      ["KERF took off a closing order on ETH", "sell 4 order at 2100 · the bot's other closing orders on ETH are as large as what it holds: this one would close a position that is not the bot's", "amber"],
    ],
  );
  // every field the core wrote stays behind Copy
  assert.ok(lines[0].raw.includes('"stops":"1.5"') && lines[2].raw.includes('"canceled":true'), lines[0].raw);
});

test("a client's word: its name; \"no client seen yet\" only for a bot that was never heard, and no word for a heard bot with no name", () => {
  const never = { state: null, gate: null };
  const heard = { state: { heard_ms: 1_700_000_000_000 }, gate: null };
  const gated = { state: null, gate: { last_ms: 1_700_000_000_000 } };
  assert.equal(clientWord(never, "ccxt 4.5"), "ccxt 4.5");
  assert.equal(clientWord(heard, "ccxt 4.5"), "ccxt 4.5");
  for (const none of ["", "—"]) {
    assert.equal(clientWord(never, none), "no client seen yet");
    // "On line" over "no client seen yet" said two things at once
    assert.equal(clientWord(heard, none), "");
    assert.equal(clientWord(gated, none), "");
  }
});

test("the card's limits name the run-in while the bot has one, and not after", () => {
  const said = (over, hideUsd = false) => scope(row(over), { hideUsd }).filter((line) => line.k === "run-in").map((line) => line.v);
  assert.deepEqual(said({ run_in: true }), ["first 20 fills ≤ $50 an order"]);
  assert.deepEqual(said({ run_in: true }, true), ["first 20 fills capped"]);
  assert.deepEqual(said({ run_in: false }), []);
});
