import assert from "node:assert/strict";
import { test } from "node:test";
import { addScriptTo, alertsOnNewestBar, alignValues, belowPaneCount, changeScripts, clockText, emptyLayer, formatChartScripts, layerOf, markerPlan, newestClosedBar, parseChartScripts, planShape, readsRecorded, recordedFrom, recordedStatus, seriesPlan, tradeMarks, valueAt } from "../src/scriptChart.ts";

const MIN = 60_000;
const T0 = 1_795_800_000_000 - (1_795_800_000_000 % MIN);
const candles = (n, step = MIN, from = T0) => Array.from({ length: n }, (_, i) => ({ t: from + i * step, o: 1, h: 1, l: 1, c: 1, v: 1, n: 1 }));
const script = (over = {}) => ({ uid: "u1", name: "RSI", source: 'plot_line("r", rsi(close, 14))', inputs: {}, hidden: false, ...over });
const market = (over = {}) => ({ coin: "HYPE", name: "HYPE", interval: "1m", spot: false, complete: true, taker_bps: 4.5, maker_bps: 1.5, builder_bps: 0.5, fees_source: "base", recorded: null, funding_rows: 0, ...over });
const output = (over = {}) => ({ ok: true, inputs: [], plots: [], alerts: [], signals: { enter_long: [], exit_long: [], enter_short: [], exit_short: [] }, settings: {}, pane: "below", ops: 10, ops_limit: 100, bars: 5, time: candles(5).map((c) => c.t), closed: 5, market: market(), ...over });

test("the scripts of the charts are remembered as JSON and read back; anything that is not a script is dropped", () => {
  const all = [[script()], [], [script({ uid: "u2", name: "MACD", inputs: { fast: 8 }, hidden: true })], []];
  const text = formatChartScripts(all);
  assert.deepEqual(parseChartScripts(text), all);
  assert.deepEqual(parseChartScripts(""), [[], [], [], []]);
  assert.deepEqual(parseChartScripts("not json"), [[], [], [], []]);
  assert.deepEqual(parseChartScripts('{"a":1}'), [[], [], [], []]);
  const raw = JSON.stringify([[{ uid: "a", name: "x", source: "s", inputs: { n: "1", m: 2, k: null }, hidden: "yes" }, { uid: "a", name: "dup", source: "s" }, { name: "no uid", source: "s" }, 7, null, { uid: "b", name: "y", source: 5 }]]);
  const read = parseChartScripts(raw);
  assert.equal(read[0].length, 1, "a duplicate id, a script without an id and a source that is not text are left out");
  assert.deepEqual(read[0][0], { uid: "a", name: "x", source: "s", inputs: { m: 2 }, hidden: false });
  const many = JSON.stringify([Array.from({ length: 9 }, (_, i) => ({ uid: `u${i}`, name: "n", source: "s" }))]);
  assert.equal(parseChartScripts(many)[0].length, 4, "a chart holds at most four");
});

test("a script goes to a chart until it holds four, and says why not after that", () => {
  let all = [[], [], [], []];
  for (let i = 0; i < 4; i += 1) {
    const added = addScriptTo(all, 0, script({ uid: `u${i}` }));
    assert.equal(added.ok, true);
    all = added.all;
  }
  assert.equal(all[0].length, 4);
  const fifth = addScriptTo(all, 0, script({ uid: "u9" }));
  assert.deepEqual(fifth, { ok: false, error: "a chart holds at most 4 scripts: remove one first" });
  assert.equal(addScriptTo(all, 1, script({ uid: "u9" })).ok, true, "another chart has room");
  assert.equal(addScriptTo(all, 7, script()).ok, false);
  const changed = changeScripts(all, 0, (list) => list.filter((s) => s.uid !== "u1"));
  assert.deepEqual(changed[0].map((s) => s.uid), ["u0", "u2", "u3"]);
  assert.equal(all[0].length, 4, "the list that was given is not changed");
});

