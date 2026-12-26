// REVIEW of 1.3 RC6: the Cost page's sums (src/costView.ts), the Journal page's lines and the life of an order (src/journalView.ts), and the
// page's promises: no request to the execution audit with a range it does not know, one Review of four pages, an old saved page reopens as Cost.
import assert from "node:assert/strict";
import { deskClockMs } from "../src/deskTime.ts";
import { exactLine } from "../src/logWords.ts";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  costCallout,
  costParts,
  costTiles,
  forecastRows,
  hourBarsBps,
  marketLines,
  netValue,
  scoreTiles,
} from "../src/costView.ts";
import { DEFAULT_DESK, REVIEW_PAGES, parseDesk } from "../src/deskShell.ts";
import {
  ENGINE_FILTERS,
  engineCounts,
  engineGroup,
  engineName,
  fillCost,
  fillOfOrder,
  inRange,
  isOrderAction,
  matchesEngine,
  matchesSearch,
  oidOf,
  builderText,
  orderLife,
  orderOfFill,
  spanText,
  splitSide,
  happened,
  resultWords,
  sourceName,
  taskOwners,
} from "../src/journalView.ts";
import { leakCardText, paidLeaks } from "../src/leaks.ts";

const line = (over = {}) => ({
  fills: 14,
  volume_usd: 40_000,
  fees_usd: 6.2,
  kerf_fee_usd: 1.1,
  unpriced_fees: 0,
  spread_usd: -2.4,
  spread_fills: 14,
  slippage_usd: 3.1,
  slippage_fills: 12,
  markout_usd: 5.5,
  markout_fills: 9,
  funding_usd: 0,
  stop_overrun_usd: null,
  stop_fills: 0,
  priority_usd: 0,
  total_usd: 12.4,
  total_bps: 3.1,
  ...over,
});
const leaks = (over = {}) => ({
  range: "7d",
  from_ms: 1,
  to_ms: 2,
  total: line(),
  main: "fees",
  by_market: [
    {
      key: "BTC",
      name: "BTC",
      ...line({ fills: 10, volume_usd: 30_000, total_usd: 6 }),
    },
    {
      key: "xyz:SP500",
      name: "SP500",
      ...line({ fills: 4, volume_usd: 10_000, total_usd: 6.4 }),
    },
    {
      key: "ETH",
      name: "ETH",
      ...line({ fills: 0, volume_usd: 0, total_usd: 0 }),
    },
  ],
  by_hour: Array.from({ length: 24 }, (_, h) => ({
    key: String(h).padStart(2, "0"),
    name: `${String(h).padStart(2, "0")}:00 UTC`,
    ...line({
      fills: h === 14 ? 14 : h === 3 ? 2 : 0,
      total_usd: h === 14 ? 12.4 : h === 3 ? -3.1 : 0,
    }),
  })),
  ...over,
});
const jrow = (over = {}) => ({
  coin: "BTC",
  name: "BTC",
  trades: 10,
  volume_usd: 30_000,
  maker_pct: 60,
  saved_vs_taker_usd: 4.5,
  saved_vs_twap_usd: 0,
  fees_usd: 4,
  builder_fees_usd: 0.8,
  realized_pnl_usd: 1,
  net_pnl_usd: 1,
  markout_5s_bps: null,
  markout_30s_bps: null,
  ...over,
});

test("Cost: the four figures of the range, in human words", () => {
  const tiles = costTiles(
    leaks(),
    jrow({ coin: "total", volume_usd: 40_000 }),
    false,
  );
  assert.deepEqual(
    tiles.map((tile) => tile.id),
    ["cost", "saved", "maker", "kerf"],
  );
  const by = Object.fromEntries(tiles.map((tile) => [tile.id, tile]));
  assert.equal(by.cost.value, "$12.40");
  assert.equal(by.cost.label, "Trading cost you");
  assert.match(by.cost.note, /^3\.1 bps of \$40\.0K$/);
  assert.match(by.saved.value, /\$4\.50/);
  assert.match(by.maker.value, /60%/);
  const hidden = costTiles(leaks(), jrow(), true);
  assert.ok(
    !hidden.some((tile) => /\$12|\$4\.5/.test(tile.value)),
    JSON.stringify(hidden.map((tile) => tile.value)),
  );
  const empty = costTiles(
    leaks({
      total: line({ fills: 0, volume_usd: 0, total_usd: 0, total_bps: null }),
    }),
    null,
    false,
  );
  assert.equal(empty[0].value, "—");
});

