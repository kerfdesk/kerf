// v1.3, the BOTS mode's rules (src/botsDesk.ts): a bot's status from the server's state of it (a sign and a word, colour only
// where a person is needed), the list's order with the rows that need a person pinned on top, each limit against what is used
// of it, the line of the checklist and the one next step to LIVE, why Move to LIVE is off, and the report of a stop that never
// says Stopped before the exchange confirmed it. Pure: no DOM, no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STOPS, chaosHere, chaosMinutes, checklistLine, costsText, flowOf, heldText, inSandbox, limitsUse, liveBlockers, nextStep, quitBots, removeAsks, resumeAsks, sortRows, statusOf, stopReport, tapeLine, worldWord } from "../src/botsDesk.ts";

const NOW = 1_800_000_000_000;

function bot(id, name, over = {}, state = {}) {
  return {
    id,
    name,
    mode: "paper",
    tape: null,
    coins: ["ETH"],
    max_order_usd: 200,
    max_leverage: 3,
    limits: { max_position_usd: 1000, max_total_usd: 3000, max_day_loss_usd: 100, day_loss: "cancel", max_price_bps: 200, max_orders_min: 60, hours: [], silence_s: 60, silence: "cancel" },
    world_epoch: 0,
    chaos: false,
    ack_host_risk: false,
    run_in: false,
    latency: "laptop",
    ws: { connections: 0, subscriptions: 0 },
    journal: [],
    ...over,
    state: {
      orders_min: 0,
      open_orders: 0,
      open_now: true,
      markets: [],
      day: { pnl_usd: 0, fee_usd: 0, funding_usd: 0, lost_usd: 0, stopped: false, all_pnl_usd: 0 },
      insurance: { armed: false, until_ms: null, why: "off" },
      refused: {},
      heard_ms: NOW - 2_000,
      now_ms: NOW,
      paused: false,
      costs: null,
      events: [],
      ...state,
    },
  };
}

const holding = { open_orders: 2, markets: [{ coin: "ETH", position: "-0.2", position_usd: -590, worst_usd: 590, outside: "0", held: false }] };

