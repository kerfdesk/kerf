import assert from "node:assert/strict";
import { test } from "node:test";
import { drawingHandles, moveHandle, newDrawing, parseDrawings, formatDrawings } from "../src/drawings.ts";
import { DEFAULT_RISK, defaultDistance, LEVEL_CAP_BPS, LEVEL_REST_S, MAX_TARGETS, addTarget, boxOrder, boxProblem, boxStop, closedShare, defaultShares, entryRoute, executeProblem, moveRiskHandle, newBox, parseRiskPref, planAsk, rMultiple, rText, removeTarget, riskHandles, riskNumbers, routeText, weightedR, routeGone } from "../src/riskBox.ts";

const snap = (px) => Number(px.toFixed(2));

const long = (over = {}) => ({
  id: "box",
  kind: "long",
  a: { t: 1_000_000, px: 100 },
  b: { t: 1_000_000 + 24 * 60_000, px: 98 },
  rr: { targets: [{ px: 104, share: 100 }], risk: { mode: "usd", value: 50 } },
  ...over,
});
const short = () => ({ id: "s", kind: "short", a: { t: 0, px: 100 }, b: { t: 1_440_000, px: 102 }, rr: { targets: [{ px: 96, share: 60 }, { px: 94, share: 40 }], risk: { mode: "pct", value: 1 } } });

const plan = (over = {}) => ({
  size: "2.5",
  notional_usd: 250,
  required_margin_usd: 25,
  leverage: 10,
  est_max_loss_usd: 5.2,
  reward_usd: 9.6,
  rr: 1.8,
  fees_usd: 0.4,
  margin_ok: true,
  warnings: [],
  entry_px: 100,
  entry_fee_bps: 1.5,
  exit_fee_bps: 4.5,
  fees_source: "account",
  ...over,
});

test("a box stands only with its stop on the loss side and its targets on the profit side, one to four of them", () => {
  assert.equal(boxProblem("long", 100, 98, [{ px: 104, share: 100 }]), null);
  assert.equal(boxProblem("short", 100, 102, [{ px: 96, share: 50 }, { px: 94, share: 50 }]), null);
  assert.match(boxProblem("long", 100, 101, [{ px: 104, share: 100 }]), /stop must be below the entry/);
  assert.match(boxProblem("short", 100, 99, [{ px: 96, share: 100 }]), /stop must be above the entry/);
  assert.match(boxProblem("long", 100, 98, [{ px: 99, share: 100 }]), /target 1 must be above the entry/);
  assert.match(boxProblem("short", 100, 102, [{ px: 101, share: 100 }]), /target 1 must be below the entry/);
  assert.match(boxProblem("long", 100, 98, []), /needs a target/);
  assert.match(boxProblem("long", 100, 98, Array.from({ length: MAX_TARGETS + 1 }, (_, i) => ({ px: 101 + i, share: 10 }))), /at most 4 targets/);
  assert.match(boxProblem("long", 100, 98, [{ px: 104, share: 0 }]), /target 1: the share/);
  assert.match(boxProblem("long", 100, 98, [{ px: 104, share: 70 }, { px: 106, share: 40 }]), /add up to 110 %/);
  assert.equal(boxProblem("long", 100, 98, [{ px: 104, share: 60 }, { px: 106, share: 40 }]), null);
  assert.equal(boxProblem("long", 100, 98, [{ px: 104, share: 30 }]), null, "what no target closes stays under the stop");
  assert.match(boxProblem("long", 0, 98, [{ px: 104, share: 100 }]), /above zero/);
});

test("R multiples count the distance from the entry in units of the risk, toward profit", () => {
  assert.equal(rMultiple("long", 100, 98, 104), 2);
  assert.equal(rMultiple("long", 100, 98, 98), -1);
  assert.equal(rMultiple("long", 100, 98, 100), 0);
  assert.equal(rMultiple("short", 100, 102, 96), 2);
  assert.equal(rMultiple("short", 100, 102, 103), -1.5);
  assert.ok(Number.isNaN(rMultiple("long", 100, 100, 104)));
  assert.equal(rText(2), "+2.00R");
  assert.equal(rText(-1), "-1.00R");
  assert.equal(rText(0), "0.00R");
  assert.equal(rText(NaN), "—");
  // 60 % at 2R and 40 % at 3R win 2.4R of the risk
  assert.equal(Math.round(weightedR("short", 100, 102, [{ px: 96, share: 60 }, { px: 94, share: 40 }]) * 1e9) / 1e9, 2.4);
  assert.equal(closedShare([{ px: 1, share: 60 }, { px: 2, share: 25 }]), 85);
});