test("Cost: the parts, the biggest leak, the exchange's fee apart from KERF's", () => {
  const parts = costParts(line(), "fees", false);
  const by = Object.fromEntries(parts.map((part) => [part.id, part]));
  assert.equal(parts[0].label, "Hyperliquid's fee");
  assert.equal(
    by.fees.usd,
    6.2 - 1.1,
    "the exchange's fee is the fees without KERF's part",
  );
  assert.equal(by.kerf.usd, 1.1);
  assert.equal(by.spread.gain, true);
  assert.ok(
    !parts.some((part) => part.id === "priority"),
    "priority fees only when something was paid",
  );
  assert.ok(!costParts(line({ markout_usd: 0, stop_overrun_usd: null }), "fees", false).some((part) => ["markout", "stop_overrun"].includes(part.id)), "the markout and a stop's overrun stand in the table only when they are not zero");
  assert.ok(costParts(line({ markout_usd: 0.6, stop_overrun_usd: 0.3 }), "fees", false).filter((part) => ["markout", "stop_overrun"].includes(part.id)).length === 2);
  assert.ok(parts.every((part) => part.how.length > 0 && !/mid|maker|taker|markout/.test(part.how)), "what it is, without a term");
  // the words follow the sign of the figure
  const how = (id, usd) => costParts(line({ [`${id}_usd`]: usd }), "fees", false).find((part) => part.id === id).how;
  for (const [id, cost, gain] of [["slippage", /worse/, /better/], ["funding", /paid less received/, /received more than paid/], ["spread", /half the gap/, /earned the gap/], ["markout", /against/, /your way/]]) {
    assert.match(how(id, 2), cost);
    assert.match(how(id, -2), gain);
    assert.ok(!/mid|maker|taker|markout/.test(how(id, -2)), "without a term");
  }
  assert.ok(parts.filter((part) => part.main).length <= 1);
  // where the price went after a limit order filled is no payment: the last line, apart, and its size stretches no other bar
  assert.deepEqual(parts.filter((part) => part.apart).map((part) => part.id), ["markout"]);
  assert.equal(parts.at(-1).id, "markout");
  assert.match(by.markout.how, /^not a payment, a hint/);
  assert.equal(by.fees.width, 1, "the largest payment fills its bar, though the hint is larger");
  assert.ok(parts.every((part) => part.width >= 0 && part.width <= 1));
  assert.ok(
    costParts(line({ priority_usd: 0.4 }), "fees", false).some(
      (part) => part.id === "priority",
    ),
  );
});

test("Cost: the sum is what was paid, and adds up from the lines above the line; the hint is in none of the sums", () => {
  const audit = paidLeaks(leaks({ main: "markout", total: line({ markout_usd: 9, total_usd: 15.9 }) }));
  assert.ok(Math.abs(audit.total.total_usd - 6.9) < 1e-9, `${audit.total.total_usd}`);
  assert.ok(Math.abs(audit.total.total_bps - 1.725) < 1e-9);
  assert.equal(audit.main, "fees", "the largest payment, not the hint");
  const paid = costParts(audit.total, audit.main, false).filter((part) => !part.apart);
  assert.ok(Math.abs(paid.reduce((sum, part) => sum + part.usd, 0) - audit.total.total_usd) < 1e-9, "the lines add up to the figure on top");
  assert.equal(costTiles(audit, jrow(), false)[0].value, "$6.90");
  assert.ok(Math.abs(audit.by_market[0].total_usd - 0.5) < 1e-9, "a market's too");
  assert.equal(audit.by_hour[14].total_usd, 12.4 - 5.5, "and an hour's");
  assert.doesNotMatch(leakCardText(audit, "7d"), /markout/i, "the card for sharing says the same sum");
  // a gain after the fills is no income either
  assert.ok(Math.abs(paidLeaks(leaks({ total: line({ markout_usd: -3, total_usd: 3.9 }) })).total.total_usd - 6.9) < 1e-9);
});

