// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The frame-rate guard of the theme's panel effects (`[panels] opacity`, `[background] blur_px`).
//
// A translucent panel with a blur behind it makes the browser blur what lies under the panel again on every frame the panel repaints, and a panel that
// holds a live chart repaints all the time: on a machine that draws without a GPU that is a cost a person cannot see coming from a number in a file.
// So the effects are never taken on trust. When a theme that asks for them arrives, the page leaves them out first, counts the frames it is given for a
// second (the baseline), puts them on, lets the browser settle for a second and counts again for three. If the desk then runs under 40 frames a second
// where it ran at 40 or more before (or lost more than a third of a rate that was already under 40), the effects are taken off by the page itself,
// and the Appearance card and one line of the log say so. They stay off until the theme file changes again (a new revision of the file is a new
// theme to measure): the verdict belongs to one file, not to the machine for ever.
//
// No DOM at the top level, and the clock and the frame counter are given (`Deps`): the rule and the sequence are tested on their own with a stub
// meter (tests/v123-theme-effects.test.mjs). The page's own meter counts `requestAnimationFrame` callbacks.

/** The frame rate below which the effects are taken off. */
export const FPS_FLOOR = 40;
/** A rate already under the floor loses the effects only for a clear loss: when it falls under this share of itself. */
export const LOSS_SHARE = 0.7;
/** The seconds of the sequence, ms: the baseline, the browser settling after the effects went on, the measure. */
export const BASELINE_MS = 1_000;
export const SETTLE_MS = 1_000;
export const MEASURE_MS = 3_000;

/**
 * Whether the effects go off, from the frame rate the desk had without them (`baseline`) and with them (`after`), in frames a second.
 * 40 or more with them: they stay. Under 40 where it was at 40 or more: off. Under 40 where it was under 40 already: off only when they took more
 * than a third of it (the machine is slow with or without them, and the effects are not why).
 */
export function shouldSwitchOff(baseline: number, after: number): boolean {
  if (!(after < FPS_FLOOR)) return false;
  if (baseline >= FPS_FLOOR) return true;
  return after < baseline * LOSS_SHARE;
}

/** What the guard says about a verdict, for the Appearance card and the log: the two rates are in it, rounded to a whole number. `what` is "panel opacity" or "panel opacity and blur". */
export function offWords(baseline: number, after: number, what: string): { note: string; log: string } {
  const was = Math.round(baseline);
  const now = Math.round(after);
  const many = what.includes(" and ");
  const it = many ? "them" : "it";
  return {
    note: `The desk switched off the ${what}: it ran at ${now} frames a second with ${it} (${was} without), under the ${FPS_FLOOR} it keeps. ${many ? "They stay" : "It stays"} off until the theme file changes.`,
    log: `KERF: the theme's ${what} ${many ? "were" : "was"} switched off: the desk ran at ${now} frames a second with ${it} and ${was} without. ${many ? "They stay" : "It stays"} off until kerf-theme.toml changes.`,
  };
}

/** The frame counter: resolves with the frames a second over `ms`, or null when the page was hidden meanwhile (a hidden page gets no frames to count). */
export type FrameMeter = (ms: number) => Promise<number | null>;

/** Counts `requestAnimationFrame` callbacks over `ms`: the page's own meter. */
export const pageFrameMeter: FrameMeter = (ms) =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === "undefined" || typeof document === "undefined" || document.hidden) {
      resolve(null);
      return;
    }
    const times: number[] = [];
    let hidden = false;
    const onHide = () => {
      if (document.hidden) hidden = true;
    };
    document.addEventListener("visibilitychange", onHide);
    const tick = (t: number) => {
      times.push(t);
      const span = t - times[0];
      if (hidden) {
        document.removeEventListener("visibilitychange", onHide);
        resolve(null);
      } else if (span >= ms) {
        document.removeEventListener("visibilitychange", onHide);
        resolve((times.length - 1) / (span / 1000));
      } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

export interface Deps {
  meter: FrameMeter;
  /** waits `ms` (the browser's timer; a test gives one that does not wait) */
  wait: (ms: number) => Promise<void>;
  /** the page has the panel effects on (true) or off (false): applies the current theme with or without them */
  show: (effects: boolean) => void;
  /** the verdict was "off": the words for the card and the line for the log */
  off: (words: { note: string; log: string; baseline: number; after: number }) => void;
  /** called when the page is shown again after a measure was cut short by a hidden page */
  visible: (resume: () => void) => () => void;
}

export type GuardState = "idle" | "baseline" | "settle" | "measure" | "kept" | "off";

/**
 * One guard for the page. `begin(key, what)` starts the sequence for a theme that asks for effects (`key` identifies the file's content and
 * revision: the same key never measures twice, a new one does), `forget()` is for a theme that asks for none. The state is readable for the tests.
 */
export class EffectsGuard {
  state: GuardState = "idle";
  key = "";
  /** the last two rates, frames a second (null until measured) */
  baseline: number | null = null;
  after: number | null = null;
  private run = 0;
  private stopWatching: (() => void) | null = null;

  private deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /** The effects of `key` are known to be off (the verdict was off): the plan is made without them. */
  isOff(key: string): boolean {
    return this.state === "off" && this.key === key;
  }

  /** The effects of `key` are on the page: being measured (after the baseline) or measured and kept. */
  shows(key: string): boolean {
    return this.key === key && (this.state === "settle" || this.state === "measure" || this.state === "kept");
  }

  /** A theme without effects: whatever was running stops, and the next theme with effects is measured from the start. */
  forget(): void {
    this.run += 1;
    this.stopWatching?.();
    this.stopWatching = null;
    this.state = "idle";
    this.key = "";
    this.baseline = null;
    this.after = null;
  }

  /** Measures the effects of the theme `key` unless that was done: the baseline, the effects on, the settling, the measure, the verdict. */
  begin(key: string, what: string): void {
    if (this.key === key && this.state !== "idle") return;
    this.forget();
    this.key = key;
    const mine = this.run;
    void this.sequence(mine, key, what);
  }

  private async sequence(mine: number, key: string, what: string): Promise<void> {
    const current = () => this.run === mine && this.key === key;
    this.deps.show(false);
    this.state = "baseline";
    const baseline = await this.counted(mine, BASELINE_MS);
    if (!current() || baseline === null) return;
    this.baseline = baseline;
    this.deps.show(true);
    this.state = "settle";
    await this.deps.wait(SETTLE_MS);
    if (!current()) return;
    this.state = "measure";
    const after = await this.counted(mine, MEASURE_MS);
    if (!current() || after === null) return;
    this.after = after;
    if (shouldSwitchOff(baseline, after)) {
      this.state = "off";
      this.deps.show(false);
      this.deps.off({ ...offWords(baseline, after, what), baseline, after });
    } else this.state = "kept";
  }

  /**
   * The frames a second over `ms`; a page that is hidden has none to count, so the count waits for the page to be seen and starts again.
   * Null when the sequence was replaced meanwhile.
   */
  private async counted(mine: number, ms: number): Promise<number | null> {
    for (;;) {
      if (this.run !== mine) return null;
      const rate = await this.deps.meter(ms);
      if (this.run !== mine) return null;
      if (rate !== null) return rate;
      await new Promise<void>((resume) => {
        this.stopWatching?.();
        this.stopWatching = this.deps.visible(() => resume());
      });
      this.stopWatching?.();
      this.stopWatching = null;
    }
  }
}
