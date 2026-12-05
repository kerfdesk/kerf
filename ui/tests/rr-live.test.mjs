// The live numbers of an R:R box: the size the risk buys, net P&L after the fees of each tier, the reward-to-risk, the
// new average entry when a position is open, and the liquidation estimate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { averageEntry, cutSize, feeLine, legBps, liquidationPx, riskDollars, riskLive, signedUsd } from "../src/rrLive.ts";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

// KERF's builder fee at each tier of the contract: Standard 0.5 bps, Pro VIP and Desk VIP with the referral 0.0, Pro 0.2, Desk 0.1
const TIERS = { standard: 0.5, referralVip: 0, pro: 0.2, desk: 0.1, growthStandard: 0.2 };
const rates = (builderBps, over = {}) => ({ makerBps: 1.5, takerBps: 4.5, builderBps, ...over });
const margin = { leverage: 10, maxLeverage: 20, cross: false, accountValue: null, otherMaintenanceUsd: 0 };
const box = (over = {}) => ({
  kind: "long",
  entry: 100,
  stop: 98,
  targets: [{ px: 104, share: 100 }],
  risk: { mode: "usd", value: 50 },
  equity: 10_000,
  rates: rates(0.5),
  szDecimals: 2,
  position: null,
  margin,
  ...over,
});

test("a leg pays the maker rate for the entry and the take-profit, the taker rate for the stop, and always the builder's fee", () => {
  const r = rates(0.5);
  assert.equal(legBps(r, "entry"), 2);
  assert.equal(legBps(r, "tp"), 2);
  assert.equal(legBps(r, "sl"), 5);
  assert.equal(legBps(r, "entry", false), 5, "a level entry that takes pays the taker rate");
  assert.equal(legBps(rates(0), "sl"), 4.5, "the 0.0 bps tier pays the exchange alone");
  assert.equal(legBps(rates(0.5, { makerBps: -0.2 }), "entry"), 0.5, "a rebate is not counted on");
});

test("the risk is dollars, or a share of the equity; a percent without equity cannot be worked out", () => {
  assert.equal(riskDollars({ mode: "usd", value: 50 }, null), 50);
  assert.equal(riskDollars({ mode: "pct", value: 0.5 }, 10_000), 50);
  assert.equal(riskDollars({ mode: "pct", value: 0.5 }, null), null);
  assert.equal(riskDollars({ mode: "pct", value: 0.5 }, 0), null);
  assert.equal(riskDollars({ mode: "usd", value: 0 }, 100), null);
});

test("the size makes the loss at the stop, fees of both legs included, equal the risk", () => {
  const live = riskLive(box({ szDecimals: 6 }));
  // entry 100, stop 98, maker 2 bps, stop 5 bps: per coin 2 + 0.02 + 0.049
  close(live.size, 50 / (2 + 0.02 + 0.049), 1e-5);
  close(-live.stopNetUsd, 50, 1e-3);
  close(live.askedUsd, 50);
  assert.equal(live.problem, null);
  close(live.notionalUsd, live.size * 100);
});

test("the size is cut down to the market's step, never rounded up", () => {
  assert.equal(cutSize(2.4999, 2), 2.49);
  assert.equal(cutSize(0.0099, 2), 0);
  assert.equal(cutSize(1234.5678, 0), 1234);
  const live = riskLive(box());
  assert.ok(live.size <= 50 / 2.069 + 1e-9);
  assert.ok(live.riskUsd <= 50 + 1e-9, "the loss at the stop is never over what was asked for");
});

test("net P&L at the target is the move less the fee of the entry's share and of the exit; at the stop, the loss and both fees", () => {
  const live = riskLive(box({ szDecimals: 4, rates: rates(0) }));
  const [row] = live.rows;
  const gross = 4 * live.size;
  const fees = live.size * (100 * 1.5 / 10_000) + live.size * (104 * 1.5 / 10_000);
  close(row.grossUsd, gross, 1e-9);
  close(row.feeUsd, fees, 1e-9);
  close(row.netUsd, gross - fees, 1e-9);
  close(row.r, 2);
  close(live.winNetUsd, gross - fees, 1e-9);
  close(live.stopNetUsd, -(2 * live.size + live.size * (100 * 1.5 / 10_000) + live.size * (98 * 4.5 / 10_000)), 1e-9);
});

