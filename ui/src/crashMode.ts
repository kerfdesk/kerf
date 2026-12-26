// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Crash Mode on the page: what the desk does with its screen when the market runs red.
//
// The core measures the rate of market data (book updates and prints a second) against a slow baseline and says
// when it is a storm (`state.crash_mode`, and `{"t": "crash"}` the moment it starts or ends); the page also watches
// its own frame time and enters the mode when frames stay slow for a stretch even if the core did not say so. While
// it is on:
//   - the panels that are not the order path repaint together at a fixed 15 to 20 frames a second, from ONE timer
//     (`createLane`, driven by the store), not one per panel; the selected market's top of book, the positions, the
//     orders, the engines' own state, the order ticket and the emergency buttons keep their pace;
//   - the heavy effects of the chart (heat bands, bubbles, the ghost line, footprint redraws) are off: the chart asks
//     `isCrashMode()`, which is all it needs of this module.
// The person can turn it off for good (Setup, Risk & Execution): then nothing here ever switches it on.
//
// No DOM and no React state in this file's logic, so the detector and the lane are tested on their own
// (tests/crash-mode.test.mjs); `startFrameWatch` is the only part that touches the page.

import { useSyncExternalStore } from "react";
import type { CrashModeView } from "./types";

/** The panels that repaint at the slow rate while the mode is on: what the order path never reads. */
export const SLOW_KEYS = ["pulse", "tape", "volume", "radar", "radarConnected", "ruleHits", "xray", "absorptions", "pairPulse", "candles"] as const;
export type SlowKey = (typeof SLOW_KEYS)[number];

const SLOW_SET: ReadonlySet<string> = new Set(SLOW_KEYS);

/** Whether a key of the store's snapshot is one the slow lane holds back in Crash Mode. */
export const isSlowKey = (key: string): boolean => SLOW_SET.has(key);

/** The slow panels repaint this often: about 16 frames a second, inside the 15 to 20 the mode promises. */
export const SLOW_PERIOD_MS = 60;

/** The frame time above which the page counts itself slow, and the time it has to stay there. */
export const PAGE_SLOW_FRAME_MS = 70;
export const PAGE_ENTER_AFTER_MS = 3_000;
/** The frame time under which it is well again, and the time it has to stay there. */
export const PAGE_OK_FRAME_MS = 34;
export const PAGE_LEAVE_AFTER_MS = 5_000;
/** The frames the median is taken over. */
export const FRAME_WINDOW = 30;
/** A gap this long between two frames is a hidden tab or a stopped debugger, not a slow page. */
const PAUSE_MS = 1_000;

// ---- the page's own frame time ----

/**
 * The page judging itself: the median of the last frames against two thresholds, with a time to stay beyond each so a
 * single heavy frame never counts. Pure: the caller hands it the time of each frame.
 */
export class FrameWatch {
  private frames: number[] = [];
  private last: number | null = null;
  private since: number | null = null;
  on = false;

  /** A frame at `now` (ms): answers `true` when the mode just began, `false` when it just ended, `null` when nothing changed. */
  frame(now: number): boolean | null {
    const before = this.last;
    this.last = now;
    if (before === null) return null;
    const dt = now - before;
    if (dt < 0 || dt > PAUSE_MS) {
      // a hidden tab and a stopped page say nothing about the frames: start the window again
      this.frames = [];
      this.since = null;
      return null;
    }
    this.frames.push(dt);
    if (this.frames.length > FRAME_WINDOW) this.frames.shift();
    if (this.frames.length < FRAME_WINDOW / 2) return null;
    const median = this.median();
    if (!this.on) {
      if (median > PAGE_SLOW_FRAME_MS) {
        this.since ??= now;
        if (now - this.since >= PAGE_ENTER_AFTER_MS) {
          this.on = true;
          this.since = null;
          return true;
        }
      } else this.since = null;
      return null;
    }
    if (median < PAGE_OK_FRAME_MS) {
      this.since ??= now;
      if (now - this.since >= PAGE_LEAVE_AFTER_MS) {
        this.on = false;
        this.since = null;
        this.frames = [];
        return false;
      }
    } else this.since = null;
    return null;
  }

  /** The median frame time of the window, ms (0 before there is one). */
  median(): number {
    if (this.frames.length === 0) return 0;
    const sorted = [...this.frames].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  /** The mode was ended from outside (the person turned it off): the window starts again. */
  reset(): void {
    this.on = false;
    this.frames = [];
    this.since = null;
  }
}

// ---- the slow lane ----

export interface LaneTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

const realTimers: LaneTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => (typeof performance === "undefined" ? Date.now() : performance.now()),
};

/**
 * The one scheduler of the slow panels: `mark()` says something slow changed; `flush` runs at most once every `period`
 * ms, however often it is marked, and not at all if nothing was marked since. A mark that comes after a long quiet is
 * answered at once (the first frame of a storm is not held back); the ones that follow are held to the period.
 */
export function createLane(flush: () => void, period = SLOW_PERIOD_MS, timers: LaneTimers = realTimers) {
  let handle: unknown = null;
  let dirty = false;
  let lastRun = -Infinity;
  const run = () => {
    handle = null;
    if (!dirty) return;
    dirty = false;
    lastRun = timers.now();
    flush();
  };
  return {
    mark(): void {
      dirty = true;
      if (handle !== null) return;
      const wait = Math.max(0, lastRun + period - timers.now());
      handle = timers.set(run, wait);
    },
    /** Drops what is waiting (the mode ended: everything is shown as it is). */
    cancel(): void {
      if (handle !== null) timers.clear(handle);
      handle = null;
      dirty = false;
    },
    /** Whether something waits for its turn. */
    pending(): boolean {
      return dirty;
    },
  };
}