test("a new box starts one percent from its entry with a target at 2R, a day's candles wide, on the market's grid", () => {
  const box = newBox("long", { t: 5_000_000, px: 200 }, 60_000, snap);
  assert.deepEqual(box.a, { t: 5_000_000, px: 200 });
  assert.deepEqual(box.b, { t: 5_000_000 + 24 * 60_000, px: 198 });
  assert.deepEqual(box.rr, { targets: [{ px: 204, share: 100 }], risk: DEFAULT_RISK });
  const down = newBox("short", { t: 0, px: 200 }, 60_000, snap, { mode: "pct", value: 0.5 });
  assert.deepEqual(down.b, { t: 24 * 60_000, px: 202 });
  assert.deepEqual(down.rr.targets, [{ px: 196, share: 100 }]);
  assert.deepEqual(down.rr.risk, { mode: "pct", value: 0.5 });
  assert.notEqual(down.rr.risk, DEFAULT_RISK);
  assert.equal(boxProblem("long", box.a.px, box.b.px, box.rr.targets), null);
  assert.equal(boxProblem("short", down.a.px, down.b.px, down.rr.targets), null);
});

test("a new box's stop starts three average true ranges away, kept between 0.05 % and 3 % of the price, and 1 % where the chart is too short to tell", () => {
  const candle = (h, l, c) => ({ h, l, c });
  // fifteen candles each 0.2 wide and closing where the next opens: an average true range of 0.2, a distance of 0.6
  const calm = Array.from({ length: 15 }, () => candle(100.1, 99.9, 100));
  assert.ok(Math.abs(defaultDistance(calm, 100) - 0.6) < 1e-9);
  // a chart that does not move is not a stop on top of the entry: 0.05 % of the price at the least
  const flat = Array.from({ length: 15 }, () => candle(100, 100, 100));
  assert.ok(Math.abs(defaultDistance(flat, 100) - 0.05) < 1e-9);
  // a wild one is not a stop across the screen: 3 % at the most
  const wild = Array.from({ length: 15 }, () => candle(110, 90, 100));
  assert.ok(Math.abs(defaultDistance(wild, 100) - 3) < 1e-9);
  // a gap counts: the true range reaches back to the last close
  assert.ok(Math.abs(defaultDistance([candle(100, 100, 100), candle(100.2, 100.1, 100.2)], 100) - 0.6) < 1e-9, "a candle 0.1 wide that opened 0.2 above the last close has a true range of 0.2");
  assert.equal(defaultDistance([], 200), 2);
  assert.equal(defaultDistance([candle(1, 1, 1)], 200), 2);
  const box = newBox("long", { t: 0, px: 100 }, 60_000, snap, DEFAULT_RISK, 0.6);
  assert.deepEqual([box.b.px, box.rr.targets[0].px], [99.4, 101.2]);
  // a distance the grid cannot tell from the entry falls back to 1 %
  const coarse = newBox("short", { t: 0, px: 100 }, 60_000, (px) => Math.round(px), DEFAULT_RISK, 0.2);
  assert.deepEqual([coarse.b.px, coarse.rr.targets[0].px], [101, 98]);
});