test("the same box at each tier: the lower the builder's fee, the smaller the loss for the same size and the larger the win", () => {
  const net = {};
  for (const [tier, bps] of Object.entries(TIERS)) {
    // the risk is the loss at the stop with fees: a size is made from it, so compare per coin
    const live = riskLive(box({ rates: rates(bps), szDecimals: 6 }));
    net[tier] = { winPerCoin: live.winNetUsd / live.size, lossPerCoin: -live.stopNetUsd / live.size, size: live.size };
  }
  assert.ok(net.referralVip.winPerCoin > net.desk.winPerCoin && net.desk.winPerCoin > net.pro.winPerCoin && net.pro.winPerCoin > net.standard.winPerCoin);
  close(net.growthStandard.winPerCoin, net.pro.winPerCoin, 1e-12);
  assert.ok(net.referralVip.lossPerCoin < net.standard.lossPerCoin);
  assert.ok(net.referralVip.size > net.standard.size, "a cheaper tier buys a larger position for the same risk");
  // exact figure at the 0.0 tier: win per coin = 4 - 100*1.5bp - 104*1.5bp
  close(net.referralVip.winPerCoin, 4 - 0.015 - 0.0156, 1e-9);
  // and at Standard: the builder's 0.5 bp is added on each leg
  close(net.standard.winPerCoin, 4 - 100 * 2 / 10_000 - 104 * 2 / 10_000, 1e-9);
});

test("the reward-to-risk is net of fees, and below the gross figure", () => {
  const live = riskLive(box({ szDecimals: 6 }));
  assert.ok(live.grossRr > live.rr);
  close(live.grossRr, 2, 1e-6);
  assert.ok(live.rr > 1.8 && live.rr < 2);
  const two = riskLive(box({ targets: [{ px: 104, share: 50 }, { px: 108, share: 50 }], szDecimals: 6 }));
  close(two.grossRr, 3, 1e-6);
  assert.equal(two.rows.length, 2);
  assert.ok(two.rows[1].netUsd > two.rows[0].netUsd);
  const share = riskLive(box({ targets: [{ px: 104, share: 40 }], szDecimals: 6 }));
  close(share.grossRr, 2, 1e-6);
  assert.ok(share.winNetUsd < riskLive(box({ szDecimals: 6 })).winNetUsd, "a target that closes 40% wins 40%");
});

test("a short mirrors a long", () => {
  const long = riskLive(box({ szDecimals: 6, rates: rates(0) }));
  const short = riskLive(box({ kind: "short", stop: 102, targets: [{ px: 96, share: 100 }], szDecimals: 6, rates: rates(0) }));
  close(short.rows[0].r, 2);
  close(short.rows[0].grossUsd, 4 * short.size, 1e-9);
  assert.ok(short.stopNetUsd < 0);
  close(short.riskUsd, 50, 1e-3);
  assert.ok(Math.abs(short.size - long.size) / long.size < 0.01);
});

