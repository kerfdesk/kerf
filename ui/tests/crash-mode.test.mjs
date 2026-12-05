// Crash Mode on the page, without a browser: the page's own frame watch (it enters on a sustained stretch of slow frames,
// leaves after a stretch of good ones, never on one heavy frame), the one slow lane that repaints the secondary panels
// together at 15 to 20 frames a second, what the core says and the person's choice, and the store's split between the keys
// of the order path and the keys of the slow panels (checked against the source of the store).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CRASH_HELP,
  FRAME_WINDOW,
  FrameWatch,
  PAGE_ENTER_AFTER_MS,
  PAGE_LEAVE_AFTER_MS,
  PAGE_OK_FRAME_MS,
  PAGE_SLOW_FRAME_MS,
  SLOW_KEYS,
  SLOW_PERIOD_MS,
  applyCoreCrash,
  crashState,
  crashTitle,
  createLane,
  isCrashMode,
  isSlowKey,
  onCrashChange,
  resetCrashMode,
  startFrameWatch,
} from "../src/crashMode.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

afterEach(() => resetCrashMode());

/** frames of `dt` ms from `from`, for `ms` milliseconds; the answers the watch gave */
function frames(watch, from, ms, dt) {
  const said = [];
  for (let t = from; t <= from + ms; t += dt) {
    const answer = watch.frame(t);
    if (answer !== null) said.push([t, answer]);
  }
  return said;
}

test("a page at 60 frames a second never enters, and one heavy frame is not a slow page", () => {
  const watch = new FrameWatch();
  assert.deepEqual(frames(watch, 1_000, 20_000, 16), []);
  // a 400 ms frame in the middle of good ones
  assert.equal(watch.frame(21_400), null);
  assert.deepEqual(frames(watch, 21_416, 5_000, 16), []);
  assert.equal(watch.on, false);
  assert.ok(watch.median() <= 17);
});

test("frames over the slow limit for the whole stretch start the mode, once", () => {
  const watch = new FrameWatch();
  const said = frames(watch, 1_000, 12_000, PAGE_SLOW_FRAME_MS + 20);
  assert.equal(said.length, 1, JSON.stringify(said));
  const [at, on] = said[0];
  assert.equal(on, true);
  // not before the median can be read (half a window of frames) and the stretch has run
  assert.ok(at - 1_000 >= PAGE_ENTER_AFTER_MS, `${at - 1_000} ms`);
  assert.ok(at - 1_000 <= PAGE_ENTER_AFTER_MS + (FRAME_WINDOW / 2 + 2) * 100, `${at - 1_000} ms`);
  assert.equal(watch.on, true);
});

test("it ends only after good frames stayed for the whole time, and a bad frame in between starts the count again", () => {
  const watch = new FrameWatch();
  frames(watch, 1_000, 6_000, 100);
  assert.equal(watch.on, true);
  const good = PAGE_OK_FRAME_MS - 12;
  // 3 s of good frames, a run of slow ones, then good ones again: the count restarted
  assert.deepEqual(frames(watch, 10_000, 3_000, good), []);
  assert.deepEqual(frames(watch, 13_100, 2_000, 100), []);
  const said = frames(watch, 15_200, 9_000, good);
  assert.equal(said.length, 1);
  assert.equal(said[0][1], false);
  assert.ok(said[0][0] - 15_200 >= PAGE_LEAVE_AFTER_MS, `${said[0][0] - 15_200} ms`);
  assert.equal(watch.on, false);
});

test("a hidden tab says nothing about the frames: the gap restarts the window, it never counts as a slow page", () => {
  const watch = new FrameWatch();
  frames(watch, 1_000, 2_000, 100);
  // the tab was hidden for a minute: the frame after it is 60 s late
  assert.equal(watch.frame(63_000), null);
  assert.deepEqual(frames(watch, 63_016, 10_000, 16), []);
  assert.equal(watch.on, false);
  // a clock that stepped back is no frame either
  assert.equal(watch.frame(10), null);
});

