// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// KERF Script on the page: the library and the saved scripts, the editor and its runs, the scripts
// that charts hold and what they draw, a backtest, the strategies the desk runs. The pure parts are
// in scriptFile.ts, scriptChart.ts, scriptReport.ts and scriptStrategy.ts; this file keeps what
// changes while the page is open and asks the desk (or the sandbox) for the rest.

import { useEffect, useMemo, useRef } from "react";
import { SCRIPT_SAMPLE_COLOR } from "./theme/palette";
import { pickedDataset, sourceBlocked, sourcePart } from "./dataImport";
import { backtestSource, datasetsCell } from "./dataImportStore";
import { candleIntervalPref, chartScriptsPref, scriptDraftPref } from "./deskPrefs";
import { useDesk } from "./deskShell";
import { useLabs } from "./labs";
import { scriptAlertText } from "./notices";
import { createCell, useBottomTab } from "./prefs";
import { addScriptTo, alertsOnNewestBar, changeScripts, emptyLayer, formatChartScripts, layerOf, newestClosedBar, parseChartScripts, type ChartScript, type ScriptLayerData, type TradeMark, tradeMarks } from "./scriptChart";
import { parseBacktestForm, type BacktestForm } from "./scriptReport";
import { spreadBody, spreadKey, type SpreadConfig } from "./spread";
import { get, getSnapshot, post, useStore } from "./store";
import { play } from "./sound";
import { toast } from "./toast";
import type { Candle, CandleInterval } from "./types";
import type { BacktestAnswer, SavedScript, ScriptLibrary, ScriptOutput, ScriptTrade, StrategyStartBody, StrategyView } from "./scriptTypes";

export const INTERVAL_MS: Record<CandleInterval, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
/** the bars a chart's script runs over */
const CHART_RUN_BARS = 500;
/** a closed bar is final on the exchange this long after it ended */
const AFTER_CLOSE_MS = 2_000;

export const NEW_SCRIPT = `// KERF Script: every value is a series, one number per bar.
input length = 20
plot_line("SMA", sma(close, length), "${SCRIPT_SAMPLE_COLOR}")
`;

// ---- the library and the saved scripts ----

export interface LibraryState {
  status: "idle" | "loading" | "ready" | "error";
  error: string;
  data: ScriptLibrary | null;
}

export const libraryCell = createCell<LibraryState>({ status: "idle", error: "", data: null });

export async function loadLibrary(): Promise<void> {
  const now = libraryCell.get();
  if (now.status === "loading" || now.status === "ready") return;
  libraryCell.set({ status: "loading", error: "", data: now.data });
  try {
    libraryCell.set({ status: "ready", error: "", data: await get<ScriptLibrary>("/api/script/library") });
  } catch (error) {
    libraryCell.set({ status: "error", error: (error as Error).message, data: null });
  }
}

export interface SavedState {
  loaded: boolean;
  items: SavedScript[];
  error: string;
}

export const savedCell = createCell<SavedState>({ loaded: false, items: [], error: "" });

export async function loadSaved(): Promise<void> {
  try {
    const answer = await get<{ scripts: SavedScript[] }>("/api/scripts");
    savedCell.set({ loaded: true, items: answer.scripts, error: "" });
  } catch (error) {
    savedCell.set({ loaded: true, items: savedCell.get().items, error: (error as Error).message });
  }
}

/** Saves a script under a name; rejects with the desk's reason. */
export async function saveScript(name: string, source: string): Promise<void> {
  const answer = await post<{ scripts: SavedScript[] }>("/api/scripts/save", { name, source });
  savedCell.set({ loaded: true, items: answer.scripts, error: "" });
}

export async function removeScript(name: string): Promise<void> {
  const answer = await post<{ scripts: SavedScript[] }>("/api/scripts/remove", { name });
  savedCell.set({ loaded: true, items: answer.scripts, error: "" });
}

// ---- the chart a script goes to ----

export interface ChartInfo {
  coin: string;
  interval: CandleInterval;
  /** the chart shows the spread of its market and another one: a script runs on that spread */
  spread?: SpreadConfig | null;
}

/** What a run asks of the desk for the spread of a chart: nothing for a chart of one market. */
function spreadPart(spread: SpreadConfig | null | undefined): { spread?: ReturnType<typeof spreadBody> } {
  return spread ? { spread: spreadBody(spread) } : {};
}

