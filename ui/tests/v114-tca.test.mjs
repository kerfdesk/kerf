// v1.1.4, the two arithmetic disagreements of Post-Trade TCA, on the page's side and on the sandbox core
// (the twin of the real core's tests in crates/kerf/src/tca_v114_tests.rs and core_savings.rs):
//
// 1. SESSION FEE SAVINGS (header) against SAVED BY MAKER FILLS (card): one function says what a maker fill
//    saved, one sum adds it up, one formatter prints it, so the two are the same string.
// 2. AVG WIN / AVG LOSS / EXPECTANCY: worked out on closed trades with their share of the entry fees and the
//    funding, so closed trades + what is still open = NET P&L, exactly.
//
// Pure: no DOM, no browser (tests/v114-tca-visual.test.mjs reads the real page).
import assert from "node:assert/strict";
import { test } from "node:test";
import { metricRows, openCostsNote } from "../src/analytics.ts";
import { analyticsOf } from "../src/demo/analytics.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { addSaving, bookFeeSavings, feeSavingsValue, makerFeeSaving, newFeeSavings, tcaOf } from "../src/demo/tca.ts";
import { fmtSavings } from "../src/format.ts";
import { feeSavingsText, readTca, scopeTag, signedMoney, tcaCards, TCA_NOTES } from "../src/tca.ts";

const NOW = 1_795_800_000_000;
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

/** a small deterministic generator (xorshift), so the property loops replay the same sequences */
function rng(seed) {
  let x = seed >>> 0 || 1;
  const next = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
  return { below: (n) => next() % Math.max(1, n), between: (lo, hi) => lo + (next() % 1_000_001) / 1_000_000 * (hi - lo) };
}

// problem 1: one figure, one formatter

const contract = (maker_saved_usd, range = "session", extra = {}) =>
  readTca({
    range,
    from_ms: 0,
    to_ms: 0,
    fills: 12,
    volume_usd: 50_000,
    fees: { paid_usd: 8, paid_bps: 1.6, maker_volume_usd: 40_000, taker_volume_usd: 10_000, maker_pct: 80, maker_saved_usd, vip_saved_usd: 0.4, builder_paid_usd: 1, taker_only_usd: 30, ...extra },
    adverse: { maker_fills: 8, measured_5s: 8, measured_30s: 8, cost_5s_usd: 0.5, cost_5s_bps: 0.1, cost_30s_usd: 1, cost_30s_bps: 0.2 },
    funding: { net_usd: 0, paid_usd: 0, received_usd: 0, cost_bps: 0 },
    slippage: { taker_fills: 4, slippage_usd: 0.2, slippage_bps: 0.1, stops: 0, stop_overrun_usd: null, stop_overrun_bps: null },
    main_leak: { key: "fees", usd: 8, bps: 1.6 },
  });

const makerRow = (view) => tcaCards(view)[0].rows.find((r) => r.id === "maker_saved");

test("the header's chip and the card's row print a figure with one formatter: the same string, whatever the number", () => {
  const values = [0, 1.22, 1.2, 1.2049999, 1.205, 1.2051, 0.01, 0.0036, 0.0049, 0.0099999, 0.05, 0.1, -0.0024, -0.5, 27, 1234.5, 12_345.678, -12.5, 1e-7, -1e-7];
  for (const value of values) {
    const header = feeSavingsText(value);
    const card = makerRow(contract(value)).value;
    assert.equal(card, header, `${value}`);
    // and it is the page's one savings formatter, not a second rounding
    assert.equal(header, fmtSavings(value), `${value}`);
  }
  // what the card did before (its own formatter: four decimals under ten cents) is not what the header printed
  assert.equal(signedMoney(0.05), "+$0.0500");
  assert.equal(feeSavingsText(0.05), "+$0.05");
  assert.equal(makerRow(contract(0.05)).value, "+$0.05");
  // the cent: 1.22 and 1.20 are two different strings
  assert.equal(feeSavingsText(1.2249), "+$1.22");
  assert.equal(feeSavingsText(1.2051), "+$1.21");
});

