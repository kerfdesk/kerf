// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The pointer side of a chart's navigation: a drag on the pane pans the time axis and the price axis
// together, 1:1 under the pointer; a drag on the price axis stretches the price scale around its middle,
// a drag on the time axis stretches the bars around the right edge of the pane; the wheel zooms the bars
// around the bar under the pointer, Shift (or a sideways wheel) pans, Ctrl zooms the price; a double
// click returns to Auto; Auto, Fit, Reset and Lock are the commands behind the scale bar. The arithmetic
// is in chartNav.ts; this class applies it to the library's chart through the small surface the chart
// hands it (`PanSurface`), and keeps the drag going on the window, so it does not end at the chart's edge.

import {
  chartPrefs,
  fitRange,
  fitSpacing,
  gateStep,
  lockedRange,
  newGate,
  panPrice,
  panTime,
  regionAt,
  saveChartPrefs,
  scaleStep,
  scrollTime,
  stretchPrice,
  stretchTime,
  wheelFactor,
  wheelPanPx,
  zoomPrice,
  zoomTime,
  type ChartGeometry,
  type NavCommand,
  type PressGate,
  type PriceRange,
  type ScaleEvent,
  type SpacingBounds,
  type TimeView,
} from "./chartNav.ts";

/** What the navigation needs of the chart it moves. */
export interface PanSurface {
  wrap: HTMLElement;
  /** a pointer position in the chart's own CSS pixels */
  point(event: MouseEvent): { x: number; y: number };
  geometry(): ChartGeometry | null;
  time(): TimeView | null;
  setTime(view: TimeView): void;
  spacingBounds(): SpacingBounds;
  /** the bar width and place the chart starts with: what Reset goes back to */
  defaultTime(): TimeView | null;
  /** the price range on show */
  range(): PriceRange | null;
  /** takes a range of its own: the scale turns manual */
  setRange(range: PriceRange): void;
  setAuto(on: boolean): void;
  isAuto(): boolean;
  priceAt(y: number): number | null;
  /** the height in px the price range stands for */
  innerPx(): number;
  /** the narrowest and the widest range a zoom may reach */
  spanLimits(): { min: number; max: number };
  /** the highs and lows of the candles in view, and of all that are loaded; the position of the first visible one */
  candles(): { visible: { h: number; l: number }[]; all: { h: number; l: number }[] };
  /** a level, a drawing or a handle is under the point: a double click there is theirs */
  objectAt(point: { x: number; y: number }): boolean;
  /** something moved: the chart draws again and says what it shows */
  changed(): void;
  /** the crosshair or the magnet was switched */
  looks(): void;
}

interface Drag {
  kind: "pane" | "price" | "time";
  /** the price scale follows a vertical move (the main pane; a pane under it moves in time only) */
  prices: boolean;
  gate: PressGate;
  time: TimeView;
  range: PriceRange | null;
  stop: AbortController;
  moved: boolean;
}

export class ChartPan {
  private drag: Drag | null = null;
  /** 0: nothing fitted; 1: the last press of Fit fitted the candles in view; 2: it fitted all of them */
  private fitStep = 0;
  private disposed = false;

  constructor(private surface: PanSurface) {
    const wrap = surface.wrap;
    wrap.addEventListener("wheel", this.onWheel, { passive: false });
    wrap.addEventListener("dblclick", this.onDouble);
  }

  dispose() {
    this.disposed = true;
    this.drag?.stop.abort();
    this.drag = null;
    this.surface.wrap.removeEventListener("wheel", this.onWheel);
    this.surface.wrap.removeEventListener("dblclick", this.onDouble);
  }

  /** A drag of the chart is going on. */
  dragging(): boolean {
    return this.drag !== null;
  }

  // ---- the drag ----