test("targets are added one step out sharing the position, up to four, and taken away down to one", () => {
  let targets = [{ px: 104, share: 100 }];
  // nothing is left to give: the first target gives half of its share
  targets = addTarget("long", 100, 98, targets, snap);
  assert.deepEqual(targets, [{ px: 104, share: 50 }, { px: 108, share: 50 }]);
  targets = [{ px: 104, share: 30 }];
  assert.deepEqual(addTarget("long", 100, 98, targets, snap), [{ px: 104, share: 30 }, { px: 108, share: 70 }], "a share nobody closes goes to the new target");
  assert.deepEqual(addTarget("short", 100, 102, [{ px: 96, share: 100 }], snap), [{ px: 96, share: 50 }, { px: 92, share: 50 }]);
  let four = [{ px: 101, share: 25 }, { px: 102, share: 25 }, { px: 103, share: 25 }, { px: 104, share: 25 }];
  assert.equal(addTarget("long", 100, 98, four, snap), null, "four is the most");
  assert.deepEqual(removeTarget(four, 1), [{ px: 101, share: 25 }, { px: 103, share: 25 }, { px: 104, share: 25 }]);
  assert.deepEqual(removeTarget([{ px: 101, share: 100 }], 0), [{ px: 101, share: 100 }], "the last target stays");
  for (let n = 1; n <= 4; n += 1) assert.equal(defaultShares(n).reduce((a, b) => a + b, 0), 100);
  four = [];
});

test("a box can be taken by its entry, its stop, each target and its right edge", () => {
  const box = long({ rr: { targets: [{ px: 104, share: 50 }, { px: 106, share: 50 }], risk: { mode: "usd", value: 50 } } });
  const handles = riskHandles(box);
  assert.deepEqual(
    handles.map((handle) => handle.id),
    ["entry", "stop", "target:0", "target:1", "right"],
  );
  assert.deepEqual(handles[0].at, { t: 1_000_000, px: 100 });
  assert.equal(handles[1].at.px, 98);
  assert.equal(handles[1].at.t, 1_000_000 + 12 * 60_000, "in the middle of the box");
  assert.equal(handles[4].at.t, 1_000_000 + 24 * 60_000);
  assert.deepEqual(drawingHandles(box), handles, "the generic handles of a box are its own");
});

test("dragging keeps the box standing: the stop, the targets, the entry and the edge each stay where they may", () => {
  const box = long({ rr: { targets: [{ px: 104, share: 50 }, { px: 106, share: 50 }], risk: { mode: "usd", value: 50 } } });
  const tick = 0.01;
  // the stop follows the pointer down, and stops a tick under the entry going up
  assert.equal(moveRiskHandle("long", box, "stop", { t: 0, px: 97 }, tick).b.px, 97);
  assert.equal(moveRiskHandle("long", box, "stop", { t: 0, px: 105 }, tick).b.px, 99.99);
  assert.equal(moveRiskHandle("short", short(), "stop", { t: 0, px: 90 }, tick).b.px, 100.01);
  // a target is dragged on its own and stops a tick over the entry
  const moved = moveRiskHandle("long", box, "target:1", { t: 0, px: 110 }, tick);
  assert.deepEqual(moved.rr.targets, [{ px: 104, share: 50 }, { px: 110, share: 50 }]);
  assert.equal(moveRiskHandle("long", box, "target:0", { t: 0, px: 90 }, tick).rr.targets[0].px, 100.01);
  assert.equal(moveRiskHandle("long", box, "target:9", { t: 0, px: 120 }, tick), box);
  // the entry moves between the stop and the nearest target, and takes the box's width along
  const entry = moveRiskHandle("long", box, "entry", { t: 2_000_000, px: 101 }, tick);
  assert.equal(entry.a.px, 101);
  assert.equal(entry.a.t, 2_000_000);
  assert.equal(entry.b.t - entry.a.t, 24 * 60_000);
  assert.equal(entry.b.px, 98, "the stop stays where it was");
  assert.equal(moveRiskHandle("long", box, "entry", { t: 1_000_000, px: 120 }, tick).a.px, 103.99);
  assert.equal(moveRiskHandle("long", box, "entry", { t: 1_000_000, px: 50 }, tick).a.px, 98.01);
  // the right edge stays right of the left
  assert.equal(moveRiskHandle("long", box, "right", { t: 5_000_000, px: 0 }, tick).b.t, 5_000_000);
  assert.ok(moveRiskHandle("long", box, "right", { t: 0, px: 0 }, tick).b.t > box.a.t);
  // every move of a stored box is one a box can be stored in
  for (const handle of ["stop", "target:0", "entry", "right"]) {
    const next = moveHandle(box, handle, { t: 1_500_000, px: 101.5 }, tick);
    assert.equal(boxProblem("long", next.a.px, next.b.px, next.rr.targets), null, handle);
  }
});