test("the lane repaints at most once a period, the first mark at once, and nothing without a mark", () => {
  const clock = { now: 0, timers: [] };
  const timers = {
    now: () => clock.now,
    set: (run, ms) => {
      const timer = { run, at: clock.now + ms };
      clock.timers.push(timer);
      return timer;
    },
    clear: (timer) => (clock.timers = clock.timers.filter((t) => t !== timer)),
  };
  /** advances the clock, running the timers that fall due */
  const advance = (ms) => {
    const end = clock.now + ms;
    for (;;) {
      const next = clock.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      clock.timers = clock.timers.filter((t) => t !== next);
      clock.now = Math.max(clock.now, next.at);
      next.run();
    }
    clock.now = end;
  };
  let flushed = 0;
  const lane = createLane(() => (flushed += 1), SLOW_PERIOD_MS, timers);
  advance(1_000);
  assert.equal(flushed, 0, "nothing marked, nothing painted");
  clock.now = 5_000;
  lane.mark();
  advance(0);
  assert.equal(flushed, 1, "the first mark of a quiet lane is painted at once");
  // a storm of marks: one paint per period, always the last state
  for (let ms = 0; ms < 600; ms += 5) {
    lane.mark();
    advance(5);
  }
  assert.ok(flushed >= 8 && flushed <= 11, `${flushed - 1} paints in 600 ms of marks`);
  const rate = (flushed - 1) / 0.6;
  assert.ok(rate >= 15 && rate <= 20, `${rate.toFixed(1)} frames a second: the promised 15 to 20`);
  // after the last mark one paint more, and then quiet
  advance(500);
  const settled = flushed;
  advance(2_000);
  assert.equal(flushed, settled, "no mark, no paint");
  // cancel drops what waits
  lane.mark();
  assert.equal(lane.pending(), true);
  lane.cancel();
  assert.equal(lane.pending(), false);
  advance(1_000);
  assert.equal(flushed, settled);
});

