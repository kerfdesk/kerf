// The sandbox's ANALYTICS answer (src/demo/analytics.ts and its hook in sim.ts): the same
// definitions as the desk's core - net = realized - fees + funding, UTC days, a closing fill is one
// with a realized P&L and wins when it beats its own fee - computed from the simulator's own
// fills, and in step with its journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyticsOf, analyticsRangeProblem, civilDate, daysCsv } from "../src/demo/analytics.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { createSandbox } from "../src/demo/transport.ts";

const NOW = 1_795_800_000_000;
const DAY = 86_400_000;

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
  return { sim, get, post, ok, run };
}

/** The core's own example (crates/kerf/src/analytics.rs, the curve, the days and the metrics by hand). */
function coreExample() {
  const base = 20_000 * DAY;
  const fill = (t, usd, maker, fee, realized, feeInKind = false) => ({ t, usd, maker, fee, realized, feeInKind });
  return {
    fills: [
      // day 1: open (fee 0.05), close +3 (fee 0.05), close -1 (fee 0.05)
      fill(base + 1000, 100, true, 0.05, 0),
      fill(base + 2000, 100, false, 0.05, 3),
      fill(base + 3000, 100, false, 0.05, -1),
      // day 2: a spot buy pays its fee in kind, a losing close
      fill(base + DAY + 1000, 100, true, 0.04, 0, true),
      fill(base + DAY + 2000, 100, false, 0.1, -2.5),
    ],
    fundings: [{ t: base + DAY + 3000, usdc: 0.25 }],
    from_ms: 0,
    to_ms: base + 2 * DAY,
    network: "mainnet",
    account: null,
    mode: "paper",
    base,
  };
}

test("the core's own example comes out the same: curve, days, metrics, deepest fall", () => {
  const source = coreExample();
  const a = analyticsOf(source, "all");
  const m = a.metrics;
  // net = 3 - 1 - 2.5 + 0.25 - (0.05 x 3 + 0.1), the spot fee in kind left out
  assert.ok(Math.abs(m.net_usd - (3 - 1 - 2.5 + 0.25 - 0.25)) < 1e-12, String(m.net_usd));
  assert.ok(Math.abs(m.fees_usd - 0.29) < 1e-12);
  assert.ok(Math.abs(m.realized_usd - -0.5) < 1e-12);
  assert.ok(Math.abs(m.funding_usd - 0.25) < 1e-12);
  assert.deepEqual([m.fills, m.closing_fills, m.wins, m.losses], [5, 3, 1, 2]);
  assert.ok(Math.abs(m.win_rate_pct - 100 / 3) < 1e-9);
  // won 2.95, lost 1.05 + 2.6
  assert.ok(Math.abs(m.profit_factor - 2.95 / 3.65) < 1e-12);
  assert.ok(Math.abs(m.largest_win_usd - 2.95) < 1e-12);
  assert.ok(Math.abs(m.largest_loss_usd + 2.6) < 1e-12);
  assert.ok(Math.abs(m.avg_win_usd - 2.95) < 1e-12);
  assert.ok(Math.abs(m.avg_loss_usd + 3.65 / 2) < 1e-12);
  assert.ok(Math.abs(m.expectancy_usd - (2.95 - 3.65) / 3) < 1e-12);
  assert.ok(Math.abs(m.maker_pct - 40) < 1e-9);
  assert.equal(m.volume_usd, 500);
  // two UTC days, one winning
  assert.equal(a.days.length, 2);
  assert.equal(a.days[0].date, new Date(source.base).toISOString().slice(0, 10));
  assert.equal(a.days[0].date, civilDate(20_000));
  assert.equal(a.days[0].start_ms, source.base);
  assert.ok(Math.abs(a.days[0].net_usd - (3 - 1 - 0.15)) < 1e-12);
  assert.deepEqual([m.active_days, m.winning_days], [2, 1]);
  assert.equal(m.best_day.date, a.days[0].date);
  assert.equal(m.worst_day.date, a.days[1].date);
  // the curve: -0.05, +2.9, +1.85, +1.85, -0.75, -0.5
  assert.deepEqual(
    a.curve.map(([, v]) => Math.round(v * 100) / 100),
    [-0.05, 2.9, 1.85, 1.85, -0.75, -0.5],
  );
  assert.deepEqual(
    a.curve.map(([t]) => t),
    [...source.fills.map((f) => f.t), source.fundings[0].t].sort((x, y) => x - y),
  );
  // the deepest fall: from +2.9 to -0.75
  assert.ok(Math.abs(m.max_drawdown_usd - 3.65) < 1e-12);
  assert.equal(m.max_drawdown_from_ms, source.base + 2000);
  assert.equal(m.max_drawdown_to_ms, source.base + DAY + 2000);
  assert.ok(m.sharpe_active_days != null);
  assert.equal(a.range, "all");
  assert.equal(a.skipped_lines, 0);
});

