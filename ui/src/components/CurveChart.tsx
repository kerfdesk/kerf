// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The equity curve of a backtest with its drawdown under it: a small Lightweight Charts chart of two
// panes (nothing is loaded from outside; the library's logo is off like on the candle chart).

import { ColorType, HistogramSeries, LineSeries, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { useCallback, useEffect, useRef } from "react";
import type { CurvePoint } from "../scriptReport";
import { useWidth } from "./ui";
import { theme } from "../theme/theme";
import { CHART_PX } from "../typeScale";

const HEIGHT = 148;
const EQUITY_PX = 92;

export function CurveChart(props: { equity: CurvePoint[]; drawdown: CurvePoint[] }) {
  const [measure, width] = useWidth<HTMLDivElement>(320);
  const host = useRef<HTMLDivElement | null>(null);
  const chart = useRef<{ api: IChartApi; equity: ISeriesApi<"Line">; drawdown: ISeriesApi<"Histogram"> } | null>(null);
  const setHost = useCallback(
    (element: HTMLDivElement | null) => {
      host.current = element;
      measure(element);
    },
    [measure],
  );

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const api = createChart(element, {
      width: Math.max(160, element.clientWidth),
      height: HEIGHT,
      autoSize: false,
      layout: { background: { type: ColorType.Solid, color: theme.clear }, textColor: theme.color("fg-faint"), fontSize: CHART_PX.label, attributionLogo: false, panes: { enableResize: false, separatorColor: theme.color("line"), separatorHoverColor: theme.color("line") } },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      rightPriceScale: { borderVisible: false, minimumWidth: 54 },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      handleScroll: false,
      handleScale: false,
    });
    const equity = api.addSeries(LineSeries, { color: theme.color("fg-dim"), lineWidth: 1, priceLineVisible: false, lastValueVisible: true });
    const drawdown = api.addSeries(HistogramSeries, { color: theme.rgba("ask", 0.55), priceLineVisible: false, lastValueVisible: false }, 1);
    api.panes()[0]?.setHeight(EQUITY_PX);
    chart.current = { api, equity, drawdown };
    // a theme applied while the card is open: the library's own colours are set again
    const offTheme = theme.onChange(() => {
      api.applyOptions({ layout: { textColor: theme.color("fg-faint"), panes: { separatorColor: theme.color("line"), separatorHoverColor: theme.color("line") } } });
      equity.applyOptions({ color: theme.color("fg-dim") });
      drawdown.applyOptions({ color: theme.rgba("ask", 0.55) });
    });
    return () => {
      offTheme();
      api.remove();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const held = chart.current;
    if (!held) return;
    held.equity.setData(props.equity.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    held.drawdown.setData(props.drawdown.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    held.api.timeScale().fitContent();
  }, [props.equity, props.drawdown]);

  useEffect(() => {
    chart.current?.api.resize(Math.max(160, width), HEIGHT, true);
  }, [width]);

  return (
    <div className="px-2" data-backtest-curves>
      <div className="mb-0.5 flex justify-between text-read text-fg-faint">
        <span>Equity</span>
        <span>Drawdown</span>
      </div>
      <div ref={setHost} className="w-full" style={{ height: HEIGHT }} />
    </div>
  );
}
