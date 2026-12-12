// The overlay layer of the candle chart: the walls of the order book as heat bands, the whales' liquidation tags, the ghost
// line of another venue's price, the whale bubbles, the user's fills with their markouts, and the key levels. Everything is
// drawn on the canvas from what the overlay engine (chartOverlayData.ts) holds: the layer works out where each thing is in
// `updateAllViews` (the library calls it before each paint) and the three pane views only paint that, so a frame costs one
// pass and nothing here asks React for anything. Tags that stand on the right edge share one rail, laid out so that no two
// overlap and the page's own labels (the liquidation magnets) are left clear.

import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { timeToLogical } from "./chart";
import { isCrashMode } from "./crashMode";
import { BOTTOM_MARGIN, COLORS, FONT, READOUT_PX, TAG_FONT } from "./chartDesk";
import { logicalX } from "./chartFlow";
import type { OverlayEngine } from "./chartOverlayData";
import { bubbleLines, bubbleRadius, fillLines, markerAt, markoutLabel, markoutTone, placeMarkouts, type Bubble, type MarkoutBox, type OwnFill, type Rect } from "./chartMarkers";
import type { OverlaySettings } from "./chartOverlays";
import { fmtClock, fmtFixed, pxDecimals } from "./format";
import { ghostTag } from "./leadLag";
import { wallAlpha } from "./liquidity";
import { lineTip } from "./topTraders";
import { theme } from "./theme/theme";
import { RAIL_PRIO, liqUsd, pickRail, stackRows, type LiqTag } from "./whaleLiq";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

const bidRgb = () => theme.channels("bid");
const askRgb = () => theme.channels("ask");
const ghostColor = () => theme.color("ghost");
const LEVEL_LOOK = theme.palette({ pd: "level-pd", poc: "fg", va: "level-va", asia: "series-blue", london: "series-sage", ny: "series-mauve" });
const ROW = 14;
/** A tag of the rail is drawn this tall inside its row of ROW px: two tags in neighbouring rows never touch. */
export const RAIL_TAG_H = 12;
const MIN_BAND = 3;
// The chart's own readout (OHLC, OBI, VPIN) takes the top of the pane, two rows of it on a narrow chart: tags and panels stay under it (the height is in ./chartDesk).
export { READOUT_PX };

export interface OverlayPaint {
  candles: readonly { t: number }[];
  /** the candle width, ms */
  interval: number;
  szDecimals: number;
  pxMax: number;
  settings: OverlaySettings | null;
  engine: OverlayEngine | null;
  /** the desk's clock, ms */
  now: number;
  tick: number;
  pointer: { x: number; y: number } | null;
  /** rows of the right edge another layer uses (the liquidation magnets' labels): y of the middle and the width */
  reserved: () => { y: number; w: number }[];
}

export function emptyOverlayPaint(): OverlayPaint {
  return { candles: [], interval: 60_000, szDecimals: 2, pxMax: 6, settings: null, engine: null, now: 0, tick: 0, pointer: null, reserved: () => [] };
}

/** A tag of the right-hand rail: what it says, where its price is, and what it is for (a lower number wins the room when there is not enough). */
interface RailItem {
  kind: "ghost" | "liq" | "level" | "wall" | "top";
  text: string;
  color: string;
  /** the price's row on the pane, and the row the tag stands on after the rail was laid out */
  y: number;
  labelY: number;
  prio: number;
  w: number;
  x: number;
  /** a short stroke from the price to the tag when the tag had to move off it */
  side?: "long" | "short";
  /** the words of the tooltip of a tag of Top traders (the line has them too) */
  tip?: string[];
}

interface Band {
  x0: number;
  x1: number;
  top: number;
  height: number;
  rgb: string;
  alpha: number;
  live: boolean;
}

interface Line {
  y: number;
  color: string;
  dash: number[];
  alpha: number;
  width: number;
}

interface Box {
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  color: string;
  label: string;
  live: boolean;
}

interface BubbleMark extends Bubble {
  x: number;
  y: number;
  r: number;
}