test("values are laid on the candles by the open time of the bar, not by position", () => {
  const cs = candles(5);
  // the script ran on bars 2..6: two of them are before the candles on show, the candles' last two have no bar
  const times = [T0 - 2 * MIN, T0 - MIN, T0, T0 + MIN, T0 + 2 * MIN];
  assert.deepEqual(alignValues(times, [1, 2, 3, 4, 5], cs), [3, 4, 5, null, null]);
  assert.deepEqual(alignValues(times, [1, 2, null, NaN, Infinity], cs), [null, null, null, null, null], "nothing and non-numbers draw nothing");
  assert.deepEqual(alignValues([], [], cs), [null, null, null, null, null]);
  assert.deepEqual(alignValues(times, [1, 2, 3, 4, 5], []), []);
});

test("the newest closed bar is the last candle whose interval has ended", () => {
  const cs = candles(4);
  assert.equal(newestClosedBar(cs, MIN, T0 + 3 * MIN + 10_000), T0 + 2 * MIN);
  assert.equal(newestClosedBar(cs, MIN, T0 + 4 * MIN), T0 + 3 * MIN);
  assert.equal(newestClosedBar(cs, MIN, T0 + 10_000), null);
  assert.equal(newestClosedBar([], MIN, T0), null);
});

test("a script reads the recording when its code names a recorded series: comments and text do not count", () => {
  for (const code of ["plot_line(\"d\", delta)", "let c = cvd", "plot_line(\"o\", oi / close)", "let x = sma(buy_vol - sell_vol, 3)", "plot_line(\"m\", mark - oracle)"]) assert.equal(readsRecorded(code), true, code);
  for (const code of ["plot_line(\"delta\", close)", "// the delta of the bar\nplot_line(\"a\", close)", "let doi = close", "let cvd2 = close", "plot_line(\"a\", sma(close, 3))"]) assert.equal(readsRecorded(code), false, code);
});

test("what the recording covers: where it began, and the line under the editor", () => {
  const recorded = { intervals: [[T0 + 3 * MIN, T0 + 4 * MIN], [T0 + 2 * MIN, T0 + 2.5 * MIN]], flow_bars: 120, context_bars: 100, dropped: 0 };
  assert.equal(recordedFrom({ market: market({ recorded }) }), T0 + 2 * MIN);
  assert.equal(recordedFrom({ market: market() }), null);
  assert.equal(recordedFrom({ market: market({ recorded: { ...recorded, intervals: [] } }) }), null);
  const withDelta = 'plot_line("d", delta)';
  assert.equal(recordedStatus(withDelta, { market: market({ recorded }), bars: 500 }), "delta/CVD/OI recorded for 120 of 500 bars");
  assert.equal(recordedStatus(withDelta, { market: market(), bars: 500 }), "not recorded: start the recording in SETUP to get delta, CVD and OI");
  assert.equal(recordedStatus(withDelta, { market: market({ recorded: { intervals: [], flow_bars: 0, context_bars: 0, dropped: 0 } }), bars: 500 }), "not recorded: start the recording in SETUP to get delta, CVD and OI");
  assert.equal(recordedStatus("plot_line(\"a\", close)", { market: market(), bars: 500 }), null, "a script that reads nothing recorded says nothing");
});

