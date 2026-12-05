import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BACKTEST_FORM, TRADE_ROWS, csvName, curvePoints, hasSignalCalls, metricCells, parseBacktestForm, reportCurves, tradeRows } from "../src/scriptReport.ts";

const form = (over = {}) => ({ ...DEFAULT_BACKTEST_FORM, ...over });
const metrics = (over = {}) => ({ net_pnl: 12.5, gross_pnl: 14, fees: 1.25, funding: -0.25, max_drawdown: 6.5, max_drawdown_pct: 0.65, sharpe: 1.234, sortino: 2.5, profit_factor: 1.8, win_rate: 55.56, trades: 9, avg_bars_held: 4, avg_hold_ms: 5_400_000, exposure_pct: 31.2, return_pct: 1.25, ...over });

test("the form's defaults are what the desk's defaults are, and are valid", () => {
  const parsed = parseBacktestForm(form());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.bars, 500);
  assert.deepEqual(parsed.config, { use_funding: true, fee_mode: "account", initial_equity: 1000, slippage_bps: 2 }, "an empty order size, stop and target are left to the script");
});

test("every number is checked against the desk's ranges, and refused in its words", () => {
  const refused = (over) => {
    const parsed = parseBacktestForm(form(over));
    assert.equal(parsed.ok, false, JSON.stringify(over));
    return parsed.error;
  };
  assert.equal(refused({ bars: "49" }), "bars are 50 to 5000, not 49");
  assert.equal(refused({ bars: "5001" }), "bars are 50 to 5000, not 5001");
  assert.equal(refused({ bars: "" }), "bars are 50 to 5000, not none");
  assert.equal(refused({ bars: "100.5" }), "bars are 50 to 5000, not 100.5");
  assert.equal(refused({ orderUsd: "9" }), "the order size ($) is 10 to 10000000, not 9");
  assert.equal(refused({ equity: "5" }), "the starting equity ($) is 10 to 1000000000, not 5");
  assert.equal(refused({ slippage: "501" }), "the slippage (bps) is 0 to 500, not 501");
  assert.equal(refused({ slippage: "-1" }), "the slippage (bps) is 0 to 500, not -1");
  assert.equal(refused({ stop: "0" }), "the stop (%) is 0.01 to 100, not 0");
  assert.equal(refused({ target: "1001" }), "the target (%) is 0.01 to 1000, not 1001");
  assert.equal(refused({ fees: "custom", taker: "101" }), "the taker fee (bps) is 0 to 100, not 101");
  assert.equal(refused({ fees: "custom", builder: "abc" }), "the builder fee (bps) is 0 to 100, not abc");
});

test("custom fees are sent only when they are asked for; the stop and the target override the script's", () => {
  const account = parseBacktestForm(form({ taker: "999", builder: "999" }));
  assert.equal(account.ok, true, "fees of another mode are not looked at");
  assert.equal("taker_bps" in account.config, false);
  const custom = parseBacktestForm(form({ fees: "custom", taker: "2.5", builder: "0", orderUsd: "250", stop: "1.5", target: "3", funding: false, bars: "1000", equity: "5000", slippage: "0" }));
  assert.deepEqual(custom, { ok: true, bars: 1000, config: { use_funding: false, fee_mode: "custom", order_usd: 250, initial_equity: 5000, slippage_bps: 0, stop_loss_pct: 1.5, take_profit_pct: 3, taker_bps: 2.5, builder_bps: 0 } });
});

