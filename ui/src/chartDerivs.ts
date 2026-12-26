// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The studies of a chart that read `POST /api/script/bars`: the derivative panes under the price
// (open interest and its change, funding, the basis against the spot pair, mark minus oracle) and
// the thirty-minute periods of the TPO profile. This file asks for the answers, keeps them, lays the
// panes on the library's chart after the studies' panes and before the scripts' ones, and says what
// each pane's label reads. The numbers are made in derivatives.ts and tpo.ts.

import { HistogramSeries, LineSeries, LineStyle, type IChartApi, type IPriceLine, type ISeriesApi, type LineData, type UTCTimestamp, type WhitespaceData } from "lightweight-charts";
import type { AnalysisChoice } from "./analysis";
import { GUTTER } from "./chartDesk";
import { alignValues, amountText, bpsText, changes, derivNote, derivOrder, firstValue, fundingText, fundingValues, markOracleBps, signedAmount, type BarsAnswer, type DerivId, type DerivNote, type Values } from "./derivatives";
import { theme } from "./theme/theme";
import { fineEnough, periodsFrom, tpoBarsRequest, tpoNoteText, type Period } from "./tpo";
import type { BarInterval, Candle, CandleInterval } from "./types";

/** The height of one derivative pane, px. */
export const DERIV_PANE_PX = 64;

const MIN_GAP_MS = 3_000;
const TTL_MS = { main: 20_000, basis: 30_000, tpo: 60_000 };

export const DERIV_LOOK: Record<DerivId, { name: string; color: string }> = {
  oi: { name: "OI", get color() { return theme.color("series-slate"); } },
  funding: { name: "FUNDING", get color() { return theme.color("series-blue"); } },
  oifund: { name: "OI + FUNDING", get color() { return theme.color("series-slate"); } },
  basis: { name: "BASIS", get color() { return theme.color("series-sage"); } },
  markOracle: { name: "MARK-ORACLE", get color() { return theme.color("series-mauve"); } },
};

// bars that change by amount or sign take two muted tones: neither is a direction of the price
const toneUp = () => theme.rgba("series-blue", 0.7);
const toneDown = () => theme.rgba("series-sand", 0.7);
const predicted = () => theme.color("bright");

const seconds = (t: number) => Math.floor(t / 1000) as UTCTimestamp;

type Ask = (path: string, body: unknown) => Promise<unknown>;

interface Request {
  coin: string;
  interval: BarInterval;
  bars: number;
  spread?: { leg_b: string; mode: "basis_bps" };
}

interface Held {
  answer: BarsAnswer | null;
  error: string | null;
  at: number;
  tried: number;
  busy: boolean;
}

const keyOf = (req: Request) => JSON.stringify([req.coin, req.interval, req.bars, req.spread?.leg_b ?? "", req.spread?.mode ?? ""]);

/** How many bars cover `n` candles: whole fifties, at least a hundred, at most the core's 5000. */
export function barsFor(n: number): number {
  return Math.min(5_000, Math.max(100, Math.ceil((n + 2) / 50) * 50));
}

/** What `/api/script/bars` answered for each request, kept, and asked again when it is old or the chart has a candle it lacks. */
export class BarsFeed {
  private held = new Map<string, Held>();

  constructor(
    private ask: Ask,
    private clock: () => number,
    private changed: () => void,
  ) {}

  get(req: Request): Held | undefined {
    return this.held.get(keyOf(req));
  }

  /** Asks for the answer when there is none, it is older than `ttl` or it has no bar for the candle `last` (never twice within a few seconds). */
  want(req: Request, ttl: number, last: number | null) {
    const key = keyOf(req);
    const now = this.clock();
    let entry = this.held.get(key);
    if (!entry) {
      entry = { answer: null, error: null, at: 0, tried: 0, busy: false };
      this.held.set(key, entry);
    }
    if (entry.busy || now - entry.tried < MIN_GAP_MS) return;
    const missing = last !== null && entry.answer !== null && !entry.answer.time.includes(last);
    const stale = entry.answer === null ? entry.error === null || now - entry.tried >= 10_000 : now - entry.at >= ttl || missing;
    if (!stale) return;
    entry.busy = true;
    entry.tried = now;
    this.ask("/api/script/bars", req).then(
      (answer) => {
        entry.answer = answer as BarsAnswer;
        entry.error = null;
        entry.at = this.clock();
        entry.busy = false;
        this.changed();
      },
      (error: unknown) => {
        entry.error = error instanceof Error ? error.message : String(error);
        entry.busy = false;
        this.changed();
      },
    );
    this.changed();
  }