test("a risk in percent takes the equity; without it the box says so", () => {
  const pct = riskLive(box({ risk: { mode: "pct", value: 1 }, equity: 5_000, szDecimals: 6 }));
  close(pct.askedUsd, 50);
  const none = riskLive(box({ risk: { mode: "pct", value: 1 }, equity: null }));
  assert.equal(none.size, 0);
  assert.match(none.problem, /account's value/);
});

test("a box that cannot stand or cannot be sent says why", () => {
  assert.match(riskLive(box({ stop: 101 })).problem, /stop must be below the entry/);
  assert.match(riskLive(box({ kind: "short", stop: 99, targets: [{ px: 96, share: 100 }] })).problem, /stop must be above the entry/);
  assert.match(riskLive(box({ entry: 0 })).problem, /prices above zero/);
  assert.match(riskLive(box({ risk: { mode: "usd", value: 0 } })).problem, /enter the risk/);
  const tiny = riskLive(box({ risk: { mode: "usd", value: 1 }, szDecimals: 0 }));
  assert.equal(tiny.size, 0);
  assert.match(tiny.problem, /too small for one lot/);
  const small = riskLive(box({ risk: { mode: "usd", value: 0.18 }, szDecimals: 2 }));
  // v1.2.0: the same words as the EXECUTE button's reason
  assert.equal(small.problem, "below Hyperliquid's $10 minimum order");
});

test("with no position the average entry is the box's entry", () => {
  const live = riskLive(box());
  assert.equal(live.average.effect, "open");
  assert.equal(live.average.before, null);
  assert.equal(live.average.after, 100);
});

test("on top of a position on the same side the average entry is the size-weighted mean", () => {
  const live = riskLive(box({ szDecimals: 6, position: { szi: 10, entryPx: 90 } }));
  assert.equal(live.average.effect, "add");
  assert.equal(live.average.before, 90);
  close(live.average.after, (90 * 10 + 100 * live.size) / (10 + live.size), 1e-9);
  assert.ok(live.average.after > 90 && live.average.after < 100);
  assert.equal(live.average.sideAfter, "long");
  close(live.average.szAfter, 10 + live.size, 1e-9);
});

test("against a position the box reduces it (entry kept), closes it, or turns it over (the rest at the box's entry)", () => {
  const reduce = averageEntry("short", 100, 4, { szi: 10, entryPx: 90 });
  assert.deepEqual([reduce.effect, reduce.after, reduce.szAfter, reduce.sideAfter], ["reduce", 90, 6, "long"]);
  const close_ = averageEntry("short", 100, 10, { szi: 10, entryPx: 90 });
  assert.deepEqual([close_.effect, close_.after, close_.szAfter, close_.sideAfter], ["reduce", null, 0, null]);
  const reverse = averageEntry("short", 100, 15, { szi: 10, entryPx: 90 });
  assert.deepEqual([reverse.effect, reverse.after, reverse.szAfter, reverse.sideAfter], ["reverse", 100, -5, "short"]);
  const short = averageEntry("short", 100, 5, { szi: -10, entryPx: 110 });
  assert.equal(short.after, (110 * 10 + 100 * 5) / 15);
});

test("an isolated position is liquidated where its margin beyond the maintenance runs out", () => {
  // lev 10, max lev 20: rate 2.5%, margin 10%, available 7.5%: long entry 100 -> 100 - 100 * 0.075 / 0.975
  close(liquidationPx("long", 100, 1, margin), 100 - (100 * 0.075) / 0.975, 1e-9);
  // a short: price - (-1) * m / size / (1 + rate)
  close(liquidationPx("short", 100, 1, margin), 100 + (100 * 0.075) / 1.025, 1e-9);
  assert.ok(liquidationPx("long", 100, 1, { ...margin, leverage: 20 }) > liquidationPx("long", 100, 1, margin), "more leverage, closer to the price");
  assert.equal(liquidationPx("long", 100, 1, { ...margin, leverage: null }), null);
  assert.equal(liquidationPx("long", 100, 1, { ...margin, maxLeverage: null }), null);
  assert.equal(liquidationPx("long", 100, 0, margin), null);
});

test("a cross position draws on the account: its margin is the account's value less the maintenance of the rest", () => {
  const cross = { leverage: 10, maxLeverage: 20, cross: true, accountValue: 1_000, otherMaintenanceUsd: 100 };
  // size 10 at 100: notional 1000, maintenance 25; available 1000 - 100 - 25 = 875
  close(liquidationPx("long", 100, 10, cross), 100 - 875 / 10 / 0.975, 1e-9);
  // an account so large the position cannot be liquidated: below zero, so none
  assert.equal(liquidationPx("long", 100, 1, { ...cross, accountValue: 1_000_000 }), null);
  // an account with nothing beyond the maintenance margin is liquidated at the entry
  assert.equal(liquidationPx("long", 100, 10, { ...cross, accountValue: 100 }), 100);
});

test("the liquidation estimate of a box is that of the position after it fills", () => {
  const alone = riskLive(box({ szDecimals: 6 }));
  const piled = riskLive(box({ szDecimals: 6, position: { szi: 50, entryPx: 100 } }));
  assert.ok(alone.liquidation.px < 100 && alone.liquidation.distancePct < 0);
  close(alone.liquidation.distancePct, ((alone.liquidation.px - 100) / 100) * 100, 1e-9);
  assert.ok(piled.liquidation, "a position that grows has one too");
  const closing = riskLive(box({ szDecimals: 6, position: { szi: -1000, entryPx: 100 } }));
  assert.equal(closing.average.effect, "reduce");
  assert.ok(closing.liquidation, "the short that is left is the one it is worked out for");
  const flat = riskLive(box({ szDecimals: 6, position: { szi: -0.0001, entryPx: 100 }, risk: { mode: "usd", value: 0.0001 } }));
  assert.ok(flat.size >= 0);
});

test("dollars and the fee line are written with their signs", () => {
  assert.equal(signedUsd(98.123), "+$98.12");
  assert.equal(signedUsd(-51.3), "-$51.30");
  assert.equal(signedUsd(1234.5), "+$1,235");
  assert.equal(signedUsd(0), "$0.00");
  assert.equal(feeLine(rates(0.5)), "0.5 bps KERF + 1.5 maker / 4.5 taker");
  assert.equal(feeLine(rates(0)), "0 bps KERF + 1.5 maker / 4.5 taker");
});

// ---- the box stretched on the chart, turned over, and the page's context ----
import { flipBox, stretchedBox, boxProblem } from "../src/riskBox.ts";
import { riskContext } from "../src/chartRiskContext.ts";

const snap2 = (px) => Number(px.toFixed(2));

test("a press at the entry and a release at the stop make the box: a stop below is a long, a stop above a short, the target at 2R", () => {
  const long = stretchedBox({ t: 1_000_000, px: 100 }, 98, 1_000_000, 60_000, snap2);
  assert.equal(long.kind, "long");
  assert.equal(long.b.px, 98);
  assert.equal(long.rr.targets[0].px, 104);
  assert.equal(long.b.t - long.a.t, 24 * 60_000, "a release at the same time is the default width");
  const short = stretchedBox({ t: 0, px: 100 }, 101.5, 600_000, 60_000, snap2);
  assert.equal(short.kind, "short");
  assert.equal(short.rr.targets[0].px, 97);
  assert.equal(short.b.t, 600_000, "the pointer's time is the right edge");
  assert.equal(boxProblem(long.kind, long.a.px, long.b.px, long.rr.targets), null);
  assert.equal(boxProblem(short.kind, short.a.px, short.b.px, short.rr.targets), null);
});

test("a release on the entry or on a price that is none makes no box", () => {
  assert.equal(stretchedBox({ t: 0, px: 100 }, 100, 0, 60_000, snap2), null);
  assert.equal(stretchedBox({ t: 0, px: 100 }, 100.001, 0, 60_000, snap2), null, "less than the grid's step");
  assert.equal(stretchedBox({ t: 0, px: 100 }, -3, 0, 60_000, snap2), null);
});

test("turning a box over mirrors its stop and every target about the entry and keeps its sizes", () => {
  const box = { id: "x", kind: "long", a: { t: 0, px: 100 }, b: { t: 1_440_000, px: 98 }, rr: { targets: [{ px: 104, share: 60 }, { px: 108, share: 40 }], risk: { mode: "usd", value: 50 } } };
  const flipped = flipBox(box, snap2);
  assert.equal(flipped.kind, "short");
  assert.equal(flipped.b.px, 102);
  assert.deepEqual(flipped.rr.targets, [{ px: 96, share: 60 }, { px: 92, share: 40 }]);
  assert.deepEqual(flipped.rr.risk, box.rr.risk);
  assert.equal(flipped.id, "x");
  const back = flipBox(flipped, snap2);
  assert.deepEqual([back.kind, back.b.px, back.rr.targets], ["long", 98, box.rr.targets]);
  assert.equal(flipBox({ id: "h", kind: "hline", a: { t: 0, px: 1 }, b: null }, snap2), null);
  // a long whose far target mirrors below zero cannot be a short
  assert.equal(flipBox({ ...box, a: { t: 0, px: 10 }, b: { t: 1, px: 9 }, rr: { ...box.rr, targets: [{ px: 30, share: 100 }] } }, snap2), null);
});

const market = { growth_mode: false, max_leverage: 20, sz_decimals: 2, taker_bps: 4.5, maker_bps: 1.5, builder_bps: 0.5 };
const state = (over = {}) => ({
  positions: [{ coin: "ETH", szi: "2.5", entry_px: 3400, mark_px: 3500, notional: 8750, upnl: 250, realized: 0, leverage: 10, cross: false }, { coin: "BTC", szi: "-0.1", entry_px: 60000, notional: 6000 }],
  selected: { coin: "ETH", leverage: { value: 5, cross: true, source: "account", max: 20, cross_allowed: true } },
  session: { account_value: 12_500 },
  ...over,
});
const byCoin = new Map([["ETH", { max_leverage: 20 }], ["BTC", { max_leverage: 40 }]]);

test("the context of a box: the exchange's rates with KERF's builder fee of the tier, the equity, the open position and its margin", () => {
  const ctx = riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: state(), builderBps: 0 });
  assert.deepEqual(ctx.rates, { makerBps: 1.5, takerBps: 4.5, builderBps: 0 });
  assert.equal(ctx.equity, 12_500);
  assert.equal(ctx.position.szi, 2.5);
  assert.equal(ctx.position.entryPx, 3400);
  assert.ok(ctx.position.markPx === null || ctx.position.markPx > 0, "the mark the account value was taken at, when the state has it");
  assert.equal(ctx.margin.leverage, 10, "the position's own leverage first");
  assert.equal(ctx.margin.cross, false);
  assert.equal(ctx.margin.maxLeverage, 20);
  close(ctx.margin.otherMaintenanceUsd, 6000 / 80, 1e-9);
  assert.equal(ctx.szDecimals, 2);
});

