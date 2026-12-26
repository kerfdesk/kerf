// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The chart's analysis tools: the pointer that drags a time range for a fixed range volume profile or
// clicks a candle for an anchored VWAP, the items kept per market in this browser, and the reads of
// the recording that fill each profile. It listens on the chart's element before the chart's own
// pointer code does, and takes an event only while a tool is armed or the pointer presses a button of
// an item's tag; every other event goes on to the chart as it was.

import { addAvwap, addFrvp, analysisChangedElsewhere, flipSide, itemCount, loadAnalysis, newAvwap, newFrvp, removeItem, saveAnalysis, type AnalysisSet, type AnalysisTool } from "./analysis";
import type { AnalysisLayer, FrvpDraw } from "./chartAnalysis";
import { flowUrl, type FlowLoaded } from "./flow";
import { frvpBucket, frvpInterval, frvpNeedsRead, frvpResult, type FrvpResult } from "./frvp";
import type { Candle, RecordFlow } from "./types";

/** A pointer must travel this far (px) across the chart for a drag to be a range. */
const DRAG_MIN_PX = 4;
/** Reads of the recording in flight at once. */
const MAX_READS = 2;
const RETRY_MS = 5_000;

export interface ToolsContext {
  wrap: HTMLElement;
  layer: AnalysisLayer;
  /** the chart's market, its candles and the tick of its price */
  state(): { coin: string; candles: readonly Candle[]; intervalMs: number; tick: number };
  /** the size of the chart's pane; null before it is laid out */
  pane(): { width: number; height: number } | null;
  read<T>(path: string): Promise<T>;
  /** the core's clock, or this machine's while the core has none */
  clock(): number;
  /** the tool was used or given up */
  done(): void;
  /** what is drawn changed */
  changed(): void;
}

interface ReadState {
  loaded: FlowLoaded | null;
  result: FrvpResult | null;
  busy: boolean;
  error: string | null;
  retryAt: number;
}

/** A pointer position in the element's own CSS pixels (a CSS zoom on the page scales the client coordinates, not these). */
function pointIn(element: HTMLElement, clientX: number, clientY: number): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  const sx = rect.width > 0 ? element.clientWidth / rect.width : 1;
  const sy = rect.height > 0 ? element.clientHeight / rect.height : 1;
  return { x: (clientX - rect.left) * sx, y: (clientY - rect.top) * sy };
}

export class AnalysisTools {
  private coin = "";
  private set: AnalysisSet = { frvp: [], avwap: [] };
  private tool: AnalysisTool | null = null;
  private reads = new Map<string, ReadState>();
  /** a range being dragged: the candles it began and now ends at, and where the pointer went down */
  private drag: { from: number; to: number; x: number } | null = null;
  /** a press of the AVWAP tool: where it went down */
  private press: { x: number; y: number } | null = null;
  private stop = new AbortController();
  private disposed = false;

  constructor(private ctx: ToolsContext) {
    const { wrap } = ctx;
    const signal = this.stop.signal;
    wrap.addEventListener("mousedown", this.onDown, { capture: true, signal });
    wrap.addEventListener("mouseup", this.onUp, { capture: true, signal });
    wrap.addEventListener("contextmenu", this.onContext, { capture: true, signal });
    window.addEventListener("keydown", this.onKey, { capture: true, signal });
    window.addEventListener("storage", this.onStorage, { signal });
  }

  dispose() {
    this.disposed = true;
    this.stop.abort();
    this.reads.clear();
  }

  /** What the chart keeps for the market: the profiles and anchors, loaded when the market changes. */
  setMarket(coin: string) {
    if (coin === this.coin) return;
    this.coin = coin;
    this.set = loadAnalysis(coin);
    this.reads.clear();
    this.cancel();
    this.sync();
  }

  /** The tool the page armed, or null. */
  setTool(tool: AnalysisTool | null) {
    if (tool === this.tool) return;
    this.tool = tool;
    if (!tool) this.cancel();
  }

  armed(): AnalysisTool | null {
    return this.tool;
  }

  count(): number {
    return itemCount(this.set);
  }

  /** Lets go of a drag or a press that was under way. */
  private cancel() {
    this.drag = null;
    this.press = null;
    this.ctx.layer.view.draft = null;
    this.dragStop?.abort();
    this.dragStop = null;
    this.ctx.changed();
  }

  private dragStop: AbortController | null = null;