  /**
   * The left button went down on a part of the chart that nothing else took (no level, no handle):
   * the chart follows the pointer from here until the button comes up, wherever the pointer goes.
   */
  press(event: MouseEvent, from?: { x: number; y: number }): boolean {
    const g = this.surface.geometry();
    const time = this.surface.time();
    if (!g || !time || this.drag) return false;
    const now = this.surface.point(event);
    // a press that began on a line of the desk and turned out to be a sideways drag: the chart follows from where the press was
    const at = from ?? now;
    const region = regionAt(at.x, at.y, g);
    const kind = region === "pane" || region === "subpane" ? "pane" : region === "price-axis" ? "price" : region === "time-axis" ? "time" : null;
    if (!kind) return false;
    const stop = new AbortController();
    const drag: Drag = { kind, prices: region === "pane", gate: newGate(at.x, at.y), time, range: this.surface.range(), stop, moved: false };
    this.drag = drag;
    const end = () => {
      if (this.drag !== drag) return;
      stop.abort();
      this.drag = null;
      this.surface.changed();
    };
    window.addEventListener(
      "mousemove",
      (move) => {
        // the button came up where no mouseup reached this window
        if ((move.buttons & 1) === 0) {
          end();
          return;
        }
        this.follow(drag, this.surface.point(move));
      },
      { signal: stop.signal },
    );
    window.addEventListener("mouseup", (up) => up.button === 0 && end(), { signal: stop.signal });
    window.addEventListener("blur", end, { signal: stop.signal });
    if (from) this.follow(drag, now);
    return true;
  }

  private follow(drag: Drag, at: { x: number; y: number }) {
    const step = gateStep(drag.gate, at.x, at.y);
    drag.gate = step.gate;
    if (!drag.gate.moved) return;
    drag.moved = true;
    this.fitStep = 0;
    if (drag.kind === "pane") {
      this.surface.setTime(panTime(drag.time, at.x - drag.gate.x0));
      // the first move past the slop up or down turns the scale manual, at the range on show right now
      if (step.engage && drag.prices) {
        drag.range = this.surface.range();
        this.apply("vertical-drag");
      }
      if (drag.prices && drag.gate.vertical && drag.range) this.setRange(panPrice(drag.range, at.y - drag.gate.y0, this.surface.innerPx()));
    } else if (drag.kind === "price") {
      if (!drag.range) return;
      if (step.begin) this.apply("price-axis-drag");
      const limits = this.surface.spanLimits();
      this.setRange(stretchPrice(drag.range, drag.gate.y0, at.y, limits.min, limits.max));
    } else {
      const next = stretchTime(drag.time, drag.gate.x0, at.x, this.surface.spacingBounds());
      this.zoomedTime(drag.time, next, drag.range);
    }
    this.surface.changed();
  }

  // ---- the wheel ----

  private onWheel = (event: WheelEvent) => {
    const target = event.target as HTMLElement | null;
    // a box on the chart that scrolls by itself (the legends' notes) keeps its wheel
    if (target?.closest("[data-legend-box], [data-chart-hint], [data-chart-menu]")) return;
    const g = this.surface.geometry();
    const time = this.surface.time();
    // the page never scrolls under a chart
    event.preventDefault();
    if (!g || !time) return;
    const at = this.surface.point(event);
    this.fitStep = 0;
    const vertical = event.deltaY;
    const sideways = event.deltaX;
    if (event.ctrlKey) {
      const range = this.surface.range();
      const anchor = this.surface.priceAt(Math.max(0, Math.min(g.mainH, at.y)));
      if (!range || anchor == null || vertical === 0) return;
      const limits = this.surface.spanLimits();
      this.apply("price-wheel");
      this.setRange(zoomPrice(range, anchor, 1 / wheelFactor(vertical, event.deltaMode), limits.min, limits.max));
    } else if (event.shiftKey || Math.abs(sideways) > Math.abs(vertical)) {
      const delta = Math.abs(sideways) > Math.abs(vertical) ? sideways : vertical;
      this.surface.setTime(scrollTime(time, (wheelPanPx(delta, event.deltaMode) * 0.5) / time.barSpacing));
    } else if (vertical !== 0) {
      const x = Math.max(0, Math.min(g.paneW - 1, at.x));
      this.zoomedTime(time, zoomTime(time, x, wheelFactor(vertical, event.deltaMode), this.surface.spacingBounds()), this.surface.range());
    }
    this.surface.changed();
  };

  // ---- double click ----