test("a layer lays a run on the candles: lines, bands, markers, the part before the recording and a failed run", () => {
  const cs = candles(5);
  const out = output({
    plots: [
      { name: "a", kind: "line", color: "#111111", values: [1, 2, 3, 4, 5] },
      { name: "band", kind: "band", color: "#222222", values: [2, 3, 4, 5, 6], lower: [0, 1, 2, 3, 4] },
      { name: "h", kind: "histogram", color: "#333333", values: [null, 1, -1, 1, null] },
      { name: "m", kind: "marker", color: "#444444", values: [], marker: "down", bars: [1, 3, 99] },
    ],
  });
  const layer = layerOf(script(), out, cs);
  assert.deepEqual(layer.plots.map((p) => p.kind), ["line", "band", "histogram"]);
  assert.deepEqual(layer.plots[1].lower, [0, 1, 2, 3, 4]);
  assert.deepEqual(layer.markers, [{ name: "m", color: "#444444", direction: "down", times: [T0 + MIN, T0 + 3 * MIN] }], "a bar that is not a candle is dropped");
  assert.equal(layer.pane, "below");
  assert.equal(layer.shadeUntil, null);
  assert.equal(layer.note, null);
  // a script that reads the recording: shaded before it began
  const recorded = { intervals: [[T0 + 2 * MIN, T0 + 5 * MIN]], flow_bars: 3, context_bars: 3, dropped: 0 };
  const shaded = layerOf(script({ source: 'plot_line("d", cvd)' }), output({ market: market({ recorded }) }), cs);
  assert.equal(shaded.shadeUntil, T0 + 2 * MIN);
  assert.equal(shaded.note, `recorded from ${clockText(T0 + 2 * MIN, T0 + 4 * MIN)}`);
  const none = layerOf(script({ source: 'plot_line("d", cvd)' }), output({ market: market({ recorded: null }) }), cs);
  assert.equal(none.shadeUntil, T0 + 4 * MIN + 1, "nothing recorded: the whole chart is shaded");
  assert.match(none.note, /^not recorded: start the recording in SETUP/);
  // a run that failed shows its error and draws nothing
  const failed = layerOf(script(), output({ ok: false, error: { message: "expected a number", line: 3, col: 7 } }), cs);
  assert.equal(failed.error, "3:7 expected a number");
  assert.deepEqual(failed.plots, []);
  assert.equal(emptyLayer(script(), null, true).busy, true);
  assert.equal(valueAt(layer.plots[0], 2), 3);
  assert.equal(valueAt(layer.plots[0], 9), null);
});

test("the clock a recording began at carries the date when it is another day than the chart's", () => {
  const noon = new Date(2026, 10, 28, 12, 0).getTime();
  assert.equal(clockText(new Date(2026, 10, 28, 14, 5).getTime(), noon), "14:05");
  assert.equal(clockText(new Date(2026, 10, 27, 23, 40).getTime(), noon), "27.11 23:40");
  assert.equal(clockText(new Date(2026, 10, 28, 9, 3).getTime()), "09:03");
});

test("the plan has a series for every line, bar, band edge and shade, and a script in a pane of its own", () => {
  const cs = candles(5);
  const out = output({
    plots: [
      { name: "a", kind: "line", color: "#111111", values: [1, 2, 3, 4, 5] },
      { name: "band", kind: "band", color: "#222222", values: [2, 3, 4, 5, 6], lower: [0, 1, 2, 3, 4] },
      { name: "h", kind: "histogram", color: "#333333", values: [1, 1, 1, 1, 1] },
    ],
  });
  const own = layerOf(script({ uid: "own", source: 'plot_line("d", delta)' }), { ...out, market: market({ recorded: { intervals: [[T0 + 2 * MIN, T0 + 5 * MIN]], flow_bars: 3, context_bars: 0, dropped: 0 } }) }, cs);
  const onPrice = layerOf(script({ uid: "price" }), { ...out, pane: "price" }, cs);
  const plan = seriesPlan([own, onPrice], cs);
  assert.deepEqual(plan.map((s) => `${s.uid}:${s.role}:${s.kind}:${s.pane}`), [
    "own:shade:histogram:below",
    "own:plot:line:below",
    "own:band-upper:line:below",
    "own:band-lower:line:below",
    "own:plot:histogram:below",
    "price:plot:line:price",
    "price:band-upper:line:price",
    "price:band-lower:line:price",
    "price:plot:histogram:price",
  ]);
  assert.deepEqual(plan[0].values, [1, 1, null, null, null], "the shade stands on the candles before the recording began");
  assert.equal(plan.find((s) => s.role === "band-lower").dotted, true);
  assert.equal(belowPaneCount([own, onPrice]), 1, "only the script in its own pane takes a pane");
  assert.equal(belowPaneCount([{ ...own, hidden: true }, onPrice]), 0);
  assert.equal(seriesPlan([{ ...own, hidden: true }], cs).length, 0, "a hidden script draws nothing");
  assert.equal(seriesPlan([{ ...own, error: "x" }], cs).length, 0);
  // the shape changes with the series and their colors, not with their numbers
  const again = seriesPlan([own, onPrice], cs).map((s) => ({ ...s, values: s.values.map(() => 0) }));
  assert.equal(planShape(again, 1), planShape(plan, 1));
  assert.notEqual(planShape(plan, 2), planShape(plan, 1), "another pane to start from");
  assert.notEqual(planShape(plan.slice(1), 1), planShape(plan, 1));
});

