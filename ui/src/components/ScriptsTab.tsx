// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The SCRIPTS tab of the bottom panel: the library and the scripts the user saved, the editor with
// its toolbar, and the side column with the inputs of a run, the language's names, a backtest and
// the strategies. A script is drawn on a chart with "Add to chart" (the chart's own legend takes it
// from there). The page Strategies of the new desk (automation/StrategiesPage.tsx) lays the same parts out in three steps.

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { downloadText } from "../download";
import { cx, fmtClock } from "../format";
import { nameFromFile, readScriptFile, scriptNameProblem, writeScriptFile, fileNameOf } from "../scriptFile";
import { readsRecorded, recordedStatus } from "../scriptChart";
import { hasSignalCalls } from "../scriptReport";
import { spreadName } from "../spread";
import { NEW_SCRIPT, activeChartCell, addToChart, chartInfoCell, editorCell, libraryCell, loadLibrary, loadSaved, openInEditor, removeScript, resetInputs, runCell, runEditor, runTarget, saveScript, savedCell, setInput, setSource, sideCell, updateChartScript } from "../scriptStore";
import { secondOfDouble } from "../pressGuard";
import { toast } from "../toast";
import type { BuiltinScript, SavedScript, ScriptOutput } from "../scriptTypes";
import { BacktestPanel } from "./BacktestPanel";
import { StrategiesPanel, StrategyStart } from "./StrategiesPanel";
import { MiniSeg } from "./ChartDock";
import { ActionButton, ConfirmButton, EmptyState, ErrorLine, NumberInput } from "./ui";
import { GroupHead } from "./Rows";
import { Empty, useOnPage } from "./page/parts";

const LINE_PX = 16;
const PAD_PX = 6;

/** What the editor's text becomes when the Reference list is clicked: the editor registers it. */
let inserter: ((text: string) => void) | null = null;

function insertIntoEditor(text: string) {
  inserter?.(text);
}

/** A library script's name as a name the desk accepts for a saved one. */
export function nameForSaving(name: string): string {
  return name.replace(/[^A-Za-z0-9 _-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 48);
}

export function ScriptEditor(props: { value: string; errorLine: number | null; onChange: (value: string) => void; onRun: () => void; areaRef: RefObject<HTMLTextAreaElement> }) {
  const [top, setTop] = useState(0);
  const lines = props.value.split("\n").length;
  useEffect(() => {
    inserter = (text) => {
      const area = props.areaRef.current;
      const start = area?.selectionStart ?? props.value.length;
      const end = area?.selectionEnd ?? start;
      const next = `${props.value.slice(0, start)}${text}${props.value.slice(end)}`;
      props.onChange(next);
      requestAnimationFrame(() => {
        area?.focus();
        area?.setSelectionRange(start + text.length, start + text.length);
      });
    };
    return () => {
      inserter = null;
    };
  });
  return (
    <div className="relative flex min-h-[72px] flex-1 overflow-hidden rounded-ctl inset" data-script-editor>
      <div className="w-10 shrink-0 select-none overflow-hidden border-r border-line bg-ink-850 text-right text-read text-fg-faint" aria-hidden="true">
        <div style={{ transform: `translateY(${-top}px)`, paddingTop: PAD_PX }}>
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className={cx("num pr-1.5", props.errorLine === i + 1 && "bg-ask/20 text-ask")} style={{ height: LINE_PX, lineHeight: `${LINE_PX}px` }}>
              {i + 1}
            </div>
          ))}
        </div>
      </div>
      <div className="relative min-w-0 flex-1">
        {props.errorLine !== null && <div className="pointer-events-none absolute inset-x-0 bg-ask/15" style={{ top: PAD_PX + (props.errorLine - 1) * LINE_PX - top, height: LINE_PX }} data-error-line-bar />}
        <textarea
          ref={props.areaRef}
          data-plain-press="the whole pane is the page to write on"
          className="absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre bg-transparent px-2 font-code text-read text-fg outline-none"
          style={{ lineHeight: `${LINE_PX}px`, paddingTop: PAD_PX, paddingBottom: PAD_PX }}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="Script source"
          // a code editor: a long line scrolls sideways inside the editor, it is never wrapped
          data-scroll-x
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          onScroll={(event) => setTop(event.currentTarget.scrollTop)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              props.onRun();
            }
          }}
        />
      </div>
    </div>
  );
}

