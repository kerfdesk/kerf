// The L2 Replay Lab's pure parts (src/replayLab.ts): the settings form and its checks (the core's
// bounds, in the core's words), the numbers and words the panel writes, the equity curve's
// geometry, the markout bars, the table of runs at several latencies and the CSV of the fills.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPARE_LATENCIES,
  DEFAULT_REPLAY_FORM,
  HONESTY,
  compareRows,
  csvName,
  curveShape,
  fillsCsv,
  fmtBps,
  fmtBytes,
  fmtCount,
  fmtLength,
  fmtPct,
  fmtPnl,
  fmtUsd,
  fmtWait,
  folderShare,
  kindWord,
  markoutBars,
  parseMinutes,
  parseReplayForm,
  recordLine,
  recordingLabel,
  recordingWarning,
  spreadOver,
} from "../src/replayLab.ts";

const form = (over = {}) => ({ ...DEFAULT_REPLAY_FORM, ...over });

const report = (over = {}) => ({
  schema_version: 1,
  coin: "BTC",
  from_ms: 1_700_000_000_000,
  to_ms: 1_700_001_800_000,
  params: { strategy: "smart_maker", side: "buy", size_usd: 100, offset_ticks: 0, anti_snipe: true, latency_ms: 50, cancel_model: "proportional", tier: "standard", referral: false, max_chase_bps: 50, min_requote_ms: 200, reprice: "modify" },
  tape: { events: 100, books: 80, trades: 20, reference: 0, gaps: 0, dropped: 0 },
  orders: { rounds_started: 3, rounds_done: 2, rounds_failed: 0, posted: 40, filled: 4, fill_rate_orders: 0.1, target_usd: 300, filled_usd: 250, fill_rate_size: 0.8333, requotes: 30, modifies: 30, cancels: 5, post_only_rejects: 1, other_rejects: 0, lost_cancel_races: 2, shield_retreats: 3, requests: 80 },
  fees: { maker_bps: 1.5, builder_bps: 0.5, taker_bps: 4.5, maker_usd: 0.0375, builder_usd: 0.0125, total_usd: 0.05, tier: "standard" },
  pnl: { gross_usd: 0.4, net_usd: 0.35, net_bps_of_volume: 14, max_drawdown_usd: 0.6, position: 0.0026, position_usd: 252, buys: 4, sells: 0, volume_usd: 250 },
  markout_5s: { measured: 4, bps: -1.25, usd: -0.03 },
  markout_30s: { measured: 3, bps: 2.5, usd: 0.06 },
  queue: { queue_fills: 3, through_fills: 1, book_through_fills: 0, avg_wait_ms: 9000, median_wait_ms: 8000 },
  curve: [[0, 0], [1000, 0.2], [2000, -0.1], [3000, 0.35]],
  fills: [
    { t_ms: 1_700_000_100_000, side: "buy", px: 97000.5, sz: 0.001, usd: 97.0005, fee_usd: 0.0194, wait_ms: 8000, ahead_usd: 400, kind: "queue", m5_bps: -1.5, m5_usd: -0.0145, m30_bps: null, m30_usd: null },
    { t_ms: 1_700_000_200_000, side: "sell", px: 97010, sz: 0.001, usd: 97.01, fee_usd: 0.0194, wait_ms: 12000, ahead_usd: 100, kind: "through", m5_bps: 0.5, m5_usd: 0.0048, m30_bps: 1.1, m30_usd: 0.0107 },
  ],
  fills_total: 2,
  notes: [],
  ...over,
});

test("the form's defaults are valid and become the core's settings", () => {
  const parsed = parseReplayForm(form());
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.params, {
    strategy: "smart_maker",
    side: "buy",
    size_usd: 100,
    offset_ticks: 0,
    anti_snipe: true,
    latency_ms: 50,
    cancel_model: "proportional",
    tier: "standard",
    referral: false,
    max_chase_bps: 50,
    min_requote_ms: 200,
    reprice: "modify",
  });
  const joined = parseReplayForm(form({ strategy: "join", side: "both", size: "250.5", offset: "-3", latency: "0", shield: false, model: "pessimistic", tier: "pro", referral: true }));
  assert.equal(joined.ok, true);
  assert.deepEqual([joined.params.strategy, joined.params.side, joined.params.size_usd, joined.params.offset_ticks, joined.params.latency_ms, joined.params.anti_snipe, joined.params.cancel_model, joined.params.tier, joined.params.referral], ["join", "both", 250.5, -3, 0, false, "pessimistic", "pro", true]);
});