test("the slow panels are the ones off the order path: nothing of the ticket, the order book's levels, positions, orders or the buttons", () => {
  const store = readFileSync(path.join(UI, "src", "store.ts"), "utf8");
  const snapshot = store.slice(store.indexOf("export interface Snapshot"), store.indexOf("const EXEC_HOTKEYS_KEY"));
  const keys = [...snapshot.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
  for (const key of SLOW_KEYS) assert.ok(keys.includes(key), `${key} is a key of the store's snapshot`);
  // what the order path reads is never held back: the book (its top levels), the state (positions, orders, engines, the buttons), the forms of the ticket, the link and the hello
  for (const key of ["book", "bookAt", "state", "makerForm", "twapForm", "mids", "hello", "link", "markets", "rules", "tab", "execHotkeys", "sessionSeq"]) {
    assert.ok(keys.includes(key), `${key} is a key of the store's snapshot`);
    assert.equal(isSlowKey(key), false, `${key} is on the order path: it keeps its pace`);
  }
  for (const key of SLOW_KEYS) assert.equal(isSlowKey(key), true);
  assert.equal(new Set(SLOW_KEYS).size, SLOW_KEYS.length);
});

test("the store reads the mode where it must: a change of nothing but slow keys renders nothing now, everything else as before", () => {
  const store = readFileSync(path.join(UI, "src", "store.ts"), "utf8");
  // useStore reads what is shown; code outside the panels reads the live snapshot
  assert.match(store, /useSyncExternalStore\(subscribe, \(\) => selector\(shown\)\)/);
  assert.match(store, /export function getSnapshot\(\): Snapshot \{\s*return snapshot;/);
  // every writer of the snapshot refreshes `shown`
  const writers = [...store.matchAll(/^ {2}snapshot = \{/gm)].length;
  const commits = [...store.matchAll(/^ {2}commit\(\);/gm)].length;
  assert.ok(commits >= writers, `${commits} commits for ${writers} writers of the snapshot`);
  // the core's word reaches the mode from both the state and the instant push
  assert.match(store, /applyCoreCrash\(state\.crash_mode\)/);
  assert.match(store, /case "crash":/);
  // the page watches its own frames
  assert.match(store, /startFrameWatch\(\)/);
});

test("the core's word starts and ends the mode, the badge's words say what is slowed, and an older core says nothing", () => {
  const heard = [];
  const stop = onCrashChange(() => heard.push(isCrashMode()));
  assert.equal(isCrashMode(), false);
  applyCoreCrash(undefined);
  applyCoreCrash(null);
  assert.equal(isCrashMode(), false, "an older core sends nothing");
  const view = { on: true, since_ms: 1, rate: 640, baseline: 52, enter_at: 250, override: "auto", slowdown: 4, starts: 1, events: 5 };
  applyCoreCrash(view);
  assert.deepEqual([isCrashMode(), crashState().by, crashState().rate], [true, "core", 640]);
  const title = crashTitle(crashState());
  for (const part of ["tape", "candles", "heavy effects", "no order is delayed", "CANCEL ALL / FLATTEN ALL", "640 market events a second", "baseline of 52"]) assert.ok(title.includes(part), `${part}: ${title}`);
  assert.ok(CRASH_HELP.includes("order ticket"));
  // the same state again does not call the listeners twice
  const before = heard.length;
  applyCoreCrash({ ...view });
  assert.equal(heard.length, before);
  applyCoreCrash({ ...view, on: false, rate: 40 });
  assert.equal(isCrashMode(), false);
  assert.deepEqual(heard, [true, false], "heard once when it started, once when it ended");
  stop();
});

test("Always off: the core says so, and no storm starts the mode, whatever the page's own frames say", () => {
  const off = { on: false, since_ms: null, rate: 900, baseline: 50, enter_at: 250, override: "off", slowdown: 4, starts: 0, events: 9 };
  applyCoreCrash(off);
  assert.equal(crashState().override, "off");
  assert.equal(isCrashMode(), false);
  // a core that still said `on` with the override off (an old reading in flight) does not start it either
  applyCoreCrash({ ...off, on: true });
  assert.equal(isCrashMode(), false, "the person's choice wins");
  applyCoreCrash({ ...off, override: "auto", on: false });
  assert.equal(crashState().override, "auto");
});

test("the page's frame watch starts the mode by itself, says so, and joins the core's word", () => {
  const saved = { raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  let step = null;
  globalThis.requestAnimationFrame = (run) => {
    step = run;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};
  try {
    const stop = startFrameWatch();
    const frame = (t) => step(t);
    let t = 1_000;
    for (; t < 4_500; t += 16) frame(t);
    assert.equal(isCrashMode(), false, "good frames: nothing");
    for (; t < 12_000; t += 100) frame(t);
    assert.equal(isCrashMode(), true, "slow frames for a stretch: the page's own mode");
    assert.equal(crashState().by, "page");
    assert.ok(crashState().frameMs >= 90);
    assert.ok(crashTitle(crashState()).includes("This page's frames take"));
    // the core agrees: both
    applyCoreCrash({ on: true, since_ms: 1, rate: 700, baseline: 60, enter_at: 250, override: "auto", slowdown: 4, starts: 1, events: 3 });
    assert.equal(crashState().by, "both");
    // the person turns it off: the page's own judgement ends with it
    applyCoreCrash({ on: false, since_ms: null, rate: 700, baseline: 60, enter_at: 250, override: "off", slowdown: 4, starts: 1, events: 3 });
    assert.equal(isCrashMode(), false);
    for (let n = 0; n < 200; n += 1, t += 100) frame(t);
    assert.equal(isCrashMode(), false, "no frame watch while it is off");
    stop();
  } finally {
    globalThis.requestAnimationFrame = saved.raf;
    globalThis.cancelAnimationFrame = saved.cancel;
  }
});