  private take(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  private inPane(p: { x: number; y: number }): boolean {
    const pane = this.ctx.pane();
    return pane !== null && p.x >= 0 && p.y >= 0 && p.x <= pane.width && p.y <= pane.height;
  }

  private onDown = (event: MouseEvent) => {
    if (event.button !== 0 || this.disposed) return;
    const p = pointIn(this.ctx.wrap, event.clientX, event.clientY);
    const hit = this.ctx.layer.hitAt(p.x, p.y);
    if (hit) {
      this.take(event);
      this.change(hit.action === "remove" ? removeItem(this.set, hit.id) : flipSide(this.set, hit.id));
      return;
    }
    if (!this.tool || !this.inPane(p)) return;
    this.take(event);
    const layer = this.ctx.layer;
    if (this.tool === "avwap") {
      this.press = { x: p.x, y: p.y };
      return;
    }
    const index = layer.candleAt(p.x, true);
    if (index == null) return;
    this.drag = { from: index, to: index, x: p.x };
    this.listen();
    this.show();
  };

  /** While a range is dragged the window is listened to: the drag goes on outside the chart. */
  private listen() {
    this.dragStop?.abort();
    const stop = new AbortController();
    this.dragStop = stop;
    window.addEventListener(
      "mousemove",
      (event) => {
        if (!this.drag) return;
        // the button came up where no mouseup reached this window
        if ((event.buttons & 1) === 0) {
          this.finish(event);
          return;
        }
        const p = pointIn(this.ctx.wrap, event.clientX, event.clientY);
        const index = this.ctx.layer.candleAt(p.x, true);
        if (index != null && index !== this.drag.to) {
          this.drag.to = index;
          this.show();
        }
      },
      { signal: stop.signal },
    );
    window.addEventListener("mouseup", (event) => this.finish(event), { signal: stop.signal });
    window.addEventListener("blur", () => this.cancel(), { signal: stop.signal });
  }

  private show() {
    const drag = this.drag;
    const { candles, intervalMs } = this.ctx.state();
    if (!drag || candles.length === 0) return;
    const a = Math.min(drag.from, drag.to);
    const b = Math.max(drag.from, drag.to);
    this.ctx.layer.view.draft = { tool: "frvp", from: candles[a].t, to: candles[b].t + intervalMs };
    this.ctx.changed();
  }

  private finish(event: MouseEvent) {
    const drag = this.drag;
    if (!drag) return;
    const p = pointIn(this.ctx.wrap, event.clientX, event.clientY);
    const { candles, intervalMs } = this.ctx.state();
    const travelled = Math.abs(p.x - drag.x);
    this.cancel();
    if (event.button !== 0 || travelled < DRAG_MIN_PX || candles.length === 0) return;
    const a = Math.min(drag.from, drag.to);
    const b = Math.max(drag.from, drag.to);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = a; i <= b; i++) {
      lo = Math.min(lo, candles[i].l);
      hi = Math.max(hi, candles[i].h);
    }
    if (!Number.isFinite(lo) || !(lo > 0)) return;
    this.change(addFrvp(this.set, newFrvp(candles[a].t, candles[b].t + intervalMs, lo, hi)));
    this.ctx.done();
  }

  private onUp = (event: MouseEvent) => {
    const down = this.press;
    if (!down || this.disposed) return;
    this.press = null;
    this.take(event);
    if (event.button !== 0) return;
    const p = pointIn(this.ctx.wrap, event.clientX, event.clientY);
    if (Math.hypot(p.x - down.x, p.y - down.y) > DRAG_MIN_PX) return;
    const { candles } = this.ctx.state();
    const index = this.ctx.layer.candleAt(p.x, false);
    if (index == null || candles.length === 0) return;
    this.change(addAvwap(this.set, newAvwap(candles[index].t, this.set.avwap)));
    this.ctx.done();
  };

  // a right-click lets go of the tool, as it does for a drawing tool
  private onContext = (event: MouseEvent) => {
    if (!this.tool || this.disposed) return;
    this.take(event);
    this.cancel();
    this.ctx.done();
  };

  private onKey = (event: KeyboardEvent) => {
    if (!this.tool || event.key !== "Escape" || this.disposed) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
    this.ctx.done();
  };

  /** A profile or an anchor made, moved or removed in another window of the desk: this chart shows it too. */
  private onStorage = (event: StorageEvent) => {
    const changed = this.disposed ? null : analysisChangedElsewhere(event.key, this.coin);
    if (!changed) return;
    this.set = changed;
    this.sync();
  };

  private change(next: AnalysisSet) {
    this.set = next;
    saveAnalysis(this.coin, next);
    this.sync();
  }

  /** Gives the layer what it draws and asks for the reads that are due. */
  sync() {
    const live = new Set(this.set.frvp.map((item) => item.id));
    for (const id of [...this.reads.keys()]) if (!live.has(id)) this.reads.delete(id);
    const { coin, candles, tick } = this.ctx.state();
    const now = this.ctx.clock();
    let busy = [...this.reads.values()].filter((state) => state.busy).length;
    const drawn: FrvpDraw[] = [];
    for (const item of this.set.frvp) {
      const state = this.reads.get(item.id) ?? { loaded: null, result: null, busy: false, error: null, retryAt: 0 };
      this.reads.set(item.id, state);
      drawn.push({ item, result: state.result, busy: state.busy, error: state.error });
      const bucket = frvpBucket(item.lo, item.hi, tick);
      if (!coin || !(bucket > 0) || candles.length === 0 || state.busy || busy >= MAX_READS || now < state.retryAt) continue;
      const interval = frvpInterval(item.from, item.to);
      const want = { coin, interval, bucket, from: item.from, to: item.to };
      if (!frvpNeedsRead(state.loaded, want, now)) continue;
      state.busy = true;
      busy += 1;
      const market = this.coin;
      this.ctx.read<RecordFlow>(flowUrl(coin, item.from, item.to, interval, bucket)).then(
        (answer) => {
          if (this.disposed || this.coin !== market) return;
          const at = this.ctx.clock();
          state.result = frvpResult(answer, item.from, item.to, at, at);
          state.loaded = { ...want, at };
          state.error = null;
        },
        (error: unknown) => {
          if (this.disposed || this.coin !== market) return;
          state.error = error instanceof Error ? error.message : String(error);
          state.retryAt = this.ctx.clock() + RETRY_MS;
        },
      ).finally(() => {
        state.busy = false;
        if (!this.disposed) this.sync();
      });
    }
    const view = this.ctx.layer.view;
    view.frvp = drawn;
    view.avwap = this.set.avwap;
    this.ctx.changed();
  }
}