test("zero is exactly zero in both, and a figure the core could not give is a dash in both", () => {
  assert.equal(feeSavingsText(0), "$0.00");
  assert.equal(makerRow(contract(0)).value, "$0.00");
  assert.equal(makerRow(contract(0)).missing, false);
  for (const odd of [null, undefined, Number.NaN, Infinity]) {
    assert.equal(feeSavingsText(odd), "—");
  }
  const unknown = makerRow(contract(null));
  assert.equal(unknown.value, "—");
  assert.equal(unknown.value, feeSavingsText(null));
  assert.equal(unknown.missing, true);
  assert.equal(unknown.tone, "none");
});

test("the card labels its period: the session's figure is the header's, any other period says which", () => {
  const session = makerRow(contract(1.22, "session"));
  assert.equal(session.scope, "session");
  assert.match(session.hint, /same number as Fee savings in Desk Health/);
  const week = makerRow(contract(40.5, "7d"));
  assert.equal(week.scope, "7 days");
  assert.match(week.hint, /not the session/);
  assert.match(week.hint, /last 7 days/);
  assert.equal(makerRow(contract(1, "30d")).scope, "30 days");
  assert.equal(makerRow(contract(1, "all")).scope, "all time");
  assert.deepEqual(["session", "7d", "30d", "all"].map(scopeTag), ["session", "7 days", "30 days", "all time"]);
  // every maker fill, whatever sent the order, is in the definition the card states
  for (const kind of ["Smart Maker", "1-click limit", "Ladder", "Iceberg", "breakout entry", "TWAP slice", "pair leg", "router", "resting limit"]) assert.match(session.hint, new RegExp(kind));
  // the note under the cards says the same
  const note = TCA_NOTES.find((n) => n.title === "Fees").text;
  assert.match(note, /every maker fill/);
  assert.match(note, /Fee savings in Desk Health/);
});

test("maker fills the desk could not price are counted and named in the first card's caption", () => {
  const view = contract(1.5, "session", { maker_unpriced_fills: 2 });
  assert.equal(view.fees.maker_unpriced_fills, 2);
  assert.equal(tcaCards(view)[0].caption, "all taker $30.00 · 2 maker fills not priced");
  assert.match(tcaCards(view)[0].captionHint, /2 maker fills not priced: the desk does not know their market/);
  assert.equal(tcaCards(contract(1.5, "session", { maker_unpriced_fills: 1 }))[0].caption, "all taker $30.00 · 1 maker fill not priced");
  // none missing: the caption is as it was
  assert.equal(tcaCards(contract(1.5))[0].caption, "all taker $30.00");
  assert.equal(contract(1.5).fees.maker_unpriced_fills, 0, "an older core says nothing: nothing is missing");
});

// the sandbox's twin of the definition

test("the sandbox's one function says what a maker fill saved, as the core's does", () => {
  // $10,000 at 4.5 bps taker = 4.50 (a taker order carries no builder code); paid 1.50 in all, KERF's 0.50 inside: 4.50 - 1.50 (v1.3:
  // what was saved is net of everything the fill paid)
  assert.deepEqual(makerFeeSaving(true, 10_000, 0.00045, 1.5, 0.5), { kind: "saved", usd: 4.5 - 1.5 });
  assert.deepEqual(makerFeeSaving(true, 10_000, 0.00045, 1.5, null), { kind: "saved", usd: 4.5 - 1.5 });
  assert.deepEqual(makerFeeSaving(false, 10_000, 0.00045, 4.5, 0.5), { kind: "taker" });
  for (const unknown of [makerFeeSaving(true, 10_000, null, 1.5, 0.5), makerFeeSaving(true, 10_000, 0.00045, null, null), makerFeeSaving(true, Number.NaN, 0.00045, 1, null)]) assert.deepEqual(unknown, { kind: "unpriced" });
  // the sum: zero for no maker fill (a known zero), unknown for maker fills nobody can price, the priced sum beside some unpriced
  const sum = newFeeSavings();
  assert.equal(feeSavingsValue(sum), 0);
  addSaving(sum, makerFeeSaving(false, 100, 0.00045, 0.1, 0));
  assert.equal(feeSavingsValue(sum), 0, "a taker saved nothing");
  assert.ok(Object.is(feeSavingsValue(sum), 0), "a plain zero, not minus zero");
  addSaving(sum, makerFeeSaving(true, 100, null, 0.1, 0));
  assert.equal(feeSavingsValue(sum), null, "unknown, not zero");
  addSaving(sum, makerFeeSaving(true, 100, 0.00045, 0.01, 0));
  assert.ok(near(feeSavingsValue(sum), 100 * 0.00045 - 0.01));
  assert.equal(sum.unpriced, 1);
});