// ---- the library ----

/** The library, the saved scripts, and how one of them is put in the editor: a press that would replace text that was changed asks for a second one. */
export function useLibrary() {
  const library = libraryCell.use();
  const saved = savedCell.use();
  const editor = editorCell.use();
  const [pending, setPending] = useState<string | null>(null);
  const dirty = (() => {
    const origin = editor.origin;
    if (origin.kind === "builtin") return editor.source !== (library.data?.library.find((s) => s.id === origin.id)?.source ?? editor.source);
    if (origin.kind === "saved") return editor.source !== (saved.items.find((s) => s.name === origin.name)?.source ?? editor.source);
    return editor.source.trim() !== "" && editor.source !== NEW_SCRIPT && origin.kind !== "chart";
  })();
  const open = (key: string, load: () => void, event?: { detail: number }) => {
    if (dirty && pending !== key) {
      setPending(key);
      return;
    }
    // the second click of a double does not answer what the first one asked (v1.3.1): the unsaved script was gone before the question was read
    if (dirty && secondOfDouble(event, false)) return;
    setPending(null);
    load();
  };
  const builtins = library.data?.library ?? [];
  // when every request fails the library and the saved list fail with the same words: they are said once, in the library's error line
  const savedNote = saved.error ? (library.status === "error" && library.error === saved.error ? "Not read either: same error as above." : saved.error) : "Nothing saved yet. Save writes a .kerf file next to the desk's config.";
  return { library, saved, editor, dirty, pending, open, builtins, savedNote };
}

/** The script of a saved file goes to the editor; one the desk could not read says why. */
export function openSaved(script: SavedScript, open: (key: string, load: () => void, event?: { detail: number }) => void, event?: { detail: number }) {
  if (script.problem) toast(`${script.name}: ${script.problem}`, "warn", "Scripts");
  else open(`s:${script.name}`, () => openInEditor({ kind: "saved", name: script.name }, script.name, script.source), event);
}

/** The words over the list while a press waits for its second one. */
export function ReplaceWarning() {
  return (
    <div className="border-b border-amber/40 bg-amber/10 px-2 py-1 text-read text-amber" data-library-warning>
      The editor holds changes that are not saved. Click again to replace them, or Save first.
    </div>
  );
}

function LibraryColumn() {
  const { library, saved, editor, pending, open, builtins, savedNote } = useLibrary();
  const group = (kind: BuiltinScript["kind"], title: string) => (
    <>
      <GroupHead>{title}</GroupHead>
      <div className="grp shrink-0">
      {builtins
        .filter((script) => script.kind === kind)
        .map((script) => (
          <button key={script.id} type="button" className={cx("block w-full px-2.5 py-1.5 text-left hover:bg-ink-750", editor.origin.kind === "builtin" && editor.origin.id === script.id && "grp-on")} title={script.about} onClick={(event) => open(`b:${script.id}`, () => openInEditor({ kind: "builtin", id: script.id }, script.name, script.source), event)} data-library-item={script.id}>
            <span className="block truncate text-read text-fg">{script.name}</span>
            <span className="block truncate text-read text-fg-faint" title={script.about}>
              {script.about}
            </span>
          </button>
        ))}
      </div>
    </>
  );
  const list = (
    <>
      {pending && <ReplaceWarning />}
      {library.status === "error" && (
        <div className="space-y-1 p-2">
          <ErrorLine message={library.error} />
          <button type="button" className="btn btn-sm px-1.5 text-read" onClick={() => void loadLibrary()}>
            Try again
          </button>
        </div>
      )}
      {library.status !== "error" && builtins.length === 0 && <EmptyState className="min-h-0 px-3" title={library.status === "loading" ? "Loading the library" : "No library"} hint={library.status === "loading" ? undefined : "The desk has no built-in scripts."} />}
      {builtins.length > 0 && group("indicator", "Indicators")}
      {builtins.length > 0 && group("strategy", "Strategies")}
      <GroupHead>My scripts</GroupHead>
      {saved.items.length === 0 && <div className="px-2 pb-2 text-read text-fg-faint">{savedNote}</div>}
      {saved.items.length > 0 && <div className="grp shrink-0">{saved.items.map((script: SavedScript) => (
        <button key={script.name} type="button" className={cx("block w-full px-2.5 py-1.5 text-left hover:bg-ink-750", editor.origin.kind === "saved" && editor.origin.name === script.name && "grp-on")} onClick={(event) => openSaved(script, open, event)} title={script.name} data-saved-item={script.name}>
          <span className={cx("block truncate text-read", script.problem ? "text-fg-faint" : "text-fg")}>{script.name}</span>
          {script.problem && <span className="block truncate text-read text-amber" title={script.problem}>{script.problem}</span>}
        </button>
      ))}</div>}
    </>
  );
  return (
    <div className="flex min-h-0 flex-col overflow-y-auto border-r border-line px-2 py-2.5" data-script-library>
      {list}
    </div>
  );
}

