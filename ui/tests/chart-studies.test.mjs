import assert from "node:assert/strict";
import { test } from "node:test";
import { alertMarks, bollinger, candleChange, gridPrices, lineMarks, logicalToTime, mergeCandles, moveOf, moveShown, NO_STUDIES, niceStep, parseStudies, formatStudies, pricesWithLevels, referenceMarks, rsi, sameLine, samePx, sma, studyLines, timeLabel, timeToLogical, topMarkets } from "../src/chart.ts";

const candle = (t, c, extra = {}) => ({ t, o: c, h: c, l: c, c, v: 1, n: 1, ...extra });
const closes = (...values) => values.map((c, i) => candle(i * 60_000, c));

function series(actual, expected, tolerance = 1e-9) {
  assert.equal(actual.length, expected.length, "one value per candle");
  expected.forEach((value, i) => {
    if (value === null) assert.equal(actual[i], null, `candle ${i} has no value`);
    else assert.ok(actual[i] !== null && Math.abs(actual[i] - value) < tolerance, `candle ${i}: ${actual[i]} is not ${value}`);
  });
}

test("sma averages the last n closes and draws nothing before n candles", () => {
  series(sma(closes(1, 2, 3, 4, 5, 6), 3), [null, null, 2, 3, 4, 5]);
  series(sma(closes(1, 2), 3), [null, null]);
  series(sma([], 20), []);
  // a long run keeps the same sum as a fresh one: no drift from the running total
  const long = closes(...Array.from({ length: 500 }, (_, i) => 100 + Math.sin(i) * 3));
  const last = long.slice(-20).reduce((sum, c) => sum + c.c, 0) / 20;
  assert.ok(Math.abs(sma(long, 20)[499] - last) < 1e-9);
});

test("bollinger bands: the average and two population deviations either side", () => {
  const bands = bollinger(closes(1, 2, 3, 4, 5), 5, 2);
  const deviation = Math.sqrt(2);
  series(bands.mid, [null, null, null, null, 3]);
  series(bands.upper, [null, null, null, null, 3 + 2 * deviation]);
  series(bands.lower, [null, null, null, null, 3 - 2 * deviation]);
  // a flat market has no width
  const flat = bollinger(closes(7, 7, 7, 7), 3, 2);
  series(flat.upper, [null, null, 7, 7]);
  series(flat.lower, [null, null, 7, 7]);
  // 20 and 2 by default
  const twenty = bollinger(closes(...Array.from({ length: 25 }, (_, i) => 100 + (i % 5))));
  assert.equal(twenty.mid[18], null);
  assert.notEqual(twenty.mid[19], null);
  assert.ok(twenty.upper[24] > twenty.mid[24] && twenty.lower[24] < twenty.mid[24]);
});

test("rsi uses Wilder's smoothing from the first n changes", () => {
  // changes +1 +1 -1: average gain 2/3, loss 1/3; then +2; then -1
  const values = rsi(closes(10, 11, 12, 11, 13, 12), 3);
  const rs1 = 2 / 3 / (1 / 3);
  const gain2 = ((2 / 3) * 2 + 2) / 3;
  const loss2 = ((1 / 3) * 2) / 3;
  const gain3 = (gain2 * 2) / 3;
  const loss3 = (loss2 * 2 + 1) / 3;
  series(values, [null, null, null, 100 - 100 / (1 + rs1), 100 - 100 / (1 + gain2 / loss2), 100 - 100 / (1 + gain3 / loss3)]);
});

test("rsi reads 100 without a loss, 50 without any change, nothing before n + 1 candles", () => {
  series(rsi(closes(1, 2, 3, 4, 5), 3), [null, null, null, 100, 100]);
  series(rsi(closes(5, 5, 5, 5, 5), 3), [null, null, null, 50, 50]);
  series(rsi(closes(1, 2, 3), 3), [null, null, null]);
  series(rsi([], 14), []);
  const down = rsi(closes(5, 4, 3, 2, 1), 3);
  assert.equal(down[3], 0);
});