test("the plan is asked for the risk the box carries, with no target and with each of its targets", () => {
  const ask = planAsk("ETH", long({ rr: { targets: [{ px: 104, share: 50 }, { px: 106, share: 50 }], risk: { mode: "usd", value: 50 } } }));
  assert.deepEqual(ask.base, { coin: "ETH", is_buy: true, mode: "risk_usd", value: 50, entry_px: 100, stop_px: 98, maker: true });
  assert.deepEqual(
    ask.rungs.map((rung) => rung.tp_px),
    [104, 106],
  );
  assert.equal(ask.rungs[0].mode, "risk_usd");
  const pct = planAsk("ETH", short(), 20);
  assert.equal(pct.base.is_buy, false);
  assert.equal(pct.base.mode, "risk_pct_equity");
  assert.equal(pct.base.value, 1);
  assert.equal(pct.base.leverage, 20);
  assert.equal(planAsk("", long()), "no market");
  assert.match(planAsk("ETH", long({ rr: { targets: [{ px: 104, share: 100 }], risk: { mode: "usd", value: 0 } } })), /enter the risk/);
  assert.match(planAsk("ETH", long({ rr: { targets: [{ px: 104, share: 100 }], risk: { mode: "pct", value: 101 } } })), /at most 100 %/);
  assert.match(planAsk("ETH", long({ b: { t: 1, px: 101 } })), /stop must be below the entry/);
});

test("the numbers of a box: the risk in dollars and in percent of the equity, the plan's loss and each target's reward by share", () => {
  const box = long({ rr: { targets: [{ px: 104, share: 60 }, { px: 106, share: 40 }], risk: { mode: "usd", value: 50 } } });
  const numbers = riskNumbers(box, plan({ warnings: ["near liquidation"] }), [plan({ reward_usd: 10 }), plan({ reward_usd: 20, warnings: ["near liquidation", "thin book"] })], 5000);
  assert.equal(numbers.riskUsd, 50);
  assert.equal(numbers.riskPct, 1);
  assert.equal(numbers.maxLossUsd, 5.2);
  assert.equal(numbers.size, "2.5");
  assert.equal(numbers.notionalUsd, 250);
  assert.equal(numbers.marginUsd, 25);
  assert.deepEqual(
    numbers.rows.map((row) => [row.n, row.px, row.share, row.r, row.rewardUsd]),
    [
      [1, 104, 60, 2, 6],
      [2, 106, 40, 3, 8],
    ],
  );
  assert.equal(numbers.rewardUsd, 14);
  assert.equal(Math.round(numbers.rewardR * 1e9) / 1e9, 2.4);
  assert.deepEqual(numbers.warnings, ["near liquidation", "thin book"], "each warning once");
  // a risk in percent: the dollars are that share of the equity; without the equity they are the plan's loss
  const pct = riskNumbers(short(), plan(), [plan(), plan()], 10_000);
  assert.equal(pct.riskPct, 1);
  assert.equal(pct.riskUsd, 100);
  const unknown = riskNumbers(short(), plan({ est_max_loss_usd: 7 }), [plan(), plan()], null);
  assert.equal(unknown.riskUsd, 7);
  // a risk in dollars without the equity has no percent
  assert.equal(riskNumbers(box, plan(), [plan(), plan()], null).riskPct, null);
  // a target the plan said nothing about leaves the reward unknown
  const missing = riskNumbers(box, plan(), [plan(), plan({ reward_usd: null })], 5000);
  assert.equal(missing.rewardUsd, null);
  assert.equal(riskNumbers({ kind: "hline", a: { t: 0, px: 1 }, b: null }, plan(), [], null), null);
});

