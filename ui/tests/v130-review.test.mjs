// The words of the 1.3 Review pages and of the day counter, as plain code: the Leak Audit (src/leaks.ts), the receipt of an order
// (src/receipt.ts), "Today: fees, saved" (src/today.ts), and the sandbox's own Leak Audit (src/demo/leaks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { accuracyLine, accuracyTitle, accuracyUrl } from "../src/accuracy.ts";
import { dayStartMs, leaksCsv, leaksOf, startHourOf, todayOf } from "../src/demo/leaks.ts";
import { tcaNote, tcaStop } from "../src/demo/tca.ts";
import { hourBars, leakBps, leakCardLines, leakCardText, leakHeadline, leakMoney, leaksCsvUrl, leaksUrl, leakVerdict, leakViews } from "../src/leaks.ts";
import { filledText, receiptFacts, receiptHead, receiptMoney, receiptRows, receiptSeconds, receiptUrl } from "../src/receipt.ts";
import { dayStartLabel, localMidnightUtcHour, todayFeesText, todaySavedText, todayTitle } from "../src/today.ts";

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
    { key: "BTC", name: "BTC", ...line({ fills: 10 }) },
    { key: "xyz:SP500", name: "SP500", ...line({ fills: 4 }) },
  ],
  by_hour: Array.from({ length: 24 }, (_, h) => ({ key: String(h).padStart(2, "0"), name: `${String(h).padStart(2, "0")}:00 UTC`, ...line({ fills: h === 14 ? 14 : 0, total_usd: h === 14 ? 12.4 : h === 3 ? -3.1 : 0 }) })),
  ...over,
});

test("Leak Audit: money and bps as the page writes them", () => {
  assert.equal(leakMoney(12.4), "$12.40");
  assert.equal(leakMoney(0.042), "$0.042");
  assert.equal(leakMoney(-1.2), "-$1.20");
  assert.equal(leakMoney(-0.0001), "$0.00");
  assert.equal(leakMoney(12_345.6), "$12,346");
  assert.equal(leakMoney(null), "—");
  assert.equal(leakBps(12.4, 40_000), "3.1");
  assert.equal(leakBps(-1.6, 40_000), "-0.4");
  assert.equal(leakBps(1, 0), "—");
  assert.equal(leaksUrl("today", 3), "/api/analytics/leaks?range=today&start_h=3");
  assert.equal(leaksUrl("7d", 3), "/api/analytics/leaks?range=7d");
  assert.equal(leaksCsvUrl("today"), "/api/analytics/leaks.csv?range=today");
});

test("Leak Audit: the seven lines, the headline and the verdict", () => {
  const views = leakViews(line(), "fees");
  assert.deepEqual(views.map((v) => v.id), ["fees", "spread", "slippage", "markout", "funding", "stop_overrun", "priority"]);
  const by = Object.fromEntries(views.map((v) => [v.id, v]));
  assert.equal(by.fees.main, true);
  assert.equal(by.fees.bar, 1);
  assert.equal(by.spread.tone, "gain");
  assert.equal(by.slippage.measured, "on 12 of 14 fills");
  assert.equal(by.stop_overrun.measured, "no stop was filled");
  assert.equal(by.stop_overrun.money, "—");
  assert.equal(by.funding.tone, "none");
  assert.equal(leakHeadline(line()), "Execution cost $12.40 · 3.1 bps of $40.0K in 14 fills");
  assert.equal(leakHeadline(line({ total_usd: -2, total_bps: -0.5 })), "Execution earned $2.00 · -0.5 bps of $40.0K in 14 fills");
  assert.equal(leakHeadline(line({ fills: 0, volume_usd: 0 })), "No fills in this range");
  assert.match(leakVerdict(leaks()), /^The largest leak is fees: \$6\.20 \(50% of the total\)\. What the fills paid/);
  assert.equal(leakVerdict(leaks({ main: null })), "No line of this range is a cost.");
  assert.equal(leakVerdict(leaks({ total: line({ fills: 0 }) })), "Nothing was filled in this range.");
});