  clear() {
    this.held.clear();
  }
}

/** What a pane's label reads at a candle. */
export interface PaneLabel {
  id: string;
  name: string;
  color: string;
  /** the value at the candle, "" without one */
  text: string;
  /** the words behind it (the APR of a funding rate), for the tooltip */
  title: string;
  note: string;
  warn: boolean;
}

export interface StudiesInput {
  coin: string;
  interval: CandleInterval;
  intervalMs: number;
  candles: readonly Candle[];
  choice: AnalysisChoice;
  spot: boolean;
  /** the perp's spot pair (its coin), and how the market list names it */
  pair: string | null;
  pairName: string;
  /** the funding rate predicted for the hour in progress (a fraction per hour) */
  predicted: number | null;
  recording: boolean | null;
}

interface Pane {
  id: DerivId;
  line?: ISeriesApi<"Line">;
  bars?: ISeriesApi<"Histogram">;
  zero?: IPriceLine;
  predictedLine?: IPriceLine;
}

interface Model {
  values: Values;
  /** the second series of the OI pane: the change from bar to bar */
  delta?: Values;
  /** the last bar of the funding pane is the predicted rate */
  predicted?: boolean;
  note: DerivNote;
}

export class ChartStudies {
  private panes: Pane[] = [];
  private first = 1;
  private shape = "";
  private models = new Map<DerivId, Model>();
  private input: StudiesInput | null = null;
  private feed: BarsFeed;
  private tpoKey = "";
  private tpoPeriods: Period[] = [];
  private tpoText: string | null = null;
  private tpoNoteKey = "";

  constructor(
    private chart: IChartApi,
    ask: Ask,
    clock: () => number,
    private changed: () => void,
  ) {
    this.feed = new BarsFeed(ask, clock, () => {
      this.refresh();
      this.changed();
    });
  }

  /** How many panes the studies hold under the studies of the library's own (RSI, CVD). */
  count(): number {
    return this.panes.length;
  }

  /** Lets go of every pane: the panes under the candles are about to be laid out again. */
  release() {
    for (const pane of this.panes) {
      if (pane.line) this.chart.removeSeries(pane.line);
      if (pane.bars) this.chart.removeSeries(pane.bars);
    }
    this.panes = [];
    this.shape = "";
  }

  /** A theme was applied: the panes are built again, so that every series and price line takes the colours the theme has. */
  retheme() {
    const input = this.input;
    if (!input || this.panes.length === 0) return;
    const first = this.first;
    this.release();
    this.sync(input, first);
  }

  dispose() {
    this.release();
    this.feed.clear();
  }

  /** The market or the chart changed: what was asked for the other one is of no use. */
  reset() {
    this.feed.clear();
    this.models.clear();
    this.tpoKey = "";
    this.tpoPeriods = [];
    this.tpoText = null;
  }

  /** Takes the chart's state: lays the panes out when they changed, asks for what they need and fills them. `firstPane` is the number of the pane after the library's studies. */
  sync(input: StudiesInput, firstPane: number) {
    this.input = input;
    const order = derivOrder(input.choice);
    const shape = `${order.join(",")}|${firstPane}`;
    if (shape !== this.shape) {
      this.release();
      this.shape = shape;
      this.first = firstPane;
      this.build(order);
    }
    this.ask();
    this.refresh();
  }

  /** The newest candle changed or the chart is polled: asks again for what has grown old. */
  poll() {
    if (!this.input) return;
    this.ask();
  }

  private mainRequest(input: StudiesInput): Request {
    return { coin: input.coin, interval: input.interval, bars: barsFor(input.candles.length) };
  }

  private basisRequest(input: StudiesInput): Request | null {
    return input.pair && !input.spot ? { ...this.mainRequest(input), spread: { leg_b: input.pair, mode: "basis_bps" } } : null;
  }

  private tpoRequest(input: StudiesInput): Request {
    return tpoBarsRequest(input.coin);
  }