test("Cost: limit orders that came out dearer say so, with no minus after the word saved", () => {
  const saved = (usd, hidden = false) => costTiles(leaks(), jrow({ saved_vs_taker_usd: usd }), hidden).find((tile) => tile.id === "saved");
  assert.deepEqual([saved(-0.0564).label, saved(-0.0564).value, saved(-0.0564).note], ["Limit orders cost", "$0.056", "more than market"]);
  assert.equal(saved(4.5).label, "Saved by limit orders");
  assert.doesNotMatch(saved(-3, true).value, /3/);
});

test("Cost: slippage gives no advice about the size: the audit does not know what stood at the best price", () => {
  const said = costCallout(leaks({ main: "slippage", total: line({ fees_usd: 1, kerf_fee_usd: 0, spread_usd: 0, slippage_usd: 5, markout_usd: 0, total_usd: 6 }) }), jrow(), false);
  assert.equal(said.lead, "Most of it is slippage.");
  assert.doesNotMatch(said.rest, /smaller/);
});

test("Cost: the one advice names the largest part and, for fees, what half of the market orders as limit orders would have saved", () => {
  const callout = costCallout(leaks(), jrow(), false);
  assert.match(callout.lead, /^(Most of it is|The largest part is) .+\.$/);
  assert.match(callout.rest, /Sending half of the market orders as Smart Maker would have cost about \$\d/);
  assert.equal(
    costCallout(leaks({ total: line({ fills: 0 }) }), null, false),
    null,
  );
  assert.match(
    costCallout(leaks({ main: null }), null, false).lead,
    /Nothing in this range cost you money/,
  );
  const hidden = costCallout(leaks(), jrow(), true);
  assert.ok(!/\$/.test(hidden.lead + hidden.rest), hidden.lead + hidden.rest);
});

test("Cost: the fee is called the market orders' only when they paid the larger part of it, and its figure is a third of what they paid", () => {
  // $6 of fees in $10: a dollar at market pays three times a dollar that waited, so the line is at 75% of limit volume
  const paid = (maker_pct, over = {}) =>
    costCallout(leaks({ total: line({ fees_usd: 6, kerf_fee_usd: 0, spread_usd: 1, slippage_usd: 1, funding_usd: 1, markout_usd: 1, stop_overrun_usd: 0, priority_usd: 0, total_usd: 10, ...over }) }), jrow({ maker_pct }), false);
  for (const maker of [75, 85, 100]) {
    const said = paid(maker);
    assert.equal(said.lead, "Most of it is Hyperliquid's fee.", `${maker}% by limit orders`);
    assert.equal(said.rest, " Most of your volume went by limit orders, which already pay the lower fee.");
  }
  const all = paid(0);
  assert.equal(all.lead, "Most of it is Hyperliquid's fee on market orders.");
  assert.match(all.rest, /half of them as Smart Maker would have cost about \$2\.00 less in fees/);
  // half by limit orders: three quarters of the fee is the market orders', $4.50 of $10: the largest part, and not most of it
  const half = paid(50);
  assert.equal(half.lead, "The largest part is Hyperliquid's fee on market orders.");
  assert.match(half.rest, /about \$1\.50 less in fees/);
  // just over the line their part ($3.08) is smaller than another part ($3.50): the sentence names the fee, not whose it was
  const close = paid(74, { spread_usd: 3.5, slippage_usd: 0.5, funding_usd: 0, markout_usd: 0 });
  assert.equal(close.lead, "Most of it is Hyperliquid's fee.");
  assert.match(close.rest, /half of the market orders as Smart Maker/);
});