test("Leak Audit: the card for sharing has bps and market names, and no dollars", () => {
  const card = leakCardLines(leaks(), "7d");
  assert.equal(card.title, "Execution cost · week");
  assert.equal(card.total, "3.1 bps");
  assert.deepEqual(card.lines.map((l) => l.label), ["Fees", "Spread", "Slippage", "Funding"], "the 30 s move after a limit fill is no payment: the card has none of it");
  assert.equal(card.foot, "BTC · SP500");
  const text = leakCardText(leaks(), "7d");
  assert.ok(!text.includes("$"), text);
  assert.ok(!/0x[0-9a-f]{6}/i.test(text));
  assert.match(text, /^KERF - execution cost · week: 3\.1 bps of volume\nFees: 1\.6 bps\n/);
  const bars = hourBars(leaks().by_hour);
  assert.equal(bars.length, 24);
  assert.equal(bars[14].height, 1);
  assert.equal(bars[3].height, 0.25);
  assert.equal(bars[0].height, 0);
});

const receipt = (over = {}) => ({
  id: 77,
  t_ms: 1,
  owner: "engine#12",
  coin: "BTC",
  name: "BTC",
  side: "buy",
  way: "smart_maker",
  urgency: "normal",
  sz: 0.01,
  notional_usd: 1000,
  mid: 100_000,
  filled_sz: 0.01,
  filled_usd: 1000,
  filled_pct: 100,
  fills: 2,
  maker_pct: 100,
  estimate: { usd: 0.21, p25_usd: 0.12, p75_usd: 0.33, median_s: 25, chance: 0.8, within_s: 60 },
  expected: { usd: 0.21, bps: 2.1, fees_usd: 0.26, price_usd: -0.05, seconds: 25 },
  actual: { usd: 0.24, bps: 2.4, fees_usd: 0.26, price_usd: -0.02, seconds: 31 },
  diff: { usd: 0.03, bps: 0.3, fees_usd: 0, price_usd: 0.03, seconds: 6 },
  in_range: true,
  taker_usd: 0.45,
  saved_vs_taker_usd: 0.21,
  unpriced_fees: 0,
  markout_30s_usd: -0.04,
  markout_fills: 2,
  lines: [],
  ...over,
});

test("receipt: the same lines by estimate and by fact, and the difference", () => {
  assert.equal(receiptMoney(0.21), "$0.21");
  assert.equal(receiptMoney(0.042), "$0.042");
  assert.equal(receiptMoney(-0.05), "-$0.050");
  assert.equal(receiptMoney(undefined), "—");
  assert.equal(receiptSeconds(0.4), "under 1 s");
  assert.equal(receiptSeconds(25.2), "25 s");
  assert.equal(receiptSeconds(150), "2.5 min");
  assert.equal(receiptHead(receipt()), "BUY 0.01 BTC · Smart Maker · Normal");
  assert.equal(receiptHead(receipt({ way: "taker", urgency: null, side: "sell" })), "SELL 0.01 BTC · Taker");
  const rows = receiptRows(receipt());
  assert.deepEqual(rows.map((r) => r.id), ["cost", "bps", "fees", "price", "time"]);
  const [cost, bps, fees, , time] = rows;
  assert.deepEqual([cost.estimate, cost.actual, cost.diff, cost.tone], ["≈ $0.21", "$0.24", "+$0.030", "worse"]);
  assert.deepEqual([bps.estimate, bps.actual, bps.diff], ["2.1 bps", "2.4 bps", "+0.3 bps"]);
  assert.equal(fees.tone, "even");
  assert.equal(time.estimate, "~25 s");
  // nothing filled yet: the estimate stands alone
  const waiting = receiptRows(receipt({ actual: null, diff: null, fills: 0 }));
  assert.deepEqual([waiting[0].actual, waiting[0].diff, waiting[0].tone], ["—", "—", "even"]);
  assert.equal(receiptUrl(77), "/api/cost/receipt?est=77");
});