// ---- the editor ----

function chartLabel(index: number): string {
  const info = chartInfoCell.get()[index];
  if (!info) return "";
  // a chart that shows a spread is the market its scripts run on
  return `${info.spread ? spreadName(info.coin, info.spread.legB, info.spread) : info.coin} ${info.interval}`;
}

/** The .kerf file that was picked goes to the editor. */
export async function openFile(input: HTMLInputElement) {
  const picked = input.files?.[0];
  input.value = "";
  if (!picked) return;
  const read = readScriptFile(await picked.text());
  if (!read.ok) {
    toast(`${picked.name}: ${read.error}`, "error", "Scripts");
    return;
  }
  openInEditor({ kind: "file" }, nameFromFile(picked.name), read.source);
  toast(`${picked.name} is in the editor`, "ok", "Scripts");
}

/** Saves the script as a file of the desk under `name`; what is wrong with the name is thrown. */
export async function saveUnder(name: string) {
  const problem = scriptNameProblem(name);
  if (problem) throw new Error(problem);
  const editor = editorCell.get();
  await saveScript(name.trim(), editor.source);
  openInEditor({ kind: "saved", name: name.trim() }, name.trim(), editor.source, editor.inputs);
  toast(`Script ${name.trim()} saved`, "ok", "Scripts");
}

/** The script leaves the desk as <name>.kerf. */
export function exportScript() {
  const editor = editorCell.get();
  downloadText(fileNameOf(nameForSaving(editor.name) || "script"), writeScriptFile(editor.source));
}

/** The saved script's file is removed; its text stays in the editor. */
export async function deleteSaved(name: string) {
  const { source } = editorCell.get();
  await removeScript(name);
  openInEditor({ kind: "new" }, "", source);
  toast(`Script ${name} deleted`, "ok", "Scripts");
}