test("the studies switched on are computed, the others are not", () => {
  const candles = closes(...Array.from({ length: 60 }, (_, i) => 100 + (i % 9)));
  const none = studyLines(candles, NO_STUDIES);
  assert.deepEqual(none, { sma20: null, sma50: null, boll: null, rsi: null });
  const some = studyLines(candles, { ...NO_STUDIES, sma50: true, rsi: true });
  assert.equal(some.sma20, null);
  assert.equal(some.sma50.length, 60);
  assert.equal(some.boll, null);
  assert.equal(some.rsi.length, 60);
});

test("the study choice survives its stored text, unknown names are ignored", () => {
  const choice = { sma20: true, sma50: false, boll: true, rsi: true };
  assert.equal(formatStudies(choice), "sma20,boll,rsi");
  assert.deepEqual(parseStudies(formatStudies(choice)), choice);
  assert.deepEqual(parseStudies(null), NO_STUDIES);
  assert.deepEqual(parseStudies("macd,rsi"), { ...NO_STUDIES, rsi: true });
  assert.equal(formatStudies(NO_STUDIES), "");
});

test("the grid steps are 1, 2 or 5 powers of ten", () => {
  assert.equal(niceStep(100, 5), 20);
  assert.equal(niceStep(0.7, 5), 0.1);
  assert.equal(niceStep(12, 5), 2);
  assert.equal(niceStep(30, 5), 5);
  assert.deepEqual(gridPrices(0.35, 0.72, 0.1).map((p) => Number(p.toFixed(6))), [0.4, 0.5, 0.6, 0.7]);
  assert.deepEqual(gridPrices(5, 5, 1), []);
  assert.deepEqual(gridPrices(1, 10, 0), []);
});

test("the time axis writes the time of day, the date on an hourly chart or when asked", () => {
  const t = new Date(2026, 10, 29, 3, 7).getTime();
  assert.equal(timeLabel(t, "1m", false), "03:07");
  assert.equal(timeLabel(t, "5m", true), "29.11 03:07");
  assert.equal(timeLabel(t, "1h", false), "29.11 03:07");
});

test("a change of the loaded candles is a tail update when only the last candle changed or candles were added", () => {
  const base = closes(1, 2, 3, 4);
  assert.deepEqual(candleChange(base, base.slice()), { keep: 4, tail: true });
  // the candle being built, rebuilt as a new object
  const rebuilt = [...base.slice(0, 3), candle(3 * 60_000, 9)];
  assert.deepEqual(candleChange(base, rebuilt), { keep: 3, tail: true });
  // a new candle behind the last
  assert.deepEqual(candleChange(base, [...base, candle(4 * 60_000, 5)]), { keep: 4, tail: true });
  // the last one rebuilt and one more behind it
  assert.deepEqual(candleChange(base, [...rebuilt, candle(4 * 60_000, 5)]), { keep: 3, tail: true });
  // an earlier candle changed, fewer candles, another series, nothing before
  assert.equal(candleChange(base, [candle(0, 7), ...base.slice(1)]).tail, false);
  assert.equal(candleChange(base, base.slice(0, 3)).tail, false);
  assert.equal(candleChange(base, closes(1, 2, 3, 4).map((c) => ({ ...c, t: c.t + 3_600_000 }))).tail, false);
  assert.equal(candleChange([], base).tail, false);
});

test("a push replaces the candle of its open time or adds one behind the last", () => {
  const items = closes(1, 2, 3);
  const merged = mergeCandles(items, [candle(2 * 60_000, 30), candle(3 * 60_000, 4)]);
  assert.deepEqual(
    merged.map((c) => c.c),
    [1, 2, 30, 4],
  );
  assert.equal(items.length, 3, "the list given is not changed");
  // a candle older than the list that is not in it is dropped
  assert.equal(mergeCandles(items, [candle(-60_000, 9)]).length, 3);
  // kept to the newest `keep`
  assert.deepEqual(
    mergeCandles(closes(1, 2, 3, 4, 5), [candle(5 * 60_000, 6)], 3).map((c) => c.c),
    [4, 5, 6],
  );
});