interface FillMark extends OwnFill {
  x: number;
  y: number;
  r: number;
  label: string;
  tone: "gain" | "loss" | "none";
}

interface Geometry {
  width: number;
  priceH: number;
  bands: Band[];
  boxes: Box[];
  lines: Line[];
  valueArea: { top: number; bottom: number } | null;
  ghost: [number, number][] | null;
  ghostEnd: { x: number; y: number } | null;
  rail: RailItem[];
  gutter: { y: number; color: string }[];
  bubbles: BubbleMark[];
  fills: FillMark[];
  /** where the markout label of each fill stands (src/chartMarkers.ts placeMarkouts) */
  markouts: MarkoutBox[];
  /** where each session's name stands (the middle of its row) */
  names: { text: string; x: number; y: number; w: number; color: string }[];
  tip: { lines: string[]; at: { x: number; y: number } } | null;
  /** the bubble or the fill the pointer is on */
  hot: string | null;
  /** where each line of Top traders stands and what its tooltip says */
  topTips: { y: number; lines: string[] }[];
  /** tags dropped for want of room, and levels off the scale */
  dropped: number;
  off: number;
}

const EMPTY: Geometry = { width: 0, priceH: 0, bands: [], boxes: [], lines: [], valueArea: null, ghost: null, ghostEnd: null, rail: [], gutter: [], bubbles: [], fills: [], markouts: [], names: [], tip: null, hot: null, topTips: [], dropped: 0, off: 0 };

let measuring: CanvasRenderingContext2D | null = null;

function widthOf(text: string): number {
  if (!measuring && typeof document !== "undefined") {
    measuring = document.createElement("canvas").getContext("2d");
    if (measuring) measuring.font = FONT;
  }
  return measuring ? measuring.measureText(text).width : text.length * 6;
}

