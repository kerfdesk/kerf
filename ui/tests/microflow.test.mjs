// Order flow signals as the screen lays them out: the OBI bar and the VPIN gauge, the absorption
// badges on a book row, the page's own list of absorptions and the markers on the chart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ABSORPTION_LOG_KEEP, ABSORPTION_SHOW_MS, absorptionAtPrice, absorptionLines, absorptionMarks, ageText, markAt, MARK_SIZE, mergeAbsorptions, obiBar, signalsTitle, vpinGauge } from "../src/microflow.ts";

const NOW = 1_800_000_000_000;
const px = (value) => value.toFixed(2);
const event = (side, price, ago, extra = {}) => ({ side, px: price, hit_usd: 410_000, shown_usd: 120_000, at_ms: NOW - ago, ...extra });

test("the OBI bar: centred on zero, filled toward the heavier side, empty and dashed without a value", () => {
  assert.deepEqual(obiBar(0.34), { left: 50, width: 17, side: "bid", text: "+0.34" });
  assert.deepEqual(obiBar(-0.5), { left: 25, width: 25, side: "ask", text: "-0.50" });
  assert.deepEqual(obiBar(1), { left: 50, width: 50, side: "bid", text: "+1.00" });
  assert.deepEqual(obiBar(-1), { left: 0, width: 50, side: "ask", text: "-1.00" });
  // out of range is held to the track
  assert.equal(obiBar(3).width, 50);
  assert.equal(obiBar(-3).left, 0);
  // a value that rounds to nothing is neither side, and never "-0.00"
  assert.deepEqual(obiBar(0), { left: 50, width: 0, side: "flat", text: "0.00" });
  assert.equal(obiBar(-0.001).text, "0.00");
  assert.equal(obiBar(-0.001).side, "flat");
  for (const none of [null, undefined, NaN, Infinity]) assert.deepEqual(obiBar(none), { left: 50, width: 0, side: "flat", text: "—" });
  // the fill never leaves the track
  for (let v = -1; v <= 1; v += 0.05) {
    const bar = obiBar(v);
    assert.ok(bar.left >= 0 && bar.left + bar.width <= 100.0001, `${v}: ${JSON.stringify(bar)}`);
  }
});

test("the VPIN gauge: its fill, its tone from the guard's own thresholds, and the bucket count", () => {
  const micro = (vpin, buckets = 10) => ({ vpin, vpin_buckets: buckets, vpin_window: 10, vpin_filling: 0.4 });
  assert.deepEqual(vpinGauge(micro(0.62, 7)), { fill: 62, tone: "high", text: "0.62", buckets: "7/10", filling: 40 });
  assert.equal(vpinGauge(micro(0.31)).tone, "calm");
  assert.equal(vpinGauge(micro(0.6)).tone, "high", "0.6 is the guard's own VPIN high");
  assert.equal(vpinGauge(micro(0.8)).tone, "extreme");
  assert.equal(vpinGauge(micro(1)).fill, 100);
  // until five buckets are full the core has no VPIN: a dash, with the buckets it has
  assert.deepEqual(vpinGauge(micro(null, 3)), { fill: 0, tone: "none", text: "—", buckets: "3/10", filling: 40 });
  // no reading at all of the market
  assert.deepEqual(vpinGauge(null), { fill: 0, tone: "none", text: "—", buckets: "—", filling: 0 });
  assert.deepEqual(vpinGauge(undefined).tone, "none");
  // a bucket count the window cannot hold is held to it
  assert.equal(vpinGauge(micro(0.5, 99)).buckets, "10/10");
  assert.equal(vpinGauge({ vpin: 0.5, vpin_buckets: 4, vpin_window: 0, vpin_filling: 2 }).filling, 100);
});

test("the tooltip of the readouts says what each number is, and what it is now", () => {
  const title = signalsTitle({ coin: "HYPE", obi: 0.12, vpin: 0.5, vpin_buckets: 6, vpin_window: 10, vpin_filling: 0.2, bucket_usd: 13_000, absorbing: "ask", absorptions: [] });
  assert.match(title, /OBI \+0\.12/);
  assert.match(title, /VPIN 0\.50: .*\(6\/10 buckets full\)/);
  assert.match(title, /Absorbing: the ask took the flow in the last 5 s/);
  assert.match(signalsTitle(null), /OBI —/);
  assert.match(signalsTitle(null), /Absorbing: none/);
});

test("ages are written as seconds, then minutes", () => {
  assert.equal(ageText(0), "0 s");
  assert.equal(ageText(12_400), "12 s");
  assert.equal(ageText(59_400), "59 s");
  assert.equal(ageText(59_600), "1 min 00 s", "a minute once it rounds to one");
  assert.equal(ageText(60_000), "1 min 00 s");
  assert.equal(ageText(185_000), "3 min 05 s");
  assert.equal(ageText(-5_000), "0 s", "an event a hair in the future is not a negative age");
});