test("a time is a place on the index axis, between candles and beyond them", () => {
  const candles = [candle(0, 1), candle(60_000, 2), candle(120_000, 3), candle(300_000, 4)];
  assert.equal(timeToLogical(candles, 60_000, 60_000), 1);
  assert.equal(timeToLogical(candles, 60_000, 90_000), 1.5);
  // a gap of three candles between the third and the fourth: a third of the way
  assert.equal(timeToLogical(candles, 60_000, 180_000), 2 + 60_000 / 180_000);
  // beyond the last and before the first: one candle of the interval per step
  assert.equal(timeToLogical(candles, 60_000, 360_000), 4);
  assert.equal(timeToLogical(candles, 60_000, -120_000), -2);
  assert.equal(timeToLogical([], 60_000, 0), null);
  assert.equal(timeToLogical(candles, 60_000, Number.NaN), null);
  for (const t of [-120_000, 0, 30_000, 90_000, 180_000, 300_000, 420_000]) assert.ok(Math.abs(logicalToTime(candles, 60_000, timeToLogical(candles, 60_000, t)) - t) < 1e-6, `${t} comes back`);
  assert.equal(logicalToTime([], 60_000, 1), null);
});

test("alerts are lines: a waiting one and a fired one apart, only on their own market", () => {
  const alerts = [
    { id: 1, coin: "BTC", px: 70_000, way: "up", note: "", created_ms: 1, fired_ms: null, fired_px: null },
    { id: 2, coin: "BTC", px: 60_000, way: "down", note: "buy the dip, size it small and wait", created_ms: 2, fired_ms: null, fired_px: null },
    { id: 3, coin: "BTC", px: 65_000, way: "up", note: "", created_ms: 3, fired_ms: 9, fired_px: 65_010 },
    { id: 4, coin: "ETH", px: 3_000, way: "up", note: "", created_ms: 4, fired_ms: null, fired_px: null },
  ];
  const marks = alertMarks("BTC", alerts, 5);
  assert.deepEqual(
    marks.map((m) => [m.id, m.kind, m.px, m.label, m.alertId]),
    [
      ["alert:1", "alert", 70_000, "ALERT ▲ ×", 1],
      ["alert:2", "alert", 60_000, "ALERT ▼ buy the dip, size it sm… ×", 2],
      ["alert:3", "fired", 65_000, "FIRED ▲ at 65,010 ×", 3],
    ],
  );
  assert.deepEqual(alertMarks("SOL", alerts, 2), []);
  assert.deepEqual(alertMarks("BTC", undefined, 5), []);
});

test("reference quotes are thin lines with the venue, its price and the basis", () => {
  const view = {
    allowed: true,
    coin: "BTC",
    quotes: [
      { venue: "Binance", symbol: "BTCUSDT", bid: 64250, ask: 64250.2, mid: 64250.1, basis_bps: 1.2, age_ms: 300, stale: false },
      { venue: "Coinbase", symbol: "BTC-USD", bid: 64249, ask: 64251, mid: 64250, basis_bps: -0.4, age_ms: 30_000, stale: true },
      { venue: "Kraken", symbol: "XBTUSD", bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true },
    ],
  };
  const marks = referenceMarks("BTC", view, 5);
  assert.deepEqual(
    marks.map((m) => [m.label, m.px, m.stale, m.kind]),
    [
      ["Binance 64,250.1 (+1.2 bps)", 64250.1, false, "reference"],
      ["Coinbase 64,250.0 (-0.4 bps)", 64250, true, "reference"],
    ],
  );
  // nothing unless the desk allows them, and only for the market they stand for
  assert.deepEqual(referenceMarks("BTC", { allowed: false }, 5), []);
  assert.deepEqual(referenceMarks("BTC", undefined, 5), []);
  assert.deepEqual(referenceMarks("ETH", view, 4), []);
  assert.equal(referenceMarks("ETH", { ...view, coin: undefined }, 4).length, 2, "a view that does not name its market is taken for the selected one");
});