export class OverlayLayer implements ISeriesPrimitive<Time> {
  view: OverlayPaint = emptyOverlayPaint();
  /** told what the last frame laid out, as JSON: the tests read it from the page */
  onFrame: ((summary: string, ms: number) => void) | null = null;
  geo: Geometry = EMPTY;
  /** the time the last layout took, ms */
  ms = 0;
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private update: (() => void) | null = null;

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart as IChartApi;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.update = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.update = null;
    this.geo = EMPTY;
  }

  refresh() {
    this.update?.();
  }

  /** The bubble under a point of the pane (the nearest one), for the click and the cursor. */
  bubbleAt(x: number, y: number): BubbleMark | null {
    return markerAt(this.geo.bubbles, x, y);
  }

  fillAt(x: number, y: number): FillMark | null {
    return markerAt(this.geo.fills, x, y, 2);
  }

  private slot(): number {
    const ts = this.chart?.timeScale();
    const a = ts?.logicalToCoordinate(0 as Logical);
    const b = ts?.logicalToCoordinate(1 as Logical);
    return a == null || b == null ? 0 : b - a;
  }

  private px(level: number): string {
    return fmtFixed(level, pxDecimals(level, this.view.szDecimals, this.view.pxMax));
  }

  updateAllViews() {
    const started = typeof performance === "undefined" ? 0 : performance.now();
    this.geo = this.layout();
    this.ms = (typeof performance === "undefined" ? 0 : performance.now()) - started;
    this.onFrame?.(this.summary(), this.ms);
  }

  private layout(): Geometry {
    const { view } = this;
    const engine = view.engine;
    const settings = view.settings;
    // The library calls the chart back while the layer asks it for a coordinate (a range that moved makes the chart hand the layer its new
    // candles), so a chart that had candles when the frame began can have none before it ends: the frame is laid out on the candles, the
    // interval and the Ghost quote it began with, and the next frame on what came.
    const candles = view.candles;
    const interval = view.interval;
    const quote = engine?.ghostQuote ?? null;
    const size = this.chart?.paneSize(0);
    const series = this.series;
    const ts = this.chart?.timeScale();
    if (!engine || !settings || !size || !series || !ts || size.width < 40 || size.height < 40 || candles.length === 0) return EMPTY;
    const width = size.width;
    const priceH = size.height * (1 - BOTTOM_MARGIN);
    const slot = this.slot();
    const yOf = (price: number): number | null => {
      const y = series.priceToCoordinate(price);
      return y == null || !Number.isFinite(y) ? null : y;
    };
    const xOf = (t: number): number | null => {
      const logical = timeToLogical(candles, interval, t);
      if (logical == null) return null;
      const x = logicalX(ts, logical);
      return x == null ? null : x - slot / 2;
    };
    const geo: Geometry = { width, priceH, bands: [], boxes: [], lines: [], valueArea: null, ghost: null, ghostEnd: null, rail: [], gutter: [], bubbles: [], fills: [], markouts: [], names: [], tip: null, hot: null, topTips: [], dropped: 0, off: 0 };
    const rail: RailItem[] = [];
    const addRail = (kind: RailItem["kind"], text: string, color: string, y: number, prio: number, side?: "long" | "short", tip?: string[]) => {
      rail.push({ kind, text, color, y, labelY: y, prio, w: widthOf(text) + 8, x: 0, side, tip });
    };

    // the walls of the order book, as bands from the time each was first seen to the time it was last seen (live ones to now)
    if (settings.walls.on && engine.wallsNow && !isCrashMode()) {
      const half = Math.max(view.tick, 0) / 2;
      const threshold = engine.wallsNow.threshold;
      const now = view.now > 0 ? view.now : Date.now();
      const live: { px: number; usd: number; side: "bid" | "ask"; y: number }[] = [];
      for (const run of engine.walls.runs()) {
        const left = xOf(run.from);
        const right = xOf(run.live ? Math.max(run.to, now) : run.to);
        if (left == null || right == null || right < 0 || left > width) continue;
        const a = yOf(run.px + half);
        const b = yOf(run.px - half);
        if (a == null || b == null) continue;
        let top = Math.min(a, b);
        let bottom = Math.max(a, b);
        if (bottom - top < MIN_BAND) {
          const mid = (top + bottom) / 2;
          top = mid - MIN_BAND / 2;
          bottom = mid + MIN_BAND / 2;
        }
        if (bottom < 0 || top > priceH) continue;
        geo.bands.push({ x0: Math.max(0, left), x1: Math.min(width, Math.max(right, left + 2)), top: Math.max(0, top), height: Math.min(priceH, bottom) - Math.max(0, top), rgb: run.side === "bid" ? bidRgb() : askRgb(), alpha: wallAlpha(run.live ? run.lastUsd : run.peakUsd, threshold), live: run.live });
        if (run.live) live.push({ px: run.px, usd: run.lastUsd, side: run.side, y: (top + bottom) / 2 });
      }
      live.sort((a, b) => b.usd - a.usd);
      // the biggest live wall leads the rail: when the pane has fewer rows than tags it is the lesser tags that go
      live.slice(0, 3).forEach((wall, i) => {
        if (wall.y >= 0 && wall.y <= priceH) addRail("wall", `wall ${liqUsd(wall.usd)}`, wall.side === "bid" ? theme.color("gain-soft") : theme.color("loss-soft"), wall.y, i === 0 ? RAIL_PRIO.leadWall : RAIL_PRIO.wall);
      });
    }

    // the key levels: sessions as boxes, the previous day's high and low and the profile's lines across
    const keys = settings.levels.on ? engine.keys : null;
    if (keys) {
      const horizontal = (price: number, name: string, look: { color: string; dash: number[]; alpha: number; width: number }, prio: number) => {
        const y = yOf(price);
        if (y == null) return;
        if (y < 0 || y > priceH) {
          geo.off += 1;
          return;
        }
        geo.lines.push({ y, ...look });
        addRail("level", `${name} ${this.px(price)}`, look.color, y, prio);
      };
      if (keys.profile) {
        const a = yOf(keys.profile.vah);
        const b = yOf(keys.profile.val);
        if (a != null && b != null) geo.valueArea = { top: Math.max(0, Math.min(a, b)), bottom: Math.min(priceH, Math.max(a, b)) };
        horizontal(keys.profile.vah, "VAH", { color: LEVEL_LOOK.va, dash: [2, 3], alpha: 0.85, width: 1 }, RAIL_PRIO.valueArea);
        horizontal(keys.profile.val, "VAL", { color: LEVEL_LOOK.va, dash: [2, 3], alpha: 0.85, width: 1 }, RAIL_PRIO.valueArea);
        horizontal(keys.profile.poc, "POC", { color: LEVEL_LOOK.poc, dash: [], alpha: 0.7, width: 1 }, RAIL_PRIO.poc);
      }
      if (keys.day) {
        horizontal(keys.day.pdh, "PDH", { color: LEVEL_LOOK.pd, dash: [6, 3], alpha: 0.9, width: 1 }, RAIL_PRIO.previousDay);
        horizontal(keys.day.pdl, "PDL", { color: LEVEL_LOOK.pd, dash: [6, 3], alpha: 0.9, width: 1 }, RAIL_PRIO.previousDay);
      }
      for (const session of keys.sessions) {
        const left = xOf(session.t0);
        const right = xOf(Math.min(session.t1, view.now > 0 ? Math.max(view.now, session.t0) : session.t1));
        const a = yOf(session.hi);
        const b = yOf(session.lo);
        if (left == null || right == null || a == null || b == null || right < 0 || left > width) continue;
        const top = Math.max(0, Math.min(a, b));
        const bottom = Math.min(priceH, Math.max(a, b));
        if (bottom <= top) continue;
        const color = LEVEL_LOOK[session.id];
        const box: Box = { x0: Math.max(0, left), x1: Math.min(width, Math.max(right, left + 2)), top, bottom, color, label: `${session.name} ${this.px(session.lo)}-${this.px(session.hi)}`, live: session.live };
        geo.boxes.push(box);
        // the session's name: at the top edge of its box (under the readout row when the box reaches the top of the pane); a name that
        // would stand on another steps down a row, and one that finds no row is left out
        const w = widthOf(box.label) + 8;
        if (box.x1 - box.x0 < w) continue;
        const start = box.x0 + 4;
        let y = Math.min(box.bottom - 8, Math.max(box.top + 8, READOUT_PX + 2));
        const clash = (at: number) => geo.names.some((other) => Math.abs(other.y - at) < 12 && start < other.x + other.w && start + w > other.x);
        while (clash(y) && y + 12 <= box.bottom - 6) y += 12;
        if (!clash(y)) geo.names.push({ text: box.label, x: start, y, w, color });
      }
    }

    // the whales' liquidation prices
    if (settings.liq.on && engine.liq) {
      const away: { above: LiqTag[]; below: LiqTag[] } = { above: [], below: [] };
      for (const tag of engine.liq.tags) {
        const y = yOf(tag.px);
        if (y == null) continue;
        if (y < 0 || y > priceH) {
          (y < 0 ? away.above : away.below).push(tag);
          geo.off += 1;
          continue;
        }
        addRail("liq", tag.text, tag.side === "long" ? theme.withChannels(askRgb()) : theme.withChannels(bidRgb()), y, RAIL_PRIO.liq, tag.side);
        geo.gutter.push({ y, color: tag.side === "long" ? theme.withChannels(askRgb()) : theme.withChannels(bidRgb()) });
      }
      // liquidation prices off the scale: the nearest one past each edge is said there, with how many more, as the desk's levels are
      for (const [list, up] of [[away.above, true], [away.below, false]] as const) {
        if (list.length === 0) continue;
        const near = list[0];
        const distance = near.distanceBps / 100;
        const more = list.length > 1 ? ` +${list.length - 1}` : "";
        addRail("liq", `${up ? "▲" : "▼"} ${near.text} ${this.px(near.px)} (${distance >= 0 ? "+" : "-"}${Math.abs(distance).toFixed(1)}%)${more}`, near.side === "long" ? theme.withChannels(askRgb()) : theme.withChannels(bidRgb()), up ? READOUT_PX + 4 : priceH - 10, RAIL_PRIO.liqOffScale, near.side);
      }
    }

    // Top traders (opt-in): a line at each followed trader's entry price and a dashed one at their liquidation price, tagged with the rank and the name; a read
    // that is old is drawn faint. The lines of the same kind within 5 bps are one (src/topTraders.ts), and at most the ten best ranks are drawn
    if (settings.top.on && engine.top && !isCrashMode()) {
      for (const line of engine.top.lines) {
        const y = yOf(line.px);
        if (y == null) continue;
        if (y < 0 || y > priceH) {
          geo.off += 1;
          continue;
        }
        const rgb = line.side === "long" ? bidRgb() : askRgb();
        const tip = lineTip(line, (price) => this.px(price), view.now > 0 ? view.now : Date.now());
        geo.lines.push({ y, color: theme.withChannels(rgb), dash: line.kind === "liq" ? [5, 4] : [], alpha: line.stale ? 0.28 : line.kind === "liq" ? 0.55 : 0.7, width: 1 });
        geo.topTips.push({ y, lines: tip });
        addRail("top", line.text, theme.withChannels(rgb, line.stale ? 0.45 : 1), y, RAIL_PRIO.top, line.side, tip);
      }
    }

    // the ghost line: the other venue's price over the candles, from when this chart began to hear it
    if (settings.ghost.on && quote && engine.ghost.size() > 0) {
      const first = candles[0].t;
      const now = view.now > 0 ? view.now : Date.now();
      const points: [number, number][] = [];
      for (const point of engine.ghost.between(first, now + interval)) {
        const x = xOf(point.t);
        const y = yOf(point.px);
        if (x == null || y == null) continue;
        points.push([x, y]);
      }
      const last = engine.ghost.last();
      const endY = last ? yOf(last.px) : null;
      const endX = last ? xOf(last.t) : null;
      if (points.length > 0 && endY != null && endX != null) {
        geo.ghost = points;
        geo.ghostEnd = { x: endX, y: endY };
        if (endY >= 0 && endY <= priceH) {
          const tag = ghostTag(quote, this.px(quote.mid));
          addRail("ghost", tag, ghostColor(), endY, RAIL_PRIO.ghost);
          geo.gutter.push({ y: endY, color: ghostColor() });
        } else geo.off += 1;
      }
    }

    // whale bubbles and the user's fills
    if (settings.bubbles.on && !isCrashMode()) {
      for (const bubble of engine.bubbles) {
        const x = xOf(bubble.t);
        const y = yOf(bubble.px);
        if (x == null || y == null || x < -20 || x > width + 20 || y < 0 || y > priceH) continue;
        geo.bubbles.push({ ...bubble, x: x, y, r: bubbleRadius(bubble.usd, settings.bubbles.minUsd) });
      }
    }
    if (settings.fills.on) {
      for (const fill of engine.fills) {
        const x = xOf(fill.t);
        const y = yOf(fill.px);
        if (x == null || y == null || x < -20 || x > width + 20 || y < 0 || y > priceH) continue;
        geo.fills.push({ ...fill, x, y: y + (fill.buy ? 6 : -6), r: 7, label: markoutLabel(fill), tone: markoutTone(fill) });
      }
    }

    // the rail: the tags worth most first (RAIL_PRIO), as many as the pane has rows for; the rest are counted
    const rows = Math.max(1, Math.floor((priceH - READOUT_PX - 8) / ROW));
    const { kept, dropped } = pickRail(rail, rows);
    geo.dropped = dropped;
    stackRows(kept, Math.min(READOUT_PX, priceH / 3), priceH - 8, ROW);
    const reserved = view.reserved();
    for (const item of kept) {
      let x = width - 4 - item.w;
      // the page's own labels on this row are left where they are: the tag stands to the left of them
      for (const other of reserved) if (Math.abs(other.y - item.labelY) < ROW) x = Math.min(x, width - 4 - other.w - 6 - item.w);
      item.x = x;
    }
    geo.rail = kept;

    // the markout of each fill is laid out last: it keeps clear of every tag of the rail, of the session names and of the page's own labels
    if (geo.fills.length > 0) {
      const taken: Rect[] = [
        ...kept.map((item) => ({ x: item.x, y: item.labelY - RAIL_TAG_H / 2, w: item.w, h: RAIL_TAG_H })),
        ...geo.names.map((name) => ({ x: name.x, y: name.y - 6, w: name.w, h: 12 })),
        ...reserved.map((other) => ({ x: width - 4 - other.w, y: other.y - 7, w: other.w, h: 14 })),
      ];
      geo.markouts = placeMarkouts(geo.fills, width, widthOf, taken);
    }

    // the tooltip of the bubble or the fill under the pointer
    const at = view.pointer;
    if (at && at.x >= 0 && at.x <= width && at.y >= 0 && at.y <= priceH) {
      const bubble = markerAt(geo.bubbles, at.x, at.y);
      const fill = bubble ? null : markerAt(geo.fills, at.x, at.y, 2);
      if (bubble) {
        geo.tip = { lines: bubbleLines(bubble, (price) => this.px(price), liqUsd, fmtClock), at };
        geo.hot = bubble.id;
      } else if (fill) {
        geo.tip = { lines: fillLines(fill, (price) => this.px(price), liqUsd, fmtClock), at };
        geo.hot = fill.id;
      } else if (geo.topTips.length > 0) {
        // a line of Top traders under the pointer (within 4 px of it), or its tag on the rail
        const onTag = kept.find((item) => item.tip && at.x >= item.x && at.x <= item.x + item.w && Math.abs(at.y - item.labelY) <= RAIL_TAG_H / 2);
        const near = onTag ? { lines: onTag.tip as string[] } : geo.topTips.filter((entry) => Math.abs(entry.y - at.y) <= 4).sort((a, b) => Math.abs(a.y - at.y) - Math.abs(b.y - at.y))[0];
        if (near) geo.tip = { lines: near.lines, at };
      }
    }
    return geo;
  }

  private summary(): string {
    const g = this.geo;
    const round = (value: number) => Math.round(value * 10) / 10;
    return JSON.stringify({
      bands: g.bands.length,
      live: g.bands.filter((band) => band.live).length,
      boxes: g.boxes.map((box) => box.label),
      names: g.names.map((name) => ({ text: name.text, x: round(name.x), y: round(name.y), w: round(name.w) })),
      lines: g.lines.map((line) => round(line.y)),
      ghost: g.ghost ? g.ghost.length : 0,
      rail: g.rail.map((item) => ({ kind: item.kind, text: item.text, y: round(item.y), labelY: round(item.labelY), x: round(item.x), w: round(item.w) })),
      bubbles: g.bubbles.map((bubble) => ({ id: bubble.id, x: round(bubble.x), y: round(bubble.y), r: round(bubble.r), address: bubble.address })),
      fills: g.fills.map((fill) => ({ id: fill.id, x: round(fill.x), y: round(fill.y), label: fill.label })),
      markouts: g.markouts.map((box) => ({ id: box.id, x: round(box.x), y: round(box.y), w: round(box.w) })),
      dropped: g.dropped,
      off: g.off,
      tip: g.tip ? g.tip.lines : null,
      priceH: round(g.priceH),
    });
  }

  private backView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const g = this.geo;
          if (g.width === 0) return;
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, g.width, g.priceH);
          ctx.clip();
          if (g.valueArea) {
            ctx.fillStyle = theme.rgba("level-va", 0.06);
            ctx.fillRect(0, g.valueArea.top, g.width, g.valueArea.bottom - g.valueArea.top);
          }
          for (const box of g.boxes) {
            ctx.fillStyle = hexAlpha(box.color, box.live ? 0.1 : 0.06);
            ctx.fillRect(box.x0, box.top, box.x1 - box.x0, box.bottom - box.top);
            ctx.strokeStyle = hexAlpha(box.color, 0.45);
            ctx.lineWidth = 1;
            ctx.setLineDash([]);
            ctx.strokeRect(box.x0 + 0.5, box.top + 0.5, Math.max(1, box.x1 - box.x0 - 1), Math.max(1, box.bottom - box.top - 1));
          }
          for (const band of g.bands) {
            ctx.fillStyle = theme.withChannels(band.rgb, band.alpha);
            ctx.fillRect(band.x0, band.top, band.x1 - band.x0, band.height);
            if (band.live) {
              // a wall that is there now ends in a brighter cap, so it is told from the history behind it
              ctx.fillStyle = theme.withChannels(band.rgb, Math.min(0.9, band.alpha + 0.3));
              ctx.fillRect(Math.max(band.x0, band.x1 - 3), band.top, 3, band.height);
            }
          }
          ctx.restore();
        }),
    }),
  };

  private midView: IPrimitivePaneView = {
    zOrder: () => "normal",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const g = this.geo;
          if (g.width === 0) return;
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, g.width, g.priceH);
          ctx.clip();
          ctx.lineWidth = 1;
          for (const line of g.lines) {
            ctx.strokeStyle = line.color;
            ctx.globalAlpha = line.alpha;
            ctx.setLineDash(line.dash);
            ctx.beginPath();
            ctx.moveTo(0, Math.round(line.y) + 0.5);
            ctx.lineTo(g.width, Math.round(line.y) + 0.5);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
          // a short stroke from a liquidation tag to its price, when the tag stands off it
          for (const item of g.rail) {
            if (item.kind !== "liq") continue;
            ctx.strokeStyle = item.color;
            ctx.globalAlpha = 0.55;
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(item.x - 46, item.y + 0.5);
            ctx.lineTo(g.width, item.y + 0.5);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
          if (g.ghost && g.ghost.length > 0) {
            ctx.strokeStyle = ghostColor();
            ctx.globalAlpha = 0.9;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            g.ghost.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.globalAlpha = 1;
            if (g.ghostEnd) {
              ctx.fillStyle = ghostColor();
              ctx.beginPath();
              ctx.arc(g.ghostEnd.x, g.ghostEnd.y, 2.5, 0, Math.PI * 2);
              ctx.fill();
            }
          }
          for (const bubble of g.bubbles) {
            const rgb = bubble.buy ? bidRgb() : askRgb();
            const hot = g.hot === bubble.id;
            ctx.beginPath();
            ctx.arc(bubble.x, bubble.y, bubble.r, 0, Math.PI * 2);
            ctx.fillStyle = theme.withChannels(rgb, hot ? 0.5 : 0.28);
            ctx.fill();
            ctx.strokeStyle = theme.withChannels(rgb, bubble.address ? 0.95 : 0.55);
            ctx.lineWidth = bubble.address ? 1.25 : 1;
            ctx.stroke();
          }
          ctx.lineWidth = 1;
          for (const fill of g.fills) {
            const rgb = fill.buy ? bidRgb() : askRgb();
            ctx.fillStyle = theme.withChannels(rgb);
            ctx.strokeStyle = theme.color("canvas");
            ctx.beginPath();
            // a buy points up from below its price, a sell down from above it: the tip is on the price
            const tip = fill.buy ? fill.y - 6 : fill.y + 6;
            if (fill.buy) {
              ctx.moveTo(fill.x, tip);
              ctx.lineTo(fill.x - 5, fill.y + 4);
              ctx.lineTo(fill.x + 5, fill.y + 4);
            } else {
              ctx.moveTo(fill.x, tip);
              ctx.lineTo(fill.x - 5, fill.y - 4);
              ctx.lineTo(fill.x + 5, fill.y - 4);
            }
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
          }
          ctx.restore();
        }),
    }),
  };

  private topView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const g = this.geo;
          if (g.width === 0) return;
          ctx.save();
          ctx.font = FONT;
          ctx.textBaseline = "middle";
          ctx.beginPath();
          ctx.rect(0, 0, g.width, g.priceH + 4);
          ctx.clip();
          ctx.textAlign = "left";
          for (const name of g.names) {
            ctx.fillStyle = hexAlpha(name.color, 0.9);
            ctx.fillText(name.text, name.x, name.y);
          }
          // the markout of each fill, beside its arrow (src/chartMarkers.ts placeMarkouts: one that would sit on another label or on a tag of the
          // rail is left out - the arrow's tooltip says it - and none presses against the price scale)
          ctx.font = TAG_FONT;
          for (const box of g.markouts) {
            const fill = g.fills.find((candidate) => candidate.id === box.id);
            if (!fill) continue;
            ctx.fillStyle = theme.rgba("ink-800", 0.82);
            ctx.fillRect(box.x, box.y - 6, box.w, 12);
            ctx.fillStyle = fill.tone === "gain" ? theme.color("gain-soft") : fill.tone === "loss" ? theme.color("loss-soft") : COLORS.axis;
            ctx.fillText(fill.label, box.x + 3, box.y + 0.5);
          }
          ctx.font = FONT;
          for (const item of g.rail) {
            ctx.fillStyle = COLORS.tagBg;
            ctx.globalAlpha = 0.92;
            ctx.fillRect(item.x, item.labelY - RAIL_TAG_H / 2, item.w, RAIL_TAG_H);
            ctx.globalAlpha = 1;
            ctx.strokeStyle = item.color;
            ctx.lineWidth = 1;
            ctx.setLineDash([]);
            ctx.strokeRect(item.x + 0.5, item.labelY - RAIL_TAG_H / 2 + 0.5, item.w - 1, RAIL_TAG_H - 1);
            ctx.fillStyle = item.color;
            ctx.fillText(item.text, item.x + 4, item.labelY + 0.5);
          }
          if (g.dropped > 0) {
            // at the bottom left: the right edge is the tags' own
            const text = `+${g.dropped} more tag${g.dropped === 1 ? "" : "s"}: zoom in`;
            const w = widthOf(text) + 8;
            ctx.fillStyle = COLORS.tagBg;
            ctx.fillRect(4, g.priceH - 17, w, 13);
            ctx.fillStyle = COLORS.axis;
            ctx.textAlign = "left";
            ctx.fillText(text, 8, g.priceH - 10);
          }
          const tip = g.tip;
          if (tip) {
            const widths = tip.lines.map((line) => widthOf(line));
            const w = Math.max(...widths) + 12;
            const h = tip.lines.length * 13 + 8;
            const x = Math.max(4, Math.min(tip.at.x + 14, g.width - w - 4));
            const y = Math.max(4, Math.min(tip.at.y + 14, g.priceH - h - 4));
            ctx.fillStyle = COLORS.tagBg;
            ctx.globalAlpha = 0.96;
            ctx.fillRect(x, y, w, h);
            ctx.globalAlpha = 1;
            ctx.strokeStyle = COLORS.grip;
            ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
            tip.lines.forEach((line, i) => {
              ctx.fillStyle = i === 0 ? COLORS.last : i === tip.lines.length - 1 ? COLORS.cross : COLORS.text;
              ctx.fillText(line, x + 6, y + 10 + i * 13);
            });
          }
          ctx.restore();
        }),
    }),
  };

  /** A small mark in the price scale at the exact price of each liquidation tag and of the ghost line: the tag may stand off its price. */
  private axisView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({
      draw: (target: Target) =>
        target.useMediaCoordinateSpace(({ context: ctx }) => {
          const g = this.geo;
          if (g.width === 0 || g.gutter.length === 0) return;
          ctx.save();
          for (const mark of g.gutter) {
            ctx.fillStyle = mark.color;
            ctx.beginPath();
            ctx.moveTo(0, mark.y - 4);
            ctx.lineTo(7, mark.y);
            ctx.lineTo(0, mark.y + 4);
            ctx.closePath();
            ctx.fill();
          }
          ctx.restore();
        }),
    }),
  };

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.backView, this.midView, this.topView];
  }

  priceAxisPaneViews(): readonly IPrimitivePaneView[] {
    return [this.axisView];
  }
}

function hexAlpha(color: string, alpha: number): string {
  return theme.withAlpha(color, alpha);
}