/** The buttons of the editor, and the editor under them. */
function Toolbar(props: { output: ScriptOutput | null; children: ReactNode }) {
  const editor = editorCell.use();
  const saved = savedCell.use();
  const infos = chartInfoCell.use();
  const active = activeChartCell.use();
  const [naming, setNaming] = useState<string | null>(null);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const charts = Object.keys(infos).map(Number).sort();
  const target = runTarget();
  const origin = editor.origin;
  const savedName = origin.kind === "saved" ? origin.name : null;
  const signals = hasSignalCalls(editor.source);

  const save = async (name: string) => {
    await saveUnder(name);
    setNaming(null);
  };

  const run = (
    <>
      <ActionButton className="btn-sm btn-lime px-2 text-read" onClick={runEditor} title="Run the script on the chart's market and timeframe (Ctrl+Enter)" onError={(message) => message && toast(message, "error", "Script")}>
        Run
      </ActionButton>
    </>
  );
  const send = (
    <>
      <button
        type="button"
        className="btn btn-sm px-1.5 text-read"
        title={charts.length > 0 ? `Draw this script on chart ${active + 1}${chartLabel(active) ? ` (${chartLabel(active)})` : ""}. A chart holds up to 4 scripts.` : "No chart is on show. Open Market Pulse on Candles."}
        disabled={charts.length === 0}
        onClick={() => {
          const failed = addToChart(active, editor.name || "Script", editor.source, editor.inputs);
          if (failed) toast(failed, "warn", "Scripts");
        }}
      >
        Add to chart
      </button>
      {origin.kind === "chart" && (
        <button
          type="button"
          className="btn btn-sm px-1.5 text-read"
          title="Put this text and these inputs back on the chart the script came from."
          onClick={() => {
            updateChartScript(origin.chart, origin.uid, editor.source, editor.inputs);
            toast(`Chart ${origin.chart + 1} runs the edited script`, "ok", "Scripts");
          }}
        >
          Update chart
        </button>
      )}
    </>
  );
  const files = (
    <>
      <button type="button" className="btn btn-sm px-1.5 text-read" title="Save the script as a .kerf file next to the desk's config." onClick={() => (setNaming(savedName ?? nameForSaving(editor.name)), setError(""))}>
        Save
      </button>
      <button type="button" className="btn btn-sm px-1.5 text-read" title="Open a .kerf file. Its first line says the schema it is written in." onClick={() => file.current?.click()}>
        Import
      </button>
      <input
        ref={file}
        type="file"
        accept=".kerf,text/plain"
        className="hidden"
        data-script-import
        onChange={(event) => void openFile(event.target)}
      />
      <button
        type="button"
        className="btn btn-sm px-1.5 text-read"
        title="Download the script as <name>.kerf, with the schema line first."
        onClick={exportScript}
      >
        Export
      </button>
      {savedName && (
        <ConfirmButton
          className="btn-sm px-1.5 text-read"
          confirmLabel="Delete it?"
          title={`Delete the saved script ${savedName}. Its file is removed.`}
          onConfirm={() => deleteSaved(savedName)}
          onError={(message) => message && toast(message, "error", "Scripts")}
        >
          Delete
        </ConfirmButton>
      )}
    </>
  );
  const where = (
    <>
      <StrategyStart disabled={!signals} source={editor.source} output={props.output} />
      <span className="ml-auto flex items-center gap-1.5 text-read text-fg-faint" data-script-target>
        {charts.length > 1 && <MiniSeg value={String(active)} onChange={(value) => activeChartCell.set(Number(value))} options={charts.map((index) => ({ value: String(index), label: String(index + 1), title: `chart ${index + 1}: ${chartLabel(index)}` }))} />}
        <span className="num" title="The market and timeframe a run uses: the chart the pointer was last on.">
          {target.coin ? `${target.coin} ${target.interval}` : "No market"}
        </span>
      </span>
      {naming !== null && (
        <form
          className="flex w-full items-center gap-1 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            save(naming).catch((e: Error) => setError(e.message));
          }}
        >
          <input className="field field-sm w-48 text-read" autoFocus value={naming} placeholder="script name" aria-label="Name of the script" onChange={(event) => setNaming(event.target.value)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setNaming(null))} />
          <button type="submit" className="btn btn-sm btn-strong px-2 text-read">
            Save as {naming.trim() || "…"}
          </button>
          <button type="button" className="btn btn-sm px-1.5 text-read" onClick={() => setNaming(null)}>
            Cancel
          </button>
          {saved.items.some((s) => s.name.toLowerCase() === naming.trim().toLowerCase()) && <span className="text-read text-amber">replaces the saved script of this name</span>}
          {error && <span className="text-read text-ask">{error}</span>}
        </form>
      )}
    </>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-col" data-script-editor-column>
      <div className="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1" data-script-toolbar>
        {run}
        {send}
        {files}
        {where}
      </div>
      {props.children}
    </div>
  );
}