/** What tells one market and timeframe (and spread) from another: the scope of a script's run. */
function scopeOf(coin: string, interval: CandleInterval, spread: SpreadConfig | null | undefined): string {
  return spread ? `${coin}|${interval}|${spreadKey(coin, spread)}` : `${coin}|${interval}`;
}

/** The charts on show and what each shows, by number (0 is the first). */
export const chartInfoCell = createCell<Record<number, ChartInfo>>({});
/** The chart the pointer was last on: scripts are added to it and run on its market. */
export const activeChartCell = createCell<number>(0);

/** The timeframe scripts run on where no chart is on show (the page Strategies): the one chosen there, else the first chart's. */
export const awayIntervalCell = createCell<CandleInterval>(candleIntervalPref.get());
candleIntervalPref.subscribe(() => awayIntervalCell.set(candleIntervalPref.get()));

export function registerChart(index: number, info: ChartInfo): () => void {
  const now = chartInfoCell.get();
  const had = now[index];
  if (!had || had.coin !== info.coin || had.interval !== info.interval || scopeOf(had.coin, had.interval, had.spread) !== scopeOf(info.coin, info.interval, info.spread)) chartInfoCell.set({ ...now, [index]: info });
  return () => {
    const rest = { ...chartInfoCell.get() };
    delete rest[index];
    chartInfoCell.set(rest);
  };
}

/** The market and timeframe scripts run on: the active chart's, else the first chart's, else the selected market. */
export function runTarget(): ChartInfo & { chart: number } {
  const info = chartInfoCell.get();
  const active = activeChartCell.get();
  const chart = info[active] ? active : info[0] ? 0 : -1;
  if (chart >= 0) return { ...info[chart], chart };
  return { coin: getSnapshot().state?.selected.coin ?? "", interval: awayIntervalCell.get(), chart: 0 };
}

// ---- the editor ----

export type Origin = { kind: "new" } | { kind: "builtin"; id: string } | { kind: "saved"; name: string } | { kind: "file" } | { kind: "chart"; chart: number; uid: string };

export interface EditorState {
  origin: Origin;
  /** the name the script is saved under, or the name of the library script it came from */
  name: string;
  source: string;
  /** the inputs the user changed, by name */
  inputs: Record<string, number>;
}

function readDraft(): EditorState {
  try {
    const raw = JSON.parse(scriptDraftPref.get() || "null") as { name?: unknown; source?: unknown } | null;
    if (raw && typeof raw.source === "string" && raw.source.length <= 64 * 1024) return { origin: { kind: "new" }, name: typeof raw.name === "string" ? raw.name : "", source: raw.source, inputs: {} };
  } catch {
    // an unreadable draft is no draft
  }
  return { origin: { kind: "new" }, name: "", source: NEW_SCRIPT, inputs: {} };
}

export const editorCell = createCell<EditorState>(readDraft());

let draftTimer: ReturnType<typeof setTimeout> | undefined;

export function setEditor(next: EditorState) {
  editorCell.set(next);
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => scriptDraftPref.set(JSON.stringify({ name: next.name, source: next.source })), 500);
}

export function setSource(source: string) {
  const now = editorCell.get();
  setEditor({ ...now, source });
}

export interface RunState {
  busy: boolean;
  output: ScriptOutput | null;
  error: string;
  /** what the output was made of: the source, the inputs and the market */
  ranSource: string;
  coin: string;
  interval: CandleInterval | null;
  at: number;
}

export const runCell = createCell<RunState>({ busy: false, output: null, error: "", ranSource: "", coin: "", interval: null, at: 0 });

let runSeq = 0;
let inputTimer: ReturnType<typeof setTimeout> | undefined;

/** Runs the editor's script on the active chart's market and timeframe. */
export async function runEditor(): Promise<void> {
  const target = runTarget();
  const { source, inputs } = editorCell.get();
  if (!target.coin) {
    runCell.set({ ...runCell.get(), busy: false, error: "no market is selected: pick one on the desk first" });
    return;
  }
  const seq = ++runSeq;
  runCell.set({ ...runCell.get(), busy: true, error: "" });
  try {
    const output = await post<ScriptOutput>("/api/script/run", { source, coin: target.coin, interval: target.interval, inputs, ...spreadPart(target.spread) });
    if (seq !== runSeq) return;
    runCell.set({ busy: false, output, error: "", ranSource: source, coin: target.coin, interval: target.interval, at: Date.now() });
  } catch (error) {
    if (seq !== runSeq) return;
    runCell.set({ ...runCell.get(), busy: false, error: (error as Error).message });
  }
}