test("a status is a sign and words, and colour stays where a person is needed", () => {
  assert.deepEqual(statusOf(bot(1, "a"), true), { mark: "●", word: "ON LINE", tone: "none", rank: 10, act: "none" });
  // (owner 20.12) a held-back read is never silent: THROTTLED for a minute after its journal line
  const held = bot(1, "a");
  held.journal = [{ at_ms: held.state.now_ms - 5_000, kind: "event", rule: "throttled", text: "throttled ×3: this bot used 700 of 720 weight this minute, retry in 4 s" }];
  assert.equal(statusOf(held, true).word, "THROTTLED · 700 of 720 weight");
  held.journal[0].at_ms = held.state.now_ms - 61_000;
  assert.equal(statusOf(held, true).word, "ON LINE");
  const lost = statusOf(bot(1, "a", {}, { day: { pnl_usd: -412, fee_usd: 1, funding_usd: 0, lost_usd: 412, stopped: true, all_pnl_usd: 0 } }), true);
  assert.equal(lost.word, "STOPPED · day loss");
  assert.equal(lost.tone, "ask");
  assert.equal(lost.act, "resume");
  // silent with something on the market: the countdown of its silence rule
  const silent = statusOf(bot(2, "b", {}, { ...holding, heard_ms: NOW - 46_000 }), true);
  assert.equal(silent.mark, "▲");
  assert.equal(silent.word, "SILENT 46 s · cancel in 14 s");
  // silent with nothing there is no alarm
  const quiet = statusOf(bot(3, "c", {}, { heard_ms: NOW - 12 * 60_000 }), true);
  assert.equal(quiet.tone, "faint");
  assert.equal(quiet.word, "SILENT 12 m");
  // no rule and a position: said, in amber
  const norule = statusOf(bot(4, "d", { limits: { ...bot(0, "").limits, silence_s: null, silence: "stay" } }, { ...holding, heard_ms: NOW - 12 * 60_000 }), true);
  assert.equal(norule.word, "SILENT 12 m · holds $590, no silence rule");
  assert.equal(statusOf(bot(5, "e", { mode: "live" }), false).word, "NO DESK · desk is PAPER");
  assert.equal(statusOf(bot(6, "f", {}, { heard_ms: null }), true).word, "WAITING · no request yet");
  const stopped = bot(7, "g", {}, { events: [{ event: "stopped", at_ms: NOW - 5_000 }] });
  assert.equal(statusOf(stopped, true).word, "STOPPED · by you");
  assert.equal(statusOf(bot(7, "g", {}, { events: [{ event: "stopped", at_ms: NOW - 5_000, by: "a person" }] }), true).word, "STOPPED · by you");
  // the sample bot's own end is the desk's stop, and is not called the person's
  const ran = statusOf(bot(7, "g", {}, { events: [{ event: "stopped", at_ms: NOW - 5_000, by: "KERF: the sample's run is over" }] }), true);
  assert.equal(ran.word, "STOPPED · its run is over");
  assert.equal(ran.act, "resume");
  const resumed = bot(7, "g", {}, { events: [{ event: "resumed", at_ms: NOW - 1_000 }, { event: "stopped", at_ms: NOW - 5_000 }] });
  assert.equal(statusOf(resumed, true).word, "ON LINE");
  // REPLAY: how long until the recording starts, and what to do once it has ended
  const tape = { coin: "BTC", start_ms: NOW + 272_000, end_ms: NOW + 4_472_000, playing: false, ended: null };
  const waits = bot(10, "j", { mode: "replay", chaos: true, checklist: { green: false, items: [{ n: 1, ok: false, what: "", failed: [], paper_min: 60, replay_min: 0 }] } }, { tape });
  assert.equal(statusOf(waits, true).word, "TAPE · starts in 4:32");
  assert.match(tapeLine(waits), /^The recording starts in 4:32\. /);
  assert.equal(nextStep(waits), "wait: the recording starts in 4:32");
  const plays = { ...waits, state: { ...waits.state, tape: { ...tape, start_ms: NOW - 60_000, end_ms: NOW + 90_000, playing: true } } };
  assert.equal(statusOf(plays, true).word, "ON LINE");
  assert.equal(tapeLine(plays), "The recording plays, 1:30 left.");
  const over = { ...waits, state: { ...waits.state, tape: { ...tape, ended: "the recording ends here" } } };
  assert.equal(statusOf(over, true).word, "TAPE ENDED · play it again");
  assert.equal(nextStep(over), "the recording has ended: play it from the start");
  assert.equal(tapeLine(bot(1, "a")), "");
  const moved = bot(8, "h", { journal: [{ at_ms: NOW - 500, kind: "event", rule: "world", text: "moved REPLAY → PAPER" }] }, { heard_ms: NOW - 3_000 });
  assert.equal(statusOf(moved, true).word, "MOVED · waiting");
  assert.equal(statusOf({ ...bot(9, "i"), state: undefined, state_error: "the sandbox of its world does not answer" }, true).tone, "ask");
});

test("the rows that need a person stay on top whatever the sort", () => {
  const rows = [
    bot(1, "zeta"),
    bot(2, "alpha", {}, { ...holding, heard_ms: NOW - 46_000 }),
    bot(3, "beta", {}, { heard_ms: null }),
    bot(4, "gamma", {}, { day: { pnl_usd: -412, fee_usd: 0, funding_usd: 0, lost_usd: 412, stopped: true, all_pnl_usd: 0 } }),
  ];
  assert.deepEqual(sortRows(rows, "attention", true).map((r) => r.name), ["gamma", "alpha", "zeta", "beta"]);
  assert.deepEqual(sortRows(rows, "name", true).map((r) => r.name), ["gamma", "alpha", "beta", "zeta"]);
  assert.deepEqual(sortRows(rows, "name", true, true).map((r) => r.name), ["gamma", "alpha", "zeta", "beta"]);
});