const fillRec = (t, coin, maker, usd, fee, builder, extra = {}) => ({ t, coin, isBuy: true, px: 100, sz: usd / 100, usd, liquidity: maker ? "maker" : "taker", fee, builder, m5: null, m30: null, ...extra });
const MARKETS = { BTC: { spot: false, takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 }, "@107": { spot: true, takerBps: 7, makerBps: 4, builderBps: 0.5 } };
const known = (coin) => MARKETS[coin] ?? null;

test("unknown market facts are unknown in the header's figure and the card's the same way (never a number and a dash)", () => {
  const fills = [fillRec(1000, "OLD", true, 10_000, 1.5, 0.5), fillRec(2000, "OLD", true, 5_000, 1, 0)];
  const running = newFeeSavings();
  for (const fill of fills) bookFeeSavings(running, fill, known(fill.coin));
  assert.equal(feeSavingsValue(running), null);
  const from = tcaOf({ fills, fundings: [], market: known, from_ms: 0, to_ms: 10_000 }, "7d");
  assert.equal(from.fees.maker_saved_usd, null);
  assert.equal(from.fees.maker_unpriced_fills, 2);
  const session = tcaOf({ fills, fundings: [], market: known, from_ms: 0, to_ms: 10_000, session_fee_savings: running }, "session");
  assert.equal(session.fees.maker_saved_usd, null);
  // the page reads both as dashes
  assert.equal(feeSavingsText(feeSavingsValue(running)), "—");
  assert.equal(makerRow(readTca(session)).value, "—");
  // a known market beside them: the same priced sum in both, with the same count missing
  const mixed = [...fills, fillRec(3000, "BTC", true, 10_000, 1.5, 0.5)];
  const sum = newFeeSavings();
  for (const fill of mixed) bookFeeSavings(sum, fill, known(fill.coin));
  const card = tcaOf({ fills: mixed, fundings: [], market: known, from_ms: 0, to_ms: 10_000, session_fee_savings: sum }, "session");
  assert.equal(card.fees.maker_saved_usd, feeSavingsValue(sum));
  assert.ok(near(card.fees.maker_saved_usd, 4.5 - 1.5));
  assert.equal(card.fees.maker_unpriced_fills, 2);
  assert.equal(makerRow(readTca(card)).value, feeSavingsText(feeSavingsValue(sum)));
});

test("a taker-only session: the header and the card both read exactly $0.00", () => {
  const fills = [fillRec(1000, "BTC", false, 10_000, 4.5, 0.5), fillRec(2000, "@107", false, 2_000, 1.4, 0)];
  const running = newFeeSavings();
  for (const fill of fills) bookFeeSavings(running, fill, known(fill.coin));
  assert.equal(feeSavingsValue(running), 0);
  const card = tcaOf({ fills, fundings: [], market: known, from_ms: 0, to_ms: 10_000, session_fee_savings: running }, "session");
  assert.equal(card.fees.maker_saved_usd, 0);
  assert.equal(makerRow(readTca(card)).value, "$0.00");
  assert.equal(feeSavingsText(feeSavingsValue(running)), "$0.00");
});