/** A changed input runs the script again, once the typing has paused. */
export function setInput(name: string, value: number) {
  const now = editorCell.get();
  editorCell.set({ ...now, inputs: { ...now.inputs, [name]: value } });
  clearTimeout(inputTimer);
  inputTimer = setTimeout(() => void runEditor(), 350);
}

export function resetInputs() {
  const now = editorCell.get();
  editorCell.set({ ...now, inputs: {} });
  void runEditor();
}

/** Puts a script in the editor. */
export function openInEditor(origin: Origin, name: string, source: string, inputs: Record<string, number> = {}) {
  setEditor({ origin, name, source, inputs });
  runCell.set({ busy: false, output: null, error: "", ranSource: "", coin: "", interval: null, at: 0 });
  runSeq += 1;
}

// ---- the scripts of the charts ----

let uidSeq = 0;
const newUid = () => `s${Date.now().toString(36)}${(uidSeq++).toString(36)}`;

export function readChartScripts(): ChartScript[][] {
  return parseChartScripts(chartScriptsPref.get());
}

function writeChartScripts(all: ChartScript[][]) {
  chartScriptsPref.set(formatChartScripts(all));
}

/** Adds the editor's script to a chart; returns why it could not be added. */
export function addToChart(chart: number, name: string, source: string, inputs: Record<string, number>): string | null {
  const added = addScriptTo(readChartScripts(), chart, { uid: newUid(), name: name || "Script", source, inputs, hidden: false });
  if (!added.ok) return added.error;
  writeChartScripts(added.all);
  return null;
}

export function removeFromChart(chart: number, uid: string) {
  writeChartScripts(changeScripts(readChartScripts(), chart, (list) => list.filter((s) => s.uid !== uid)));
  runs.delete(`${chart}|${uid}`);
  runsVersion.set(runsVersion.get() + 1);
}

export function setHidden(chart: number, uid: string, hidden: boolean) {
  writeChartScripts(changeScripts(readChartScripts(), chart, (list) => list.map((s) => (s.uid === uid ? { ...s, hidden } : s))));
}

/** Opens a chart's script in the editor, with the inputs it was added with. */
export function editChartScript(chart: number, uid: string) {
  const script = readChartScripts()[chart]?.find((s) => s.uid === uid);
  if (script) openInEditor({ kind: "chart", chart, uid }, script.name, script.source, script.inputs);
}

/** The editor's text and inputs go back to the script on the chart it came from. */
export function updateChartScript(chart: number, uid: string, source: string, inputs: Record<string, number>) {
  writeChartScripts(changeScripts(readChartScripts(), chart, (list) => list.map((s) => (s.uid === uid ? { ...s, source, inputs } : s))));
}

interface ChartRun {
  scope: string;
  sig: string;
  output: ScriptOutput | null;
  error: string | null;
  busy: boolean;
}

const runs = new Map<string, ChartRun>();
const runsVersion = createCell(0);
/** the bar each alert last raised a notice for: an alert is raised once per bar */
const notified = new Map<string, number>();
const runSeqs = new Map<string, number>();

const scriptSig = (script: ChartScript) => `${script.source.length}:${script.source}|${JSON.stringify(script.inputs)}`;

async function runForChart(chart: number, script: ChartScript, coin: string, interval: CandleInterval, market: string, spread: SpreadConfig | null | undefined) {
  const key = `${chart}|${script.uid}`;
  const scope = scopeOf(coin, interval, spread);
  const sig = scriptSig(script);
  const seq = (runSeqs.get(key) ?? 0) + 1;
  runSeqs.set(key, seq);
  const before = runs.get(key);
  // the answer of another market or another text is not shown for this one while the new one is on its way
  runs.set(key, { scope, sig, output: before && before.scope === scope && before.sig === sig ? before.output : null, error: null, busy: true });
  runsVersion.set(runsVersion.get() + 1);
  try {
    const output = await post<ScriptOutput>("/api/script/run", { source: script.source, coin, interval, bars: CHART_RUN_BARS, inputs: script.inputs, ...spreadPart(spread) });
    if (runSeqs.get(key) !== seq) return;
    runs.set(key, { scope, sig, output, error: null, busy: false });
    for (const notice of alertsOnNewestBar(output, `${key}|${scope}`, notified)) {
      notified.set(notice.key, notice.barMs);
      toast(scriptAlertText(notice.name, script.name, market, interval, notice.barMs), "signal", "Script alert");
      play("signal");
    }
  } catch (error) {
    if (runSeqs.get(key) !== seq) return;
    runs.set(key, { scope, sig, output: null, error: (error as Error).message, busy: false });
  }
  runsVersion.set(runsVersion.get() + 1);
}