test("each limit is shown against what is used of it, with a sign as well as a colour", () => {
  const use = limitsUse(bot(1, "a", {}, { markets: [{ coin: "ETH", position: "-0.2", position_usd: -590, worst_usd: 950, outside: "0", held: false }], orders_min: 61 }));
  const by = Object.fromEntries(use.map((u) => [u.label, u]));
  assert.equal(by["Position/market"].now, "$950");
  assert.equal(by["Position/market"].sign, "▲");
  assert.equal(by["Orders/min"].sign, "■");
  assert.equal(by["Day loss"].share, 0);
  assert.equal(limitsUse(bot(1, "a", { run_in: true }))[0].label, "Order (run-in $50)");
  assert.equal(limitsUse(bot(1, "a", { run_in: true }))[0].limit, "$50");
  // in LIVE the desk lets go of the $50 after 20 fills, and the token's switch stays on: the card shows the limit that holds
  const live = (run_in_fills) => bot(1, "a", { mode: "live", run_in: true, max_order_usd: 200 }, { run_in_fills });
  assert.deepEqual([limitsUse(live(7))[0].label, limitsUse(live(7))[0].limit, nextStep(live(7))], ["Order (run-in $50)", "$50", "LIVE: the first 20 fills are held to orders of $50"]);
  assert.deepEqual([limitsUse(live(null))[0].label, limitsUse(live(null))[0].limit, nextStep(live(null))], ["Order", "$200", "LIVE"]);
  assert.equal(limitsUse(live(undefined))[0].limit, "$50", "a desk that does not say: as before");
});

test("the checklist's line and the one next step to LIVE", () => {
  const items = (red) => [1, 2, 3, 4, 5, 6].map((n) => ({ n, ok: !red.includes(n), what: `item ${n}`, failed: n === 2 || n === 3 ? [{ what: "x" }] : [], paper_min: 60, replay_min: 12 }));
  const row = bot(1, "a", { chaos: true, checklist: { green: false, items: items([1, 2, 3, 6]) } });
  assert.equal(checklistLine(row), "2/6 · ✕2 ✕3");
  assert.equal(nextStep(row), "move to REPLAY");
  // the hour of work in each world is said in minutes while it runs, and not once it is full
  const early = bot(1, "a", { chaos: true, checklist: { green: false, items: items([1]).map((i) => ({ ...i, paper_min: 6.8, replay_min: 0 })) } });
  assert.equal(chaosHere(early), "6 of 60 min");
  assert.equal(chaosMinutes(early), "6 of 60 min in PAPER, 0 of 60 in REPLAY");
  assert.equal(chaosHere({ ...early, chaos: false }), "");
  assert.equal(chaosMinutes(bot(1, "a", { chaos: true, checklist: { green: false, items: items([2]) } })), "");
  assert.equal(nextStep(bot(1, "a", { chaos: false, checklist: { green: false, items: items([1]) } })), "turn Chaos on");
  assert.equal(nextStep(bot(1, "a", { chaos: true, mode: "replay", checklist: { green: false, items: items([2, 3]) } })), "fix items 2 and 3, then Start over");
  const green = bot(1, "a", { chaos: true, checklist: { green: true, items: items([6]) } });
  assert.equal(nextStep(green), "Move to Live");
  assert.deepEqual(liveBlockers(green), []);
  // the checklist and the markets do not hold the move (owner 19.12): only a world that still holds something
  assert.deepEqual(liveBlockers(bot(1, "a", { chaos: true, coins: [], checklist: { green: false, items: items([2]) } }, holding)), ["world not empty"]);
  assert.deepEqual(liveBlockers(bot(1, "a", { chaos: true, coins: [], checklist: { green: false, items: items([2]) } })), []);
  // (audit of 1.3.0, finding 7) a work with its quote pulled has no order on the book and holds the bot: the server's word is the page's
  const work = bot(1, "a", {}, { held: { left: "1 kerfIntent at work (smart_maker on ETH (client_id mm-1))", way_out: "press Stop, cancel all on its card in Bots (F8)" } });
  assert.deepEqual(liveBlockers(work), ["world not empty"]);
  assert.equal(heldText(work), "Move is off: a still holds 1 kerfIntent at work (smart_maker on ETH (client_id mm-1)) where it trades now: press Stop, cancel all on its card in Bots (F8).");
  assert.deepEqual(liveBlockers(bot(1, "a", {}, { ...holding, held: { left: null, way_out: "" } })), []);
});