test("Cost: the markets, dearest first, with the journal's maker share; the hours with the dearest marked", () => {
  const markets = marketLines(leaks(), [
    jrow(),
    jrow({ coin: "xyz:SP500", name: "SP500", maker_pct: 20 }),
  ]);
  assert.deepEqual(
    markets.map((market) => market.key),
    ["xyz:SP500", "BTC"],
    "a market without a fill is not listed; the dearest in bps is first",
  );
  assert.equal(markets[0].makerPct, 20);
  assert.equal(marketLines(leaks(), null)[0].makerPct, null);
  const { bars, dearest } = hourBarsBps(leaks().by_hour);
  assert.equal(bars.length, 24);
  assert.equal(dearest.key, "14");
  assert.equal(bars[14].height, 1);
  assert.equal(bars[3].height, 0, "an hour that earned has no bar");
  assert.equal(bars[0].height, 0);
});

test("Cost: the scorecard of the session and the forecast against the fact", () => {
  const card = {
    fills: 5,
    retreats: 2,
    confirmed_pct: 50,
    shield_saved_usd: 0.8,
    impact_saved_usd: 0.31,
    markout_30s_bps: -10,
    markouts_30s: 3,
    value_usd: 1.51,
    kerf_fee_usd: 0,
    net_usd: 1.51,
  };
  const tiles = scoreTiles(
    { ...card, maker_sent: 31, maker_filled: 27, maker_crossed: 4, maker_fill_p50_s: 18.2, maker_fill_p90_s: 52 },
    1.2,
    false,
  );
  assert.deepEqual(
    tiles.map((tile) => tile.label),
    ["Smart Maker", "Anti-Snipe", "Time to fill", "Crossed at end"],
  );
  assert.deepEqual(
    tiles.map((tile) => tile.value),
    ["27 / 31", "2 retreats", "18 s", "4"],
  );
  assert.equal(tiles[2].note, "median, p90 52 s");
  const empty = scoreTiles(card, null, false);
  assert.equal(empty[0].value, "0 / 0");
  assert.ok(empty.every((tile) => !/—|…/.test(tile.value + tile.note)), "no dash, no ellipsis");
  assert.equal(netValue(card, false).empty, false);
  assert.equal(netValue({ ...card, fills: 0 }, false).empty, true);
  const none = forecastRows(null);
  assert.deepEqual(
    none.map((row) => row.horizon),
    [10, 30, 60],
  );
  assert.ok(none.every((row) => row.fact == null && row.orders === 0));
  const fit = {
    calibration: [
      {
        horizon_s: 30,
        buckets: [
          { orders: 10, filled: 0.5, forecast: 0.6 },
          { orders: 30, filled: 0.7, forecast: 0.6 },
        ],
      },
    ],
  };
  const row = forecastRows(fit).find((entry) => entry.horizon === 30);
  assert.equal(row.orders, 40);
  assert.ok(
    Math.abs(row.fact - 0.65) < 1e-9 && Math.abs(row.forecast - 0.6) < 1e-9,
  );
});

// ---- the Journal ----

let seq = 0;
const row = (over = {}) => ({
  seq: ++seq,
  t_ms: 1_000,
  owner: "manual",
  kind: "ioc",
  coin: "BTC",
  detail: "BUY 0.02 @ 60000 Ioc",
  result: "filled",
  ok: true,
  paper: false,
  ...over,
});

test("Journal: the clock is UTC to the millisecond, spans are written by size", () => {
  assert.equal(deskClockMs(Date.UTC(2026, 11, 19, 14, 2, 9, 912), "utc"), "14:02:09.912");
  assert.equal(deskClockMs(NaN), "—");
  assert.equal(spanText(0.061), "61 µs");
  assert.equal(spanText(131), "131 ms");
  assert.equal(spanText(1372), "1,372 ms");
  assert.equal(spanText(12_400), "12.4 s");
});