test("the Sharpe figure is the mean over the standard deviation of the days' net, times the square root of 365", () => {
  const source = coreExample();
  const a = analyticsOf(source, "all");
  const nets = a.days.map((d) => d.net_usd);
  const mean = (nets[0] + nets[1]) / 2;
  const sd = Math.sqrt(((nets[0] - mean) ** 2 + (nets[1] - mean) ** 2) / 1);
  assert.ok(Math.abs(a.metrics.sharpe_active_days - (mean / sd) * Math.sqrt(365)) < 1e-9);
  // one active day: no figure
  assert.equal(analyticsOf({ ...source, fills: source.fills.slice(0, 3), fundings: [] }, "all").metrics.sharpe_active_days, null);
});

test("days are UTC days: the last millisecond of a day and the first of the next are different days", () => {
  const midnight = 20_100 * DAY;
  const a = analyticsOf(
    {
      fills: [
        { t: midnight - 1, usd: 50, maker: true, fee: 0.01, realized: 1, feeInKind: false },
        { t: midnight, usd: 70, maker: false, fee: 0.02, realized: -2, feeInKind: false },
      ],
      fundings: [{ t: midnight + DAY - 1, usdc: -0.5 }],
      from_ms: 0,
      to_ms: midnight + 2 * DAY,
      network: "testnet",
      account: "0xabc",
      mode: "live",
    },
    "all",
  );
  assert.deepEqual(
    a.days.map((d) => [d.date, d.fills, d.closing_fills]),
    [
      [civilDate(20_099), 1, 1],
      [civilDate(20_100), 1, 1],
    ],
  );
  // a funding payment is not a fill: it adds to its day's net and to no count
  assert.ok(Math.abs(a.days[1].net_usd - (-2 - 0.02 - 0.5)) < 1e-12);
  assert.equal(a.days[1].funding_usd, -0.5);
  assert.equal(a.metrics.fills, 2);
  assert.equal(a.network, "testnet");
  assert.equal(a.account, "0xabc");
  assert.equal(a.mode, "live");
  assert.equal(civilDate(0), "1970-01-01");
  assert.equal(civilDate(20_785), "2026-11-28");
  assert.equal(civilDate(-1), "1969-12-31");
});

test("an empty range: no curve, no days, no ratios, a flat zero", () => {
  const a = analyticsOf({ fills: [], fundings: [], from_ms: 0, to_ms: NOW, network: "mainnet", account: null, mode: "paper" }, "session");
  assert.deepEqual(a.curve, []);
  assert.deepEqual(a.days, []);
  const m = a.metrics;
  assert.equal(m.net_usd, 0);
  assert.equal(m.max_drawdown_usd, 0);
  for (const key of ["maker_pct", "win_rate_pct", "profit_factor", "avg_win_usd", "avg_loss_usd", "expectancy_usd", "largest_win_usd", "largest_loss_usd", "best_day", "worst_day", "sharpe_active_days", "max_drawdown_from_ms", "max_drawdown_to_ms"]) assert.equal(m[key], null, key);
  assert.deepEqual([m.fills, m.closing_fills, m.wins, m.losses, m.active_days, m.winning_days], [0, 0, 0, 0, 0, 0]);
});

test("a range keeps the records inside it; a win must beat its own fee", () => {
  const source = coreExample();
  const first = analyticsOf({ ...source, from_ms: source.base, to_ms: source.base + DAY - 1 }, "7d");
  assert.deepEqual([first.metrics.fills, first.days.length, first.range], [3, 1, "7d"]);
  // realized +0.04 with a fee of 0.05: a closing fill, and a loss
  const small = analyticsOf({ ...source, fills: [{ t: source.base + 1, usd: 10, maker: true, fee: 0.05, realized: 0.04, feeInKind: false }], fundings: [] }, "all");
  assert.deepEqual([small.metrics.closing_fills, small.metrics.wins, small.metrics.losses], [1, 0, 1]);
  assert.ok(Math.abs(small.metrics.largest_loss_usd + 0.01) < 1e-12);
  // gross won over gross lost: nothing won, something lost
  assert.equal(small.metrics.profit_factor, 0);
});

