// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The page STRATEGIES of AUTOMATION (v1.3.1, look-131/simple/simple-strategies): KERF Script and its backtest on one page, three steps: write (or take
// an example), test on history, run. The parts are the SCRIPTS tab's own (ScriptsTab.tsx, BacktestPanel.tsx, StrategiesPanel.tsx); the page only lays
// them out and folds what few people open. The page is there whatever the Labs switch says: the core asks no switch for a script, a test or a strategy.

import { useEffect, useRef, useState } from "react";
import { INTERVALS } from "../../chart";
import { saveDesk } from "../../deskShell";
import { cx, fmtSignedUsd } from "../../format";
import { recordedStatus } from "../../scriptChart";
import { hasSignalCalls } from "../../scriptReport";
import { MAX_STRATEGIES, proposeBlock, runningCount } from "../../scriptStrategy";
import { NEW_SCRIPT, activeChartCell, addToChart, awayIntervalCell, backtestCell, chartInfoCell, editorCell, libraryCell, loadLibrary, loadSaved, loadStrategies, openInEditor, runBacktest, runCell, runEditor, runTarget, savedCell, setSource, strategiesCell, updateChartScript } from "../../scriptStore";
import type { BuiltinScript, SavedScript } from "../../scriptTypes";
import { RUNNING_FOLD } from "../../openPanel";
import { useStore } from "../../store";
import { toast } from "../../toast";
import { BacktestErrors, BacktestFields, BacktestFiles, BacktestMetrics, BacktestTrades, Setting, useBacktest } from "../BacktestPanel";
import { MiniSeg } from "../ChartDock";
import { CurveChart } from "../CurveChart";
import { Fold, MoreSettings, openFold } from "../page/fold";
import { MenuButton } from "../page/MenuButton";
import { Notice, PagePanel } from "../page/parts";
import { InputsPane, ReferencePane, ReplaceWarning, ScriptEditor, deleteSaved, exportScript, nameForSaving, openFile, openSaved, saveUnder, useLibrary } from "../ScriptsTab";
import { StrategiesPanel, StrategyStart } from "../StrategiesPanel";
import { ActionButton, ConfirmDialog, ErrorLine } from "../ui";
import { BarRight } from "./frame";

/** The library's two strategies by what they do; their own names are in the tooltip. */
const PLAIN_NAME: Record<string, string> = { ema_cross: "Two averages cross", rsi_reversion: "Back to the average" };
const plainName = (script: BuiltinScript) => PLAIN_NAME[script.id] ?? script.name;
const SHORT_LIST = 6;
const BARS = ["500", "1000", "5000"] as const;

const many = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** a page opened for the first time shows an example that trades, not an empty text */
let started = false;

function Check() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3 8.5 3.2 3L13 4.5" />
    </svg>
  );
}