test("Journal: engines, filters, search, range", () => {
  assert.equal(engineGroup("manual"), "manual");
  assert.equal(engineGroup("chase#3"), "smart maker");
  assert.equal(engineGroup("ladder#1"), "ladders");
  assert.equal(engineGroup("stop#2"), "stops");
  assert.equal(engineGroup("twap#1"), "twap");
  assert.equal(engineGroup("bot#7"), "bots");
  assert.equal(engineGroup("funding"), "other");
  assert.equal(engineName("chase#3"), "smart maker #3");
  assert.equal(engineName("manual"), "manual");
  assert.equal(engineName("funding"), "funding");
  const rows = [
    row({ owner: "chase#1" }),
    row({ owner: "manual", ok: false }),
    row({ owner: "bot#4" }),
    row({ owner: "funding", kind: "funding" }),
  ];
  const counts = engineCounts(rows);
  assert.equal(counts.all, 4);
  assert.equal(counts["smart maker"], 1);
  assert.equal(counts.refused, 1);
  assert.equal(counts.bots, 1);
  assert.deepEqual(
    rows.filter((entry) => matchesEngine(entry, "refused")),
    [rows[1]],
  );
  assert.equal(rows.filter((entry) => matchesEngine(entry, "all")).length, 4);
  assert.equal(ENGINE_FILTERS[0], "all");
  assert.ok(
    matchesSearch(
      row({ detail: "x", result: "resting oid 1002" }),
      "BTC",
      "1002",
    ),
  );
  assert.ok(matchesSearch(row({ owner: "chase#1" }), "Bitcoin", "SMART MAKER"));
  assert.ok(matchesSearch(row(), "Bitcoin", "  "));
  assert.ok(!matchesSearch(row(), "BTC", "zzz"));
  assert.deepEqual(inRange([{ t_ms: 5 }, { t_ms: 10 }], 7), [{ t_ms: 10 }]);
  assert.equal(inRange([{ t_ms: 5 }], null).length, 1);
  assert.deepEqual(splitSide("SELL 1.2 @ 3"), {
    side: "sell",
    rest: "1.2 @ 3",
  });
  assert.deepEqual(splitSide("oid 4"), { side: null, rest: "oid 4" });
  assert.equal(oidOf({ detail: "x", result: "resting oid 1002" }), "1002");
  assert.equal(oidOf({ detail: "oid 1001", result: "canceled" }), "1001");
  assert.equal(oidOf({ detail: "x", result: "filled" }), null);
});

test("Journal: the life of an order has the times the log has and says what is missing", () => {
  const order = row({
    t_ms: 10_000,
    owner: "chase#2",
    kind: "place",
    coin: "ETH",
    detail: "SELL 1.5 @ 1668 Alo",
    result: "resting oid 1003",
    decide_us: 210,
    sign_us: 159,
    ack_ms: 139,
  });
  const fill = row({
    t_ms: 10_500,
    owner: "engine#2",
    kind: "fill",
    fill: true,
    coin: "ETH",
    detail: "SELL 0.85 @ 1668 ($1420.80)",
    result: "maker",
  });
  const other = row({
    t_ms: 10_100,
    kind: "fill",
    fill: true,
    coin: "ETH",
    detail: "SELL 0.85 @ 1500 ($1275)",
    result: "maker",
  });
  const log = [order, other, fill];
  assert.equal(
    orderOfFill(fill, log),
    order,
    "a fill finds its order by market, side and price",
  );
  assert.equal(fillOfOrder(order, log), fill);
  const life = orderLife(order, log);
  assert.equal(life.about, "order");
  assert.deepEqual(
    life.steps.map((step) => step.id),
    ["decided", "signed", "sent", "ack", "filled"],
  );
  const by = Object.fromEntries(life.steps.map((step) => [step.id, step]));
  assert.equal(by.decided.known, true);
  assert.equal(by.signed.label, "signed in");
  assert.equal(by.signed.text, "159 µs");
  assert.equal(by.sent.known, false, "the log has no time of the send");
  assert.equal(by.sent.text, "—");
  assert.equal(by.ack.label, "exchange answered in");
  assert.equal(by.ack.text, "139 ms");
  assert.equal(by.filled.known, true);
  assert.ok(life.missing.includes("the time of the send"));
  assert.match(life.total, /to fill$/);
  const ofFill = orderLife(fill, log);
  assert.equal(ofFill.about, "fill");
  assert.equal(ofFill.order, order);
  assert.equal(ofFill.steps[1].text, "159 µs");
  // a fill whose order is not in the log keeps its own time and has no steps before it
  const lone = orderLife(fill, [fill]);
  assert.equal(lone.steps[0].known, false);
  assert.equal(lone.steps[4].known, true);
  assert.equal(lone.total, "");
});