// ---- what the page knows ----

export interface CrashState {
  /** Crash Mode is in force */
  on: boolean;
  /** who started it: the core (its rate of market data), the page (its own frame time) or both */
  by: "core" | "page" | "both" | null;
  /** the person's choice; `off` means nothing ever starts it */
  override: "auto" | "off";
  /** the core's reading: market data events a second, the baseline and the rate that starts the mode */
  rate: number;
  baseline: number;
  enterAt: number;
  /** the page's median frame time, ms */
  frameMs: number;
  /** when it began (the page's clock, ms) */
  since: number | null;
}

const OFF: CrashState = { on: false, by: null, override: "auto", rate: 0, baseline: 0, enterAt: 0, frameMs: 0, since: null };

let state: CrashState = OFF;
let coreOn = false;
let pageOn = false;
let override: "auto" | "off" = "auto";
let coreView: CrashModeView | null = null;
const watch = new FrameWatch();
const listeners = new Set<() => void>();

function recompute(): void {
  const on = override !== "off" && (coreOn || pageOn);
  const by = !on ? null : coreOn && pageOn ? "both" : coreOn ? "core" : "page";
  const next: CrashState = {
    on,
    by,
    override,
    rate: coreView?.rate ?? 0,
    baseline: coreView?.baseline ?? 0,
    enterAt: coreView?.enter_at ?? 0,
    frameMs: Math.round(watch.median()),
    since: on ? (state.on ? state.since : Date.now()) : null,
  };
  const changed = next.on !== state.on || next.by !== state.by || next.override !== state.override || next.rate !== state.rate || next.baseline !== state.baseline || next.enterAt !== state.enterAt || next.frameMs !== state.frameMs;
  if (!changed) return;
  state = next;
  // the stylesheet turns the animations off by this mark (index.css)
  if (typeof document !== "undefined" && next.on !== (document.documentElement.dataset.crash !== undefined)) {
    if (next.on) document.documentElement.dataset.crash = "";
    else delete document.documentElement.dataset.crash;
  }
  listeners.forEach((listener) => listener());
}

/** Whether Crash Mode is on now. The chart reads this to leave its heavy effects out; it costs nothing. */
export function isCrashMode(): boolean {
  return state.on;
}

export function crashState(): CrashState {
  return state;
}

/** Hears every change of the mode (the store re-splits its snapshot, the badge shows). */
export function onCrashChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCrashMode(): CrashState {
  return useSyncExternalStore(onCrashChange, crashState);
}

/** What the core said (`state.crash_mode`, or the `{"t": "crash"}` push). An older core says nothing: the page's own watch still works. */
export function applyCoreCrash(view: CrashModeView | null | undefined): void {
  if (!view) return;
  coreView = view;
  coreOn = view.on === true;
  override = view.override === "off" ? "off" : "auto";
  if (override === "off") {
    // the person turned it off: the page's own judgement ends with it
    pageOn = false;
    watch.reset();
  }
  recompute();
}

/** The page's own frame watch changed its mind. */
function setPageCrash(on: boolean): void {
  if (pageOn === on) return;
  pageOn = on && override !== "off";
  recompute();
}

/** Test and tool hook: forget everything the page knew (a new core session starts from nothing). */
export function resetCrashMode(): void {
  coreOn = false;
  pageOn = false;
  override = "auto";
  coreView = null;
  watch.reset();
  state = OFF;
  listeners.forEach((listener) => listener());
}

/**
 * Starts the page watching its own frames (one `requestAnimationFrame` a frame, a few microseconds). Safe to call once;
 * answers a function that stops it. Nothing happens outside a browser.
 */
export function startFrameWatch(): () => void {
  if (typeof requestAnimationFrame !== "function") return () => {};
  let stopped = false;
  let handle = 0;
  let lastReport = 0;
  const step = (now: number) => {
    if (stopped) return;
    const changed = override === "off" ? null : watch.frame(now);
    if (changed !== null) setPageCrash(changed);
    // the readout of the badge follows the frame time, a few times a second at most
    if (state.on && now - lastReport > 500) {
      lastReport = now;
      recompute();
    }
    handle = requestAnimationFrame(step);
  };
  handle = requestAnimationFrame(step);
  return () => {
    stopped = true;
    cancelAnimationFrame(handle);
  };
}

// ---- words ----

/** What the badge says it slows, and what it does not. */
export const CRASH_HELP = "Heavy data: some panels update less often (Crash Mode). The tape, candles, radar, pulse and other secondary panels repaint at 15 to 20 frames a second and the chart's heavy effects (heat bands, bubbles, footprint redraws) are off. The order ticket, the order book's top levels, positions, orders and CANCEL ALL / FLATTEN ALL run at full speed, and no order is delayed.";

/** The badge's tooltip: the help and what started it. */
export function crashTitle(crash: CrashState): string {
  const why =
    crash.by === "both"
      ? `KERF measures ${Math.round(crash.rate)} market events a second (it starts at ${Math.round(crash.enterAt)}) and this page's frames take ${crash.frameMs} ms.`
      : crash.by === "core"
        ? `KERF measures ${Math.round(crash.rate)} market events a second against a baseline of ${Math.round(crash.baseline)} (it starts at ${Math.round(crash.enterAt)}).`
        : `This page's frames take ${crash.frameMs} ms.`;
  return `${CRASH_HELP}\n${why} Setup, Risk & Execution turns it off for good.`;
}