test("with no position on the market the selected market's leverage is used; for another market nothing is known", () => {
  const flat = state({ positions: [] });
  assert.equal(riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: flat, builderBps: 0.5 }).margin.leverage, 5);
  assert.equal(riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: flat, builderBps: 0.5 }).margin.cross, true);
  assert.equal(riskContext({ coin: "SOL", market, marketByCoin: byCoin, hello: null, state: flat, builderBps: 0.5 }).margin.leverage, null);
  assert.equal(riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: null, builderBps: 0.5 }).equity, null);
});

test("without the market's rates and without the account's tier the page cannot say what a fill pays", () => {
  assert.equal(riskContext({ coin: "ETH", market: undefined, marketByCoin: byCoin, hello: null, state: state(), builderBps: 0.5 }), null);
  const hello = { fees: { source: "account", taker_bps: 4, maker_bps: 1 }, builder: { active: true, fee_bps_standard: 0.5, fee_bps_growth: 0.2 } };
  const ctx = riskContext({ coin: "ETH", market: { ...market, taker_bps: undefined }, marketByCoin: byCoin, hello, state: state(), builderBps: 0.2 });
  assert.deepEqual(ctx.rates, { makerBps: 1, takerBps: 4, builderBps: 0.2 });
});

import { panelLines } from "../src/rrLive.ts";