test("an entry at the touch is a Smart Maker; away from it, a level entry that waits for the price to come", () => {
  const touch = { bid: 99.9, ask: 100.1, last: 100, tick: 0.1 };
  assert.deepEqual(entryRoute("long", 99.9, touch), { kind: "maker" });
  assert.deepEqual(entryRoute("long", 100, touch), { kind: "maker" }, "inside the spread");
  assert.deepEqual(entryRoute("long", 99.8, touch), { kind: "maker" }, "a tick under the bid is still the touch");
  assert.deepEqual(entryRoute("long", 99.5, touch), { kind: "level", cross: "down" }, "a pullback buy: the price falls to it");
  assert.deepEqual(entryRoute("long", 101, touch), { kind: "level", cross: "up" }, "a breakout buy");
  assert.deepEqual(entryRoute("short", 100.1, touch), { kind: "maker" });
  assert.deepEqual(entryRoute("short", 100.2, touch), { kind: "maker" });
  assert.deepEqual(entryRoute("short", 101, touch), { kind: "level", cross: "up" }, "a short sold into a rise");
  assert.deepEqual(entryRoute("short", 99, touch), { kind: "level", cross: "down" }, "a breakdown sell");
  // no book yet: the last price stands for both sides
  assert.deepEqual(entryRoute("long", 100, { bid: null, ask: null, last: 100, tick: 0.1 }), { kind: "maker" });
  assert.match(routeText({ kind: "maker" }, "long", "100"), /Smart Maker.*never crosses the spread/);
  assert.match(routeText({ kind: "level", cross: "down" }, "long", "99.5"), /falls through 99.5.*capped limit buys/);
  assert.match(routeText({ kind: "level", cross: "up" }, "short", "101"), /rises through 101.*sells/);
});

test("the exchange stop carries the stop price and the targets as a ladder, or a plain take-profit for one that closes it all", () => {
  assert.deepEqual(boxStop(long()), { stop_px: 98, tp_px: 104 });
  assert.deepEqual(boxStop(short()), { stop_px: 102, tp_ladder: [{ px: 96, share_pct: 60 }, { px: 94, share_pct: 40 }] });
  assert.deepEqual(boxStop(long({ rr: { targets: [{ px: 104, share: 30 }], risk: { mode: "usd", value: 5 } } })), { stop_px: 98, tp_ladder: [{ px: 104, share_pct: 30 }] });
});

test("the order of a box: a Smart Maker with the maker form's settings, or a level entry, each with the plan's size and the exchange stop", () => {
  const maker = { offset: 0, maxChaseBps: 50, shield: true, strict: false };
  const smart = boxOrder("ETH", long(), { size: "2.5" }, { kind: "maker" }, maker);
  assert.equal(smart.path, "/api/chase/start");
  assert.deepEqual(smart.body, {
    coin: "ETH",
    is_buy: true,
    usd: null,
    size: 2.5,
    offset_ticks: 0,
    max_chase_bps: 50,
    slice_usd: null,
    reduce_only: false,
    shield_enabled: true,
    exchange_stop: { stop_px: 98, tp_px: 104 },
    stealth: false,
    split: false,
    zero_overfill: false,
  });
  const level = boxOrder("ETH", short(), { size: "1.2" }, { kind: "level", cross: "up" }, maker);
  assert.equal(level.path, "/api/entry/start");
  assert.deepEqual(level.body, {
    coin: "ETH",
    is_buy: false,
    level: 100,
    cross: "up",
    usd: null,
    size: 1.2,
    risk_usd: null,
    style: "limit",
    cap_bps: LEVEL_CAP_BPS,
    rest_s: LEVEL_REST_S,
    expires_in_s: null,
    exchange_stop: { stop_px: 102, tp_ladder: [{ px: 96, share_pct: 60 }, { px: 94, share_pct: 40 }] },
    protect: null,
  });
  assert.match(boxOrder("ETH", long(), { size: "0" }, { kind: "maker" }, maker), /no size/);
  assert.match(boxOrder("ETH", { kind: "hline", a: { t: 0, px: 1 }, b: null }, { size: "1" }, { kind: "maker" }, maker), /not an R:R box/);
});