  private onDouble = (event: MouseEvent) => {
    if (event.button !== 0) return;
    const g = this.surface.geometry();
    if (!g) return;
    const at = this.surface.point(event);
    const region = regionAt(at.x, at.y, g);
    if (region === "price-axis") this.apply("double-click");
    else if (region === "time-axis") this.resetTime();
    else if (region === "pane" && !this.surface.objectAt(at)) this.apply("double-click");
    else return;
    this.fitStep = 0;
    this.surface.changed();
  };

  // ---- what a change of the time axis does to the price scale ----

  /** Shows `next` in place of `before`; with the lock on, the price range is scaled by the same factor (the scale turns manual first). */
  private zoomedTime(before: TimeView, next: TimeView, range: PriceRange | null) {
    this.surface.setTime(next);
    if (!chartPrefs().lock || before.barSpacing === next.barSpacing) return;
    const start = range ?? this.surface.range();
    if (!start) return;
    const limits = this.surface.spanLimits();
    if (this.surface.isAuto()) this.apply("auto-off");
    this.setRange(lockedRange(start, next.barSpacing / before.barSpacing, limits.min, limits.max));
  }

  private setRange(range: PriceRange) {
    if (!(range.to > range.from) || !isFinite(range.from) || !isFinite(range.to)) return;
    this.surface.setRange(range);
  }

  /** The state machine's verdict on an event, applied to the library's scale. */
  private apply(event: ScaleEvent) {
    const before = { auto: this.surface.isAuto(), lock: chartPrefs().lock };
    const next = scaleStep(before, event);
    if (next.auto !== before.auto) {
      if (next.auto) this.surface.setAuto(true);
      else {
        // manual at the range on show: nothing moves until the user moves it
        const range = this.surface.range();
        if (range) this.surface.setRange(range);
        else this.surface.setAuto(false);
      }
    }
    if (next.lock !== before.lock) saveChartPrefs({ lock: next.lock });
  }

  private resetTime() {
    const target = this.surface.defaultTime();
    if (target) this.surface.setTime(target);
  }

  // ---- the commands ----

  /** `on` forces a toggle to a value; absent, a toggle flips. */
  command(command: NavCommand, on?: boolean) {
    if (this.disposed) return;
    const prefs = chartPrefs();
    switch (command) {
      case "auto": {
        const want = on ?? !this.surface.isAuto();
        if (want !== this.surface.isAuto()) this.apply(want ? "auto-on" : "auto-off");
        break;
      }
      case "reset":
        this.apply("reset");
        this.resetTime();
        break;
      case "fit":
        this.fit();
        return;
      case "lock": {
        const want = on ?? !prefs.lock;
        if (want !== prefs.lock) this.apply(want ? "lock-on" : "lock-off");
        break;
      }
      case "crosshair":
        saveChartPrefs({ crosshair: on ?? !prefs.crosshair });
        this.surface.looks();
        break;
      case "magnet":
        saveChartPrefs({ magnet: on ?? !prefs.magnet });
        this.surface.looks();
        break;
    }
    if (command === "auto" || command === "reset" || command === "lock") this.fitStep = 0;
    this.surface.changed();
  }

  /**
   * Fit: the price scale takes the highs and lows of the candles in view (manual); pressed again, every
   * loaded candle is fitted in both directions; pressed a third time it is the candles in view again.
   */
  private fit() {
    const { visible, all } = this.surface.candles();
    const time = this.surface.time();
    if (all.length === 0 || !time) return;
    if (this.fitStep === 1) {
      const defaults = this.surface.defaultTime();
      const room = defaults?.rightOffset ?? 3;
      const barSpacing = fitSpacing(time.width, all.length, room, this.surface.spacingBounds());
      this.surface.setTime({ width: time.width, barSpacing, rightOffset: room });
      this.fitRangeOf(all);
      this.fitStep = 2;
    } else {
      this.fitRangeOf(visible.length > 0 ? visible : all);
      this.fitStep = 1;
    }
    this.surface.changed();
  }

  private fitRangeOf(candles: { h: number; l: number }[]) {
    const range = fitRange(candles);
    if (!range) return;
    this.apply("fit");
    this.setRange(range);
  }

  /** The market or the timeframe changed: the old range means nothing there. */
  marketChanged() {
    this.fitStep = 0;
    if (!this.surface.isAuto()) this.apply("market-change");
  }
}