// (audit of 1.3.0, finding 13) what QUIT ENGINE says of the bots: the LIVE ones only, what can open apart from the stops
test("the quit counts the LIVE bots' orders that can open, their stops and their positions", () => {
  const held = (over) => ({ held: { left: "x", way_out: "", ...over } });
  const rows = [
    bot(1, "a", { mode: "live" }, held({ orders: 3, opening: 2, positions: ["ETH"] })),
    bot(2, "b", { mode: "live" }, held({ orders: 1, opening: 1, positions: [] })),
    bot(3, "c", { mode: "paper" }, held({ orders: 5, opening: 5, positions: ["BTC"] })),
    bot(4, "d", { mode: "live" }, { held: null }),
  ];
  assert.deepEqual(quitBots(rows), { opening: 3, closing: 1, positions: 1 });
  assert.deepEqual(quitBots([]), { opening: 0, closing: 0, positions: 0 });
});

test("a stop is Stopped only when the exchange confirmed it", () => {
  const done = { status: "ok", response: { type: "kerfExit", data: { confirmed: true, orders_canceled: 4, closed: [{ coin: "ETH", szi: "-0.42" }], ms: 1800 } } };
  assert.deepEqual(stopReport(done), { ok: true, text: "Stopped in 1.8 s: 4 orders canceled, 0.42 ETH closed, nothing left · confirmed by the exchange" });
  // a bot in Paper or Replay: the desk's simulator confirmed it
  assert.equal(stopReport(done, true).text, "Stopped in 1.8 s: 4 orders canceled, 0.42 ETH closed, nothing left · confirmed, simulated");
  const not = { status: "err", response: "the exit is not confirmed: 1 order(s) still rest, 0 position(s) of the bot still open", exit_report: { confirmed: false } };
  const told = stopReport(not);
  assert.equal(told.ok, false);
  assert.match(told.text, /^NOT CONFIRMED: the exit is not confirmed: 1 order/);
  assert.doesNotMatch(told.text, /Stopped/);
  // stopped, but the desk could not write the stop in its file: its words, as a fault of its own beside the report
  const unkept = stopReport({ ...done, not_kept: "the bot is stopped now, but the stop could not be written (disk full): after a restart of KERF it trades again. Stop it again then, or remove the bot" });
  assert.equal(unkept.ok, true, "the stop itself is confirmed");
  assert.match(unkept.notKept, /^NOT KEPT: the bot is stopped now, but the stop could not be written \(disk full\): after a restart of KERF it trades again/);
  assert.equal(stopReport(done).notKept, undefined);
  // three ways, the two that leave a position without a stop are held
  assert.deepEqual(STOPS.map((s) => [s.label, s.hold]), [["Stop, keep stops", false], ["Stop, cancel all", true], ["Stop and close", true]]);
  // (1.3.0) Stop and close closes a position; the tokens of a spot pair are not sold, and the hint says so before the press
  assert.match(STOPS.find((s) => s.id === "close").what, /Spot tokens it bought are not sold: the report names them/);
  assert.equal(worldWord({ mode: "replay", tape: "sol-1217.kl2" }), "REPLAY sol-1217");
});

test("a bot with no fill yet: its Costs bps is a dash, as the desk sends it (null), and the list does not fail on it", () => {
  assert.equal(costsText(undefined), "—");
  assert.equal(costsText(bot(1, "a").state), "—");
  assert.equal(costsText(bot(1, "a", {}, { costs: { fills: 0, fee_bps: null, markout_30s_bps: null, cost_after_30s_bps: null } }).state), "—");
  assert.equal(costsText(bot(1, "a", {}, { costs: { fills: 3, cost_after_30s_bps: 2.345 } }).state), "2.3");
  assert.equal(costsText(bot(1, "a", {}, { costs: { fills: 3, cost_after_30s_bps: -0.03 } }).state), "0.0", "a hair below nothing is no minus zero");
});