const NO_SCRIPTS: ChartScript[] = [];

/**
 * The scripts a chart holds, run on its market and timeframe, laid on its candles. A script runs
 * when it is added, when the chart's market or timeframe changes, and once for every bar that
 * closes (a moment after, when the exchange has made it final): never on a tick.
 */
export function useChartScripts(chart: number, coin: string, interval: CandleInterval, candles: readonly Candle[], market: string, spread?: SpreadConfig | null): { layers: ScriptLayerData[]; scripts: ChartScript[] } {
  const text = chartScriptsPref.use();
  // the scripts on a chart are KERF Script's (a Labs module): with the switch off none runs or is drawn, and no legend stands over the chart
  // (on the new desk the page Strategies stands open whatever the switch says, so what it puts on a chart is drawn)
  const labs = useLabs();
  const open = useDesk().shell === "modes" || labs;
  const scripts = useMemo(() => (open ? (parseChartScripts(text)[chart] ?? []) : NO_SCRIPTS), [text, chart, open]);
  const version = runsVersion.use();
  const seen = useRef({ base: "", closed: null as number | null });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const first = candles.length > 0 ? candles[0].t : 0;
  const last = candles.length > 0 ? candles[candles.length - 1].t : 0;
  const closed = newestClosedBar(candles, INTERVAL_MS[interval], getSnapshot().state?.now || Date.now());
  const sigs = scripts.map(scriptSig).join("\n");

  useEffect(() => {
    if (!coin) return;
    const base = `${scopeOf(coin, interval, spread)}|${sigs}`;
    const before = seen.current;
    // a new market, timeframe or text runs at once; a bar that closed is run for after the exchange has settled it
    if (before.base !== base) {
      seen.current = { base, closed };
      clearTimeout(timer.current);
      for (const script of scripts) void runForChart(chart, script, coin, interval, market, spread);
    } else if (closed !== null && closed !== before.closed) {
      seen.current = { base, closed };
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        for (const script of scripts) void runForChart(chart, script, coin, interval, market, spread);
      }, AFTER_CLOSE_MS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chart, coin, interval, sigs, closed, spread ? spreadKey(coin, spread) : ""]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const layers = useMemo(() => {
    const scope = scopeOf(coin, interval, spread);
    return scripts.map((script) => {
      const record = runs.get(`${chart}|${script.uid}`);
      if (record && record.scope === scope && record.sig === scriptSig(script) && record.output) return layerOf(script, record.output, candles, record.busy);
      return emptyLayer(script, record && record.scope === scope ? record.error : null, !record || record.busy);
    });
    // the layers depend on the candles' times, not on the forming candle's prices
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scripts, version, coin, interval, candles.length, first, last, chart, spread ? spreadKey(coin, spread) : ""]);
  return { layers, scripts };
}

// ---- a backtest ----

export interface BacktestState {
  busy: boolean;
  error: string;
  answer: BacktestAnswer | null;
  script: string;
  coin: string;
  interval: CandleInterval | null;
  chart: number;
  /** the text that was tested */
  source?: string;
  /** the imported file the test ran over, by its name; null for a market */
  imported: string | null;
}

export const backtestCell = createCell<BacktestState>({ busy: false, error: "", answer: null, script: "", coin: "", interval: null, chart: 0, imported: null });
/** the trades of the last backtest drawn on a chart, or null when they are not shown */
export const tradesOnChartCell = createCell<{ chart: number; coin: string; interval: CandleInterval; trades: ScriptTrade[] } | null>(null);

let backtestSeq = 0;

export async function runBacktest(form: BacktestForm): Promise<void> {
  const parsed = parseBacktestForm(form);
  if (!parsed.ok) {
    backtestCell.set({ ...backtestCell.get(), error: parsed.error });
    return;
  }
  const target = runTarget();
  // an imported file stands in for the market: the request still names one (its shape is the same), the core ignores it
  const chosen = backtestSource.get();
  const files = datasetsCell.get().items;
  const blocked = sourceBlocked(chosen.source, files, chosen.dataset);
  if (blocked) {
    backtestCell.set({ ...backtestCell.get(), error: blocked });
    return;
  }
  const dataset = chosen.source === "file" ? pickedDataset(files, chosen.dataset) : null;
  const coin = target.coin || (dataset ? (getSnapshot().markets[0]?.coin ?? "") : "");
  if (!coin) {
    backtestCell.set({ ...backtestCell.get(), error: "no market is selected: pick one on the desk first" });
    return;
  }
  const { source, inputs, name } = editorCell.get();
  const seq = ++backtestSeq;
  backtestCell.set({ ...backtestCell.get(), busy: true, error: "" });
  tradesOnChartCell.set(null);
  try {
    const answer = await post<BacktestAnswer>("/api/script/backtest", { source, coin, interval: target.interval, bars: parsed.bars, inputs, config: parsed.config, ...(dataset ? sourcePart("file", dataset) : spreadPart(target.spread)) });
    if (seq !== backtestSeq) return;
    backtestCell.set({ busy: false, error: "", answer, source, script: name || "script", coin, interval: target.interval, chart: target.chart, imported: dataset ? (answer.output.market.imported?.name ?? "imported file") : null });
    // the test ran this very text: what a check would say is known, and the line under the code says it
    if (!dataset && editorCell.get().source === source && runCell.get().ranSource !== source)
      runCell.set({ busy: false, output: answer.output, error: "", ranSource: source, coin, interval: target.interval, at: Date.now() });
  } catch (error) {
    if (seq !== backtestSeq) return;
    backtestCell.set({ ...backtestCell.get(), busy: false, error: (error as Error).message });
  }
}

export function showTradesOnChart(on: boolean) {
  const state = backtestCell.get();
  if (!on || !state.answer?.report || !state.interval || state.imported) {
    tradesOnChartCell.set(null);
    return;
  }
  tradesOnChartCell.set({ chart: state.chart, coin: state.coin, interval: state.interval, trades: state.answer.report.trades });
}

/** The backtest's trades that stand on a chart's candles; none for another chart, market or timeframe. */
export function tradeMarksFor(shown: ReturnType<typeof tradesOnChartCell.get>, chart: number, coin: string, interval: CandleInterval, candles: readonly { t: number }[]): TradeMark[] {
  if (!shown || shown.chart !== chart || shown.coin !== coin || shown.interval !== interval) return [];
  return tradeMarks(shown.trades, candles);
}

// ---- strategies ----

export interface StrategiesState {
  loaded: boolean;
  items: StrategyView[];
  error: string;
}

export const strategiesCell = createCell<StrategiesState>({ loaded: false, items: [], error: "" });

export async function loadStrategies(): Promise<void> {
  try {
    const answer = await get<{ strategies: StrategyView[] }>("/api/script/strategies");
    strategiesCell.set({ loaded: true, items: answer.strategies, error: "" });
  } catch (error) {
    strategiesCell.set({ ...strategiesCell.get(), loaded: true, error: (error as Error).message });
  }
}

export async function startStrategy(body: StrategyStartBody): Promise<void> {
  await post<StrategyView>("/api/script/strategy/start", body);
  await loadStrategies();
}

export async function stopStrategy(id: number, flatten: boolean): Promise<void> {
  await post<StrategyView>("/api/script/strategy/stop", { id, flatten });
  await loadStrategies();
}

/**
 * Keeps the strategies fresh: read once when the desk connects (a strategy may already be running),
 * then every 2 s while the SCRIPTS tab is shown or a strategy runs. Mounted once, by the header chip.
 */
export function useStrategyFeed() {
  const tab = useBottomTab();
  const link = useStore((snapshot) => snapshot.link);
  const running = strategiesCell.use().items.some((s) => s.status === "running");
  useEffect(() => {
    if (link !== "open") return;
    void loadStrategies();
    if (tab !== "scripts" && !running) return;
    const timer = setInterval(() => void loadStrategies(), 2000);
    return () => clearInterval(timer);
  }, [link, tab, running]);
}

/** The part of the side column that is open. */
export const sideCell = createCell<"inputs" | "reference" | "backtest" | "strategies">("inputs");