test("receipt: the facts under the table", () => {
  const facts = receiptFacts(receipt());
  assert.equal(facts[0], "Filled whole in 2 fills, 100% of it as a maker.");
  assert.equal(facts[1], "The cost is inside the range half of such orders were expected to land in ($0.12 – $0.33).");
  assert.equal(facts[2], "A market order was estimated at $0.45: this one cost $0.21 less.");
  assert.equal(facts[3], "30 s after the fills the price had moved $0.040 against it.");
  assert.deepEqual(receiptFacts(receipt({ fills: 0 })), ["Nothing of the order has filled."]);
  // the market's move while the order waited has its own row and its own sentence
  const moved = receipt({ wait_usd: 0.25, wait_bps: 2.5, diff_less_wait_usd: -0.22, diff_less_wait_bps: -2.2 });
  assert.deepEqual(receiptRows(moved).map((r) => r.id), ["cost", "bps", "fees", "price", "wait", "time"]);
  const waitRow = receiptRows(moved)[4];
  assert.deepEqual([waitRow.estimate, waitRow.actual, waitRow.diff, waitRow.tone], ["—", "$0.25", "—", "worse"]);
  assert.equal(receiptFacts(moved)[2], "The market moved $0.25 against the order while it waited; apart from that the cost was $0.22 below the estimate.");
  assert.equal(receiptFacts(receipt({ wait_usd: -0.0001, diff_less_wait_usd: 0.0002 }))[2], "The market did not move while the order waited; apart from that the cost was as estimated.");
  assert.equal(receiptRows(receipt({ actual: null, diff: null, fills: 0, wait_usd: null })).length, 5);
  const part = receiptFacts(receipt({ filled_pct: 40, in_range: false, saved_vs_taker_usd: -0.1, markout_30s_usd: null, unpriced_fees: 1 }));
  assert.equal(part[0], "Filled 40% in 2 fills, 100% of it as a maker.");
  // (v1.3.1) the Receipt of a market order does not compare it with a market order: it read "A market order was estimated at $0.45: this one cost
  // $0.03 more", which is the order against its own estimate, said as if another way had been weighed
  const market = receiptFacts(receipt({ way: "taker", urgency: null, maker_pct: 0, saved_vs_taker_usd: -0.03 }));
  assert.equal(market.some((fact) => /^A market order was estimated/.test(fact)), false, market.join(" | "));
  assert.equal(receiptFacts(receipt({ saved_vs_taker_usd: -0.03 })).some((fact) => fact === "A market order was estimated at $0.45: this one cost $0.030 more."), true, "any other way still says it");
  // (v1.3.1) a part is never written as the whole: 99.6% read "Filled 100%"
  assert.equal(receiptFacts(receipt({ filled_pct: 99.6 }))[0], "Filled 99.6% in 2 fills, 100% of it as a maker.");
  assert.equal(receiptFacts(receipt({ filled_pct: 99.94 }))[0], "Filled 99.9% in 2 fills, 100% of it as a maker.");
  assert.equal(receiptFacts(receipt({ filled_pct: 99.5 }))[0], "Filled 99.5% in 2 fills, 100% of it as a maker.");
  assert.equal(receiptFacts(receipt({ filled_pct: 99.96 }))[0], "Filled whole in 2 fills, 100% of it as a maker.");
  assert.deepEqual([0.04, 0.1, 12.34, 40, 40.04, 99, 99.49, 99.949].map(filledText), ["under 0.1%", "0.1%", "12.3%", "40%", "40%", "99%", "99.4%", "99.9%"]);
  assert.equal(part[1], "The cost is outside the range half of such orders were expected to land in.");
  assert.equal(part[2], "A market order was estimated at $0.45: this one cost $0.10 more.");
  assert.match(part[3], /^1 fill came without a fee/);
});

