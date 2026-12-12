// What a script draws on a chart, as plain data: the scripts a chart holds (and how they are
// remembered), a run's values matched to the candles by bar time, the series and markers the chart
// is given, the part of the chart before the recording started, the alerts of the newest closed bar
// and the trades of a backtest. No DOM and no React in here, so it is tested on its own
// (tests/script-chart.test.mjs).

import type { ScriptOutput, ScriptTrade } from "./scriptTypes.ts";
import { theme } from "./theme/theme.ts";

export const MAX_CHART_SCRIPTS = 4;
/** the charts of the dock: the first and up to three more */
export const CHART_SLOTS = 4;

/** A script on a chart, as it is remembered: the source it runs and the inputs the user changed. */
export interface ChartScript {
  uid: string;
  name: string;
  source: string;
  inputs: Record<string, number>;
  hidden: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The scripts of every chart as remembered (JSON); whatever does not read as a script is left out. */
export function parseChartScripts(text: string | null | undefined): ChartScript[][] {
  let raw: unknown = [];
  try {
    raw = JSON.parse(text || "[]");
  } catch {
    raw = [];
  }
  const list = Array.isArray(raw) ? raw : [];
  return Array.from({ length: CHART_SLOTS }, (_, chart) => {
    const items = Array.isArray(list[chart]) ? (list[chart] as unknown[]) : [];
    const scripts: ChartScript[] = [];
    for (const item of items) {
      if (!isObject(item) || typeof item.uid !== "string" || typeof item.name !== "string" || typeof item.source !== "string") continue;
      if (item.uid.length === 0 || item.uid.length > 40 || item.name.length > 80 || scripts.some((s) => s.uid === item.uid)) continue;
      const inputs: Record<string, number> = {};
      if (isObject(item.inputs)) for (const [name, value] of Object.entries(item.inputs)) if (typeof value === "number" && Number.isFinite(value)) inputs[name] = value;
      scripts.push({ uid: item.uid, name: item.name, source: item.source, inputs, hidden: item.hidden === true });
      if (scripts.length >= MAX_CHART_SCRIPTS) break;
    }
    return scripts;
  });
}

export function formatChartScripts(all: readonly (readonly ChartScript[])[]): string {
  return JSON.stringify(Array.from({ length: CHART_SLOTS }, (_, chart) => all[chart] ?? []));
}

/** Adds a script to a chart, or says why it cannot be added. */
export function addScriptTo(all: readonly (readonly ChartScript[])[], chart: number, script: ChartScript): { ok: true; all: ChartScript[][] } | { ok: false; error: string } {
  if (!(chart >= 0 && chart < CHART_SLOTS)) return { ok: false, error: "there is no such chart" };
  const here = all[chart] ?? [];
  if (here.length >= MAX_CHART_SCRIPTS) return { ok: false, error: `a chart holds at most ${MAX_CHART_SCRIPTS} scripts: remove one first` };
  const next = Array.from({ length: CHART_SLOTS }, (_, i) => [...(all[i] ?? [])]);
  next[chart].push(script);
  return { ok: true, all: next };
}

/** One chart's scripts changed by `change`; the others as they were. */
export function changeScripts(all: readonly (readonly ChartScript[])[], chart: number, change: (scripts: ChartScript[]) => ChartScript[]): ChartScript[][] {
  return Array.from({ length: CHART_SLOTS }, (_, i) => (i === chart ? change([...(all[i] ?? [])]) : [...(all[i] ?? [])]));
}

// ---- values on candles ----

/** `values` (one per bar of `times`) laid on the candles by the bar's open time; a candle with no bar has none. */
export function alignValues(times: readonly number[], values: readonly (number | null)[], candles: readonly { t: number }[]): (number | null)[] {
  const at = new Map<number, number>();
  for (let i = 0; i < times.length; i += 1) at.set(times[i], i);
  return candles.map((candle) => {
    const index = at.get(candle.t);
    if (index === undefined) return null;
    const value = values[index];
    return value === null || value === undefined || !Number.isFinite(value) ? null : value;
  });
}

/** The open time of the newest candle whose interval has ended, or null. */
export function newestClosedBar(candles: readonly { t: number }[], spanMs: number, now: number): number | null {
  for (let i = candles.length - 1; i >= 0; i -= 1) if (candles[i].t + spanMs <= now) return candles[i].t;
  return null;
}

// ---- what a script reads from the recording ----

const RECORDED_NAMES = ["delta", "buy_vol", "sell_vol", "cvd", "oi", "mark", "oracle"];

/** Whether a script reads a series that only the desk's own recording has (comments and text do not count). */
export function readsRecorded(source: string): boolean {
  const code = source.replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/\/\/[^\n]*/g, "");
  return RECORDED_NAMES.some((name) => new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(code));
}