test("why Execute waits: a replay, a spot pair, no link, stale data, no plan yet or a plan that sizes it to nothing", () => {
  const ready = { spot: false, replay: false, link: true, stale: null, plan: plan(), planError: "" };
  assert.equal(executeProblem(ready), null);
  assert.match(executeProblem({ ...ready, replay: true }), /Replay has its own R:R tool/);
  assert.match(executeProblem({ ...ready, spot: true }), /spot pair has no stop on the exchange/);
  assert.match(executeProblem({ ...ready, link: false }), /no connection/);
  assert.match(executeProblem({ ...ready, stale: "the book is old" }), /stale data: the book is old/);
  assert.equal(executeProblem({ ...ready, planError: "set the stop-loss price" }), "set the stop-loss price");
  assert.match(executeProblem({ ...ready, plan: null }), /waiting for the plan/);
  assert.match(executeProblem({ ...ready, plan: plan({ size: "0" }) }), /sizes this box to nothing/);
  // v1.2.0: an order the exchange would refuse for its size or its margin is not sent, and the reason is the button's
  assert.equal(executeProblem({ ...ready, plan: plan({ margin_ok: false }), free: 9.08 }), "needs $25.00 of margin, $9.08 is free");
  assert.equal(executeProblem({ ...ready, plan: plan({ margin_ok: false }) }), "needs $25.00 of margin, which is not free");
  assert.equal(executeProblem({ ...ready, plan: plan({ notional_usd: 7.7, size: "0.12" }) }), "below Hyperliquid's $10 minimum order");
});

test("the risk of the last box is remembered, and a stored one that is not a risk is the default", () => {
  assert.deepEqual(parseRiskPref(JSON.stringify({ mode: "pct", value: 0.5 })), { mode: "pct", value: 0.5 });
  assert.deepEqual(parseRiskPref(JSON.stringify({ mode: "usd", value: 120 })), { mode: "usd", value: 120 });
  assert.deepEqual(parseRiskPref(""), DEFAULT_RISK);
  assert.deepEqual(parseRiskPref("{no"), DEFAULT_RISK);
  assert.deepEqual(parseRiskPref(JSON.stringify({ mode: "eur", value: 5 })), DEFAULT_RISK);
  assert.deepEqual(parseRiskPref(JSON.stringify({ mode: "pct", value: 500 })), DEFAULT_RISK, "more than the whole equity");
  assert.deepEqual(parseRiskPref(JSON.stringify({ mode: "usd", value: -3 })), DEFAULT_RISK);
  assert.notEqual(parseRiskPref(""), DEFAULT_RISK, "a copy: a box changing its risk does not change the default");
});

test("a box is stored with the drawings and comes back as it was; a broken one is dropped", () => {
  const stored = [long(), short()];
  assert.deepEqual(parseDrawings(formatDrawings(stored)), stored);
  const bad = [long({ id: "a", b: { t: 1, px: 101 } }), long({ id: "b", rr: { targets: [], risk: { mode: "usd", value: 5 } } }), long({ id: "c", rr: { targets: [{ px: 104, share: 100 }], risk: { mode: "eur", value: 5 } } }), long({ id: "d", rr: undefined }), long({ id: "e" })];
  assert.deepEqual(
    parseDrawings(JSON.stringify(bad)).map((d) => d.id),
    ["e"],
  );
  const made = newDrawing("long", { t: 1, px: 100 }, { t: 2, px: 98 }, "n", { rr: { targets: [{ px: 104, share: 100 }], risk: { mode: "usd", value: 50 } } });
  assert.equal(made.kind, "long");
  assert.equal(made.rr.targets.length, 1);
});

import { boxConfirm } from "../src/riskBox.ts";

test("EXECUTE on the box asks nothing in PAPER; in LIVE it shows the order first unless 1-click trading is unlocked", () => {
  assert.equal(boxConfirm("paper", false), "send");
  assert.equal(boxConfirm("paper", true), "send");
  assert.equal(boxConfirm(undefined, false), "send", "a core that says nothing of its mode is not LIVE");
  assert.equal(boxConfirm("live", false), "ask");
  assert.equal(boxConfirm("live", true), "send");
});