test("accuracy: the estimates against the fills, in one line", () => {
  const total = { orders: 150, compared: 143, median_abs_diff_bps: 0.21, median_diff_bps: 0.08, in_range_pct: 52.4 };
  assert.equal(accuracyLine(total), "Estimates against the fills: the middle miss is 0.2 bps over 143 orders; 52% landed inside the estimate's range");
  assert.equal(accuracyLine({ ...total, compared: 1, in_range_pct: null }), "Estimates against the fills: the middle miss is 0.2 bps over 1 order");
  assert.equal(
    accuracyLine({ ...total, median_abs_wait_bps: 0.9, median_abs_diff_less_wait_bps: 0.04 }),
    "Estimates against the fills: the middle miss is 0.2 bps over 143 orders (0.0 bps apart from the market's move while they waited); 52% landed inside the estimate's range",
  );
  assert.equal(accuracyLine({ orders: 3, compared: 0, median_abs_diff_bps: null, median_diff_bps: null, in_range_pct: null }), null);
  assert.equal(accuracyUrl("today", 3), "/api/cost/accuracy?range=today&limit=0&start_h=3");
  assert.equal(accuracyUrl("7d", 3), "/api/cost/accuracy?range=7d&limit=0");
  const title = accuracyTitle({
    range: "today",
    from_ms: 0,
    total,
    by_way: [
      { key: "taker", name: "Taker", ...total, compared: 20, median_abs_diff_bps: 0.4, median_diff_bps: -0.3 },
      { key: "smart_maker", name: "Smart Maker", ...total, compared: 123, median_diff_bps: 0.02 },
      { key: "twap", name: "Passive TWAP", orders: 2, compared: 0, median_abs_diff_bps: null, median_diff_bps: null, in_range_pct: null },
    ],
    by_market: [{ key: "BTC", name: "BTC", ...total }],
  });
  assert.match(title, /Taker: 0\.4 bps over 20 orders, costing 0\.3 bps less than estimated in the middle\. Smart Maker: 0\.2 bps over 123 orders\. Passive TWAP: 2 orders, none filled\. BTC: 0\.2 bps over 143 orders, costing 0\.1 bps more/);
  assert.ok(!title.includes("$"));
});

test("today: the figure of the header and its tooltip", () => {
  const today = { start_ms: 0, start_h: 0, fees_usd: 1.236, unpriced_fees: 0, fills: 12, saved_vs_taker_usd: 0.62, saved_unpriced: 0, complete: true };
  assert.equal(todayFeesText(today), "$1.24");
  assert.equal(todaySavedText(today), "$0.62");
  assert.equal(todaySavedText({ ...today, saved_vs_taker_usd: null }), "—");
  assert.equal(todayFeesText({ ...today, fees_usd: -0.3 }), "-$0.30");
  assert.equal(dayStartLabel(0), "00:00 UTC");
  assert.equal(dayStartLabel(27), "03:00 UTC");
  // a computer three hours east of UTC begins its day at 21:00 UTC, one five hours west at 05:00
  assert.equal(localMidnightUtcHour(-180), 21);
  assert.equal(localMidnightUtcHour(300), 5);
  assert.equal(localMidnightUtcHour(0), 0);
  assert.match(todayTitle(today), /^Today: 12 fills since 00:00 UTC; fees \$1\.24 .*the maker fills saved \$0\.62 against the taker fee/);
  assert.match(todayTitle({ ...today, complete: false, unpriced_fees: 2 }), /2 fills without a reported fee are not in the fees\. The fills from before this session are still being read\./);
  assert.match(todayTitle(null), /not read yet/);
});