  private ask() {
    const input = this.input;
    if (!input || !input.coin) return;
    const { choice } = input;
    // the TPO's periods are Hyperliquid's own 30m candles of the market: asked for as soon as a chart is open, not when its candles have come
    if (choice.tpo) this.feed.want(this.tpoRequest(input), TTL_MS.tpo, null);
    if (input.candles.length === 0) return;
    const last = input.candles[input.candles.length - 1].t;
    if (!input.spot && (choice.oi || choice.funding || choice.oifund || choice.markOracle)) this.feed.want(this.mainRequest(input), TTL_MS.main, last);
    const basis = choice.basis ? this.basisRequest(input) : null;
    if (basis) this.feed.want(basis, TTL_MS.basis, last);
  }

  private build(order: DerivId[]) {
    order.forEach((id, i) => {
      const pane = this.first + i;
      const common = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
      if (id === "funding") {
        const bars = this.chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", minMove: 0.0001, formatter: (v: number) => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) } }, pane);
        bars.createPriceLine({ price: 0, color: theme.color("ink-600"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
        this.panes.push({ id, bars });
      } else if (id === "oifund") {
        // open interest as a line over most of the pane, the funding bars low in the same pane on a scale of their own
        const line = this.chart.addSeries(LineSeries, { ...common, color: DERIV_LOOK.oifund.color, lineWidth: 1, priceFormat: { type: "custom", minMove: 0.0001, formatter: (v: number) => amountText(v) } }, pane);
        const bars = this.chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false, priceScaleId: `fund-${i}`, priceFormat: { type: "custom", minMove: 0.0001, formatter: (v: number) => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) } }, pane);
        bars.priceScale().applyOptions({ scaleMargins: { top: 0.7, bottom: 0.02 }, visible: false });
        this.panes.push({ id, line, bars });
      } else if (id === "oi") {
        const line = this.chart.addSeries(LineSeries, { ...common, color: DERIV_LOOK.oi.color, lineWidth: 1, priceFormat: { type: "custom", minMove: 0.0001, formatter: (v: number) => amountText(v) } }, pane);
        // the change stands low in the same pane, on a scale of its own
        const bars = this.chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false, priceScaleId: `doi-${i}`, priceFormat: { type: "custom", minMove: 0.0001, formatter: (v: number) => signedAmount(v) } }, pane);
        bars.priceScale().applyOptions({ scaleMargins: { top: 0.68, bottom: 0.02 }, visible: false });
        this.panes.push({ id, line, bars });
      } else {
        const line = this.chart.addSeries(LineSeries, { ...common, color: DERIV_LOOK[id].color, lineWidth: 1, priceFormat: { type: "custom", minMove: 0.01, formatter: (v: number) => v.toFixed(Math.abs(v) >= 100 ? 0 : 1) } }, pane);
        const zero = line.createPriceLine({ price: 0, color: theme.color("ink-600"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
        this.panes.push({ id, line, zero });
      }
    });
    const library = this.chart.panes();
    this.panes.forEach((_, i) => {
      library[this.first + i]?.setHeight(DERIV_PANE_PX);
      this.chart.priceScale("right", this.first + i).applyOptions({ minimumWidth: GUTTER, borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } });
    });
  }

  private note(id: DerivId, from: number | null, loading: boolean, error: string | null): DerivNote {
    const input = this.input as StudiesInput;
    const last = input.candles.length > 0 ? input.candles[input.candles.length - 1].t : 0;
    return derivNote(id, { spot: input.spot, from, last, recording: input.recording, pair: input.pair, pairName: input.pairName, loading, error });
  }