const textOf = (lines) => lines.map((line) => line.map((part) => part.text).join(""));

test("the box writes its size, risk, reward-to-risk, net P&L, liquidation and fee rates on itself", () => {
  const live = riskLive(box({ szDecimals: 2 }));
  const lines = panelLines({ kind: "long", name: "HYPE", live, equity: 10_000, rates: rates(0.5), fmtPx: (px) => px.toFixed(2), fmtSize: (n) => n.toFixed(2) });
  const text = textOf(lines);
  assert.match(text[0], /^LONG \d+\.\d\d HYPE · \$\d/);
  assert.match(text[1], /^risk \$\d+\.\d\d \(0\.50% eq\) · R:R 1:1\.9\d$/);
  assert.match(text[2], /^net TP \+\$\d+\.\d\d · SL -\$\d+\.\d\d$/);
  assert.match(text[3], /^liq ≈ \d+\.\d\d \(-\d+\.\d%\)$/);
  assert.equal(text[4], "fees 0.5 bps KERF + 1.5 maker / 4.5 taker");
  assert.equal(lines[2][1].tone, "gain");
  assert.equal(lines[2][3].tone, "loss");
});

test("an open position changes what the box says: the average entry, or what it does to the position", () => {
  const add = riskLive(box({ szDecimals: 2, position: { szi: 10, entryPx: 90 } }));
  const addLines = textOf(panelLines({ kind: "long", name: "X", live: add, equity: null, rates: rates(0), fmtPx: (px) => px.toFixed(2), fmtSize: String }));
  assert.ok(addLines.some((line) => /^avg 90\.00 → 9\d\.\d\d$/.test(line)), addLines.join(" | "));
  const reduce = riskLive(box({ szDecimals: 2, position: { szi: -50, entryPx: 105 } }));
  assert.equal(reduce.average.effect, "reduce", "the position is larger than the box");
  assert.ok(textOf(panelLines({ kind: "long", name: "X", live: reduce, equity: null, rates: rates(0), fmtPx: (px) => px.toFixed(2), fmtSize: String })).some((line) => /^reduces it, entry stays 105\.00$/.test(line)));
  const flat = textOf(panelLines({ kind: "long", name: "X", live: riskLive(box({ szDecimals: 2 })), equity: null, rates: rates(0), fmtPx: String, fmtSize: String }));
  assert.ok(!flat.some((line) => /avg|reduces|reverses/.test(line)), "a box with no position under it has no average to show");
});