test("the flow has the refusals of the door too: a market outside the token is drawn as a refusal with its rule, once, and the desk's own copy of a refusal is not drawn twice", () => {
  const row = (flow, journal) => ({ state: { flow }, journal });
  const first = flowOf(row([{ seq: 1, at_ms: 100, kind: "order", coin: "BTC", buy: true }], []));
  assert.deepEqual(first.fresh, [], "what happened before the page looked is not replayed");
  const later = row(
    [{ seq: 1, at_ms: 100, kind: "order", coin: "BTC", buy: true }, { seq: 2, at_ms: 200, kind: "fill", coin: "BTC", buy: true }, { seq: 3, at_ms: 300, kind: "refusal", rule: "limit" }],
    [{ at_ms: 301, kind: "refusal", rule: "limit", text: "limit limit: the position would be $60 over $50" }, { at_ms: 250, kind: "refusal", rule: "markets", text: "limit markets: ETH is not in the markets of this bot (BTC)" }, { at_ms: 90, kind: "event", rule: "world", text: "moved" }],
  );
  const next = flowOf(later, first.seen);
  assert.deepEqual(next.fresh.map((p) => [p.kind, p.coin ?? "", p.rule ?? ""]), [["fill", "BTC", ""], ["refusal", "ETH", "markets"], ["refusal", "", "limit"]]);
  assert.deepEqual(flowOf(later, next.seen).fresh, [], "each one once");
});

test("PROTECTION in the card: one short line each, the desk's longer words only in the hover", async () => {
  const { protection } = await import("../src/botsLook.ts");
  const row = {
    limits: { max_day_loss_usd: 400, day_loss: "cancel", silence_s: 60, silence: "cancel" },
    state: { insurance: { armed: false, until_ms: null, why: "the dead man's switch is off in the desk while a stop rests (it would cancel the stop too)" } },
  };
  const lines = protection(row);
  assert.deepEqual(lines.map((l) => l.text), ["dead man's switch off while a stop is set", "day loss → pause", "silent 60 s → cancel"]);
  assert.match(lines[0].title, /while a stop rests/);
  for (const line of lines) assert.ok(!/[()]/.test(line.text), `no explanation in brackets: ${line.text}`);
});

test("the journal tells a fill in one line, as bots-main: coin, side, maker or taker; the exchange's oid, fee and markout in bps under it; no sum in $, no cloid; another event leaves its $ and ids to Copy", async () => {
  const { journalLines } = await import("../src/botsLook.ts");
  const receipt = { event: "fill_receipt", at_ms: 2, coin: "BTC", side: "B", liquidity: "taker", fee_bps: 4.4988, markout_30s_bps: -2.0221, fee_usd: 0.005285, fee_hl_usd: 0.005285, kerfCloid: "0x00000000000000000000000000abcdef", exit: false, oid: 638598616414, px: 47100, sz: 0.00026 };
  // the flow's pulse of the same fill is not told a second time
  const pulse = { seq: 1, at_ms: 2, kind: "fill", coin: "BTC", buy: true, px: "47100.0", sz: "0.00026", maker: false };
  const other = { event: "odd_thing", at_ms: 1, fee_usd: 0.5, cloid: "0x00000000000000000000000000abcdef", coin: "BTC" };
  for (const hideUsd of [false, true]) {
    const lines = journalLines({ journal: [], state: { events: [receipt, other], flow: [pulse] } }, { hideUsd });
    const fills = lines.filter((l) => /filled/.test(l.title));
    assert.equal(fills.length, 1, JSON.stringify(lines));
    const r = fills[0];
    assert.deepEqual({ title: r.title, ink: r.ink }, { title: "BTC buy filled · taker", ink: "lime" });
    assert.equal(r.sub.replace(/\u00a0/g, " "), "0.00026 · oid 638598616414 · fee 4.5 bps · markout 30 s −2.0 bps");
    assert.match(r.sub, /fee\u00a04\.5\u00a0bps · markout\u00a030\u00a0s\u00a0−2\.0\u00a0bps/, "a word, its figure and its unit stay on one line");
    const o = lines.find((l) => l.title === "odd thing");
    assert.equal(o.sub, "coin BTC");
    // no sum and no cloid: a long decimal past the size (the first word of a fill) would be a sum in $
    for (const l of lines) assert.ok(!/0x|•|\d\.\d{4}/.test(l.title + l.sub.replace(/^[\d.]+ · /, "")), l.sub);
    assert.match(r.raw, /fee_usd/, "the keys as written stay for Copy");
  }
});

