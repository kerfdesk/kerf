// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Liquidation magnets on the candle chart: horizontal bands from the lowest to the highest
// liquidation price of a zone of the positions X-Ray has read, stronger the larger the notional,
// with a label on the right edge ("$12.4M · 7 · -184 bps") and a tooltip under the pointer. The
// geometry is plain functions (magnets.ts, tested on their own); the layer on the candle series only
// paints what they made.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, Time } from "lightweight-charts";
import { BOTTOM_MARGIN, COLORS, FONT } from "./chartDesk";
import { fmtTickPx } from "./format";
import { theme } from "./theme/theme";
import { bandAt, magnetBands, offPaneNotes, type MagnetBand } from "./magnets.ts";
import { zoneLines } from "./xray.ts";
import type { XrayMagnet } from "./types";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** The colors of a zone: longs are liquidated below the price, shorts above (a direction, so green and red). */
// longs are liquidated below the price (red), shorts above (green)
const longRgb = () => theme.channels("ask");
const shortRgb = () => theme.channels("bid");

export interface MagnetPaint {
  zones: readonly XrayMagnet[];
  szDecimals: number;
  pxMax: number;
  /** the pointer on the pane (null: off it) */
  pointer: { x: number; y: number } | null;
}

export class MagnetLayer implements ISeriesPrimitive<Time> {
  view: MagnetPaint = { zones: [], szDecimals: 2, pxMax: 6, pointer: null };
  /** told what the last frame drew, as JSON: the tests read it from the page */
  onFrame: ((summary: string) => void) | null = null;
  bands: MagnetBand[] = [];
  /** the zones off the pane, said at its top and bottom edge */
  off: { above: string | null; below: string | null } = { above: null, below: null };
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private update: (() => void) | null = null;
  private held: MagnetBand | null = null;

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart as IChartApi;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.update = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.update = null;
    this.bands = [];
  }

  refresh() {
    this.update?.();
  }

  /** The text of the tooltip: the zone under the pointer, or none. */
  tip(): string[] | null {
    return this.held ? zoneLines(this.held.zone, (px) => fmtTickPx(px, this.view.szDecimals, this.view.pxMax)) : null;
  }

  updateAllViews() {
    const size = this.chart?.paneSize(0);
    const series = this.series;
    this.bands = [];
    this.held = null;
    this.off = { above: null, below: null };
    if (size && series && size.width >= 40 && size.height >= 40 && this.view.zones.length > 0) {
      const priceH = size.height * (1 - BOTTOM_MARGIN);
      const yOf = (px: number) => {
        const y = series.priceToCoordinate(px);
        return y == null || !isFinite(y) ? null : y;
      };
      this.bands = magnetBands(this.view.zones, yOf, priceH);
      this.off = offPaneNotes(this.view.zones, yOf, priceH);
      const at = this.view.pointer;
      if (at && at.x >= 0 && at.x <= size.width && at.y >= 0 && at.y <= priceH) this.held = bandAt(this.bands, at.y);
    }
    this.onFrame?.(
      JSON.stringify({
        zones: this.bands.map((band) => ({ side: band.zone.side, top: Math.round(band.top * 10) / 10, height: Math.round(band.height * 10) / 10, alpha: band.alpha, label: band.label, labelY: Math.round(band.labelY * 10) / 10 })),
        off: this.view.zones.length - this.bands.length,
        offAbove: this.off.above,
        offBelow: this.off.below,
        tip: this.tip(),
      }),
    );
  }

  private bandView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          for (const band of this.bands) {
            const rgb = band.zone.side === "long" ? longRgb() : shortRgb();
            ctx.fillStyle = theme.withChannels(rgb, band.alpha);
            ctx.fillRect(0, band.top, mediaSize.width, band.height);
            // the edges, so a thin zone reads as a line and a thick one as a box
            ctx.fillStyle = theme.withChannels(rgb, Math.min(0.9, band.alpha + 0.25));
            ctx.fillRect(0, band.top, mediaSize.width, 1);
            if (band.height > 3) ctx.fillRect(0, band.top + band.height - 1, mediaSize.width, 1);
          }
        }),
    }),
  };

  private labelView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const edges: [string, number, string][] = [];
          if (this.off.above) edges.push([this.off.above, 10, shortRgb()]);
          if (this.off.below) edges.push([this.off.below, mediaSize.height * (1 - BOTTOM_MARGIN) - 10, longRgb()]);
          if (this.bands.length === 0 && edges.length === 0) return;
          ctx.save();
          ctx.font = FONT;
          ctx.textBaseline = "middle";
          ctx.textAlign = "right";
          // zones beyond the visible prices: how many, and the nearest, at the edge they lie past,
          // left of any band label on the same row
          for (const [text, y, rgb] of edges) {
            const w = ctx.measureText(text).width + 8;
            const beside = this.bands
              .filter((band) => Math.abs(band.labelY - y) < 13)
              .reduce((widest, band) => Math.max(widest, ctx.measureText(band.label).width + 8), 0);
            const x = mediaSize.width - 4 - (beside > 0 ? beside + 6 : 0);
            ctx.fillStyle = COLORS.tagBg;
            ctx.globalAlpha = 0.9;
            ctx.fillRect(x - w, y - 6, w, 12);
            ctx.globalAlpha = 1;
            ctx.fillStyle = theme.withChannels(rgb, 0.95);
            ctx.fillText(text, x - 4, y + 0.5);
          }
          for (const band of this.bands) {
            const text = band.label;
            const w = ctx.measureText(text).width + 8;
            const x = mediaSize.width - 4;
            ctx.fillStyle = COLORS.tagBg;
            ctx.globalAlpha = 0.9;
            ctx.fillRect(x - w, band.labelY - 6, w, 12);
            ctx.globalAlpha = 1;
            ctx.fillStyle = band.zone.side === "long" ? theme.color("loss-soft") : theme.color("gain-soft");
            ctx.fillText(text, x - 4, band.labelY + 0.5);
          }
          const tip = this.tip();
          const at = this.view.pointer;
          if (tip && at) {
            const widths = tip.map((line) => ctx.measureText(line).width);
            const w = Math.max(...widths) + 12;
            const h = tip.length * 13 + 8;
            const x = Math.max(4, Math.min(at.x + 14, mediaSize.width - w - 4));
            const y = Math.max(4, Math.min(at.y + 14, mediaSize.height - h - 4));
            ctx.fillStyle = COLORS.tagBg;
            ctx.globalAlpha = 0.96;
            ctx.fillRect(x, y, w, h);
            ctx.globalAlpha = 1;
            ctx.strokeStyle = COLORS.grip;
            ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
            ctx.textAlign = "left";
            tip.forEach((line, i) => {
              ctx.fillStyle = i === 0 ? COLORS.last : i === tip.length - 1 ? COLORS.cross : COLORS.text;
              ctx.fillText(line, x + 6, y + 10 + i * 13);
            });
          }
          ctx.restore();
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.bandView, this.labelView];
  }
}