test("a box that cannot be sized says why in one line", () => {
  const bad = riskLive(box({ stop: 101 }));
  const lines = textOf(panelLines({ kind: "long", name: "X", live: bad, equity: null, rates: rates(0), fmtPx: String, fmtSize: String }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^LONG a long's stop must be below the entry$/);
  const small = riskLive(box({ risk: { mode: "usd", value: 0.18 }, szDecimals: 2 }));
  const smallLines = textOf(panelLines({ kind: "long", name: "X", live: small, equity: null, rates: rates(0), fmtPx: String, fmtSize: (n) => n.toFixed(2) }));
  // v1.2.0: the chart and the panel's EXECUTE say it in the same words
  assert.ok(smallLines.some((line) => /^below Hyperliquid's \$10 minimum order$/.test(line)), "a box that is sized but too small to send says so under its numbers");
});

// v1.1.3: the liquidation of a box is marked approximate where cross margin is shared, and an open position shows the exchange's own figure

const crossState = (over = {}) => ({
  positions: [
    { coin: "ETH", szi: "2.5", entry_px: 3400, mark_px: 3500, notional: 8750, upnl: 250, realized: 0, leverage: 10, cross: true, liquidation_px: 2950 },
    { coin: "BTC", szi: "-0.1", entry_px: 60000, notional: 6000, leverage: 5, cross: true, liquidation_px: 71000 },
    { coin: "SOL", szi: "40", entry_px: 150, notional: 6000, leverage: 3, cross: false, liquidation_px: 90 },
  ],
  selected: { coin: "ETH", leverage: { value: 10, cross: true, source: "account", max: 20, cross_allowed: true } },
  session: { account_value: 12_500 },
  ...over,
});

test("the context of a box carries the exchange's own liquidation price of the open position and how many positions share its cross margin", () => {
  const ctx = riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: crossState(), builderBps: 0 });
  assert.equal(ctx.position.liquidationPx, 2950, "the exchange's figure, as the position state says it");
  // ETH and BTC are cross; SOL is isolated and shares nothing
  assert.equal(ctx.margin.crossShared, 2);
  // the same account, a box on a market with no position: it would be the third on the cross margin
  const fresh = riskContext({ coin: "DOGE", market, marketByCoin: byCoin, hello: null, state: crossState({ selected: { coin: "DOGE", leverage: { value: 5, cross: true, source: "account", max: 20, cross_allowed: true } } }), builderBps: 0 });
  assert.equal(fresh.position, null);
  assert.equal(fresh.margin.crossShared, 3);
  // an isolated market shares nothing
  const isolated = riskContext({ coin: "SOL", market, marketByCoin: byCoin, hello: null, state: crossState(), builderBps: 0 });
  assert.equal(isolated.margin.cross, false);
  assert.equal(isolated.margin.crossShared, 0);
  // a position with no liquidation price in the state (paper, an older core) has none to show
  const paper = riskContext({ coin: "ETH", market, marketByCoin: byCoin, hello: null, state: crossState({ positions: [{ coin: "ETH", szi: "1", entry_px: 3400, mark_px: 3500, notional: 3500, leverage: 10, cross: true }] }), builderBps: 0 });
  assert.equal(paper.position.liquidationPx, null);
  assert.equal(paper.margin.crossShared, 1);
});

test("the liquidation estimate is marked approximate only where cross margin is shared with other positions", () => {
  const cross = { leverage: 10, maxLeverage: 20, cross: true, accountValue: 1_000, otherMaintenanceUsd: 100 };
  const alone = riskLive(box({ margin: { ...cross, crossShared: 1 } }));
  assert.equal(alone.liquidation.sharedWith, null, "one cross position: the estimate is the exchange's rule");
  const shared = riskLive(box({ margin: { ...cross, crossShared: 3 } }));
  assert.equal(shared.liquidation.sharedWith, 3);
  assert.equal(shared.liquidation.px, alone.liquidation.px, "the number is the same: the mark says how far it can be trusted");
  assert.equal(riskLive(box({ margin: { ...cross, cross: false, leverage: 10, crossShared: 3 } })).liquidation.sharedWith, null, "isolated margin shares nothing");
  assert.equal(riskLive(box({ margin })).liquidation.sharedWith, null, "a context with no count (an older page) says nothing more than it did");
});

test("a box on a market with an open position shows the exchange's own liquidation price, and none without", () => {
  const open = { szi: 10, entryPx: 90, markPx: 100, liquidationPx: 80 };
  const live = riskLive(box({ position: open }));
  assert.equal(live.exchangeLiq.px, 80);
  close(live.exchangeLiq.distancePct, -20, 1e-9);
  assert.equal(riskLive(box({ position: { ...open, markPx: null } })).exchangeLiq.distancePct, -20, "from the box's entry when the mark is not known");
  assert.equal(riskLive(box({ position: { ...open, liquidationPx: null } })).exchangeLiq, null);
  assert.equal(riskLive(box({ position: { szi: 0, entryPx: 90, liquidationPx: 80 } })).exchangeLiq, null);
  assert.equal(riskLive(box({ position: null })).exchangeLiq, null);
});

test("the panel says '≈ est., cross margin shared with N positions' for a shared estimate and the exchange's own figure for an open position", () => {
  const cross = { leverage: 10, maxLeverage: 20, cross: true, accountValue: 1_000, otherMaintenanceUsd: 100 };
  const write = (live) => panelLines({ kind: "long", name: "X", live, equity: null, rates: rates(0), fmtPx: (px) => px.toFixed(2), fmtSize: String });
  const plain = textOf(write(riskLive(box({ margin: { ...cross, crossShared: 1 } }))));
  assert.ok(plain.some((line) => /^liq ≈ \d+\.\d\d \([+-]\d+\.\d%\)$/.test(line)), plain.join(" | "));
  assert.ok(!plain.some((line) => /est\.|exchange liq/.test(line)), "one position: nothing is added");
  const shared = write(riskLive(box({ margin: { ...cross, crossShared: 3 }, position: { szi: 10, entryPx: 90, markPx: 100, liquidationPx: 80 } })));
  const text = textOf(shared);
  assert.ok(text.some((line) => /^liq \d+\.\d\d \([+-]\d+\.\d%\)$/.test(line)), `the number, no "≈" in front of it: ${text.join(" | ")}`);
  assert.ok(text.includes("≈ est., cross margin shared with 3 positions"), text.join(" | "));
  assert.equal(shared.find((line) => line[0].text.startsWith("≈ est."))[0].tone, "warn", "in the warning tone");
  assert.ok(text.includes("open position: exchange liq 80.00 (-20.0%)"), text.join(" | "));
  assert.ok(!text.some((line) => /^liq ≈/.test(line)), "the exact-looking form is not used for a shared estimate");
  // a position open on the market but isolated or alone: the exchange's figure alone
  const own = textOf(write(riskLive(box({ margin: { ...cross, crossShared: 1 }, position: { szi: 10, entryPx: 90, markPx: 100, liquidationPx: 80 } }))));
  assert.ok(own.includes("open position: exchange liq 80.00 (-20.0%)") && !own.some((line) => /est\./.test(line)));
});