test("the grid shows what the report says: money signed, a dash for no profit factor, green and red only where it is money", () => {
  const cells = Object.fromEntries(metricCells(metrics()).map((c) => [c.id, c]));
  assert.equal(metricCells(metrics()).length, 13);
  assert.deepEqual([cells.net.value, cells.net.tone], ["+$12.50", "bid"]);
  assert.deepEqual([cells.return.value, cells.return.tone], ["+1.25%", "bid"]);
  assert.equal(cells.dd.value, "$6.50");
  assert.equal(cells.ddpct.value, "0.65%");
  assert.equal(cells.sharpe.value, "1.23");
  assert.equal(cells.sortino.value, "2.50");
  assert.equal(cells.pf.value, "1.80");
  assert.equal(cells.win.value, "55.6%");
  assert.equal(cells.trades.value, "9");
  assert.equal(cells.hold.value, "1h 30m");
  assert.equal(cells.exposure.value, "31.2%");
  assert.equal(cells.fees.value, "$1.25");
  assert.deepEqual([cells.funding.value, cells.funding.tone], ["-$0.25", "ask"]);
  assert.equal(cells.sharpe.tone, null);
  const none = Object.fromEntries(metricCells(metrics({ profit_factor: null, trades: 0, net_pnl: -3, return_pct: -0.3, funding: 0 })).map((c) => [c.id, c]));
  assert.equal(none.pf.value, "—", "no losing trade: a dash");
  assert.equal(none.hold.value, "—", "no trade: no time in trade");
  assert.deepEqual([none.net.value, none.net.tone], ["-$3.00", "ask"]);
  assert.equal(none.funding.tone, null);
  assert.equal(cells.net.value.includes("1,2"), false);
  assert.equal(metricCells(metrics({ net_pnl: 12345.678 })).find((c) => c.id === "net").value, "+$12,345.68");
});

test("the trades table shows the newest first and says how many more there are", () => {
  const trade = (i, over = {}) => ({ side: i % 2 ? "long" : "short", entry_ms: i * 1000, entry_px: 10 + i, exit_ms: i * 1000 + 500, exit_px: 11 + i, size: 1, pnl: i - 5, fees: 0.1, funding: 0, bars_held: 2, entry_bar: i, exit_bar: i + 2, reason: i % 3 ? "signal" : "take_profit", ...over });
  const trades = Array.from({ length: 250 }, (_, i) => trade(i));
  const { rows, more } = tradeRows(trades);
  assert.equal(rows.length, TRADE_ROWS);
  assert.equal(more, 150);
  assert.equal(rows[0].entry, 249_000, "the newest trade is the first row");
  assert.equal(rows[0].reason, "target");
  assert.equal(tradeRows(trades, 3).rows.map((r) => r.reason).join(), "target,signal,signal");
  assert.deepEqual(tradeRows(trades.slice(0, 3)), { rows: tradeRows(trades.slice(0, 3)).rows, more: 0 });
  assert.deepEqual(tradeRows([]), { rows: [], more: 0 });
  assert.equal(tradeRows([trade(1, { reason: "reverse" }), trade(2, { reason: "stop" }), trade(3, { reason: "end" })]).rows.map((r) => r.reason).join(), "end,stop,reverse");
});

test("the curves are points of seconds, increasing, one to a time, and nothing that is not a number", () => {
  assert.deepEqual(curvePoints([[1500, 1000], [1900, 1001], [2000, 1002], [1000, 5], [3000, NaN], [4000, 1003]]), [
    { time: 1, value: 1000 },
    { time: 2, value: 1002 },
    { time: 4, value: 1003 },
  ]);
  assert.deepEqual(reportCurves({ equity: [[1000, 1]], drawdown: [[1000, 0]] }), { equity: [{ time: 1, value: 1 }], drawdown: [{ time: 1, value: 0 }] });
  assert.deepEqual(curvePoints([]), []);
});

test("the CSV of a backtest is named by script, market and timeframe, with nothing a file name cannot hold", () => {
  assert.equal(csvName("My EMA", "HYPE", "5m"), "My-EMA-HYPE-5m-trades.csv");
  assert.equal(csvName("", "xyz:NVDA", "1h"), "script-xyz-NVDA-1h-trades.csv");
  assert.equal(csvName("a/b\\c", "@107", "15m"), "a-b-c-107-15m-trades.csv");
});

test("a script has signals when it calls an entry or an exit (a comment or a text does not)", () => {
  assert.equal(hasSignalCalls("enter_long(close > open)"), true);
  assert.equal(hasSignalCalls("let x = 1\nexit_short (x > 1)"), true);
  assert.equal(hasSignalCalls('plot_line("a", close)'), false);
  assert.equal(hasSignalCalls("// enter_long(close > open)\nplot_line(\"a\", close)"), false);
  assert.equal(hasSignalCalls('alert("enter_long(x)", close > open)'), false);
  assert.equal(hasSignalCalls("let my_enter_long = 1"), false);
});
