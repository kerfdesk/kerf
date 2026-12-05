// What the order flow studies of the chart read from the recording: only what a study that is on
// needs, once for a range, again when the range or the recording has moved on, never for a study
// that is off, and nothing carried from one market to another.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SignalReads } from "../src/signalReads.ts";

const SPAN = 60_000;
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const TODAY = Math.floor(NOW / DAY) * DAY;

const input = (extra = {}) => ({
  coin: "HYPE",
  spanMs: SPAN,
  oi: false,
  whale: false,
  whaleUsd: 25_000,
  times: [NOW - 120 * SPAN, NOW],
  prices: { lo: 64, hi: 70 },
  tick: 0.01,
  szDecimals: 2,
  pxMax: 6,
  now: NOW,
  ...extra,
});

const level = (px, nl, ns, lc, sc) => ({ level: px, new_longs: nl, new_shorts: ns, longs_closing: lc, shorts_closing: sc, volume: nl + ns + lc + sc });
const profile = (extra = {}) => ({ coin: "HYPE", from_ms: 0, to_ms: 0, bucket: 0.1, levels: [level(65, 3, 1, 0, 0), level(65.1, 0, 2, 1, 0)], totals: level(0, 3, 3, 1, 0), intervals: 100, unplaced_oi: 0, skipped: 0, coverage: { intervals: [[NOW - 100 * SPAN, NOW]], first_ms: NOW - 100 * SPAN }, truncated: false, ...extra });
const trades = (list, extra = {}) => ({ coin: "HYPE", from_ms: 0, to_ms: 0, trades: list, coverage: { intervals: [[TODAY, NOW]], first_ms: TODAY }, dropped: 0, truncated: false, ...extra });