test("every number is checked against the core's bounds, in its words", () => {
  const refused = (over) => {
    const parsed = parseReplayForm(form(over));
    assert.equal(parsed.ok, false, JSON.stringify(over));
    return parsed.error;
  };
  assert.equal(refused({ size: "9.99" }), "the size is $10 to $1,000,000");
  assert.equal(refused({ size: "1000001" }), "the size is $10 to $1,000,000");
  assert.equal(refused({ size: "" }), "the size is $10 to $1,000,000");
  assert.equal(refused({ size: "abc" }), "the size is $10 to $1,000,000");
  assert.equal(refused({ offset: "21" }), "the offset is -5 to 20 ticks, a whole number");
  assert.equal(refused({ offset: "-6" }), "the offset is -5 to 20 ticks, a whole number");
  assert.equal(refused({ offset: "1.5" }), "the offset is -5 to 20 ticks, a whole number");
  assert.equal(refused({ latency: "-1" }), "the latency is 0 to 5000 ms, a whole number");
  assert.equal(refused({ latency: "5001" }), "the latency is 0 to 5000 ms, a whole number");
  assert.equal(refused({ latency: "" }), "the latency is 0 to 5000 ms, a whole number");
  // the edges are in
  for (const over of [{ size: "10" }, { size: "1000000" }, { offset: "-5" }, { offset: "20" }, { latency: "0" }, { latency: "5000" }]) assert.equal(parseReplayForm(form(over)).ok, true, JSON.stringify(over));
  assert.deepEqual([...COMPARE_LATENCIES], [0, 50, 200]);
});

test("minutes are 1 to the core's maximum", () => {
  assert.deepEqual(parseMinutes("30", 240), { ok: true, minutes: 30 });
  assert.deepEqual(parseMinutes(" 240 ", 240), { ok: true, minutes: 240 });
  for (const bad of ["0", "241", "", "1.5", "soon", "-5"]) assert.deepEqual(parseMinutes(bad, 240), { ok: false, error: "a recording is 1 to 240 minutes" }, bad);
});

test("sizes, lengths, money and basis points are written the way the rest of the desk writes them", () => {
  assert.equal(fmtBytes(0), "0 B");
  assert.equal(fmtBytes(1023), "1023 B");
  assert.equal(fmtBytes(1536), "1.5 KB");
  assert.equal(fmtBytes(5 * 1024 ** 2), "5.0 MB");
  assert.equal(fmtBytes(300 * 1024 ** 2), "300 MB");
  assert.equal(fmtBytes(2 * 1024 ** 3), "2.0 GB");
  assert.equal(fmtBytes(-1), "-");
  assert.equal(fmtLength(0), "0:00");
  assert.equal(fmtLength(125_000), "2:05");
  assert.equal(fmtLength(1_798_000), "29:58");
  assert.equal(fmtLength(7_380_000), "2:03:00");
  assert.equal(fmtCount(1234567), "1,234,567");
  assert.equal(fmtUsd(1234.5), "$1,234.50");
  assert.equal(fmtUsd(-3.5), "-$3.50");
  assert.equal(fmtUsd(-0.001), "$0.00", "no minus on a zero");
  assert.equal(fmtPnl(4.2), "+$4.20");
  assert.equal(fmtPnl(-4.2), "-$4.20");
  assert.equal(fmtPnl(0), "$0.00");
  assert.equal(fmtPnl(-0.0001), "$0.00");
  assert.equal(fmtBps(1.234), "+1.23 bps");
  assert.equal(fmtBps(-0.5), "-0.50 bps");
  assert.equal(fmtBps(null), "-");
  assert.equal(fmtPct(0.8333), "83.3%");
  assert.equal(fmtPct(null), "-");
  assert.equal(fmtWait(400), "0.4 s");
  assert.equal(fmtWait(12_000), "12 s");
  assert.equal(fmtWait(185_000), "3:05");
  assert.equal(fmtWait(null), "-");
  assert.equal(kindWord("queue"), "queue");
  assert.equal(kindWord("book_through"), "book moved");
});

test("a recording says what is wrong with it and what it holds", () => {
  const whole = { name: "BTC-mainnet-20261201-153012.kl2", market: "BTC", start_ms: 1_700_000_000_000, complete: true, problem: null, dropped: 0 };
  assert.equal(recordingWarning(whole), "");
  assert.equal(recordingWarning({ ...whole, dropped: 1234 }), "1,234 records were dropped while it was made");
  assert.equal(recordingWarning({ ...whole, complete: false }), "not finished: it has no end");
  assert.equal(recordingWarning({ ...whole, complete: false, problem: "the recording is cut off after 12 frames (inside a frame)" }), "the recording is cut off after 12 frames (inside a frame)");
  assert.match(recordingLabel(whole), /^BTC \d\d\.\d\d \d\d:\d\d$/);
  assert.equal(recordingLabel({ ...whole, market: "" }), whole.name, "a file that is no recording is listed by its name");
  const status = { on: true, elapsed_ms: 125_000, max_ms: 1_800_000, finishing: false, last: null };
  assert.equal(recordLine(status), "2:05 of 30:00");
  assert.equal(recordLine({ ...status, on: false, finishing: true }), "finishing the file…");
  assert.equal(recordLine({ ...status, on: false, last: "ended: size cap" }), "ended: size cap");
  assert.equal(recordLine({ ...status, on: false }), "");
  assert.equal(folderShare({ folder_bytes: 1, folder_cap_bytes: 4 }), 0.25);
  assert.equal(folderShare({ folder_bytes: 9, folder_cap_bytes: 4 }), 1);
  assert.equal(folderShare({ folder_bytes: 9, folder_cap_bytes: 0 }), 0);
});