function EditorColumn() {
  const editor = editorCell.use();
  const run = runCell.use();
  const area = useRef<HTMLTextAreaElement>(null);
  const output = run.output;
  const error = output && !output.ok ? output.error : undefined;
  const stale = output !== null && run.ranSource !== editor.source;
  const fees = output ? `fees taker ${output.market.taker_bps} bps${output.market.builder_bps > 0 ? ` + builder ${output.market.builder_bps} bps` : ", no KERF fee"} (${output.market.fees_source === "account" ? "your account" : "base rates"})` : "";
  const recorded = output ? recordedStatus(editor.source, output) : null;
  return (
    <Toolbar output={output}>
      <div className="flex min-h-0 flex-1 flex-col gap-1 p-2">
        <ScriptEditor value={editor.source} errorLine={error ? error.line : null} onChange={setSource} onRun={() => void runEditor()} areaRef={area} />
        {run.error && <ErrorLine message={run.error} />}
        {error && (
          <div className="num rounded-ctl border border-ask/40 bg-ask/10 px-2 py-0.5 text-read text-ask" data-script-error>
            {error.line}:{error.col} {error.message}
          </div>
        )}
        <div className="num flex flex-wrap items-center gap-x-3 text-read text-fg-faint" data-script-status>
          {run.busy && <span>Running…</span>}
          {output && !error && (
            <>
              <span>{output.bars} bars</span>
              <span title="Operations spent, of those a run may spend.">
                ops {output.ops.toLocaleString("en-US")}/{output.ops_limit.toLocaleString("en-US")}
              </span>
              <span>{fees}</span>
            </>
          )}
          {recorded && <span className={cx(recorded.startsWith("not recorded") ? "text-amber" : "text-fg-dim")}>{recorded}</span>}
          {stale && <span>Edited since the last run</span>}
          {!output && !run.busy && !run.error && <span>Ctrl+Enter runs the script</span>}
          {output && readsRecorded(editor.source) && output.market.recorded && output.market.recorded.dropped > 0 && <span className="text-amber">{output.market.recorded.dropped} records were dropped</span>}
          {run.at > 0 && <span>at {fmtClock(run.at)}</span>}
        </div>
      </div>
    </Toolbar>
  );
}

// ---- the side column ----

/** Nothing to show in the side column: on the page an empty place of a page, in a window of the desk the desk's own. */
function Nothing(props: { name: string; title: string; hint?: string }) {
  return useOnPage() ? <Empty title={props.title}>{props.hint}</Empty> : <EmptyState name={props.name} className="min-h-0 py-6" title={props.title} hint={props.hint} />;
}

export function InputsPane() {
  const editor = editorCell.use();
  const run = runCell.use();
  const output = run.output;
  if (!output) return <Nothing name="script-run" title="No run yet" hint="Run the script to see its inputs, what it draws, its alerts and its signals." />;
  if (!output.ok) return <Nothing name="script-run" title="The script did not run" hint="Its error is under the editor." />;
  const lastOf = (values: (number | null)[]) => {
    for (let i = values.length - 1; i >= 0; i -= 1) if (values[i] !== null) return values[i];
    return null;
  };
  const signals = output.signals;
  const counts = [
    ["enter long", signals.enter_long.length],
    ["exit long", signals.exit_long.length],
    ["enter short", signals.enter_short.length],
    ["exit short", signals.exit_short.length],
  ] as const;
  return (
    <div className="space-y-2 p-2" data-script-inputs>
      {output.inputs.length > 0 ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="label">Inputs</span>
            {Object.keys(editor.inputs).length > 0 && (
              <button type="button" className="text-read text-fg-faint hover:text-fg" onClick={resetInputs}>
                Reset
              </button>
            )}
          </div>
          {output.inputs.map((input) => (
            <label key={input.name} className="grid grid-cols-[1fr_110px] items-center gap-2" title={`default ${input.default}`}>
              <span className="num truncate text-read text-fg-dim">{input.name}</span>
              <NumberInput value={String(editor.inputs[input.name] ?? input.value)} onChange={(text) => Number.isFinite(Number(text)) && text.trim() !== "" && setInput(input.name, Number(text))} />
            </label>
          ))}
        </div>
      ) : (
        <div className="text-read text-fg-faint">The script has no inputs (an `input name = 14` line makes one).</div>
      )}
      <div>
        <div className="label">Draws ({output.pane === "price" ? "on the price chart" : "in a pane under it"})</div>
        {output.plots.length === 0 && <div className="text-read text-fg-faint">Nothing</div>}
        {output.plots.map((plot, i) => {
          const last = plot.kind === "marker" ? null : lastOf(plot.values);
          return (
            <div key={i} className="flex items-center gap-1.5 text-read">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: plot.color }} />
              <span className="truncate text-fg-dim">{plot.name}</span>
              <span className="text-fg-faint">{plot.kind}</span>
              <span className="num ml-auto text-fg">{plot.kind === "marker" ? `${plot.bars?.length ?? 0} bars` : last === null ? "—" : String(Number(last.toPrecision(7)))}</span>
            </div>
          );
        })}
      </div>
      {output.alerts.length > 0 && (
        <div>
          <div className="label">Alerts</div>
          {output.alerts.map((alert, i) => (
            <div key={i} className="flex justify-between gap-2 text-read">
              <span className="truncate text-fg-dim">{alert.name}</span>
              <span className="num text-fg">{alert.bars.length}x</span>
            </div>
          ))}
        </div>
      )}
      <div>
        <div className="label">Signals</div>
        <div className="num flex flex-wrap gap-x-3 text-read text-fg-dim">
          {counts.map(([name, count]) => (
            <span key={name}>
              {name} <span className="text-fg">{count}</span>
            </span>
          ))}
        </div>
        {(output.settings.stop_loss_pct || output.settings.take_profit_pct || output.settings.order_usd) && (
          <div className="num text-read text-fg-faint">
            {output.settings.order_usd ? `order $${output.settings.order_usd} ` : ""}
            {output.settings.stop_loss_pct ? `stop ${output.settings.stop_loss_pct}% ` : ""}
            {output.settings.take_profit_pct ? `target ${output.settings.take_profit_pct}%` : ""}
          </div>
        )}
      </div>
    </div>
  );
}