  /** Makes the models of the panes from the answers held and gives them to the series. */
  refresh() {
    const input = this.input;
    if (!input) return;
    const { candles, choice } = input;
    const main = input.spot ? undefined : this.feed.get(this.mainRequest(input));
    const basisReq = this.basisRequest(input);
    const basis = basisReq ? this.feed.get(basisReq) : undefined;
    this.models.clear();
    const answer = main?.answer ?? null;
    const align = (name: keyof BarsAnswer): Values => (answer ? alignValues(answer.time, answer[name] as (number | null)[] | undefined, candles) : new Array<number | null>(candles.length).fill(null));
    if (choice.oi) {
      const values = align("oi");
      this.models.set("oi", { values, delta: changes(values), note: this.note("oi", firstValue(values, candles), Boolean(main?.busy) && !answer, main?.error && !answer ? main.error : null) });
    }
    if (choice.oifund) {
      const oi = align("oi");
      const made = fundingValues(align("funding"), input.spot ? null : input.predicted);
      this.models.set("oifund", { values: oi, delta: made.values, predicted: made.predicted !== null, note: this.note("oifund", firstValue(oi, candles), Boolean(main?.busy) && !answer, main?.error && !answer ? main.error : null) });
    }
    if (choice.funding) {
      const settled = align("funding");
      const made = fundingValues(settled, input.spot ? null : input.predicted);
      this.models.set("funding", { values: made.values, predicted: made.predicted !== null, note: this.note("funding", firstValue(made.values, candles), Boolean(main?.busy) && !answer, main?.error && !answer ? main.error : null) });
    }
    if (choice.markOracle) {
      const values = markOracleBps(align("mark"), align("oracle"));
      this.models.set("markOracle", { values, note: this.note("markOracle", firstValue(values, candles), Boolean(main?.busy) && !answer, main?.error && !answer ? main.error : null) });
    }
    if (choice.basis) {
      const bars = basis?.answer ?? null;
      const values = bars && bars.market?.spread ? alignValues(bars.time, bars.close, candles) : new Array<number | null>(candles.length).fill(null);
      this.models.set("basis", { values, note: this.note("basis", firstValue(values, candles), Boolean(basis?.busy) && !bars, basis?.error && !bars ? basis.error : null) });
    }
    for (const pane of this.panes) this.fill(pane);
    this.makePeriods();
  }

  private fill(pane: Pane) {
    const input = this.input as StudiesInput;
    const model = this.models.get(pane.id);
    if (!model) return;
    const { candles } = input;
    const line = (values: Values): (LineData | WhitespaceData)[] => candles.map((c, i): LineData | WhitespaceData => (values[i] === null || values[i] === undefined ? { time: seconds(c.t) } : { time: seconds(c.t), value: values[i] as number }));
    const bars = (values: Values, color: (value: number, i: number) => string) =>
      candles.map((c, i) => (values[i] === null || values[i] === undefined ? { time: seconds(c.t) } : { time: seconds(c.t), value: values[i] as number, color: color(values[i] as number, i) }));
    if (pane.id === "oi") {
      pane.line?.setData(line(model.values));
      pane.bars?.setData(bars(model.delta ?? [], (v) => (v >= 0 ? toneUp() : toneDown())) as never);
    } else if (pane.id === "oifund") {
      const lastIndex = candles.length - 1;
      pane.line?.setData(line(model.values));
      pane.bars?.setData(bars(model.delta ?? [], (v, i) => (model.predicted && i === lastIndex ? predicted() : v >= 0 ? toneUp() : toneDown())) as never);
    } else if (pane.id === "funding") {
      const lastIndex = candles.length - 1;
      pane.bars?.setData(bars(model.values, (v, i) => (model.predicted && i === lastIndex ? predicted() : v >= 0 ? toneUp() : toneDown())) as never);
      if (pane.predictedLine) {
        pane.bars?.removePriceLine(pane.predictedLine);
        pane.predictedLine = undefined;
      }
      const live = model.predicted ? model.values[lastIndex] : null;
      if (pane.bars && live !== null && live !== undefined) pane.predictedLine = pane.bars.createPriceLine({ price: live, color: predicted(), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "predicted" });
    } else {
      pane.line?.setData(line(model.values));
    }
  }