test("random sessions: the running sum, the audit of the range and the per-fill sum by hand are one figure", () => {
  const r = rng(0x2545f491);
  const owners = ["engine#1", "engine#2", "manual", "stop#3", "external"];
  const coins = ["BTC", "@107", "OLD"];
  for (let round = 0; round < 400; round += 1) {
    const fills = [];
    const running = newFeeSavings();
    let byHand = 0;
    let unpriced = 0;
    for (let i = 0, n = r.below(40); i < n; i += 1) {
      const coin = coins[r.below(3)];
      const maker = r.below(2) === 0;
      const usd = 100 + r.below(4000);
      const builder = owners[r.below(5)] === "external" ? 0 : r.between(0, 0.1);
      const fee = builder + r.between(-0.05, 1);
      const fill = fillRec(1000 + i, coin, maker, usd, fee, builder, { owner: owners[r.below(5)] });
      fills.push(fill);
      bookFeeSavings(running, fill, known(coin));
      if (maker) {
        if (known(coin)) byHand += usd * (known(coin).takerBps / 10_000) - fee;
        else unpriced += 1;
      }
    }
    assert.ok(near(running.usd, byHand), `round ${round}`);
    assert.equal(running.unpriced, unpriced, `round ${round}`);
    const range = tcaOf({ fills, fundings: [], market: known, from_ms: 0, to_ms: 100_000 }, "30d");
    assert.equal(range.fees.maker_saved_usd === null, feeSavingsValue(running) === null, `round ${round}`);
    if (range.fees.maker_saved_usd !== null) assert.ok(near(range.fees.maker_saved_usd, feeSavingsValue(running)), `round ${round}`);
    const session = tcaOf({ fills, fundings: [], market: known, from_ms: 0, to_ms: 100_000, session_fee_savings: running }, "session");
    assert.equal(session.fees.maker_saved_usd, feeSavingsValue(running), `round ${round}`);
    // the page prints the same string for both, to the cent
    assert.equal(makerRow(readTca(session)).value, feeSavingsText(feeSavingsValue(running)), `round ${round}`);
  }
});

// the sandbox's own session: every kind of order, one booking point

const FEE_RATE = { HYPE: 4.5, ETH: 4.5, BTC: 4.5, "'@107": 7, "@107": 7 };

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const get = (path) => sim.request("GET", path);
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, get, post, ok, run, tca: (range = "session") => get(`/api/analytics/tca?range=${range}`).body.data, session: () => sim.state().session };
}

/** the session CSV's fills: what the header and the card must both agree with, read a third way */
function csvFills(sim) {
  const lines = sim.csv().trimEnd().split("\n");
  const head = lines[0].split(",");
  const col = (name) => head.indexOf(name);
  return lines
    .slice(1)
    .map((line) => line.split(","))
    .filter((row) => row[col("trade_id")] !== "")
    .map((row) => ({ market: row[col("market")], owner: row[col("owner")], liquidity: row[col("liquidity")], notional: Number(row[col("notional_usd")]), fee: Number(row[col("fee_usd")]), builder: row[col("builder_fee_usd")] === "" ? 0 : Number(row[col("builder_fee_usd")]) }));
}

test("the sandbox: maker fills of every kind of order are in the header's figure and in the card's, the same dollars", () => {
  const d = desk(7);
  // a Smart Maker, a ladder, a passive TWAP, a spot Smart Maker, and a 1-click limit at the touch
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0 });
  d.ok("/api/ladder/start", { coin: "ETH", is_buy: false, orders: 5, start_bps: 0, end_bps: 50, total_usd: 2000 });
  d.ok("/api/twap/start", { coin: "BTC", is_buy: true, usd: 3000, duration_min: 3 });
  d.ok("/api/chase/start", { coin: "@107", is_buy: true, usd: 800, offset_ticks: 0 });
  d.ok("/api/oneclick/arm", { on: true });
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: d.sim.byCoin.get("HYPE").bid, usd: 300 });
  d.run(900);
  const fills = csvFills(d.sim);
  const maker = fills.filter((f) => f.liquidity === "maker");
  assert.ok(maker.length >= 4, `${maker.length} maker fills`);
  const owners = new Set(maker.map((f) => f.owner));
  assert.ok(owners.size >= 3, `maker fills of ${owners.size} different orders: ${[...owners]}`);
  const byHand = maker.reduce((sum, f) => sum + f.notional * ((FEE_RATE[f.market] ?? 4.5) / 10_000) - f.fee, 0);
  const header = d.session().fee_savings_usd;
  const card = d.tca("session").fees.maker_saved_usd;
  // (the CSV prints its dollars to six decimals at best: the by-hand sum is that close)
  assert.ok(near(header, byHand, 1e-4), `header ${header} by hand ${byHand}`);
  assert.equal(card, header, "the card carries the header's figure");
  assert.equal(feeSavingsText(header), feeSavingsText(card));
  // the other ranges add the same fills up (nothing was lost to the cap): the same figure within rounding dust
  for (const range of ["7d", "30d", "all"]) assert.ok(near(d.tca(range).fees.maker_saved_usd, header, 1e-9), range);
  // and the engines' own saving against a market order is a different measure that keeps its field
  assert.equal(typeof d.session().savings_usd, "number");
});