test("markers: a marker plot below or above its bar in its own color, and the trades of a backtest, oldest first", () => {
  const cs = candles(6);
  const layer = layerOf(script(), output({ plots: [{ name: "up", kind: "marker", color: "#aaaaaa", values: [], marker: "up", bars: [4] }, { name: "dn", kind: "marker", color: "#bbbbbb", values: [], marker: "down", bars: [1] }] }), cs);
  const trades = tradeMarks(
    [
      { side: "long", entry_ms: T0 + 2 * MIN, exit_ms: T0 + 3 * MIN, pnl: 5, reason: "take_profit" },
      { side: "short", entry_ms: T0 + 4 * MIN, exit_ms: T0 + 99 * MIN, pnl: -2, reason: "stop" },
      { side: "long", entry_ms: T0 - 9 * MIN, exit_ms: T0 + 5 * MIN, pnl: -1, reason: "signal" },
    ],
    cs,
  );
  assert.deepEqual(trades.map((t) => `${t.kind}:${t.win}:${t.text}`), ["long:false:", "exit:true:TP", "short:false:", "exit:false:"], "a trade's end that is off the candles has no mark");
  const plan = markerPlan([layer], trades, { up: "G", down: "R" });
  assert.deepEqual(plan.map((m) => m.time), [T0 + MIN, T0 + 2 * MIN, T0 + 3 * MIN, T0 + 4 * MIN, T0 + 4 * MIN, T0 + 5 * MIN], "oldest first");
  assert.deepEqual(plan[0], { time: T0 + MIN, position: "aboveBar", shape: "arrowDown", color: "#bbbbbb", text: "" });
  assert.deepEqual(plan[1], { time: T0 + 2 * MIN, position: "belowBar", shape: "arrowUp", color: "G", text: "" });
  assert.deepEqual(plan[2], { time: T0 + 3 * MIN, position: "aboveBar", shape: "circle", color: "G", text: "TP" });
  assert.deepEqual(plan.filter((m) => m.time === T0 + 4 * MIN).map((m) => m.shape).sort(), ["arrowDown", "arrowUp"]);
  assert.equal(plan[5].color, "R", "an exit at a loss is red");
  assert.deepEqual(markerPlan([{ ...layer, hidden: true }], [], { up: "G", down: "R" }), []);
});

test("an alert is raised when its condition held on the newest closed bar, once for that bar", () => {
  const time = candles(6).map((c) => c.t);
  const out = output({ time, closed: 5, alerts: [{ name: "cross", bars: [1, 4] }, { name: "old", bars: [2] }, { name: "forming", bars: [5] }] });
  const notified = new Map();
  const first = alertsOnNewestBar(out, "0|u1|HYPE|1m", notified);
  assert.deepEqual(first, [{ key: "0|u1|HYPE|1m|cross", name: "cross", barMs: time[4] }], "only the newest closed bar counts: not an older one, not the forming one");
  notified.set(first[0].key, first[0].barMs);
  assert.deepEqual(alertsOnNewestBar(out, "0|u1|HYPE|1m", notified), [], "not twice for one bar");
  // the next bar closes and the condition holds again: raised again
  const next = output({ time, closed: 6, alerts: [{ name: "cross", bars: [5] }] });
  assert.deepEqual(alertsOnNewestBar(next, "0|u1|HYPE|1m", notified).map((a) => a.barMs), [time[5]]);
  assert.deepEqual(alertsOnNewestBar(next, "1|u1|HYPE|1m", notified).map((a) => a.name), ["cross"], "another chart has its own");
  assert.deepEqual(alertsOnNewestBar(output({ ok: false, closed: 5, alerts: [{ name: "x", bars: [4] }] }), "s", new Map()), []);
  assert.deepEqual(alertsOnNewestBar(output({ closed: 0, alerts: [{ name: "x", bars: [0] }] }), "s", new Map()), []);
});