test("a row of the book or ladder carries the newest absorption at its price, until it is a minute old", () => {
  const list = [event("bid", 64.1, 30_000), event("bid", 64.1, 5_000, { hit_usd: 900_000 }), event("ask", 64.2, 2_000)];
  const bid = absorptionAtPrice(list, 64.1, 0.01, NOW, px);
  assert.equal(bid.side, "bid");
  assert.equal(bid.event.hit_usd, 900_000, "the newest of two at the same price");
  assert.ok(bid.strength < 1 && bid.strength > 0.9, `a fresh one is strong: ${bid.strength}`);
  assert.equal(bid.title.split("\n").length, 3);
  assert.match(bid.title, /^Absorption at the best bid 64\.10: support\nsells hit \$900,000 into \$120,000 shown, and the level held\n5 s ago$/);
  assert.match(absorptionAtPrice(list, 64.2, 0.01, NOW, px).title, /^Absorption at the best ask 64\.20: resistance\nbuys hit /);
  // within half a tick, not further
  assert.ok(absorptionAtPrice(list, 64.104, 0.01, NOW, px));
  assert.equal(absorptionAtPrice(list, 64.12, 0.01, NOW, px), null);
  // a row nobody absorbed at, and a tick that is not a tick
  assert.equal(absorptionAtPrice(list, 70, 0.01, NOW, px), null);
  assert.equal(absorptionAtPrice(list, 64.1, 0, NOW, px), null);
  // it fades with age and goes at a minute
  const old = [event("ask", 64.2, ABSORPTION_SHOW_MS - 1_000)];
  assert.ok(absorptionAtPrice(old, 64.2, 0.01, NOW, px).strength < 0.5);
  assert.equal(absorptionAtPrice([event("ask", 64.2, ABSORPTION_SHOW_MS + 1)], 64.2, 0.01, NOW, px), null);
  assert.deepEqual(absorptionLines(event("bid", 64.1, 3_000), NOW, px)[2], "3 s ago");
});

test("the page's list of absorptions: new events are added once, another market starts it over, the oldest fall out", () => {
  const micro = (coin, absorptions) => ({ coin, obi: 0, vpin: null, vpin_buckets: 0, vpin_window: 10, vpin_filling: 0, bucket_usd: 1000, absorbing: null, absorptions });
  const empty = { coin: "", list: [] };
  // a core that sends no signals: nothing changes, the same object
  assert.equal(mergeAbsorptions(empty, null), empty);
  assert.equal(mergeAbsorptions(empty, undefined), empty);
  // the core's list is newest first, the page's is oldest first
  const first = mergeAbsorptions(empty, micro("HYPE", [event("ask", 64.2, 1_000), event("bid", 64.1, 9_000)]));
  assert.equal(first.coin, "HYPE");
  assert.deepEqual(first.list.map((e) => e.side), ["bid", "ask"]);
  // the same push again: the very same object, so nothing that reads it is drawn again
  assert.equal(mergeAbsorptions(first, micro("HYPE", [event("ask", 64.2, 1_000), event("bid", 64.1, 9_000)])), first);
  // a push with one new event and the old ones
  const next = mergeAbsorptions(first, micro("HYPE", [event("bid", 64.0, 0), event("ask", 64.2, 1_000), event("bid", 64.1, 9_000)]));
  assert.notEqual(next, first);
  assert.deepEqual(next.list.map((e) => e.px), [64.1, 64.2, 64.0]);
  // an event the core has already dropped from its sixteen stays in the page's list
  const later = mergeAbsorptions(next, micro("HYPE", [event("bid", 64.0, 0)]));
  assert.equal(later, next);
  // another market: the list starts over
  const other = mergeAbsorptions(next, micro("ETH", [event("ask", 1668.7, 500)]));
  assert.deepEqual([other.coin, other.list.length], ["ETH", 1]);
  // bounded
  let log = empty;
  for (let i = 0; i < ABSORPTION_LOG_KEEP + 50; i += 1) log = mergeAbsorptions(log, micro("HYPE", [event("bid", 60 + i / 100, 1_000_000 - i * 10)]));
  assert.equal(log.list.length, ABSORPTION_LOG_KEEP);
  assert.ok(log.list[0].at_ms < log.list[log.list.length - 1].at_ms, "oldest first");
});

test("markers on the chart: at the time and the price of each absorption, pointing up from a bid and down from an ask, newest on top", () => {
  const events = [event("bid", 64.1, 600_000), event("ask", 64.3, 120_000), event("bid", 64.2, 1_000)];
  // a chart where a minute is 10 px and a price step is 100 px: x = (t - NOW + 700 s) / 6000, y = (65 - price) * 100
  const xOf = (t) => (t - (NOW - 700_000)) / 6_000;
  const yOf = (price) => (65 - price) * 100;
  const marks = absorptionMarks(events, xOf, yOf, 800, 400, NOW);
  assert.equal(marks.length, 3);
  assert.deepEqual(marks.map((m) => m.event.px), [64.1, 64.3, 64.2], "oldest first, so the newest is drawn last");
  const [bid, ask] = marks;
  assert.ok(Math.abs(bid.x - xOf(NOW - 600_000)) < 1e-9 && Math.abs(bid.y - 90) < 1e-9);
  assert.deepEqual([bid.up, ask.up], [true, false], "a bid that held is support: the marker points up; an ask, down");
  assert.ok(marks[2].alpha > marks[0].alpha, "fresher is stronger");
  // off the pane: before the chart, after it, above and below, a time or a price with no place
  const off = absorptionMarks([event("bid", 64.1, 900_000), event("bid", 70, 1_000), event("bid", 60, 1_000), event("bid", 64.1, 1_000)], xOf, yOf, 800, 400, NOW);
  assert.equal(off.length, 1, "only the last one is on the pane");
  assert.equal(absorptionMarks(events, () => null, yOf, 800, 400, NOW).length, 0);
  assert.equal(absorptionMarks(events, xOf, () => null, 800, 400, NOW).length, 0);
  // the marker under the pointer: the newest within its reach
  assert.equal(markAt(marks, marks[2].x + 3, marks[2].y - 2)?.event.px, 64.2);
  assert.equal(markAt(marks, marks[2].x + MARK_SIZE + 5, marks[2].y), null);
  const pair = absorptionMarks([event("bid", 64.2, 1_000), event("ask", 64.2, 500)], xOf, yOf, 800, 400, NOW);
  assert.equal(markAt(pair, pair[0].x, pair[0].y)?.event.side, "ask", "two on the same spot: the newer one");
});