test("the range is read like the core reads it, and refused in its words", () => {
  for (const ok of [null, undefined, "session", "7d", "30d", "all", " ALL ", "7D"]) assert.equal(analyticsRangeProblem(ok), null, String(ok));
  assert.equal(analyticsRangeProblem("week"), "unknown range 'week' (session, today, 7d, 30d or all)");
  assert.equal(analyticsRangeProblem(""), "unknown range '' (session, today, 7d, 30d or all)");
  assert.equal(analyticsRangeProblem("a-very-long-range-name"), "unknown range 'a-very-long-rang' (session, today, 7d, 30d or all)");
});

test("the calendar as the desk's CSV: a header and a row per day", () => {
  const a = analyticsOf(coreExample(), "all");
  const lines = daysCsv(a).trimEnd().split("\n");
  assert.equal(lines[0], "date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd");
  assert.equal(lines.length, 3);
  assert.equal(lines[1], `${a.days[0].date},1.850000,2.000000,0.150000,0.000000,3,2,300.00`);
  assert.equal(lines[2], `${a.days[1].date},-2.350000,-2.500000,0.140000,0.250000,2,1,200.00`);
  assert.ok(daysCsv({ days: [] }).startsWith("date_utc,net_usd"));
  assert.equal(daysCsv({ days: [] }).trimEnd().split("\n").length, 1);
});

/** every number in an answer is a real number */
function assertFinite(value, path = "$") {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) if (item !== null) assertFinite(item, `${path}.${key}`);
}

/** The simulator, after trades that open and close positions and a spot buy. */
function tradedDesk() {
  const d = desk(7);
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  d.run(300);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
  d.run(60);
  d.ok("/api/chase/start", { coin: "ETH", is_buy: false, usd: 2500, offset_ticks: 0 });
  d.run(300);
  d.ok("/api/positions/close", { coin: "ETH", fraction: 1, maker: false });
  d.run(60);
  d.ok("/api/chase/start", { coin: "@107", is_buy: true, usd: 800, offset_ticks: 0 });
  d.run(300);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  d.run(60);
  return d;
}

test("the sandbox's answer is in step with its own journal: net, fills, volume, fees, realized, funding", () => {
  const d = tradedDesk();
  const analytics = d.get("/api/analytics?range=session").body.data;
  const journal = d.get("/api/journal?range=session").body.data;
  const total = journal.total;
  const m = analytics.metrics;
  assert.ok(total.trades >= 5, `${total.trades} fills`);
  assert.equal(m.fills, total.trades);
  assert.ok(Math.abs(m.volume_usd - total.volume_usd) < 1e-6);
  assert.ok(Math.abs(m.fees_usd - total.fees_usd) < 1e-9);
  assert.ok(Math.abs(m.realized_usd - total.realized_pnl_usd) < 1e-9);
  assert.ok(Math.abs(m.funding_usd - (total.funding_usd ?? 0)) < 1e-12);
  assert.ok(Math.abs(m.net_usd - total.net_pnl_usd) < 1e-9, `${m.net_usd} against ${total.net_pnl_usd}`);
  assert.ok(Math.abs(m.maker_pct - total.maker_pct) < 1e-9);
  assertFinite(analytics);
});