  /** The TPO's periods: those of Hyperliquid's 30m candles the core answered, and those of the chart's own candles when they are 30 minutes or finer. */
  private makePeriods() {
    const input = this.input;
    if (!input || !input.choice.tpo) {
      this.tpoPeriods = [];
      this.tpoKey = "";
      this.tpoText = null;
      return;
    }
    const held = this.feed.get(this.tpoRequest(input));
    const answer = held?.answer ?? null;
    const last = input.candles[input.candles.length - 1];
    const own = fineEnough(input.intervalMs) ? input.candles : [];
    const key = `${input.coin}|${answer?.time.length ?? 0}|${answer?.time[(answer?.time.length ?? 1) - 1] ?? 0}|${answer?.high?.[(answer?.high?.length ?? 1) - 1] ?? 0}|${answer?.low?.[(answer?.low?.length ?? 1) - 1] ?? 0}|${own.length}|${last?.t ?? 0}|${last?.h ?? 0}|${last?.l ?? 0}|${own[0]?.t ?? 0}`;
    if (key !== this.tpoKey) {
      this.tpoKey = key;
      this.tpoPeriods = periodsFrom(answer, own);
    }
    const text = tpoNoteText({ error: held?.error ?? null, reading: Boolean(held?.busy), answered: answer !== null, periods: this.tpoPeriods.length });
    this.tpoText = text;
    const noteKey = text;
    if (noteKey !== this.tpoNoteKey) {
      this.tpoNoteKey = noteKey;
      this.changed();
    }
  }

  /** The thirty-minute periods the TPO is built from, with a key that changes when they do. */
  periods(): { periods: readonly Period[]; key: string } {
    return { periods: this.tpoPeriods, key: this.tpoKey };
  }

  /** What the TPO says about its data, null when nothing needs saying. */
  tpoNote(): string | null {
    return this.input?.choice.tpo ? this.tpoText : null;
  }

  /** Where each pane is (px from the top of `holder`) and how tall, for its label. */
  paneBoxes(holder: HTMLElement): { id: string; top: number; height: number }[] {
    const library = this.chart.panes();
    const chartTop = holder.getBoundingClientRect().top;
    return this.panes.map((pane, i) => {
      const box = library[this.first + i]?.getHTMLElement()?.getBoundingClientRect();
      return { id: `deriv:${pane.id}`, top: box ? box.top - chartTop : 0, height: box?.height ?? DERIV_PANE_PX };
    });
  }

  /** What makes the labels of the panes laid out again. */
  key(): string {
    return this.shape;
  }

  /** The labels of the panes at a candle (an index into the chart's candles). */
  labels(index: number): PaneLabel[] {
    const input = this.input;
    if (!input) return [];
    return this.panes.map((pane): PaneLabel => {
      const model = this.models.get(pane.id);
      const look = DERIV_LOOK[pane.id];
      const note = model ? model.note : { text: "", warn: false };
      const value = model ? model.values[index] : null;
      const at = value === null || value === undefined ? null : value;
      // a candle without a value in a series that has some (the newest one before its first
      // sample, a gap in the recording) says so, as the other panes do; a pane with no series at
      // all leaves it to its note
      const some = at !== null || Boolean(model?.values.some((v) => v !== null && v !== undefined));
      let text = some ? "—" : "";
      let title = some ? "no value for this candle" : "";
      if (at !== null) {
        if (pane.id === "oifund") {
          const rate = model?.delta?.[index];
          const predicted = Boolean(model?.predicted) && index === input.candles.length - 1;
          text = `${amountText(at)}${rate === null || rate === undefined ? "" : ` · ${fundingText(rate, predicted)}`}`;
          title = "open interest in coins at the end of the candle, and the funding rate of the hour: a rate per hour and a yearly rate (not compounded)";
        } else if (pane.id === "oi") {
          const change = model?.delta?.[index];
          text = `${amountText(at)}${change === null || change === undefined ? "" : ` · ${signedAmount(change)}`}`;
          title = "open interest in coins at the end of the candle, and its change from the candle before";
        } else if (pane.id === "funding") {
          const predicted = Boolean(model?.predicted) && index === input.candles.length - 1;
          text = fundingText(at, predicted);
          title = `${predicted ? "the rate predicted for the hour in progress" : "the rate Hyperliquid settled for the hour"}, as a rate per hour and a yearly rate (not compounded): ${text}`;
        } else if (pane.id === "basis") {
          text = bpsText(at);
          title = "the perp's price against its spot pair's, (perp - spot) / spot";
        } else {
          text = bpsText(at);
          title = "(mark - oracle) / oracle, from the desk's recording";
        }
      }
      return { id: `deriv:${pane.id}`, name: look.name, color: look.color, text, title, note: note.text, warn: note.warn };
    });
  }
}

/** The pane ids of a choice, for the height of the chart: the OI pane carries two series in one pane. */
export function derivPaneCount(choice: AnalysisChoice): number {
  return derivOrder(choice).length;
}
