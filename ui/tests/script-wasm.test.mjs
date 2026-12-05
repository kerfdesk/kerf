// The KERF Script engine as the sandbox has it: the desk's own crate built to WebAssembly and kept
// in src/demo/scriptWasm.ts. The engine is exercised through the same calls the sandbox makes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadScriptEngineSync, scriptEngine, scriptEngineFailure, startScriptEngine } from "../src/demo/scriptEngine.ts";
import { SCRIPT_WASM_BASE64, SCRIPT_WASM_SHA256 } from "../src/demo/scriptWasm.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOUR = 3_600_000;

function bars(closes) {
  const time = closes.map((_, i) => 1_700_000_000_000 + i * HOUR);
  return { time, open: closes.map((c, i) => (i === 0 ? c : closes[i - 1])), high: closes.map((c) => c + 1), low: closes.map((c) => c - 1), close: closes, volume: closes.map(() => 10), funding: closes.map(() => null) };
}

test("scriptWasm.ts is the engine of the crates in this tree: the check of npm run script-wasm:check", { skip: existsSync(path.join(UI, "..", "crates", "kerf-script", "src")) ? false : "no crates/ next to ui/" }, () => {
  const checked = spawnSync(process.execPath, [path.join(UI, "scripts", "script-wasm.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(checked.status, 0, `${checked.stdout}${checked.stderr}`);
  assert.match(checked.stdout, /matches the KERF Script sources/);
});

test("the module is what the sandbox expects: bytes of the hash it says, no imports, the four exports", () => {
  const bytes = Buffer.from(SCRIPT_WASM_BASE64, "base64");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), SCRIPT_WASM_SHA256);
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), [], "nothing is imported: no clock, no network, no files");
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  for (const name of ["memory", "kerf_alloc", "kerf_call", "kerf_result"]) assert.ok(names.includes(name), name);
});

test("until the engine is compiled there is none; compiled asynchronously it answers like the one compiled at once", async () => {
  assert.equal(scriptEngine(), null);
  assert.equal(scriptEngineFailure(), null);
  const started = startScriptEngine();
  assert.equal(startScriptEngine(), started, "one compile however often it is asked for");
  const asynchronous = await started;
  assert.equal(scriptEngine(), asynchronous);
  const request = { op: "run", source: 'plot_line("s", sma(close, 3))', bars: bars([1, 2, 3, 4, 5, 6]), inputs: {} };
  const first = asynchronous.call(request);
  assert.deepEqual(first.plots[0].values, [null, null, 2, 3, 4, 5]);
  assert.equal(loadScriptEngineSync(), asynchronous, "the engine that is there is kept");
});

test("a run answers with the plots, the inputs and the signals as JSON, `null` for no value", () => {
  const engine = loadScriptEngineSync();
  const source = 'input length = 3\nlet m = sma(close, length)\nplot_line("m", m, "#123456")\nplot_band("b", m + 1, m - 1)\nplot_histogram("h", close - m)\nplot_marker("up", close > m, "up")\nalert("above", crossover(close, m))\nenter_long(crossover(close, m))\nexit_long(crossunder(close, m))\nstop_loss_pct(2)\norder_usd(250)\npane("price")';
  const out = engine.call({ op: "run", source, bars: bars([5, 4, 3, 4, 6, 7, 5, 3, 4, 6]), inputs: { length: 2 } });
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.deepEqual(out.inputs, [{ name: "length", default: 3, value: 2 }], "an input given by name replaces the default");
  assert.equal(out.pane, "price");
  assert.deepEqual(out.plots.map((p) => [p.name, p.kind]), [["m", "line"], ["b", "band"], ["h", "histogram"], ["up", "marker"]]);
  assert.equal(out.plots[0].color, "#123456");
  assert.equal(out.plots[0].values[0], null, "no value before the window is full");
  assert.equal(out.plots[0].values[1], 4.5);
  assert.equal(out.plots[1].lower.length, 10);
  assert.equal(out.plots[3].marker, "up");
  assert.ok(out.plots[3].bars.length > 0 && out.plots[3].values.length === 0, "a marker names its bars and has no values");
  assert.deepEqual(out.settings, { stop_loss_pct: 2, order_usd: 250 });
  assert.equal(out.bars, 10);
  assert.ok(out.ops > 0 && out.ops < out.ops_limit);
  assert.equal(out.ops_limit, 10_000 + 400 * 10);
  assert.ok(out.signals.enter_long.length > 0 && out.alerts[0].bars.length > 0);
});

test("an error says where: line and column, and the run is not ok", () => {
  const engine = loadScriptEngineSync();
  const out = engine.call({ op: "run", source: 'let a = 1\nplot_line("x", clsoe)', bars: bars([1, 2, 3]), inputs: {} });
  assert.equal(out.ok, false);
  assert.equal(out.error.line, 2);
  assert.ok(out.error.col >= 1);
  assert.match(out.error.message, /clsoe/);
  assert.deepEqual(out.plots, []);
  const syntax = engine.call({ op: "run", source: "let x = ", bars: bars([1, 2, 3]), inputs: {} });
  assert.deepEqual([syntax.ok, syntax.error.line], [false, 1]);
  const huge = engine.call({ op: "run", source: "x".repeat(70 * 1024), bars: bars([1, 2, 3]), inputs: {} });
  assert.match(huge.error.message, /at most 64 KiB/);
  assert.equal(engine.call({ op: "fly" }).ok, false);
});