test("the sandbox's answer: the pieces add up", () => {
  const d = tradedDesk();
  const a = d.get("/api/analytics?range=session").body.data;
  const m = a.metrics;
  assert.equal(a.range, "session");
  assert.equal(a.mode, "paper");
  assert.equal(a.network, "simulated");
  assert.equal(a.account, null);
  assert.equal(a.skipped_lines, 0);
  assert.ok(a.to_ms >= a.from_ms);
  // the curve ends where the net P&L ends, in time order, one point per change
  assert.ok(a.curve.length >= m.fills);
  assert.ok(Math.abs(a.curve[a.curve.length - 1][1] - m.net_usd) < 1e-9);
  assert.ok(a.curve.every(([t], i) => i === 0 || t >= a.curve[i - 1][0]));
  assert.ok(a.curve.every(([t]) => t >= a.from_ms && t <= a.to_ms));
  // the days add up to the totals
  const sum = (key) => a.days.reduce((total, day) => total + day[key], 0);
  assert.ok(Math.abs(sum("net_usd") - m.net_usd) < 1e-9);
  assert.ok(Math.abs(sum("fees_usd") - m.fees_usd) < 1e-9);
  assert.equal(sum("fills"), m.fills);
  assert.equal(sum("closing_fills"), m.closing_fills);
  assert.ok(Math.abs(sum("volume_usd") - m.volume_usd) < 1e-6);
  for (const day of a.days) assert.equal(new Date(day.start_ms).toISOString().slice(0, 10), day.date);
  // net = realized - fees + funding, except the fee of a spot buy (in the token): the net is above that by at most the fees
  assert.ok(m.net_usd >= m.realized_usd - m.fees_usd + m.funding_usd - 1e-9);
  assert.ok(m.net_usd <= m.realized_usd + m.funding_usd + 1e-9);
  // the closing fills are won or lost, and the figures follow
  assert.ok(m.closing_fills >= 2);
  assert.equal(m.wins + m.losses, m.closing_fills);
  assert.ok(Math.abs(m.win_rate_pct - (m.wins / m.closing_fills) * 100) < 1e-9);
  assert.equal(m.active_days, a.days.length);
  assert.equal(m.best_day.date, a.days[0].date);
  assert.ok(m.max_drawdown_usd >= 0);
  if (m.max_drawdown_usd > 0) assert.ok(m.max_drawdown_from_ms <= m.max_drawdown_to_ms);
  // every range holds the same fills in the sandbox, and echoes its own name
  for (const range of ["today", "7d", "30d", "all"]) {
    const other = d.get(`/api/analytics?range=${range}`).body.data;
    assert.equal(other.range, range);
    assert.equal(other.metrics.fills, m.fills);
    assert.equal(other.metrics.net_usd, m.net_usd);
  }
});

test("the closing fills are the ones the CSV gives a realized P&L; the spot buy's fee is not taken from the net", () => {
  const d = tradedDesk();
  const m = d.get("/api/analytics?range=session").body.data.metrics;
  const csv = d.sim.csv().trimEnd().split("\n");
  const head = csv[0].split(",");
  const col = (name) => head.indexOf(name);
  const rows = csv.slice(1).map((line) => line.split(","));
  const fills = rows.filter((row) => row[col("trade_id")] !== "");
  assert.equal(fills.length, m.fills);
  const closing = fills.filter((row) => Number(row[col("realized_pnl_usd")]) !== 0);
  assert.equal(closing.length, m.closing_fills);
  assert.ok(fills.some((row) => row[col("market")] === "'@107" && row[col("side")] === "BUY"), "the spot buy was made");
  const fees = fills.reduce((sum, row) => sum + Number(row[col("fee_usd")]), 0);
  assert.ok(Math.abs(fees - m.fees_usd) < 1e-4, `${fees} against ${m.fees_usd}`);
  const spotBuyFee = fills.filter((row) => row[col("market")] === "'@107" && row[col("side")] === "BUY").reduce((sum, row) => sum + Number(row[col("fee_usd")]), 0);
  assert.ok(spotBuyFee > 0, "the spot buy paid a fee");
  const realized = fills.reduce((sum, row) => sum + Number(row[col("realized_pnl_usd")]), 0);
  assert.ok(Math.abs(m.net_usd - (realized - (fees - spotBuyFee) + m.funding_usd)) < 1e-4, `${m.net_usd}`);
});

test("an unknown range is refused in the core's words, and asked for again it still answers", () => {
  const d = desk(3);
  const refused = d.get("/api/analytics?range=week");
  assert.equal(refused.status, 400);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.error, "unknown range 'week' (session, today, 7d, 30d or all)");
  assert.equal(d.get("/api/analytics").body.data.range, "session");
  assert.equal(d.get("/api/analytics?range=%20ALL%20").body.data.range, "all");
  // no fills yet: the answer is empty, not broken
  const empty = d.get("/api/analytics?range=session").body.data;
  assert.deepEqual(empty.curve, []);
  assert.equal(empty.metrics.fills, 0);
  assert.equal(empty.metrics.profit_factor, null);
  assertFinite(empty);
});

test("the sandbox's links: the days CSV for the analytics link, the fills for any other", () => {
  const sandbox = createSandbox({ seed: 7, frozen: true });
  // no core yet: nothing to export
  assert.equal(sandbox.csv("/api/analytics.csv?range=session"), "");
  assert.equal(sandbox.csv(), "");
  const d = tradedDesk();
  assert.ok(d.sim.analyticsCsv("session").startsWith("date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd\n"));
  assert.equal(d.sim.analyticsCsv("all").trimEnd().split("\n").length, 1 + d.get("/api/analytics?range=all").body.data.days.length);
  assert.ok(d.sim.csv().startsWith("time_utc,trade_id,market"));
  assert.throws(() => d.sim.analyticsCsv("week"));
});