/** When the recording began, of the stretches that cover the bars; null without any. */
export function recordedFrom(output: Pick<ScriptOutput, "market">): number | null {
  const intervals = output.market?.recorded?.intervals ?? [];
  return intervals.length === 0 ? null : Math.min(...intervals.map((stretch) => stretch[0]));
}

const two = (n: number) => String(n).padStart(2, "0");

/** A time as the chart's axis writes it: the clock, with the date when it is not the day of `like`. */
export function clockText(ms: number, like?: number): string {
  const d = new Date(ms);
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (like === undefined) return clock;
  const other = new Date(like);
  return other.getFullYear() === d.getFullYear() && other.getMonth() === d.getMonth() && other.getDate() === d.getDate() ? clock : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${clock}`;
}

/** The line under the editor about the recorded series; null when the script reads none. */
export function recordedStatus(source: string, output: Pick<ScriptOutput, "market" | "bars">): string | null {
  if (!readsRecorded(source)) return null;
  const recorded = output.market?.recorded;
  const count = recorded ? Math.max(recorded.flow_bars, recorded.context_bars) : 0;
  if (!recorded || count === 0) return "not recorded: start the recording in SETUP to get delta, CVD and OI";
  return `delta/CVD/OI recorded for ${count} of ${output.bars} bars`;
}

// ---- the layer of one script ----

export interface LayerPlot {
  kind: "line" | "histogram" | "band";
  name: string;
  color: string;
  values: (number | null)[];
  lower?: (number | null)[];
}

export interface LayerMarker {
  name: string;
  color: string;
  direction: "up" | "down";
  /** open times of the candles it stands on, ms */
  times: number[];
}

/** One script's run, laid on the candles of a chart. */
export interface ScriptLayerData {
  uid: string;
  name: string;
  pane: "price" | "below";
  hidden: boolean;
  plots: LayerPlot[];
  markers: LayerMarker[];
  /** candles that opened before this time (ms) lie before the recording: they are shaded */
  shadeUntil: number | null;
  /** "recorded from 14:05", or what is missing; null when the script reads nothing recorded */
  note: string | null;
  error: string | null;
  busy: boolean;
}

export function errorText(output: Pick<ScriptOutput, "error">): string | null {
  return output.error ? `${output.error.line}:${output.error.col} ${output.error.message}` : null;
}

/** A layer with nothing drawn yet: a script that has not answered, or whose run failed. */
export function emptyLayer(script: ChartScript, error: string | null, busy: boolean): ScriptLayerData {
  return { uid: script.uid, name: script.name, pane: "below", hidden: script.hidden, plots: [], markers: [], shadeUntil: null, note: null, error, busy };
}

/** A run of `script` over a market, laid on the candles of a chart. */
export function layerOf(script: ChartScript, output: ScriptOutput, candles: readonly { t: number }[], busy = false): ScriptLayerData {
  if (!output.ok) return emptyLayer(script, errorText(output) ?? "the script did not run", busy);
  const times = new Set(candles.map((candle) => candle.t));
  const plots: LayerPlot[] = [];
  const markers: LayerMarker[] = [];
  for (const plot of output.plots) {
    if (plot.kind === "marker") {
      const at = (plot.bars ?? []).map((bar) => output.time[bar]).filter((t) => t !== undefined && times.has(t));
      markers.push({ name: plot.name, color: plot.color, direction: plot.marker === "down" ? "down" : "up", times: at });
    } else {
      plots.push({ kind: plot.kind, name: plot.name, color: plot.color, values: alignValues(output.time, plot.values, candles), ...(plot.kind === "band" ? { lower: alignValues(output.time, plot.lower ?? [], candles) } : {}) });
    }
  }
  const first = candles.length > 0 ? candles[0].t : 0;
  const last = candles.length > 0 ? candles[candles.length - 1].t : 0;
  let shadeUntil: number | null = null;
  let note: string | null = null;
  if (readsRecorded(script.source)) {
    const from = recordedFrom(output);
    const recorded = output.market?.recorded;
    const any = recorded ? Math.max(recorded.flow_bars, recorded.context_bars) > 0 : false;
    if (from === null || !any) {
      shadeUntil = last + 1;
      note = "not recorded: start the recording in SETUP to get delta, CVD and OI";
    } else {
      if (from > first) shadeUntil = from;
      note = `recorded from ${clockText(from, last)}`;
    }
  }
  return { uid: script.uid, name: script.name, pane: output.pane, hidden: script.hidden, plots, markers, shadeUntil, note, error: null, busy };
}

/** A layer that takes a pane of its own under the chart: below, shown, and with a line, bar or band to draw. */
export function hasOwnPane(layer: ScriptLayerData): boolean {
  return layer.pane === "below" && !layer.hidden && !layer.error && layer.plots.length > 0;
}

/** The panes the layers add under the candles, for the height of the chart. */
export function belowPaneCount(layers: readonly ScriptLayerData[]): number {
  return layers.filter(hasOwnPane).length;
}

/** The value of a layer's plot at a candle. */
export function valueAt(plot: LayerPlot, index: number): number | null {
  const value = plot.values[index];
  return value === undefined ? null : value;
}

// ---- the series the chart is given ----

export interface SeriesSpec {
  id: string;
  uid: string;
  /** "price": on the candles' own scale; "below": in the script's pane */
  pane: "price" | "below";
  kind: "line" | "histogram";
  role: "plot" | "band-upper" | "band-lower" | "shade";
  name: string;
  color: string;
  dotted: boolean;
  values: (number | null)[];
}

const shadeColor = () => theme.rgba("neutral", 0.09);

/** Every line, bar and shade the layers ask the chart for, in the order they are drawn. */
export function seriesPlan(layers: readonly ScriptLayerData[], candles: readonly { t: number }[]): SeriesSpec[] {
  const out: SeriesSpec[] = [];
  for (const layer of layers) {
    if (layer.hidden || layer.error) continue;
    if (layer.shadeUntil !== null && layer.plots.length > 0) {
      const until = layer.shadeUntil;
      out.push({ id: `${layer.uid}:shade`, uid: layer.uid, pane: layer.pane, kind: "histogram", role: "shade", name: "recorded", color: shadeColor(), dotted: false, values: candles.map((candle) => (candle.t < until ? 1 : null)) });
    }
    layer.plots.forEach((plot, index) => {
      const base = { uid: layer.uid, pane: layer.pane, name: plot.name, color: plot.color };
      if (plot.kind === "band") {
        out.push({ ...base, id: `${layer.uid}:${index}:upper`, kind: "line", role: "band-upper", dotted: false, values: plot.values });
        out.push({ ...base, id: `${layer.uid}:${index}:lower`, kind: "line", role: "band-lower", dotted: true, values: plot.lower ?? [] });
      } else {
        out.push({ ...base, id: `${layer.uid}:${index}`, kind: plot.kind, role: "plot", dotted: false, values: plot.values });
      }
    });
  }
  return out;
}

/** What makes the chart build its series again: the shape of the plan, not its numbers. */
export function planShape(plan: readonly SeriesSpec[], belowFirst: number): string {
  return `${belowFirst}|${plan.map((spec) => `${spec.id}:${spec.pane}:${spec.kind}:${spec.role}:${spec.color}`).join(",")}`;
}

// ---- markers ----

export interface MarkerSpec {
  /** the candle's open time, ms */
  time: number;
  position: "belowBar" | "aboveBar";
  shape: "arrowUp" | "arrowDown" | "circle";
  color: string;
  text: string;
}

export interface TradeMark {
  time: number;
  kind: "long" | "short" | "exit";
  /** an exit that made money */
  win: boolean;
  text: string;
}

const EXIT_TEXT: Record<string, string> = { stop: "SL", take_profit: "TP" };

/** The entries and exits of a backtest that stand on candles of the chart. */
export function tradeMarks(trades: readonly ScriptTrade[], candles: readonly { t: number }[]): TradeMark[] {
  const times = new Set(candles.map((candle) => candle.t));
  const out: TradeMark[] = [];
  for (const trade of trades) {
    if (times.has(trade.entry_ms)) out.push({ time: trade.entry_ms, kind: trade.side, win: false, text: "" });
    if (times.has(trade.exit_ms)) out.push({ time: trade.exit_ms, kind: "exit", win: trade.pnl > 0, text: EXIT_TEXT[trade.reason] ?? "" });
  }
  return out;
}

/** Colors of the trade marks: green and red are for direction and money only. */
export interface MarkerColors {
  up: string;
  down: string;
}

/** The markers of the scripts' marker plots and of a backtest's trades, oldest first, for the candle series. */
export function markerPlan(layers: readonly ScriptLayerData[], trades: readonly TradeMark[], colors: MarkerColors): MarkerSpec[] {
  const out: MarkerSpec[] = [];
  for (const layer of layers) {
    if (layer.hidden || layer.error) continue;
    for (const marker of layer.markers) {
      for (const time of marker.times) out.push({ time, position: marker.direction === "up" ? "belowBar" : "aboveBar", shape: marker.direction === "up" ? "arrowUp" : "arrowDown", color: marker.color, text: "" });
    }
  }
  for (const mark of trades) {
    if (mark.kind === "long") out.push({ time: mark.time, position: "belowBar", shape: "arrowUp", color: colors.up, text: mark.text });
    else if (mark.kind === "short") out.push({ time: mark.time, position: "aboveBar", shape: "arrowDown", color: colors.down, text: mark.text });
    else out.push({ time: mark.time, position: "aboveBar", shape: "circle", color: mark.win ? colors.up : colors.down, text: mark.text });
  }
  return out.sort((a, b) => a.time - b.time);
}

// ---- alerts ----

export interface AlertNotice {
  key: string;
  name: string;
  barMs: number;
}

/**
 * The alerts whose condition held on the newest closed bar and that have not been raised for that
 * bar yet. `scope` names the chart, script and market; `notified` holds the bar each alert last
 * raised for. Nothing for an alert of an older bar, and never twice for one bar.
 */
export function alertsOnNewestBar(output: Pick<ScriptOutput, "ok" | "alerts" | "closed" | "time">, scope: string, notified: ReadonlyMap<string, number>): AlertNotice[] {
  if (!output.ok || output.closed < 1) return [];
  const index = Math.min(output.closed, output.time.length) - 1;
  const barMs = output.time[index];
  if (barMs === undefined) return [];
  const out: AlertNotice[] = [];
  for (const alert of output.alerts) {
    if (!alert.bars.includes(index)) continue;
    const key = `${scope}|${alert.name}`;
    if ((notified.get(key) ?? -Infinity) >= barMs) continue;
    out.push({ key, name: alert.name, barMs });
  }
  return out;
}