test("a horizontal line the user drew is a mark with a price on the axis", () => {
  const marks = lineMarks(
    [
      { id: "a", kind: "hline", a: { t: 1, px: 100 }, b: null },
      { id: "b", kind: "trend", a: { t: 1, px: 100 }, b: { t: 2, px: 101 } },
      { id: "c", kind: "hline", a: { t: 1, px: 105 }, b: null },
    ],
    "c",
  );
  assert.deepEqual(
    marks.map((m) => [m.drawingId, m.px, m.selected, m.kind]),
    [
      ["a", 100, false, "line"],
      ["c", 105, true, "line"],
    ],
  );
});

test("a level near the candles widens the price range, a far one stays outside", () => {
  const near = pricesWithLevels(100, 110, [{ px: 114 }, { px: 97 }]);
  assert.deepEqual(near, { lo: 97, hi: 114 });
  // more than 0.6 of the candles' own span away
  assert.deepEqual(pricesWithLevels(100, 110, [{ px: 117 }, { px: 93 }]), { lo: 100, hi: 110 });
  assert.deepEqual(pricesWithLevels(100, 110, []), { lo: 100, hi: 110 });
});

test("the most traded perps that are not on a chart already start the further charts", () => {
  const markets = [
    { coin: "BTC", volume: 9, kind: "perp" },
    { coin: "@107", volume: 20, kind: "spot" },
    { coin: "ETH", volume: 7, kind: "perp" },
    { coin: "xyz:NVDA", volume: 8 },
    { coin: "SOL", volume: 5, kind: "perp" },
  ];
  assert.deepEqual(topMarkets(markets, ["BTC"], 2), ["xyz:NVDA", "ETH"]);
  assert.deepEqual(topMarkets(markets, [], 9), ["BTC", "xyz:NVDA", "ETH", "SOL"]);
  assert.deepEqual(topMarkets([], [], 3), []);
});

test("a line on the move is the same line as its order, a price the same to a part in a billion", () => {
  const stop = { px: 58_000, label: "SL", tone: "sl", move: { kind: "sl", oid: 10, long: true } };
  const other = { px: 59_000, label: "SL", tone: "sl", move: { kind: "sl", oid: 11, long: true } };
  const plain = { px: 58_000, label: "ENTRY LONG", tone: "entry" };
  assert.equal(sameLine(stop, { ...stop, px: 57_000 }), true, "the order moved");
  assert.equal(sameLine(stop, other), false);
  assert.equal(sameLine(stop, plain), false, "a line with nothing to move is no line of an order");
  assert.equal(samePx(0.1 + 0.2, 0.3), true);
  assert.equal(samePx(58_000, 58_000.01), false);
  assert.equal(moveOf([{ level: other }, { level: stop }], stop).level, stop);
  assert.equal(moveOf([], stop), null);
});

test("the order list shows a move once a line is at the new price and the old one has left", () => {
  const stop = { px: 58_000, label: "SL", tone: "sl", move: { kind: "sl", oid: 10, long: true } };
  const entry = { level: stop, px: 57_500 };
  assert.equal(moveShown([stop], entry), false, "still at the old price");
  assert.equal(moveShown([{ ...stop, px: 57_500 }], entry), true);
  assert.equal(moveShown([stop, { ...stop, px: 57_500, move: { kind: "sl", oid: 12, long: true } }], entry), false, "the old line is still there");
  assert.equal(moveShown([], entry), false);
  // another tone at that price is another line
  assert.equal(moveShown([{ ...stop, px: 57_500, tone: "tp" }], entry), false);
});

test("the legend lists the lines and studies that are on, each with its value at every candle", async () => {
  const { legendLines } = await import("../src/chart.ts");
  const candles = closes(...Array.from({ length: 30 }, (_, i) => 100 + (i % 6)));
  assert.deepEqual(legendLines(candles, { vwap: false, ema20: false, ema50: false }, NO_STUDIES), []);
  const lines = legendLines(candles, { vwap: true, ema20: false, ema50: true }, { sma20: true, sma50: false, boll: true, rsi: true });
  assert.deepEqual(
    lines.map((line) => line.id),
    ["vwap", "ema50", "sma20", "boll", "rsi"],
  );
  for (const line of lines) assert.equal(line.values.length, 30);
  // Bollinger Bands show their middle line
  series(lines[3].values, sma(candles, 20));
});