/** The three steps, and how far the script in the editor has come. */
function Steps(props: { written: boolean; tested: boolean }) {
  const now = !props.written ? 1 : !props.tested ? 2 : 3;
  const steps = [
    { n: 1, name: "Write", what: "or start from an example", done: props.written },
    { n: 2, name: "Test on history", what: "fees and funding counted", done: props.tested },
    { n: 3, name: "Run", what: "on the chart, or proposing orders to you", done: false },
  ];
  return (
    <ol className="pg-panel pg-steps" aria-label="Three steps" data-strategy-steps={now}>
      {steps.map((step) => (
        <li key={step.n} aria-current={step.n === now ? "step" : undefined} data-done={step.done || undefined}>
          <span className={cx("pg-step-n", (step.done || step.n === now) && "text-ink-950")}>{step.done ? <Check /> : step.n}</span>
          <span className="min-w-0">
            <span className="block truncate text-title font-semibold text-fg">{step.name}</span>
            <span className="block truncate text-read text-fg-faint">{step.what}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The examples (those that trade first) and the scripts the person saved. */
function Examples() {
  const { library, saved, editor, pending, open, builtins, savedNote } = useLibrary();
  const [all, setAll] = useState(false);
  const ordered = [...builtins].sort((a, b) => Number(b.kind === "strategy") - Number(a.kind === "strategy"));
  const chosen = editor.origin.kind === "builtin" ? editor.origin.id : null;
  // the script in the editor is always in the list, also when the list is short
  const shown = all ? ordered : ordered.filter((script, i) => i < SHORT_LIST || script.id === chosen);
  const row = (selected: boolean) => cx("pg-pick", selected && "pg-pick-on");
  return (
    <PagePanel title="Examples" flush className="pg-examples" bodyClass="overflow-y-auto" data={{ "data-script-library": "" }}>
      {pending && <ReplaceWarning />}
      {library.status === "error" && (
        <div className="space-y-2 p-3">
          <ErrorLine message={library.error} />
          <button type="button" className="btn btn-sm" onClick={() => void loadLibrary()}>
            Try again
          </button>
        </div>
      )}
      {library.status === "loading" && builtins.length === 0 && <p className="p-3 text-read text-fg-faint">Loading the examples</p>}
      <div className="pg-picks grid gap-0.5 p-2">
        {shown.map((script) => (
          <button key={script.id} type="button" className={row(chosen === script.id)} aria-pressed={chosen === script.id} title={`${script.name}. ${script.about}`} onClick={(event) => open(`b:${script.id}`, () => openInEditor({ kind: "builtin", id: script.id }, plainName(script), script.source), event)} data-library-item={script.id} data-plain-press="a row of the list of scripts, filled under the pointer">
            <span className="block truncate text-value font-medium text-fg">{plainName(script)}</span>
            <span className="block truncate text-read text-fg-faint">{script.kind === "strategy" ? `trades · ${script.source.trim().split("\n").length} lines` : "draws on the chart"}</span>
          </button>
        ))}
      </div>
      {ordered.length > SHORT_LIST && (
        <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-value">
          <span>All {ordered.length}</span>
          <button type="button" className="btn" aria-expanded={all} onClick={() => setAll(!all)} data-library-all>
            {all ? "Fewer" : "Show"}
          </button>
        </div>
      )}
      <div className="border-t border-line px-3 pb-1 pt-2 text-value font-semibold">My scripts</div>
      {saved.items.length === 0 ? (
        <p className="px-3 pb-3 text-read text-fg-faint">{savedNote}</p>
      ) : (
        <div className="pg-picks grid gap-0.5 p-2 pt-0">
          {saved.items.map((script: SavedScript) => (
            <button key={script.name} type="button" className={row(editor.origin.kind === "saved" && editor.origin.name === script.name)} title={script.name} onClick={(event) => openSaved(script, open, event)} data-saved-item={script.name} data-plain-press="a row of the list of scripts, filled under the pointer">
              <span className={cx("block truncate text-value font-medium", script.problem ? "text-fg-faint" : "text-fg")}>{script.name}</span>
              {script.problem && <span className="block truncate text-read text-amber">{script.problem}</span>}
            </button>
          ))}
        </div>
      )}
    </PagePanel>
  );
}

/** Under the code: what the last check found, in words. */
function Status() {
  const editor = editorCell.use();
  const run = runCell.use();
  const output = run.output;
  const error = output && !output.ok ? output.error : undefined;
  const recorded = output ? recordedStatus(editor.source, output) : null;
  if (run.error) return <ErrorLine message={run.error} />;
  if (run.busy) return <span className="text-fg-faint">Checking…</span>;
  if (error)
    return (
      <span className="num text-ask" role="alert" data-script-error>
        Line {error.line}: {error.message}
      </span>
    );
  if (!output) return <span className="text-fg-faint">Press Check (Ctrl+Enter) to look for mistakes</span>;
  if (run.ranSource !== editor.source) return <span className="text-fg-faint">Changed since the last check</span>;
  const { signals, plots } = output;
  const entries = signals.enter_long.length + signals.enter_short.length;
  const exits = signals.exit_long.length + signals.exit_short.length;
  return (
    <>
      <span className="text-bid" aria-hidden="true">
        <Check />
      </span>
      <span className="font-semibold text-fg">No errors</span>
      <span className="min-w-0 truncate text-fg-faint" title={`Checked on ${run.coin} ${run.interval}, ${output.bars} bars. Operations: ${output.ops.toLocaleString("en-US")} of ${output.ops_limit.toLocaleString("en-US")}.`}>
        {[plots.length > 0 && `${many(plots.length, "line")} on the chart`, entries + exits > 0 ? `${entries} ${entries === 1 ? "entry" : "entries"}, ${many(exits, "exit")} in ${output.bars} bars` : hasSignalCalls(editor.source) && `no signal in ${output.bars} bars`].filter(Boolean).join(", ")}
      </span>
      {recorded && <span className={recorded.startsWith("not recorded") ? "text-amber" : "text-fg-dim"}>{recorded}</span>}
    </>
  );
}

function Code(props: { naming: string | null; setNaming: (name: string | null) => void }) {
  const editor = editorCell.use();
  const run = runCell.use();
  const saved = savedCell.use();
  const infos = chartInfoCell.use();
  const active = activeChartCell.use();
  const away = awayIntervalCell.use();
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const area = useRef<HTMLTextAreaElement>(null);
  const [problem, setProblem] = useState("");
  const [deleting, setDeleting] = useState(false);
  const target = runTarget();
  void infos, active, away, selected; // the target is read from these: a change of one draws the head again
  const error = run.output && !run.output.ok ? run.output.error : undefined;
  const savedName = editor.origin.kind === "saved" ? editor.origin.name : null;
  const { naming, setNaming } = props;
  return (
    <PagePanel
      title={editor.name || "Untitled"}
      sub={
        <span className="num" data-script-target title="The market on the desk and the timeframe that a check and a test use.">
          {target.coin ? `${target.coin} · ${target.interval}` : "No market"}
        </span>
      }
      flush
      className="pg-code"
      data={{ "data-script-editor-column": "" }}
      right={
        <>
          <MenuButton
            label="More"
            title="The script as a file"
            data={{ "data-script-more": "" }}
            items={[
              { id: "new", name: "Empty script", hint: "Start from a blank page.", onClick: () => openInEditor({ kind: "new" }, "", "") },
              { id: "export", name: "Save as a file", hint: "A .kerf file for another computer.", onClick: exportScript },
              { id: "delete", name: "Delete", hint: savedName ? `Removes the saved script ${savedName}.` : "Only a saved script can be deleted.", disabled: !savedName, onClick: () => setDeleting(true) },
            ]}
          />
          <ActionButton onClick={runEditor} title="Run the script once and look for mistakes (Ctrl+Enter)" data={{ "script-check": "" }} onError={(message) => message && toast(message, "error", "Script")}>
            Check
          </ActionButton>
        </>
      }
    >
      {naming !== null && (
        <form
          className="pg-tools"
          data-script-naming
          onSubmit={(event) => {
            event.preventDefault();
            saveUnder(naming).then(
              () => setNaming(null),
              (e: Error) => setProblem(e.message),
            );
          }}
        >
          <input className="field !w-52" autoFocus value={naming} placeholder="Name of the script" aria-label="Name of the script" onChange={(event) => (setProblem(""), setNaming(event.target.value))} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setNaming(null))} />
          <button type="submit" className="btn">
            Save
          </button>
          <button type="button" className="btn" onClick={() => setNaming(null)}>
            Cancel
          </button>
          {saved.items.some((s) => s.name.toLowerCase() === naming.trim().toLowerCase()) && <span className="text-read text-amber">Replaces the saved script of this name</span>}
          {problem && <span className="text-read text-ask">{problem}</span>}
        </form>
      )}
      <ScriptEditor value={editor.source} errorLine={error ? error.line : null} onChange={setSource} onRun={() => void runEditor()} areaRef={area} />
      <div className="flex min-h-[40px] flex-none flex-wrap items-center gap-x-2.5 border-t border-line px-3 py-1.5 text-value" data-script-status>
        <Status />
      </div>
      {deleting && savedName && (
        <ConfirmDialog title="Delete the script" confirmLabel="Delete" danger onClose={() => setDeleting(false)} onConfirm={() => deleteSaved(savedName)}>
          <p>
            Delete the saved script <span className="font-semibold text-fg">{savedName}</span>? Its file is removed; the text stays in the editor.
          </p>
        </ConfirmDialog>
      )}
    </PagePanel>
  );
}

/** What the script lets you change, the words of the language, what the desk runs: a line each. */
function Folds() {
  const editor = editorCell.use();
  const run = runCell.use();
  const library = libraryCell.use().data;
  const strategies = strategiesCell.use().items;
  const running = strategies.filter((s) => s.status === "running");
  const inputs = run.output?.ok ? run.output.inputs : [];
  const made = running.reduce((sum, s) => sum + s.pnl, 0);
  return (
    <>
      <Fold id="script-inputs" title="Inputs and signals" summary={inputs.length > 0 ? inputs.map((input) => `${input.name} ${editor.inputs[input.name] ?? input.value}`).join(" · ") : "what the script lets you change; press Check first"} flush bodyClass="max-h-[260px] overflow-y-auto" data={{ "data-script-side": "" }}>
        <InputsPane />
      </Fold>
      <Fold id="script-words" title="Words of the language" summary={library ? `${library.functions.length} functions, ${library.series.length} series, ${library.statements.length} statements` : "loading"} flush bodyClass="max-h-[260px] overflow-y-auto">
        <ReferencePane />
      </Fold>
      <Fold id={RUNNING_FOLD} title="Running now" summary={running.length > 0 ? `${runningCount(strategies)} of ${MAX_STRATEGIES}, ${fmtSignedUsd(made)}` : strategies.length > 0 ? `nothing now, ${strategies.length} ended` : "nothing runs"} flush bodyClass="max-h-[320px] overflow-y-auto">
        <StrategiesPanel />
      </Fold>
    </>
  );
}

function TestPanel(props: { onChart: () => void }) {
  const test = useBacktest();
  const { editor, state, form, set, bad, signals, answer, report, curves, rows, blocked } = test;
  const away = awayIntervalCell.use();
  const charts = Object.keys(chartInfoCell.use()).length;
  const metrics = report?.metrics;
  const stale = report !== null && state.source !== editor.source;
  // funding is what was received: what it took away is added to the fees
  const cost = metrics ? metrics.fees - metrics.funding : 0;
  const money = (value: number) => `$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const origin = editor.origin;
  return (
    <PagePanel title="Test on history" flush className="pg-test" bodyClass="!overflow-hidden" data={{ "data-backtest": "" }}>
      <div className="bv-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-3 p-4">
          <div className="flex items-center gap-3 text-value">
            <span className="flex-1 text-fg-dim">Last</span>
            <MiniSeg value={form.bars} onChange={(bars) => set({ bars })} options={BARS.map((bars) => ({ value: bars, label: bars, title: `the last ${bars} closed bars` }))} />
            <span className="text-fg-dim">bars</span>
          </div>
          <div className="flex items-center gap-3 text-value">
            <span className="flex-1 text-fg-dim">Start with</span>
            <span className="w-[132px]">
              <Setting label="" name="Start equity $" title="The account the test starts with, in dollars." value={form.equity} onChange={(equity) => set({ equity })} suffix="$" invalid={bad("equity")} />
            </span>
          </div>
          <ActionButton className="btn-lime btn-lg w-full text-value" blocked={blocked} onClick={() => runBacktest(form)} busy={state.busy} busyLabel="Testing…" title="Every signal is filled at the next bar's open, with fees, slippage and funding." data={{ "strategy-test-run": "" }}>
            Run the test
          </ActionButton>
          {!signals && (
            <p className="text-read text-fg-faint" data-backtest-no-entries>
              This script only draws. To test it, it needs an entry, such as enter_long(…). The first examples have one.
            </p>
          )}
          <MoreSettings
            id="test-more"
            now={["size, slippage, stop, fees, data"]}
          >
            <div className="grid gap-3">
              {charts === 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-value">
                  <span className="text-fg-dim">Timeframe</span>
                  <MiniSeg value={away} onChange={(interval) => awayIntervalCell.set(interval)} options={INTERVALS.map((interval) => ({ value: interval, label: interval, title: `bars of ${interval}` }))} />
                </div>
              )}
              <BacktestFields test={test} roomy />
            </div>
          </MoreSettings>
          <BacktestErrors test={test} />
        </div>
        {report && metrics && curves && rows && (
          <div className="grid gap-3 border-t border-line p-4" data-backtest-report>
            {stale && <Notice>The script has changed since this test. Run it again.</Notice>}
            <div className="flex flex-wrap items-baseline gap-x-2.5" title={`${state.script} · ${state.imported ? `${state.imported} (imported)` : `${state.coin} ${state.interval}`} · ${answer?.output.bars} bars`} data-backtest-subject>
              <span className={cx("num text-hero font-semibold", metrics.net_pnl > 0 ? "text-bid" : metrics.net_pnl < 0 ? "text-ask" : "text-fg")} data-test-net>
                {fmtSignedUsd(metrics.net_pnl)}
              </span>
              <span className="text-value text-fg-dim">{cost >= 0 ? `after ${money(cost)} of fees and funding` : `with ${money(cost)} of funding received after fees`}</span>
            </div>
            {metrics.trades === 0 ? <p className="text-value text-fg-dim">No trades: the script raised no entry over these bars.</p> : <CurveChart equity={curves.equity} drawdown={curves.drawdown} />}
            <dl className="grid grid-cols-3 gap-3">
              {(
                [
                  ["Trades", String(metrics.trades), ""],
                  ["Won", metrics.trades === 0 ? "none" : `${metrics.win_rate.toFixed(0)}%`, ""],
                  ["Deepest drop", metrics.max_drawdown > 0 ? `−${money(metrics.max_drawdown)}` : "$0.00", metrics.max_drawdown > 0 ? "text-ask" : ""],
                ] as const
              ).map(([name, value, ink]) => (
                <div key={name}>
                  <dt className="text-value text-fg-faint">{name}</dt>
                  <dd className={cx("num text-title font-semibold", ink || "text-fg")}>{value}</dd>
                </div>
              ))}
            </dl>
            <MoreSettings id="test-numbers" title="All numbers" now={[`return ${metrics.return_pct.toFixed(2)}%`, `Sharpe ${metrics.sharpe.toFixed(2)}`]}>
              <BacktestMetrics test={test} />
            </MoreSettings>
            {rows.rows.length > 0 && (
              <MoreSettings id="test-trades" title="Trades" now={[`${report.trades.length}, as a table and a file`]}>
                <div className="grid gap-3">
                  <BacktestFiles test={test} />
                  <BacktestTrades test={test} />
                </div>
              </MoreSettings>
            )}
          </div>
        )}
      </div>
      <div className="grid flex-none grid-cols-2 gap-2 border-t border-line p-3" data-strategy-run data-toast-floor>
        {origin.kind === "chart" ? (
          <button
            type="button"
            className="btn btn-lg text-value"
            title="Put this text and these inputs back on the chart the script came from."
            onClick={() => {
              updateChartScript(origin.chart, origin.uid, editor.source, editor.inputs);
              toast(`Chart ${origin.chart + 1} runs the edited script`, "ok", "Scripts");
            }}
          >
            Update the chart
          </button>
        ) : (
          <button type="button" className="btn btn-lg text-value" title="Draws the script on the chart and shows it. A chart holds up to 4 scripts." onClick={props.onChart} data-strategy-chart>
            Put on the chart
          </button>
        )}
        <StrategyStart propose className="btn btn-lg text-value" disabled={!signals} source={editor.source} output={runCell.get().output} onStarted={() => openFold(RUNNING_FOLD)} />
      </div>
    </PagePanel>
  );
}

export function StrategiesPage() {
  const editor = editorCell.use();
  const run = runCell.use();
  const test = backtestCell.use();
  // the script in the editor, as it stands, has a test with a result
  const tested = test.answer?.report != null && test.source === editor.source;
  const library = libraryCell.use().data;
  const [naming, setNaming] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void loadLibrary();
    void loadSaved();
    void loadStrategies();
  }, []);
  useEffect(() => {
    if (started || !library) return;
    started = true;
    const now = editorCell.get();
    // the page opens on an example every button under it can run: one that can propose too (a script with a take-profit cannot, see
    // scriptStrategy.ts `proposeBlock`; the page opened on one and its "Let it propose orders" ended in a refusal)
    const strategies = library.library.filter((script) => script.kind === "strategy");
    const example = strategies.find((script) => proposeBlock(script.source) === null) ?? strategies[0];
    if (example && now.origin.kind === "new" && now.source === NEW_SCRIPT) openInEditor({ kind: "builtin", id: example.id }, plainName(example), example.source);
  }, [library]);
  const untouched = editor.origin.kind === "builtin" && editor.source === library?.library.find((script) => editor.origin.kind === "builtin" && script.id === editor.origin.id)?.source;
  const checked = run.output?.ok === true && run.ranSource === editor.source;
  const onChart = () => {
    // the script the Check found a mistake in draws nothing: said here, not by an empty legend on the chart
    if (run.output?.ok === false && run.ranSource === editor.source) {
      toast(`Not put on the chart: ${run.output.error ? `line ${run.output.error.line}: ${run.output.error.message}` : "the script has a mistake"}`, "warn", "Scripts");
      return;
    }
    const chart = runTarget().chart;
    const failed = addToChart(chart, editor.name || "Script", editor.source, editor.inputs);
    if (failed) {
      toast(failed, "warn", "Scripts");
      return;
    }
    toast(`${editor.name || "The script"} is on the chart`, "ok", "Scripts");
    saveDesk({ mode: "trading" });
  };
  return (
    <div className="pg-strategies" data-strategies-page>
      <BarRight>
        <button type="button" className="btn" title="Open a .kerf file. Its first line says the version it is written in." onClick={() => file.current?.click()} data-script-open>
          Open a file
        </button>
        <input ref={file} type="file" accept=".kerf,text/plain" className="hidden" data-script-import onChange={(event) => void openFile(event.target)} />
        <button type="button" className="btn" title="Save the script on this computer, next to the desk's settings." onClick={() => setNaming(editor.origin.kind === "saved" ? editor.origin.name : nameForSaving(editor.name))} data-script-save>
          Save
        </button>
      </BarRight>
      <Steps written={untouched || checked || tested} tested={tested} />
      <div className="pg-strategies-grid">
        <Examples />
        <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
          <Code naming={naming} setNaming={setNaming} />
          <Folds />
        </div>
        <TestPanel onChart={onChart} />
      </div>
    </div>
  );
}