test("the inputs of a script are read without running it", () => {
  const engine = loadScriptEngineSync();
  assert.deepEqual(engine.call({ op: "inputs", source: "input fast = 12\ninput slow = 26\nplot_line(\"a\", close)" }), {
    ok: true,
    inputs: [{ name: "fast", default: 12, value: 12 }, { name: "slow", default: 26, value: 26 }],
  });
  assert.equal(engine.call({ op: "inputs", source: "input = " }).ok, false);
});

test("a backtest fills a signal at the next bar's open, charges the fees and answers with the report and the CSV", () => {
  const engine = loadScriptEngineSync();
  const closes = [10, 11, 12, 13, 12, 11, 10, 11, 12, 13];
  const source = "enter_long(close > close[1])\nexit_long(close < close[1])";
  const config = { order_usd: 1000, initial_equity: 1000, taker_bps: 0, builder_bps: 0, slippage_bps: 0, use_funding: false };
  const answer = engine.call({ op: "backtest", source, bars: bars(closes), inputs: {}, config, funding: [] });
  assert.equal(answer.output.ok, true);
  const report = answer.report;
  const first = report.trades[0];
  assert.equal(first.side, "long");
  // the signal of bar 1 (close 11 > 10) is filled at the open of bar 2, which is the close of bar 1
  assert.equal(first.entry_px, 11);
  assert.equal(first.entry_bar, 2);
  assert.equal(first.reason, "signal");
  assert.ok(Math.abs(first.size * first.entry_px - 1000) < 1e-9, "the order's size in dollars");
  assert.equal(report.equity.length, 10, "an equity point at every bar's close");
  assert.equal(report.drawdown.length, 10);
  assert.ok(report.drawdown.every(([, d]) => d <= 0));
  assert.equal(report.metrics.trades, report.trades.length);
  assert.equal(report.metrics.profit_factor === null || report.metrics.profit_factor > 0, true);
  assert.equal(report.config.initial_equity, 1000);
  assert.match(answer.csv, /^side,entry_time,entry_px,exit_time,exit_px,size,pnl,fees,funding,bars_held,reason\n/);
  assert.equal(answer.csv.trim().split("\n").length, report.trades.length + 1);
  // fees come off every fill
  const costly = engine.call({ op: "backtest", source, bars: bars(closes), inputs: {}, config: { ...config, taker_bps: 10 }, funding: [] }).report;
  assert.ok(costly.metrics.net_pnl < report.metrics.net_pnl);
  assert.ok(costly.metrics.fees > 0);
  // a script that does not run has no report
  const broken = engine.call({ op: "backtest", source: "enter_long(", bars: bars(closes), inputs: {}, config: {}, funding: [] });
  assert.deepEqual([broken.output.ok, broken.report], [false, null]);
});

test("a stop is taken when a bar reaches it, and funding is charged at the hours a position is held", () => {
  const engine = loadScriptEngineSync();
  const b = bars([100, 101, 102, 103, 104, 105, 106, 107]);
  b.low = b.low.map((l, i) => (i === 4 ? 90 : l));
  const out = engine.call({ op: "backtest", source: "enter_long(bar_index == 1)\nstop_loss_pct(5)", bars: b, inputs: {}, config: { order_usd: 1000, taker_bps: 0, builder_bps: 0, slippage_bps: 0, use_funding: false }, funding: [] });
  const stopped = out.report.trades[0];
  assert.equal(stopped.reason, "stop");
  assert.ok(Math.abs(stopped.exit_px - stopped.entry_px * 0.95) < 1e-6);
  const rates = b.time.map((t) => ({ time: t, rate: 0.0001 }));
  const paid = engine.call({ op: "backtest", source: "enter_long(bar_index == 1)\nexit_long(bar_index == 6)", bars: bars([100, 100, 100, 100, 100, 100, 100, 100]), inputs: {}, config: { order_usd: 1000, taker_bps: 0, builder_bps: 0, slippage_bps: 0, use_funding: true }, funding: rates });
  assert.ok(paid.report.trades[0].funding < 0, "a long pays a positive rate");
  const without = engine.call({ op: "backtest", source: "enter_long(bar_index == 1)\nexit_long(bar_index == 6)", bars: bars([100, 100, 100, 100, 100, 100, 100, 100]), inputs: {}, config: { order_usd: 1000, taker_bps: 0, builder_bps: 0, slippage_bps: 0, use_funding: false }, funding: rates });
  assert.equal(without.report.trades[0].funding, 0);
});

test("the library is the desk's: eighteen scripts that run, and the names of the language", () => {
  const engine = loadScriptEngineSync();
  const lib = engine.call({ op: "library" });
  assert.equal(lib.library.length, 18);
  assert.equal(lib.schema_version, 1);
  assert.ok(lib.functions.includes("sma") && lib.series.includes("cvd") && lib.statements.includes("plot_line"));
  assert.ok(lib.library.some((s) => s.kind === "indicator") && lib.library.some((s) => s.kind === "strategy"));
  const prices = Array.from({ length: 300 }, (_, i) => 100 + 10 * Math.sin(i / 7) + (i % 5));
  const b = bars(prices);
  for (const script of lib.library) {
    const out = engine.call({ op: "run", source: script.source, bars: b, inputs: {} });
    assert.equal(out.ok, true, `${script.name}: ${JSON.stringify(out.error)}`);
  }
});