export function ReferencePane() {
  const library = libraryCell.use();
  const data = library.data;
  if (!data) return <Nothing name="script-reference" title={library.status === "error" ? "The reference did not load" : "Loading the reference"} hint={library.status === "error" ? library.error : undefined} />;
  const names = (title: string, list: string[], suffix: string) => (
    <div>
      <div className="label px-2 pb-0.5 pt-1.5">{title}</div>
      <div className="flex flex-wrap gap-1 px-2">
        {list.map((name) => (
          <button key={name} type="button" className="rounded-[3px] inset px-1 font-mono text-read text-fg-dim hover:text-fg" title={`Insert ${name}${suffix} at the cursor`} onClick={() => insertIntoEditor(`${name}${suffix}`)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="pb-2" data-script-reference>
      {names("Statements", data.statements, "(")}
      {names("Series", data.series, "")}
      {names("Functions", data.functions, "(")}
    </div>
  );
}

function SideColumn() {
  const side = sideCell.use();
  const options = [
    { value: "inputs" as const, label: "Inputs", title: "The inputs of the script and what its last run drew." },
    { value: "reference" as const, label: "Reference", title: "The functions, series and statements of the language. A click inserts one." },
    { value: "backtest" as const, label: "Backtest", title: "Run the script's entries and exits over the market's history." },
    { value: "strategies" as const, label: "Strategies", title: "Scripts the desk runs on its own." },
  ];
  const views = <MiniSeg value={side} options={options} onChange={(value) => sideCell.set(value)} />;
  const body = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {side === "inputs" && <InputsPane />}
      {side === "reference" && <ReferencePane />}
      {side === "backtest" && <BacktestPanel />}
      {side === "strategies" && <StrategiesPanel />}
    </div>
  );
  return (
    <div className="flex min-h-0 flex-col border-l border-line" data-script-side>
      <div className="border-b border-line px-2 py-1">{views}</div>
      {body}
    </div>
  );
}

export function ScriptsTab() {
  useEffect(() => {
    void loadLibrary();
    void loadSaved();
  }, []);
  // the backtest and its L2 Replay Lab have numbers with long names: their column is wider than the others'
  const side = sideCell.use();
  return (
    <div className={cx("grid h-full min-h-0", side === "backtest" ? "grid-cols-[188px_minmax(0,1fr)_420px]" : "grid-cols-[188px_minmax(0,1fr)_350px]")} data-scripts-tab>
      <LibraryColumn />
      <EditorColumn />
      <SideColumn />
    </div>
  );
}