test("the equity curve keeps zero in the picture and ends where the result ends", () => {
  assert.equal(curveShape([], 320, 70), null);
  assert.equal(curveShape([[0, 1]], 320, 70), null);
  assert.equal(curveShape([[0, 1], [1, NaN]], 320, 70), null, "a point that is no number is left out");
  const up = curveShape([[0, 0], [10, 1], [20, 2]], 320, 70);
  assert.equal(up.zeroY, null, "a curve that never goes below zero has its zero at the edge, not in the middle");
  assert.equal(up.last, 2);
  assert.match(up.path, /^M3\.0,67\.0 L160\.0,35\.0 L317\.0,3\.0$/);
  const both = curveShape([[0, -1], [10, 1], [20, 0.5]], 320, 70);
  assert.ok(both.zeroY > 3 && both.zeroY < 67, "zero is inside a curve that crosses it");
  assert.equal(both.min, -1);
  assert.equal(both.max, 1);
  const flat = curveShape([[0, 0], [10, 0], [20, 0]], 320, 70);
  assert.ok(flat.path.includes("35.0"), "no spread: a line in the middle");
  assert.equal(flat.zeroY, null);
  // every coordinate is inside the box
  const wild = curveShape(Array.from({ length: 300 }, (_, i) => [i * 100, Math.sin(i / 7) * 50 - 20]), 320, 70);
  for (const [x, y] of [...wild.path.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])])) {
    assert.ok(x >= 3 && x <= 317 && y >= 3 && y <= 67, `${x},${y}`);
  }
});

test("the markout bars point the way the price moved and the longer one fills half the width", () => {
  const bars = markoutBars(report());
  assert.deepEqual(bars.map((b) => [b.key, b.label, b.measured]), [["m5", "+5 s", 4], ["m30", "+30 s", 3]]);
  assert.equal(bars[1].fraction, 1, "the longer bar is full length");
  assert.equal(bars[0].fraction, -0.5, "-1.25 bps against 2.5 bps");
  assert.deepEqual(markoutBars(report({ markout_5s: { measured: 0, bps: null, usd: 0 }, markout_30s: { measured: 0, bps: null, usd: 0 } })).map((b) => b.fraction), [0, 0]);
  assert.equal(markoutBars(report({ markout_5s: { measured: 1, bps: 0, usd: 0 }, markout_30s: { measured: 1, bps: 0, usd: 0 } }))[0].fraction, 0, "all zero: nothing to scale by");
});

test("three runs at three latencies make three rows", () => {
  const run = (latency, fills, net) => ({ source: {}, report: report({ fills_total: fills, params: { ...report().params, latency_ms: latency }, pnl: { ...report().pnl, net_usd: net }, orders: { ...report().orders, requests: 100 - latency / 10 } }) });
  const rows = compareRows([run(0, 12, 1.5), run(50, 9, 0.9), run(200, 4, -0.2)]);
  assert.deepEqual(rows.map((r) => [r.latency_ms, r.fills, r.net_usd]), [[0, 12, 1.5], [50, 9, 0.9], [200, 4, -0.2]]);
  assert.deepEqual(rows.map((r) => r.requests), [100, 95, 80]);
  assert.equal(rows[0].fill_rate_size, 0.8333);
  assert.equal(rows[0].markout_5s_bps, -1.25);
});

test("the fills as a CSV, times in UTC, gaps empty", () => {
  const csv = fillsCsv(report());
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], "time_utc,side,price,size,usd,fee_usd,wait_ms,how,markout_5s_bps,markout_5s_usd,markout_30s_bps,markout_30s_usd");
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "2023-11-14T22:15:00.000Z,buy,97000.5,0.001,97.0005,0.0194,8000,queue,-1.5,-0.0145,,");
  assert.equal(lines[2].split(",")[7], "through");
  assert.ok(csv.endsWith("\n"));
  assert.equal(csvName(report(), 50), "l2-replay-BTC-smart_maker-50ms.csv");
  assert.equal(csvName(report({ coin: "xyz:NVDA" }), 0), "l2-replay-xyz-NVDA-smart_maker-0ms.csv");
  assert.match(HONESTY, /queue position is a model, not a fact/);
});

// a run of 631 fills was drawn from its first 400 dots: the last ten minutes of the tape stood empty
test("a lane of the tape shows a long run to its end, evenly", () => {
  const fills = Array.from({ length: 631 }, (_, i) => i);
  const dots = spreadOver(fills, 400);
  assert.deepEqual([dots.length, dots[0], dots.at(-1), new Set(dots).size], [400, 0, 630, 400]);
  assert.ok(dots.every((x, i) => i === 0 || x - dots[i - 1] <= 2), "no gap in it");
  assert.deepEqual(spreadOver([1, 2, 3], 400), [1, 2, 3]);
  assert.deepEqual(spreadOver([], 400), []);
});