test("sandbox: its Leak Audit and day counter add up from its own fills", () => {
  const HOUR = 3_600_000;
  const now = 500_000 * HOUR + 30 * 60_000; // half past an hour that is 08:00 UTC
  assert.equal(Math.floor(now / HOUR) % 24, 8);
  assert.equal(dayStartMs(now, 0), now - 30 * 60_000 - 8 * HOUR);
  assert.equal(dayStartMs(now, 6), now - 30 * 60_000 - 2 * HOUR);
  assert.equal(dayStartMs(now, 9), now - 30 * 60_000 - 23 * HOUR);
  assert.equal(startHourOf(null), 0);
  assert.equal(startHourOf("23"), 23);
  assert.equal(startHourOf("24"), null);
  assert.equal(startHourOf("x"), null);
  const fill = (over) => ({ t: now - 60_000, coin: "BTC", isBuy: true, px: 100, sz: 10, usd: 1000, liquidity: "maker", fee: 0.2, builder: 0.05, m5: null, m30: null, ...over });
  const maker = fill({ m30: -2 }); // the mid went 2 bps against it
  const taker = fill({ liquidity: "taker", fee: 0.45, builder: 0, px: 100.1, usd: 1001 });
  tcaNote(taker, 100);
  const stopped = fill({ coin: "ETH", isBuy: false, liquidity: "taker", fee: 0.45, builder: 0, px: 99.5, usd: 995 });
  tcaNote(stopped, 100);
  tcaStop(stopped, 99.8, "sl");
  const old = fill({ t: now - 3 * 24 * HOUR });
  const source = {
    fills: [old, maker, taker, stopped],
    fundings: [{ t: now - 120_000, usdc: -0.3, coin: "BTC" }],
    market: () => ({ spot: false, takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 }),
    name: (coin) => coin,
    now,
  };
  const day = leaksOf(source, "today", 0);
  assert.equal(day.total.fills, 3);
  assert.ok(Math.abs(day.total.fees_usd - 1.1) < 1e-9);
  assert.ok(Math.abs(day.total.markout_usd - 0.2) < 1e-9, "2 bps of $1000 lost");
  assert.ok(Math.abs(day.total.slippage_usd - 1.0) < 1e-9, "bought 10 at 0.1 over the mid");
  assert.ok(Math.abs(day.total.stop_overrun_usd - 3.0) < 1e-9, "sold 10 at 0.3 under the trigger");
  assert.ok(Math.abs(day.total.funding_usd - 0.3) < 1e-9, "funding paid is a cost");
  assert.equal(day.total.spread_usd, null);
  assert.ok(Math.abs(day.total.total_usd - 5.6) < 1e-9);
  assert.equal(day.main, "stop_overrun");
  assert.deepEqual(day.by_market.map((row) => row.key), ["ETH", "BTC"]);
  assert.equal(day.by_hour[8].fills, 3);
  assert.equal(leaksOf(source, "7d", 0).total.fills, 4);
  assert.equal(leaksOf(source, "forever", 0), null);
  const csv = leaksCsv(day).trim().split("\n");
  assert.match(csv[0], /^scope,key,name,fills,volume_usd,fees_usd/);
  assert.deepEqual(csv.slice(1).map((row) => row.split(",")[0]), ["total", "market", "market", "hour"]);
  assert.equal(csv[1].split(",")[7], "", "the spread is not measured: an empty cell");
  // the file adds up to what the page says was paid: the markout has its column and is in no total
  const names = csv[0].split(",");
  const cell = (row, name) => Number(row.split(",")[names.indexOf(name)]);
  assert.equal(cell(csv[1], "markout_30s_usd"), 0.2);
  for (const row of csv.slice(1)) {
    const paid = ["fees_usd", "spread_usd", "slippage_usd", "funding_usd", "stop_overrun_usd", "priority_usd"].reduce((sum, name) => sum + cell(row, name), 0);
    assert.ok(Math.abs(cell(row, "total_usd") - paid) < 1e-5, row);
    assert.ok(Math.abs(cell(row, "total_bps") - (paid / cell(row, "volume_usd")) * 10_000) < 1e-3, row);
  }
  assert.ok(Math.abs(cell(csv[1], "total_usd") - 5.4) < 1e-9);
  const today = todayOf(source, 0);
  assert.equal(today.fills, 3);
  assert.ok(Math.abs(today.fees_usd - 1.1) < 1e-9);
  // the maker fill saved the taker fee of its size (4.5 bps of $1000) less everything it paid
  assert.ok(Math.abs(today.saved_vs_taker_usd - 0.25) < 1e-9);
  assert.equal(today.complete, true);
});