test("Journal: a line is a sentence; a refusal keeps its own words", () => {
  const said = (kind, detail) => {
    const h = happened({ kind, detail });
    return [h.did, h.sideWord, h.rest].filter(Boolean).join(" ");
  };
  assert.equal(said("fill", "BUY 0.02 @ 60000 ($1200.00)"), "Bought 0.02 at 60,000 · $1,200.00");
  assert.equal(said("place", "SELL 1.5 @ 1668 Alo"), "Placed: sell 1.5 at 1,668");
  assert.equal(said("fill", "SELL 12345 @ 0.012345 ($152.40)"), "Sold 12345 at 0.012345 · $152.40", "a size and a small price keep their digits");
  assert.equal(exactLine({ kind: "ioc", owner: "manual", detail: "BUY 0.02 @ 60000 cap 60300 Ioc", result: "oid 7" }), "ioc · manual\nBUY 0.02 @ 60000 cap 60300 Ioc\noid 7");
  assert.equal(said("ioc", "BUY 0.02 @ 60000 cap 60300 Ioc"), "Sent at market: buy 0.02 at 60,000, no worse than 60,300");
  assert.equal(said("cancel", "oid 1001"), "Canceled: order 1001");
  assert.equal(said("cancel", "1 orders"), "Canceled: 1 order");
  assert.equal(said("cancel", "21 orders"), "Canceled: 21 orders");
  assert.equal(said("funding", "funding -$0.02 on 0.03 at 0.001%/h"), "funding -$0.02 on 0.03 at 0.001%/h", "its kind is said once");
  assert.equal(resultWords("resting oid 1002"), "waiting in the book");
  assert.equal(resultWords("taker"), "filled at market");
  assert.equal(resultWords("filled 0.0088 @ 1587.3"), "filled 0.0088 at 1,587.3");
  assert.equal(resultWords("filled 0.0011 of 0.0088 @ 1587.3"), "filled 0.0011 of 0.0088 at 1,587.3, the rest cancelled");
  assert.equal(resultWords("gateway: rule markets"), "gateway: rule markets");
  assert.equal(sourceName("manual"), "By hand");
  assert.equal(sourceName("chase#3"), "Smart Maker #3");
  assert.equal(sourceName("funding"), "funding");
});

test("Journal: a fill of a task is its tool's, by the task's own lines of that session", () => {
  const log = [
    row({ t_ms: 100, owner: "twap#1", kind: "place" }),
    row({ t_ms: 200, owner: "engine#1", kind: "fill" }),
    row({ t_ms: 900, owner: "chase#1", kind: "place" }),
    row({ t_ms: 950, owner: "engine#1", kind: "fill" }),
    row({ t_ms: 960, owner: "engine#8", kind: "fill" }),
    row({ t_ms: 970, owner: "stop#8", kind: "trigger" }),
  ];
  const ownerOf = taskOwners(log);
  assert.deepEqual(log.map(ownerOf), ["twap#1", "twap#1", "chase#1", "chase#1", "engine#8", "stop#8"]);
  assert.equal(sourceName(ownerOf(log[3])), "Smart Maker #1");
  assert.equal(sourceName("engine#8"), "Order worked by KERF #8");
  assert.equal(sourceName("iceberg#2"), "Iceberg #2");
  assert.equal(engineCounts(log.map((r) => ({ owner: ownerOf(r), ok: r.ok })))["smart maker"], 2, "the filter finds the fill too");
});