function rig(answers) {
  const asked = [];
  let changed = 0;
  const pending = [];
  const reads = new SignalReads(
    (path) =>
      new Promise((resolve, reject) => {
        asked.push(path);
        pending.push(() => {
          const answer = answers(path);
          if (answer instanceof Error) reject(answer);
          else resolve(answer);
        });
      }),
    () => (changed += 1),
  );
  /** lets every read asked so far be answered, and the page notice them */
  const settle = async () => {
    while (pending.length > 0) pending.shift()();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { reads, asked, settle, changes: () => changed };
}

const route = (path) => path.split("?")[0];

test("nothing is asked while no study is on", async () => {
  const r = rig(() => profile());
  r.reads.sync(input());
  await r.settle();
  assert.deepEqual(r.asked, []);
  assert.equal(r.reads.oi, null);
  assert.equal(r.reads.whale, null);
  assert.deepEqual(r.reads.legends(input(), (px) => String(px)), []);
  assert.deepEqual(r.reads.notes(input()), []);
});

test("the OI profile: one read for the visible range with rows from the prices on show, asked again for another range, not for a nudge", async () => {
  const r = rig(() => profile());
  const on = input({ oi: true });
  r.reads.sync(on);
  r.reads.sync(on);
  assert.equal(r.asked.length, 1, "asked once while the answer is on its way");
  assert.equal(route(r.asked[0]), "/api/record/oi-profile");
  assert.equal(r.asked[0], `/api/record/oi-profile?coin=HYPE&from=${NOW - 120 * SPAN}&to=${NOW}&bucket=0.1`, "about sixty rows over 64 to 70 on a 0.01 tick");
  await r.settle();
  assert.ok(r.changes() >= 2, "the page is told when it starts and when it is answered");
  assert.equal(r.reads.oi.levels.length, 2);
  assert.deepEqual(r.reads.oiRange, [NOW - 120 * SPAN, NOW]);
  // the legend and the note, while the range is the one the recording covers
  const legends = r.reads.legends(on, (px) => String(px));
  assert.equal(legends.length, 1);
  assert.equal(legends[0].id, "oi");
  assert.deepEqual(legends[0].items.map((item) => item.text), ["OI profile", "new longs 3", "new shorts 3", "longs closing 1", "shorts closing 0", "net longs +2 · net shorts +3"]);
  assert.equal(legends[0].items.filter((item) => item.color).length, 4, "one swatch for each kind");
  assert.match(r.reads.notes(on)[0], /^OI profile: recorded /);
  // the same view again: nothing to read
  r.reads.sync(on);
  await r.settle();
  assert.equal(r.asked.length, 1);
  // a nudge of a candle's width
  r.reads.sync({ ...on, times: [NOW - 121 * SPAN, NOW - SPAN] });
  await r.settle();
  assert.equal(r.asked.length, 1);
  // zoomed in so that rows would come out too fine: read again, with finer rows
  r.reads.sync({ ...on, prices: { lo: 64, hi: 64.5 } });
  await r.settle();
  assert.equal(r.asked.length, 2);
  assert.match(r.asked[1], /bucket=0\.01$/);
  // scrolled back a long way: another range
  r.reads.sync({ ...on, times: [NOW - 500 * SPAN, NOW - 380 * SPAN], prices: { lo: 64, hi: 64.5 } });
  await r.settle();
  assert.equal(r.asked.length, 3);
  assert.match(r.asked[2], new RegExp(`from=${NOW - 500 * SPAN}&to=${NOW - 380 * SPAN}`));
  // that range is before what the recording covers: the note says so instead of drawing it as a whole
  assert.equal(r.reads.notes(on)[0], "OI profile: the desk recorded no open interest in this range");
});

test("a read that fails is said in the legend, and a profile with nothing in it says so", async () => {
  const r = rig(() => new Error("the recording is off"));
  const on = input({ oi: true });
  r.reads.sync(on);
  assert.equal(r.reads.legends(on, String)[0].items[0].text, "OI profile: reading the recording...");
  await r.settle();
  assert.equal(r.reads.oi, null);
  assert.equal(r.reads.legends(on, String)[0].items[0].text, "OI profile: the recording is off");
  const empty = rig(() => profile({ levels: [], totals: level(0, 0, 0, 0, 0) }));
  empty.reads.sync(on);
  await empty.settle();
  assert.equal(empty.reads.legends(on, String)[0].items[0].text, "OI profile: nothing recorded in this range");
});

test("the Whale VWAP: the prints from the anchor on, the line of those at or above the size, made again when the size changes and not read again", async () => {
  const list = [
    [NOW - 50 * SPAN, 100, 300, "B"],
    [NOW - 40 * SPAN, 101, 10, "A"],
    [NOW - 30 * SPAN, 102, 400, "B"],
  ];
  const r = rig(() => trades(list));
  const on = input({ whale: true });
  r.reads.sync(on);
  assert.equal(r.asked.length, 1);
  assert.equal(route(r.asked[0]), "/api/record/trades");
  // the anchor is the start of the UTC day of the last visible bar (the chart shows two hours)
  const anchor = Math.max(TODAY, NOW - 120 * SPAN + SPAN / 2);
  assert.match(r.asked[0], new RegExp(`^/api/record/trades\\?coin=HYPE&from=${anchor}&to=${NOW}&limit=\\d+$`));
  await r.settle();
  assert.equal(r.reads.whale.prints, 2);
  assert.ok(Math.abs(r.reads.whale.vwap - (30_000 + 40_800) / 700) < 1e-9);
  assert.equal(r.reads.whale.threshold, 25_000);
  // a higher size: the line is made again from the prints held, nothing is asked
  r.reads.sync({ ...on, whaleUsd: 35_000 });
  assert.equal(r.asked.length, 1);
  assert.equal(r.reads.whale.prints, 1);
  assert.equal(r.reads.whale.vwap, 102);
  const legends = r.reads.legends({ ...on, whaleUsd: 35_000 }, (px) => px.toFixed(2));
  assert.deepEqual(legends[0].items.map((item) => item.text), ["VWAP of prints >= $35k, recorded", "102.00 · 1 print"]);
  assert.equal(legends[0].id, "whale");
  // a size nobody printed: it says so, and draws nothing
  r.reads.sync({ ...on, whaleUsd: 5_000_000 });
  assert.equal(r.reads.whale.prints, 0);
  assert.equal(r.reads.legends({ ...on, whaleUsd: 5_000_000 }, String)[0].items[1].text, "none recorded in this range");
});

test("a chart of days anchors the line at the start of the day, and one that was cut says so", async () => {
  const r = rig(() => trades([[TODAY + 1_000, 100, 500, "B"]], { truncated: true }));
  const on = input({ whale: true, times: [NOW - 3 * DAY, NOW] });
  r.reads.sync(on);
  assert.match(r.asked[0], new RegExp(`from=${TODAY}&to=${NOW}`));
  await r.settle();
  assert.deepEqual(r.reads.notes(on), ["Whale VWAP: only the newest prints of the range were read: zoom in"]);
});

test("another market starts over, and a study switched off lets go of what it held", async () => {
  const r = rig((path) => (path.includes("oi-profile") ? profile() : trades([[TODAY + 5_000, 100, 400, "B"]])));
  const both = input({ oi: true, whale: true });
  r.reads.sync(both);
  await r.settle();
  assert.ok(r.reads.oi && r.reads.whale);
  r.reads.sync(input({ oi: false, whale: true }));
  assert.equal(r.reads.oi, null, "switched off: nothing of it is drawn");
  assert.ok(r.reads.whale);
  r.reads.sync(input({ oi: true, whale: true, coin: "ETH" }));
  assert.equal(r.reads.whale, null, "the other market's line is not drawn on this one");
  assert.equal(r.reads.oi, null);
  assert.equal(r.asked.length, 4, "the OI profile again for ETH, and its prints");
  assert.ok(r.asked.slice(2).every((path) => path.includes("coin=ETH")));
  await r.settle();
  assert.equal(r.reads.oi.levels.length, 2);
  // an answer that was on its way for the old market is not taken for the new one
  const late = rig(() => profile());
  late.reads.sync(input({ oi: true }));
  late.reads.sync(input({ oi: true, coin: "SOL" }));
  await late.settle();
  assert.equal(late.asked.length, 2);
  assert.equal(late.reads.oi?.levels.length, 2, "the answer for SOL");
});

test("without a visible range nothing is asked", () => {
  const r = rig(() => profile());
  r.reads.sync(input({ oi: true, whale: true, times: null }));
  assert.deepEqual(r.asked, []);
  r.reads.sync(input({ oi: true, prices: null }));
  assert.equal(r.asked.length, 0, "the rows need the prices on show");
});