// v1.3.1 (look-131, L): in LIVE the box asks first and shows the order's numbers. The answer placed what was frozen at the press of EXECUTE, whenever
// it came: a question left open while the price ran 1% sent a Smart Maker of the size worked out for the old entry, at the new touch, with the box's
// stop - a loss at the stop several times the "Risk" the question shows. The answer is refused once the order would no longer be the one shown.
test("the question of a box does not outlive its order: a market that left it makes the answer place nothing; a few ticks do not", () => {
  const tick = 0.1;
  const asked = { bid: 99.9, ask: 100.1, last: 100, tick };
  // a long from 100 with its stop at 99.5: the stop is 0.5 away
  const frozen = entryRoute("long", 100, asked);
  assert.deepEqual(frozen, { kind: "maker" });
  assert.equal(routeGone(frozen, "long", 100, 99.5, asked), null, "the market as it was");
  // the book moved two ticks while the question was read: the Smart Maker follows it, the same order
  assert.equal(routeGone(frozen, "long", 100, 99.5, { bid: 100.1, ask: 100.3, last: 100.2, tick }), null, "0.1 over the entry is a fifth of the stop's distance: within the slack");
  assert.equal(routeGone(frozen, "long", 100, 99.5, { bid: 99.7, ask: 99.9, last: 99.8, tick }), null, "a better price than the entry");
  // the price ran 1% up: bought there, the loss at the stop is three times the Risk shown
  const ran = routeGone(frozen, "long", 100, 99.5, { bid: 101, ask: 101.2, last: 101.1, tick });
  assert.equal(ran, "The market moved while this question was open: the entry is no longer at the best price, and the loss at the stop would be 200% larger than shown. Nothing was sent. Close this and press EXECUTE again for the order as it is now.");
  assert.match(routeGone(frozen, "long", 100, 99.5, { bid: 100.2, ask: 100.4, last: 100.3, tick }), /40% larger than shown/, "just past the slack");
  // the price fell through the stop: a buy there would be stopped at once
  assert.match(routeGone(frozen, "long", 100, 99.5, { bid: 99.4, ask: 99.6, last: 99.5, tick }), /^The market moved while this question was open: the price is beyond the stop of this box\. Nothing was sent/);
  // a wide stop (5 away): three ticks are a level entry by the route's own rule, and still the same order to the person
  assert.deepEqual(entryRoute("long", 100, { bid: 100.3, ask: 100.5, last: 100.4, tick }), { kind: "level", cross: "down" });
  assert.equal(routeGone(frozen, "long", 100, 95, { bid: 100.3, ask: 100.5, last: 100.4, tick }), null);
  // a short, the mirror: from 100 with its stop at 100.5
  const short = entryRoute("short", 100, asked);
  assert.deepEqual(short, { kind: "maker" });
  assert.equal(routeGone(short, "short", 100, 100.5, asked), null);
  assert.equal(routeGone(short, "short", 100, 100.5, { bid: 100.1, ask: 100.3, last: 100.2, tick }), null, "a better price for a sell");
  assert.match(routeGone(short, "short", 100, 100.5, { bid: 98.8, ask: 99, last: 98.9, tick }), /200% larger than shown/);
  assert.match(routeGone(short, "short", 100, 100.5, { bid: 100.5, ask: 100.7, last: 100.6, tick }), /beyond the stop/);
  // a level entry that waits for a rise through 101: still under it, the same order; at it, the same order; through it, the cross has happened
  const up = entryRoute("long", 101, asked);
  assert.deepEqual(up, { kind: "level", cross: "up" });
  assert.equal(routeGone(up, "long", 101, 100.5, asked), null);
  assert.equal(routeGone(up, "long", 101, 100.5, { bid: 100.9, ask: 101.1, last: 101, tick }), null, "the market came to the level");
  assert.match(routeGone(up, "long", 101, 100.5, { bid: 101.4, ask: 101.6, last: 101.5, tick }), /^The market moved while this question was open: the price has already passed the entry\. Nothing was sent/);
  // no book yet: nothing is refused on a guess
  assert.equal(routeGone(frozen, "long", 100, 99.5, { bid: null, ask: null, last: 0, tick }), null);
});