test("the sandbox: a taker-only session reads exactly zero in the header and the card", () => {
  const d = desk(7);
  assert.equal(d.session().fee_savings_usd, 0, "nothing filled yet");
  d.ok("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  d.ok("/api/order/market", { coin: "ETH", is_buy: false, usd: 500 });
  d.run(10);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  d.run(10);
  const fills = csvFills(d.sim);
  assert.ok(fills.length >= 3 && fills.every((f) => f.liquidity === "taker"), JSON.stringify(fills.map((f) => f.liquidity)));
  assert.equal(d.session().fee_savings_usd, 0);
  assert.equal(d.tca("session").fees.maker_saved_usd, 0);
  assert.equal(feeSavingsText(d.session().fee_savings_usd), "$0.00");
  assert.equal(makerRow(readTca(d.tca("session"))).value, "$0.00");
});

// problem 2: closed trades

const trade = (t, coin, isBuy, sz, fee, realized, extra = {}) => ({ t, usd: sz * 100, maker: false, fee, realized, feeInKind: false, coin, isBuy, sz, spot: false, ...extra });
const pay = (t, coin, usdc) => ({ t, usdc, coin });
const source = (fills, fundings = [], extra = {}) => ({ fills, fundings, from_ms: 0, to_ms: 1e15, network: "mainnet", account: null, mode: "paper", ...extra });

/** the accounting identity every answer keeps */
function identity(a, where = "") {
  const m = a.metrics;
  assert.ok(near(m.closed_net_usd + m.open_costs_usd, m.net_usd), `${where}: closed ${m.closed_net_usd} + open ${m.open_costs_usd} != net ${m.net_usd}`);
  assert.equal(m.wins + m.losses, m.closing_fills, where);
  const won = (m.avg_win_usd ?? 0) * m.wins;
  const lost = (m.avg_loss_usd ?? 0) * m.losses;
  assert.ok(near(won + lost, m.closed_net_usd), `${where}: avg win x wins ${won} + avg loss x losses ${lost} != closed ${m.closed_net_usd}`);
  if (m.closing_fills > 0) assert.ok(near(m.expectancy_usd * m.closing_fills, m.closed_net_usd), where);
  else assert.equal(m.expectancy_usd, null, where);
}

test("0 wins 3 losses with entry and exit fees and funding: three times the average loss is the net P&L, to the cent", () => {
  const fills = [];
  const fundings = [];
  for (const t of [1_000, 10_000, 20_000]) {
    fills.push(trade(t, "BTC", true, 1, 0.05, 0));
    fundings.push(pay(t + 3_000, "BTC", -0.1));
    fills.push(trade(t + 5_000, "BTC", false, 1, 0.04, -2.5));
  }
  const a = analyticsOf(source(fills, fundings), "all");
  const m = a.metrics;
  assert.deepEqual([m.wins, m.losses, m.closing_fills], [0, 3, 3]);
  assert.equal(m.avg_win_usd, null);
  assert.equal(m.win_rate_pct, 0);
  // each: -2.50 - 0.04 (exit) - 0.05 (entry) - 0.10 (funding)
  assert.ok(near(m.avg_loss_usd, -2.69), String(m.avg_loss_usd));
  assert.ok(near(m.net_usd, -8.07), String(m.net_usd));
  assert.ok(Math.abs(3 * m.avg_loss_usd - m.net_usd) < 0.005, "3 x AVG LOSS is NET P&L to the cent");
  assert.ok(near(m.expectancy_usd, -2.69));
  assert.ok(near(m.largest_loss_usd, -2.69));
  assert.ok(near(m.open_costs_usd, 0), "nothing is open");
  assert.equal(openCostsNote(m), null, "no footnote when nothing is left over");
  identity(a, "0W3L");
  // what the page prints
  const rows = Object.fromEntries(metricRows(m).map((r) => [r.key, r]));
  assert.equal(rows.avg_loss.value, "-$2.69");
  assert.equal(rows.net.value, "-$8.07");
  assert.equal(rows.win_rate.value, "0.0% · 0W 3L");
});

test("a partial close takes its share of the open lots' fees and funding; a close inside a lot takes a part of that lot's", () => {
  const a = analyticsOf(
    source(
      [trade(1_000, "BTC", true, 1, 0.1, 0), trade(2_000, "BTC", true, 1, 0.2, 0), trade(3_000, "BTC", true, 1, 0.3, 0), trade(10_000, "BTC", false, 1, 0.05, 1.0), trade(20_000, "BTC", false, 2, 0.07, 1.5)],
      [pay(5_000, "BTC", -0.3), pay(15_000, "BTC", -0.2)],
    ),
    "all",
  );
  const m = a.metrics;
  // close 1: 1.0 - 0.05 - (lot A: 0.1 fee + 0.1 funding) = 0.75 ; close 2: 1.5 - 0.07 - (B: 0.2 + 0.1 + 0.1, C: 0.3 + 0.1 + 0.1) = 0.53
  assert.deepEqual([m.wins, m.losses, m.closing_fills], [2, 0, 2]);
  assert.ok(near(m.largest_win_usd, 0.75), String(m.largest_win_usd));
  assert.ok(near(m.closed_net_usd, 1.28));
  assert.ok(near(m.avg_win_usd, 0.64));
  assert.ok(near(m.open_costs_usd, 0));
  identity(a, "3 lots, 1 + 2");
  const inside = analyticsOf(source([trade(1_000, "BTC", true, 2, 0.4, 0), trade(2_000, "BTC", false, 1, 0.1, 0.5)]), "all");
  // 0.5 - 0.1 - 0.2 (half of the entry fee); the other half waits with the open half
  assert.ok(near(inside.metrics.largest_win_usd, 0.2));
  assert.ok(near(inside.metrics.open_costs_usd, -0.2));
  assert.ok(near(inside.metrics.net_usd, 0));
  identity(inside, "inside a lot");
});

test("a flip closes the old side with its part of the fee and opens the new one with the rest", () => {
  const a = analyticsOf(source([trade(1_000, "ETH", true, 2, 0.2, 0), trade(2_000, "ETH", false, 5, 0.5, 1.0), trade(3_000, "ETH", true, 3, 0.3, -0.5)]), "all");
  const m = a.metrics;
  // 1.0 - 0.2 (2/5 of 0.5) - 0.2 (the long's entry fee) = 0.6 ; -0.5 - 0.3 - 0.3 (3/5 of 0.5, the short's entry fee) = -1.1
  assert.deepEqual([m.wins, m.losses], [1, 1]);
  assert.ok(near(m.largest_win_usd, 0.6));
  assert.ok(near(m.largest_loss_usd, -1.1));
  assert.ok(near(m.net_usd, -0.5));
  assert.ok(near(m.open_costs_usd, 0));
  identity(a, "flip");
});

test("two markets interleaved keep their own books", () => {
  const a = analyticsOf(
    source(
      [trade(1_000, "BTC", true, 1, 0.1, 0), trade(2_000, "ETH", false, 2, 0.2, 0), trade(4_000, "BTC", false, 1, 0.05, -0.8), trade(6_000, "ETH", true, 2, 0.3, 0.7)],
      [pay(3_000, "BTC", -0.02), pay(3_500, "ETH", 0.04), pay(5_000, "ETH", -0.01)],
    ),
    "all",
  );
  const m = a.metrics;
  // BTC: -0.8 - 0.05 - 0.10 - 0.02 = -0.97 ; ETH: 0.7 - 0.30 - 0.20 + 0.04 - 0.01 = 0.23
  assert.deepEqual([m.wins, m.losses], [1, 1]);
  assert.ok(near(m.largest_loss_usd, -0.97));
  assert.ok(near(m.largest_win_usd, 0.23));
  assert.ok(near(m.open_costs_usd, 0));
  identity(a, "two markets");
});

test("a position still open, or open before the range, reports what no closed trade carries and the footnote says so", () => {
  const fills = [trade(1_000, "BTC", true, 1, 0.1, 0), trade(2_000, "BTC", false, 0.5, 0.03, 0.4)];
  const a = analyticsOf(source(fills, [pay(1_500, "BTC", -0.06)]), "all");
  const m = a.metrics;
  // half of the lot closed: 0.4 - 0.03 - (0.05 fee + 0.03 funding) = 0.29 ; the rest keeps 0.08
  assert.ok(near(m.closed_net_usd, 0.29));
  assert.ok(near(m.open_costs_usd, -0.08));
  identity(a, "open at the end");
  const note = openCostsNote(m);
  assert.match(note, /Still open: -\$0\.08 of entry fees and funding/);
  assert.match(note, /Closed trades \+\$0\.29 \+ open -\$0\.08 = net P&L \+\$0\.21/);
  const rows = Object.fromEntries(metricRows(m).map((r) => [r.key, r]));
  assert.match(rows.net.hint, /Still open: -\$0\.08/);
  // open before the range: no entry fee in it, the funding of the range goes with the close
  const late = analyticsOf(source(fills, [pay(1_500, "BTC", -0.06), pay(1_900, "BTC", -0.02)], { from_ms: 1_800 }), "all");
  assert.ok(near(late.metrics.closed_net_usd, 0.36));
  assert.ok(near(late.metrics.open_costs_usd, -0.01));
  assert.ok(near(late.metrics.net_usd, 0.35));
  identity(late, "open before the range");
  // a close with no lot behind it still ends in a trade
  const ghost = analyticsOf(source([trade(1_000, "SOL", false, 3, 0.2, -1.0)], [pay(500, "SOL", 0.3)]), "all");
  assert.ok(near(ghost.metrics.closed_net_usd, -0.9));
  assert.ok(near(ghost.metrics.open_costs_usd, 0));
  identity(ghost, "no lot behind");
  // a core that does not send the numbers: no footnote and no crash
  assert.equal(openCostsNote({}), null);
  assert.equal(openCostsNote({ open_costs_usd: -0.5 }), null);
});

test("spot keeps its treatment: a buy's fee was paid in the token, a sale with a realized P&L is a trade", () => {
  const spot = (t, isBuy, sz, fee, realized, inKind) => ({ ...trade(t, "@107", isBuy, sz, fee, realized, { spot: true, feeInKind: inKind }) });
  const a = analyticsOf(source([spot(1_000, true, 10, 0.05, 0, true), spot(2_000, false, 4, 0.03, 0.6, false), { ...spot(3_000, false, 2, 0.02, -0.3, false), coin: "@8" }]), "all");
  const m = a.metrics;
  assert.deepEqual([m.wins, m.losses, m.closing_fills], [1, 1, 2]);
  assert.ok(near(m.largest_win_usd, 0.57));
  assert.ok(near(m.largest_loss_usd, -0.32));
  assert.ok(near(m.net_usd, 0.6 - 0.03 - 0.3 - 0.02));
  identity(a, "spot");
  // a sale with no realized P&L is no trade (the sandbox's sales are like that); what it cost waits with the rest
  const flat = analyticsOf(source([spot(1_000, true, 10, 0.05, 0, true), spot(2_000, false, 4, 0.03, 0, false)]), "all");
  assert.equal(flat.metrics.closing_fills, 0);
  assert.ok(near(flat.metrics.open_costs_usd, -0.03));
  identity(flat, "spot sale without realized");
});

test("a few hundred random journals: the identity holds in every one, for the whole of it and for any range", () => {
  const r = rng(0x9e3779b9);
  const coins = ["BTC", "ETH", "xyz:NVDA", "@107"];
  for (let round = 0; round < 400; round += 1) {
    const flat = round % 2 === 0;
    const pos = [0, 0, 0, 0];
    const fills = [];
    const fundings = [];
    let t = 1_000;
    const steps = 8 + r.below(40);
    for (let step = 0; step < steps + 4; step += 1) {
      const ending = step >= steps;
      if (ending && !flat) break;
      t += 1 + r.below(500);
      const c = ending ? step - steps : r.below(4);
      const spot = coins[c] === "@107";
      if (!spot && pos[c] !== 0 && r.below(3) === 0) {
        fundings.push(pay(t, coins[c], r.between(-0.3, 0.3)));
        t += 1;
      }
      const fee = r.below(12) === 0 ? 0 : r.between(0, 0.5);
      let isBuy;
      let sz;
      if (ending) {
        if (pos[c] === 0) continue;
        isBuy = pos[c] < 0;
        sz = Math.abs(pos[c]);
      } else {
        isBuy = spot && pos[c] <= 0 ? true : r.below(2) === 0;
        sz = (1 + r.below(6)) * 0.5;
        if (spot && !isBuy) sz = Math.max(0.5, Math.min(sz, pos[c]));
      }
      const signed = isBuy ? sz : -sz;
      const closing = (pos[c] > 0 && signed < 0) || (pos[c] < 0 && signed > 0);
      // a perp can close at exactly zero; the exchange gives a spot sale a realized P&L
      const realized = spot && isBuy ? 0 : closing ? (r.below(6) === 0 && !spot ? 0 : r.between(-3, 3)) : 0;
      pos[c] += signed;
      if (Math.abs(pos[c]) < 1e-9 || (spot && pos[c] < 0)) pos[c] = 0;
      fills.push(trade(t, coins[c], isBuy, sz, fee, realized, { spot, feeInKind: spot && isBuy }));
    }
    const whole = analyticsOf(source(fills, fundings), "all");
    identity(whole, `round ${round}`);
    if (flat) {
      assert.ok(near(whole.metrics.open_costs_usd, 0), `round ${round}: a journal that ends flat left ${whole.metrics.open_costs_usd} open`);
      assert.ok(Math.abs(whole.metrics.closed_net_usd - whole.metrics.net_usd) < 0.005, `round ${round}`);
    }
    const mid = Math.floor(t / 2);
    identity(analyticsOf(source(fills, fundings, { from_ms: mid }), "all"), `round ${round} from the middle`);
    identity(analyticsOf(source(fills, fundings, { to_ms: mid }), "all"), `round ${round} to the middle`);
    identity(analyticsOf(source(fills, fundings, { from_ms: Math.floor(mid / 2), to_ms: mid + Math.floor(mid / 2) }), "all"), `round ${round} in the middle`);
  }
});

test("the sandbox's own session keeps the identity, and the hints no longer say a closing fill's realized P&L decides", () => {
  const d = desk(7);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
  d.run(60);
  d.ok("/api/chase/start", { coin: "ETH", is_buy: false, usd: 2500, offset_ticks: 0 });
  d.run(300);
  d.ok("/api/positions/close", { coin: "ETH", fraction: 1, maker: false });
  d.run(60);
  const a = d.get("/api/analytics?range=session").body.data;
  identity(a, "the sandbox");
  assert.ok(a.metrics.closing_fills >= 2);
  // HYPE is half open: its entry fee and funding wait, and the footnote says how much
  assert.ok(a.metrics.open_costs_usd < 0, String(a.metrics.open_costs_usd));
  assert.match(openCostsNote(a.metrics), /Still open/);
  const rows = Object.fromEntries(metricRows(a.metrics).map((r) => [r.key, r]));
  assert.match(rows.win_rate.hint, /closed trade wins when its net beats zero/i);
  assert.match(rows.avg_loss.hint, /closed trades/);
  assert.doesNotMatch(rows.avg_win.hint, /closing fills, net of their fee\.$/);
});