test("Journal: a refused order was never sent; a note of the desk is no order", () => {
  const refused = row({
    kind: "ioc",
    ok: false,
    result: "gateway: rule markets",
  });
  const life = orderLife(refused, [refused]);
  assert.equal(life.total, "never sent");
  assert.equal(life.steps.find((step) => step.id === "sent").known, false);
  assert.equal(life.steps.find((step) => step.id === "filled").text, "—");
  const note = row({
    owner: "funding",
    kind: "funding",
    detail: "funding -$0.02 on 0.03 at 0.001%/h",
    result: "booked",
  });
  assert.equal(orderLife(note, [note]).about, "none");
  assert.equal(isOrderAction(note), false);
  assert.equal(isOrderAction(row({ kind: "place" })), true);
});

test("Journal: the cost of a fill is only what its line carries", () => {
  assert.deepEqual(fillCost(row({ kind: "ioc" })), []);
  const fill = row({
    kind: "fill",
    fill: true,
    detail: "BUY 0.02 @ 60000 ($1200.00)",
    result: "taker",
    fee_usd: 0.54,
    slip_bps: -0.3,
    m30_bps: 0.2,
  });
  const cost = fillCost(fill);
  assert.deepEqual(
    cost.map((entry) => entry.id),
    ["fee", "slippage", "markout"],
  );
  assert.equal(cost[0].text, "4.5 bps");
  assert.equal(cost[0].tone, "cost");
  assert.equal(cost[1].tone, "gain");
  assert.equal(cost[2].text, "+0.2 bps");
  assert.equal(cost[0].width, 1);
  const bare = fillCost(
    row({
      kind: "fill",
      fill: true,
      detail: "BUY 0.02 @ 60000 ($1200.00)",
      m30_bps: -12,
    }),
  );
  assert.deepEqual(
    bare.map((entry) => entry.id),
    ["markout"],
  );
  assert.equal(bare[0].tone, "cost");
});

// ---- the page's promises ----

test("Review: four pages, Results first; an old saved page reopens as Costs, the Cost page never asks the execution audit", () => {
  assert.deepEqual(
    REVIEW_PAGES.map((page) => page.id),
    ["analytics", "cost", "journal", "replay"],
  );
  assert.equal(DEFAULT_DESK.review, "analytics");
  for (const kept of ["analytics", "cost", "replay"]) assert.equal(parseDesk({ v: 1, review: kept }).review, kept, "an id saved before the names changed opens its page");
  for (const old of ["leaks", "scorecard"])
    assert.equal(parseDesk({ v: 1, review: old }).review, "cost", old);
  assert.equal(parseDesk({ v: 1, review: "journal" }).review, "journal");
  const cost = readFileSync(
    new URL("../src/components/review/CostPage.tsx", import.meta.url),
    "utf8",
  )
    .split("\n")
    .filter((text) => !text.trim().startsWith("//"))
    .join("\n");
  assert.ok(
    !/analytics\/tca|tcaUrl|useTca|TcaSection/.test(cost),
    "the Cost page does not call the execution audit",
  );
});

