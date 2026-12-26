// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the scripts of a chart draw, on the library's chart: lines, bands and bars on the price chart
// or in a pane of their own under it, the shade over the candles before the recording began, and
// the markers of marker plots and of a backtest's trades. The plan (which series, with which
// values) is plain data from scriptChart.ts; this file only hands it to Lightweight Charts.

import { HistogramSeries, LineSeries, LineStyle, createSeriesMarkers, type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type LineData, type Time, type UTCTimestamp, type WhitespaceData } from "lightweight-charts";
import { COLORS, GUTTER } from "./chartDesk";
import { hasOwnPane, markerPlan, planShape, seriesPlan, type ScriptLayerData, type SeriesSpec, type TradeMark } from "./scriptChart";
import type { Candle } from "./types";

/** the height of a pane a script takes under the candles, px */
export const SCRIPT_PANE_PX = 64;

type Api = ISeriesApi<"Line"> | ISeriesApi<"Histogram">;

const seconds = (t: number) => Math.floor(t / 1000) as UTCTimestamp;

function dataOf(candles: readonly Candle[], values: readonly (number | null)[]): (LineData | WhitespaceData)[] {
  return candles.map((c, i): LineData | WhitespaceData => {
    const value = values[i];
    return value === null || value === undefined || !Number.isFinite(value) ? { time: seconds(c.t) } : { time: seconds(c.t), value };
  });
}

export class ScriptSeries {
  private chart: IChartApi;
  private series: { spec: SeriesSpec; api: Api }[] = [];
  private markers: ISeriesMarkersPluginApi<Time>;
  private shape = "";
  /** the scripts that have a pane of their own, in the order of their panes */
  private below: string[] = [];
  private first = 1;

  constructor(chart: IChartApi, candleSeries: ISeriesApi<"Candlestick">) {
    this.chart = chart;
    this.markers = createSeriesMarkers(candleSeries, []);
  }

  /** Lets go of every series: the panes under the candles are about to be laid out again. */
  release() {
    for (const entry of this.series) this.chart.removeSeries(entry.api);
    this.series = [];
    this.below = [];
    this.shape = "";
  }

  /** Draws the layers on the candles. `firstPane` is the number of the pane after the studies' panes. */
  sync(layers: readonly ScriptLayerData[], candles: readonly Candle[], firstPane: number, trades: readonly TradeMark[]) {
    const plan = seriesPlan(layers, candles);
    const below = layers.filter(hasOwnPane).map((layer) => layer.uid);
    const shape = `${planShape(plan, firstPane)}|${below.join(",")}`;
    if (shape !== this.shape) {
      this.release();
      this.shape = shape;
      this.first = firstPane;
      this.below = below;
      this.build(plan);
    }
    this.series.forEach((entry, i) => entry.api.setData(dataOf(candles, plan[i].values) as never));
    const marks = markerPlan(layers, trades, { up: COLORS.up, down: COLORS.down }).map((mark) => ({ time: seconds(mark.time) as Time, position: mark.position, shape: mark.shape, color: mark.color, text: mark.text }));
    this.markers.setMarkers(marks);
  }

  private paneOf(spec: SeriesSpec): number {
    return spec.pane === "price" ? 0 : this.first + this.below.indexOf(spec.uid);
  }

  private build(plan: readonly SeriesSpec[]) {
    for (const spec of plan) {
      const pane = this.paneOf(spec);
      let api: Api;
      if (spec.kind === "line") {
        api = this.chart.addSeries(LineSeries, { color: spec.color, lineWidth: 1, lineStyle: spec.dotted ? LineStyle.Dotted : LineStyle.Solid, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane);
      } else if (spec.role === "shade") {
        api = this.chart.addSeries(
          HistogramSeries,
          { color: spec.color, priceScaleId: `shade-${spec.uid}`, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 1 } }) },
          pane,
        );
        api.priceScale().applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
      } else {
        // bars on the price chart sit low, on a scale of their own; in a pane of their own they use the pane's
        api = this.chart.addSeries(HistogramSeries, { color: spec.color, priceLineVisible: false, lastValueVisible: false, ...(spec.pane === "price" ? { priceScaleId: `bars-${spec.uid}` } : {}) }, pane);
        if (spec.pane === "price") api.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false });
      }
      this.series.push({ spec, api });
    }
    const panes = this.chart.panes();
    this.below.forEach((_, i) => {
      const index = this.first + i;
      panes[index]?.setHeight(SCRIPT_PANE_PX);
      this.chart.priceScale("right", index).applyOptions({ minimumWidth: GUTTER, borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } });
    });
  }

  /** How many series and markers are on the chart, for the page's data attributes (the tests read them). */
  counts(): { series: number; markers: number } {
    return { series: this.series.length, markers: this.markers.markers().length };
  }

  /** What makes the labels of the panes laid out again. */
  key(): string {
    return `${this.shape}`;
  }

  /** Where each script's pane is (px from the top of `holder`) and how tall, for its label. */
  paneBoxes(holder: HTMLElement): { id: string; top: number; height: number }[] {
    const panes = this.chart.panes();
    const chartTop = holder.getBoundingClientRect().top;
    return this.below.map((uid, i) => {
      const box = panes[this.first + i]?.getHTMLElement()?.getBoundingClientRect();
      return { id: `script:${uid}`, top: box ? box.top - chartTop : 0, height: box?.height ?? SCRIPT_PANE_PX };
    });
  }
}