test("a fill whose receipt the desk writes again when the markouts come in is one line: it stands where the fill was and gains the markout (part R, 10)", async () => {
  const { journalLines } = await import("../src/botsLook.ts");
  const fill = { event: "fill_receipt", tid: 7001, coin: "BTC", side: "B", liquidity: "taker", fee_bps: 4.4988, oid: 638598616414, px: 47100, sz: 0.00026 };
  const first = { ...fill, at_ms: 1_000, markout_5s_bps: null, markout_30s_bps: null };
  const again = { ...fill, at_ms: 31_000, markout_5s_bps: -0.5, markout_30s_bps: -2.0221 };
  // another fill of the same order, price and size is another fill: its own line
  const next = { ...fill, tid: 7002, at_ms: 1_500, markout_30s_bps: null };
  for (const events of [[first, again, next], [again, next, first]]) {
    const lines = journalLines({ journal: [], state: { events, flow: [] } }, { hideUsd: false }).filter((l) => /filled/.test(l.title));
    assert.deepEqual(lines.map((l) => l.at), [1_500, 1_000], JSON.stringify(lines));
    assert.match(lines[1].sub, /markout\u00a030\u00a0s\u00a0−2\.0\u00a0bps/, "the line of the fill says what the last receipt knows");
    assert.ok(!/markout/.test(lines[0].sub), lines[0].sub);
  }
});

// The second auditor of the core, 23.12: in a sandbox no person trades, so the position of a removed bot could be closed by nobody
// and kept the other bots of that world off its market; the removal closes it there. On the desk itself it stays, the account's.
test("removing a bot says what happens to its position where the bot trades: closed in a sandbox, left to the account on the desk", () => {
  const bot = (mode, chaos = false) => ({ name: "mm", mode, chaos });
  // (mode, chaos, the desk in LIVE) -> a sandbox, as the door's sandbox_of decides
  const worlds = [
    ["paper", false, false, false],
    ["paper", false, true, true],
    ["paper", true, false, true],
    ["replay", false, false, true],
    ["replay", false, true, true],
    ["live", false, true, false],
    ["live", true, true, false],
  ];
  for (const [mode, chaos, deskLive, sandbox] of worlds) {
    const what = `${mode} chaos=${chaos} desk live=${deskLive}`;
    assert.equal(inSandbox(bot(mode, chaos), deskLive), sandbox, what);
    const asks = removeAsks(bot(mode, chaos), deskLive);
    assert.match(asks, /^Remove mm\? The token dies at once and its sockets close\./, what);
    if (sandbox) {
      assert.match(asks, /its position is closed at market/, what);
      assert.ok(!/stay with the position on the account/.test(asks), what);
    } else {
      assert.match(asks, /the stops of a position it leaves stay with the position on the account/, what);
      assert.ok(!/is closed/.test(asks), what);
    }
  }
});

