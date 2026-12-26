// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A backtest in the SCRIPTS tab: the settings, the numbers of the report, the curves, the trades,
// the CSV and the switch that shows the trades on the chart.

import { deskStamp } from "../deskTime";
import { useMemo, useState } from "react";
import { downloadText } from "../download";
import { cx } from "../format";
import { BACKTEST_RULES, DEFAULT_BACKTEST_FORM, TRADE_ROWS, csvName, fmtPnl, hasSignalCalls, metricCells, parseBacktestForm, reportCurves, tradeRows, type BacktestForm } from "../scriptReport";
import { backtestSource } from "../dataImportStore";
import { backtestCell, editorCell, runBacktest, runCell, showTradesOnChart, tradesOnChartCell } from "../scriptStore";
import { ImportPanel } from "./ImportPanel";
import { MiniSeg } from "./ChartDock";
import { CurveChart } from "./CurveChart";
import { ReplayLab } from "./ReplayLab";
import { isAmountUnit } from "../shareMode";
import { useOnPage } from "./page/parts";
import { ActionButton, EmptyState, ErrorLine, Toggle, useAmountField } from "./ui";

const stamp = (ms: number) => deskStamp(ms);

export function Setting(props: { label: string; /** its name for a reader where the caption stands beside the field, not over it */ name?: string; title?: string; value: string; onChange: (value: string) => void; placeholder?: string; suffix?: string; invalid?: boolean }) {
  // a size or a balance of the backtest ("Order $", "Start equity $") is dots in share mode while the field is not being typed in
  const page = useOnPage();
  const hide = useAmountField(props.value, isAmountUnit(props.suffix) || /\$$/.test(props.name ?? props.label));
  return (
    <label className="block" title={props.title}>
      {props.label && <span className="label">{props.label}</span>}
      <div className="relative">
        <input className={cx(page ? "field" : "field field-sm px-1.5 text-read", props.suffix && "pr-9", props.invalid && "field-bad")} type="number" inputMode="decimal" step="any" value={props.value} placeholder={props.placeholder} onChange={(event) => props.onChange(event.target.value)} aria-invalid={props.invalid || undefined} aria-label={props.name} {...hide} />
        {props.suffix && <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">{props.suffix}</span>}
      </div>
    </label>
  );
}

/** What a backtest needs, wherever it stands: its form, what blocks it, its answer. One test for the whole desk (../scriptStore.ts), the form is the panel's own. */
export function useBacktest() {
  const editor = editorCell.use();
  const run = runCell.use();
  const state = backtestCell.use();
  const shown = tradesOnChartCell.use();
  const source = backtestSource.use();
  const [form, setForm] = useState<BacktestForm>(DEFAULT_BACKTEST_FORM);
  const set = (patch: Partial<BacktestForm>) => setForm({ ...form, ...patch });
  const problem = parseBacktestForm(form);
  const signals = hasSignalCalls(editor.source);
  const answer = state.answer;
  const report = answer?.report ?? null;
  const market = run.output?.market ?? answer?.output.market ?? null;
  const curves = useMemo(() => (report ? reportCurves(report) : null), [report]);
  const rows = useMemo(() => (report ? tradeRows(report.trades, TRADE_ROWS) : null), [report]);
  const bad = (key: string) => !problem.ok && problem.error.includes(key);
  const blocked = !signals ? "this script has no enter_long / enter_short / exit_long / exit_short: there is nothing to test" : !problem.ok ? problem.error : null;
  return { editor, state, shown, source, form, set, bad, signals, answer, report, market, curves, rows, blocked };
}
type Backtest = ReturnType<typeof useBacktest>;

/** The settings of a test. `roomy`: on the page Strategies, where the starting balance stands outside of More settings. */
export function BacktestFields(props: { test: Backtest; roomy?: boolean }) {
  const { state, source, form, set, bad, market } = props.test;
  return (
    <>
      <ImportPanel source={source.source} onSource={(next) => backtestSource.set({ ...source, source: next })} dataset={source.dataset} onDataset={(dataset) => backtestSource.set({ source: "file", dataset })} busy={state.busy} />
      <div className={cx("grid grid-cols-2 gap-x-2", props.roomy ? "gap-y-2" : "gap-y-1")}>
        <Setting label="Bars" title="How many bars of history: 50 to 5000. Only closed bars are used." value={form.bars} onChange={(bars) => set({ bars })} invalid={bad("bars")} />
        <Setting label="Order $" title="The size of each entry. Empty: the script's own order_usd, else $100." value={form.orderUsd} onChange={(orderUsd) => set({ orderUsd })} placeholder="script's" invalid={bad("order size")} />
        {!props.roomy && <Setting label="Start equity $" value={form.equity} onChange={(equity) => set({ equity })} invalid={bad("equity")} />}
        <Setting label="Slippage" title="Price given up on every fill, against the order." value={form.slippage} onChange={(slippage) => set({ slippage })} suffix="bps" invalid={bad("slippage")} />
        <Setting label="Stop" title="A stop in % from the entry. Empty: the script's own stop_loss_pct." value={form.stop} onChange={(stop) => set({ stop })} placeholder="script's" suffix="%" invalid={bad("stop")} />
        <Setting label="Target" title="A target in % from the entry. Empty: the script's own take_profit_pct." value={form.target} onChange={(target) => set({ target })} placeholder="script's" suffix="%" invalid={bad("target")} />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex items-center gap-1.5" title="The funding paid or received at every hour a position is held.">
          <span className="label">Funding</span>
          <span className="w-9">
            <Toggle checked={form.funding} onChange={(funding) => set({ funding })} label="" title="Charge the funding of every hour a position is held" />
          </span>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="label">Fees</span>
          <MiniSeg
            value={form.fees}
            onChange={(fees) => set({ fees })}
            options={[
              { value: "account", label: "Account", title: "The taker fee of your account, as the market has it. A backtest's orders take, and a taker order pays no KERF fee." },
              { value: "custom", label: "Custom", title: "Taker and builder fees of your own." },
            ]}
          />
        </span>
      </div>
      {form.fees === "account" ? (
        <div className="num text-read text-fg-faint" data-backtest-fees>
          {market ? `taker ${market.taker_bps} bps, no KERF fee (${market.fees_source === "account" ? "your account" : market.imported ? "default rates: an imported file belongs to no market of your account" : "base rates"})` : "The market's fees are read when the test runs."}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-x-2">
          <Setting label="Taker" value={form.taker} onChange={(taker) => set({ taker })} suffix="bps" invalid={bad("taker")} />
          <Setting label="Builder" value={form.builder} onChange={(builder) => set({ builder })} suffix="bps" invalid={bad("builder")} />
        </div>
      )}
    </>
  );
}

/** What stopped a test: the desk's answer, or the line of the script. */
export function BacktestErrors(props: { test: Backtest }) {
  const { state, answer } = props.test;
  return (
    <>
      <ErrorLine message={state.error} />
      {answer && !answer.output.ok && answer.output.error && (
        <div className="num rounded-ctl border border-ask/40 bg-ask/10 px-2 py-0.5 text-read text-ask" data-backtest-script-error>
          {answer.output.error.line}:{answer.output.error.col} {answer.output.error.message}
        </div>
      )}
    </>
  );
}

/** The file of the trades, and the trades drawn on the chart. */
export function BacktestFiles(props: { test: Backtest }) {
  const { state, shown, answer } = props.test;
  return (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-sm px-1.5 text-read"
              disabled={!answer?.csv}
              onClick={() => answer?.csv && downloadText(csvName(state.script, state.imported ?? state.coin, state.interval ?? ""), answer.csv, "text/csv")}
              title="The trades as a CSV file (times in UTC)."
            >
              Download CSV
            </button>
            <span className="flex items-center gap-1.5">
              <span className="label">Trades on chart</span>
              <MiniSeg
                value={shown ? "on" : "off"}
                onChange={(value) => showTradesOnChart(value === "on")}
                options={[
                  { value: "off", label: "Off", title: "No trades on the chart." },
                  { value: "on", label: "On", title: state.imported ? "the trades of an imported file belong to no chart: they are in the table below and in the CSV" : `entries as arrows (up for a long, down for a short) and exits as circles on chart ${state.chart + 1} while it shows ${state.coin} ${state.interval}` },
                ]}
              />
            </span>
          </div>
  );
}

/** The newest trades of the test. */
export function BacktestTrades(props: { test: Backtest; page?: boolean }) {
  const { report, rows } = props.test;
  if (!report || !rows || rows.rows.length === 0) return null;
  return (
            <div data-backtest-trades>
              <div className={props.page ? "px-3 pb-1 pt-2 text-value font-semibold" : "label pb-0.5"}>Trades ({report.trades.length})</div>
              <table className={props.page ? "bv-table w-full" : "w-full"}>
                <thead>
                  <tr>
                    <th className={props.page ? "l" : "th !px-1"}>Side</th>
                    <th className={props.page ? "l" : "th !px-1"}>Entry</th>
                    <th className={props.page ? "" : "th !px-1 text-right"}>Px in / out</th>
                    <th className={props.page ? "" : "th !px-1 text-right"}>P&amp;L</th>
                    <th className={props.page ? "" : "th !px-1 text-right"}>Bars</th>
                    <th className={props.page ? "" : "th !px-1 text-right"}>Why</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.rows.map((row, i) => (
                    <tr key={i} className="hover:bg-ink-800/60">
                      <td className={cx(props.page ? "l font-semibold" : "td !px-1 font-semibold", row.side === "long" ? "text-bid" : "text-ask")}>{row.side === "long" ? "Long" : "Short"}</td>
                      <td className={props.page ? "l text-fg-dim" : "td !px-1 text-fg-dim"}>{stamp(row.entry)}</td>
                      <td className={props.page ? "text-fg" : "td !px-1 text-right text-fg"}>
                        {Number(row.entryPx.toPrecision(6))} / {Number(row.exitPx.toPrecision(6))}
                      </td>
                      <td className={cx(!props.page && "td !px-1 text-right", row.pnl > 0 ? "text-bid" : row.pnl < 0 ? "text-ask" : "text-fg-dim")}>{fmtPnl(row.pnl)}</td>
                      <td className={props.page ? "text-fg-dim" : "td !px-1 text-right text-fg-dim"}>{row.bars}</td>
                      <td className={props.page ? "text-fg-faint" : "td !px-1 text-right text-fg-faint"}>{row.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.more > 0 && <div className={cx("text-read text-fg-faint", props.page ? "px-3 py-2" : "pt-1")}>{rows.more} more. The CSV has every trade, and the newest {TRADE_ROWS} are shown.</div>}
            </div>
  );
}

/** The thirteen numbers of the report. */
export function BacktestMetrics(props: { test: Backtest }) {
  const { report } = props.test;
  if (!report) return null;
  return (
    <div className="grid grid-cols-3 gap-px overflow-hidden rounded-ctl border border-line bg-line" data-backtest-metrics>
      {metricCells(report.metrics).map((cell) => (
        <div key={cell.id} className="bg-ink-900 px-1.5 py-1" title={cell.title} data-metric={cell.id}>
          <div className="label truncate">{cell.label}</div>
          <div className={cx("num truncate text-read", cell.tone === "bid" ? "text-bid" : cell.tone === "ask" ? "text-ask" : "text-fg")}>{cell.value}</div>
        </div>
      ))}
    </div>
  );
}

/** The backtest beside the code, one narrow column (the SCRIPTS tab and a window of the desk). The page Strategies lays the same parts out itself (automation/TestPanel.tsx). */
export function BacktestPanel() {
  const test = useBacktest();
  const { state, answer, report, curves, blocked, signals, form } = test;
  return (
    <div className="space-y-2 p-2" data-backtest>
      <BacktestFields test={test} />
      <div className="flex items-center gap-2">
        <ActionButton className="btn-sm btn-strong px-2 text-read" blocked={blocked} onClick={() => runBacktest(form)} busy={state.busy} busyLabel="Testing…" title={BACKTEST_RULES}>
          Run backtest
        </ActionButton>
        <span className="text-read text-fg-faint" title={BACKTEST_RULES}>
          Next-bar fills, fees, slippage, funding
        </span>
      </div>
      {blocked && !signals && <div className="text-read text-fg-faint">{blocked}</div>}
      <BacktestErrors test={test} />
      {report && curves && (
        <div className="space-y-2" data-backtest-report>
          <div className="num text-read text-fg-faint" data-backtest-subject>
            {state.script} · {state.imported ? `${state.imported} (imported)` : `${state.coin} ${state.interval}`} · {answer?.output.bars} bars
          </div>
          <BacktestMetrics test={test} />
          {report.metrics.trades === 0 && <EmptyState name="backtest" className="min-h-0 py-4" title="No trades in this test" hint="The script raised no entry over these bars." />}
          <CurveChart equity={curves.equity} drawdown={curves.drawdown} />
          <BacktestFiles test={test} />
          <BacktestTrades test={test} />
        </div>
      )}
      <ReplayLab />
    </div>
  );
}