test("Journal 1.3.0: a new line has the time of its send, its cloid, nonce and builder code", () => {
  const order = row({
    t_ms: 20_000,
    owner: "smart#4",
    kind: "place",
    coin: "BTC",
    detail: "BUY 0.0002 @ 87000 Alo",
    result: "resting oid 77",
    decide_us: 120,
    sign_us: 60,
    send_us: 900,
    ack_ms: 131,
    nonce: 1797663729912,
    cloid: "0x4b1e00000000000000000000000000a07c",
    builder: "kerf:0",
  });
  const life = orderLife(order, [order]);
  const sent = life.steps.find((step) => step.id === "sent");
  assert.equal(sent.known, true);
  assert.equal(sent.label, "sent after");
  assert.equal(sent.text, "900 µs");
  assert.ok(!life.missing.includes("the time of the send"));
  assert.equal(builderText("kerf:0"), "KERF · fee 0");
  assert.equal(builderText("kerf:5"), "KERF · fee 0.5 bps");
  assert.equal(builderText("other:10"), "the bot's own · fee 1.0 bps");
  assert.equal(builderText("none"), "none");
  assert.equal(builderText(undefined), null, "an older line shows no builder row");
  const page = readFileSync(new URL("../src/components/review/JournalPage.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /does not keep the cloid|Not in the journal/);
});

test("Analytics 1.3.0: by engine, the hold, the drawdown in percent", async () => {
  const { engineRows, holdText, drawdownPct } = await import("../src/analytics.ts");
  const rows = engineRows([
    { engine: "chase", fills: 4, trades: 2, wins: 2, net_usd: 3, fees_usd: 0.1, volume_usd: 1000, cost_bps: 1, avg_hold_ms: 60_000 },
    { engine: "split", fills: 2, trades: 2, wins: 0, net_usd: -1, fees_usd: 0.1, volume_usd: 1000, cost_bps: 1, avg_hold_ms: 120_000 },
    { engine: "manual", fills: 1, trades: 0, wins: 0, net_usd: -0.5, fees_usd: 0.05, volume_usd: 100, cost_bps: 5, avg_hold_ms: null },
  ]);
  assert.deepEqual(rows.map((r) => r.name), ["Smart Maker", "By hand"]);
  assert.equal(rows[0].trades, 4);
  assert.equal(rows[0].winPct, 50);
  assert.equal(rows[0].holdMs, 90_000);
  assert.equal(rows[0].costBps, 1);
  assert.equal(rows[1].winPct, null);
  assert.equal(holdText(42_000), "42 s");
  assert.equal(holdText(7 * 60_000), "7 min");
  assert.equal(holdText(3.2 * 3_600_000), "3.2 h");
  // equity 1000 now, the range made +100, the peak of the curve +200: 1100 at the peak, fell 110
  const pct = drawdownPct(
    { max_drawdown_usd: 110, max_drawdown_from_ms: 2, net_usd: 100 },
    [[1, 50], [2, 200], [3, 90], [4, 100]],
    1000,
  );
  assert.ok(Math.abs(pct - 10) < 1e-9, String(pct));
  assert.equal(drawdownPct({ max_drawdown_usd: 0, max_drawdown_from_ms: null, net_usd: 0 }, [], 1000), null);
  assert.equal(drawdownPct({ max_drawdown_usd: 5, max_drawdown_from_ms: 1, net_usd: 0 }, [], null), null);
});

// The core writes the tool beside the task's number (LEDGER 13): every name it can write is a word on the page, not its own key.
test("By tool names every tool the core writes in the journal", async () => {
  const { engineRows } = await import("../src/analytics.ts");
  const core = readFileSync(new URL("../../crates/kerf/src/core_tasks.rs", import.meta.url), "utf8");
  const from = core.indexOf("fn tool_of(");
  assert.ok(from > 0, "the core's list");
  const tools = [...new Set([...core.slice(from, core.indexOf("/// Who owns a fill", from)).matchAll(/"([a-z]+)"/g)].map((m) => m[1]))];
  assert.ok(tools.length >= 9 && tools.includes("iceberg"), tools.join(" "));
  const line = { fills: 1, trades: 1, wins: 1, net_usd: 1, fees_usd: 0.1, volume_usd: 100, cost_bps: 1, avg_hold_ms: 1000 };
  const bare = tools.filter((engine) => engineRows([{ engine, ...line }])[0].name === engine);
  assert.deepEqual(bare, []);
});