// LEDGER 168 (the lead's decision, 23.12): Pause all holds the proposals of AI agents as well, and no hint said so.
test("the hint of the bots' Pause says what it holds, the proposals of AI agents among it, and what it leaves", async () => {
  const { pauseHint } = await import("../src/botsDesk.ts");
  const pause = pauseHint(false);
  assert.match(pause, /^Pause all bots: /);
  assert.match(pause, /proposals of AI agents are held as well/);
  assert.match(pause, /Positions, stops and exits stay/);
  const resume = pauseHint(true);
  assert.match(resume, /^Resume all bots: /);
  assert.match(resume, /proposals of AI agents are taken again/);
  // both buttons of the bots' pause say it: the list's and the chip's
  const { readFileSync } = await import("node:fs");
  for (const file of ["../src/components/bots/BotsList.tsx", "../src/components/BotsChip.tsx"])
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /title=\{pauseHint\(/, file);
});


test("a stopped bot whose exit was not confirmed and that still holds something says so, until nothing is left (LEDGER 101)", () => {
  const stopped = { event: "stopped", at_ms: NOW - 5_000, by: "a person" };
  const exit = { event: "exit_report", kind: "exit", at_ms: NOW - 3_000, confirmed: false, flatten: true };
  const of = (events, rest = holding) => statusOf(bot(8, "h", {}, { ...rest, events }), true);
  assert.deepEqual(of([exit, stopped]), { mark: "■", word: "STOPPED · exit not confirmed", tone: "amber", rank: 3, act: "resume" });
  // the person closed it by hand: it is over
  assert.equal(of([exit, stopped], {}).word, "STOPPED · by you");
  // a confirmed one, and one of a stop before the bot was resumed
  assert.equal(of([{ ...exit, confirmed: true }, stopped]).word, "STOPPED · by you");
  assert.equal(of([stopped, { event: "resumed", at_ms: NOW - 6_000 }, { ...exit, at_ms: NOW - 9_000 }]).word, "STOPPED · by you");
});

test("Resume of a bot its day loss stopped asks first, with what it lost today and what it may still lose; another stop asks nothing", () => {
  const limits = { ...bot(1, "a").limits, max_day_loss_usd: 0.5 };
  const day = (over) => ({ day: { pnl_usd: -0.58, fee_usd: 0.01, funding_usd: 0, lost_usd: 0.58, stopped: true, all_pnl_usd: -0.58, ...over } });
  assert.deepEqual(resumeAsks(bot(1, "grid", { limits }, day({}))), {
    text: "grid lost $0.58 today. Its day loss limit stopped it. Resume counts its loss from zero again: it can lose about $0.50 more today before KERF stops it again.",
    button: "Resume, about $0.50 more today",
  });
  // the second stop of a day: the sum is the whole day's, not the part since the last Resume
  assert.match(resumeAsks(bot(1, "grid", { limits }, day({ pnl_usd: -1.09, lost_usd: 0.51 }))).text, /^grid lost \$1\.09 today\./);
  // stopped yesterday: nothing is lost today yet
  assert.equal(resumeAsks(bot(1, "grid", { limits }, day({ pnl_usd: 0, lost_usd: 0 }))).button, "Resume, about $0.50 today");
  // the desk has no sum of today, or the limit was taken off since: said, not left out
  assert.match(resumeAsks(bot(1, "grid", { limits }, day({ pnl_usd: null, lost_usd: null }))).text, /^What grid lost today is not known yet\./);
  assert.equal(resumeAsks(bot(1, "grid", { limits: { ...limits, max_day_loss_usd: 0 } }, day({}))).button, "Resume with no day loss limit");
  // a desk that does not say why it stands: asked
  assert.match(resumeAsks(bot(1, "grid", { limits }, day({ stopped: undefined }))).text, /its day loss limit may have stopped it/);
  // share mode: the same question, no sum
  const shared = resumeAsks(bot(1, "grid", { limits }, day({})), true);
  assert.doesNotMatch(shared.text + shared.button, /\$\d/);
  assert.equal(shared.button, "Resume, about one more limit today");
  // stopped by a person, or held by an outside trade
  assert.equal(resumeAsks(bot(1, "grid", {}, { events: [{ event: "stopped", by: "a person", at_ms: NOW }] })), null);
  assert.equal(resumeAsks(bot(1, "grid", {}, { markets: [{ coin: "ETH", position: "0", position_usd: 0, worst_usd: 0, outside: "0.1", held: true }] })), null);
});

test("a day loss limit under $100 and what is used of it keep their cents: $0.58 of $0.50, never $1 of $1", () => {
  const use = (limit, lost) => {
    const row = bot(1, "a", { limits: { ...bot(1, "a").limits, max_day_loss_usd: limit } }, { day: { pnl_usd: -lost, fee_usd: 0, funding_usd: 0, lost_usd: lost, stopped: false, all_pnl_usd: 0 } });
    const u = limitsUse(row).find((l) => l.label === "Day loss");
    return `${u.now} of ${u.limit}`;
  };
  assert.equal(use(0.5, 0.58), "$0.58 of $0.50");
  assert.equal(use(0.5, 0), "$0 of $0.50");
  assert.equal(use(50, 12.3), "$12.30 of $50");
  assert.equal(use(1500, 103.2), "$103 of $1,500");
  assert.equal(use(5, 0.003), "under $0.01 of $5");
});
