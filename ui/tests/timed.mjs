// What a browser test (or a node test) may say about time. Not a test file itself. Docs: docs/testing.md, "Timed tests".
//
// A test that compares a measured time with a constant says as much about the machine as about the page, and on a hot or busy one it fails without
// the product being any worse. Three kinds of test use a clock, and each has one rule:
//   - a number the project states (a frame rate, "the palette opens in under 50 ms", "the button leaves the page in under 50 ms"): the constant stays
//     as it is and is enforced where the timing can be trusted - the gate machine sets KERF_TIMED_TESTS=1 (`gate`). Anywhere else the test holds
//     the same page to a limit measured in the same page a moment before (`slowness`, `idleFps`): it still fails when the page got slow, and not when
//     the machine is. The measured numbers are printed either way;
//   - a logic test that only uses time as a deadline (the ticket asks anyway three seconds after the markets were listed): the page's clock is the
//     test's own (`installVirtualClock`), moved by hand;
//   - a fuse against a hang (a wait that gives up): `fuse` scales it by KERF_TEST_FUSE_SCALE (a number of at least 1, default 1), so one variable
//     moves them all.

/** The machine vouches for its timing (KERF_TIMED_TESTS=1): the Linux test machine of the gate sets it. */
export const gate = process.env.KERF_TIMED_TESTS === "1" || /^true$/i.test(process.env.KERF_TIMED_TESTS ?? "");

/** The multiplier of every fuse. */
export const fuseScale = (() => {
  const value = Number.parseFloat(process.env.KERF_TEST_FUSE_SCALE ?? "");
  return Number.isFinite(value) && value >= 1 ? value : 1;
})();

/** A fuse against a hang, in ms, scaled. */
export const fuse = (ms) => Math.round(ms * fuseScale);

/**
 * A fixed piece of CPU-bound work in the shape of what a page does all day (a Map, an array, integer and float arithmetic), as source: the same
 * code runs in Node and in the page. Returns the fastest of `runs` runs, in ms - a pause of the machine in the middle of one run does not count, a
 * machine that is slow all the time does.
 */
export const probeSource = (runs) => `(() => {
  const once = () => {
    let seed = 0x9e3779b9 | 0;
    const map = new Map();
    const rows = [];
    for (let i = 0; i < 200000; i += 1) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const key = seed & 0x3fff;
      map.set(key, (map.get(key) ?? 0) + ((seed >>> 0) % 1000) * 0.001);
      if (i % 7 === 0) rows.push(map.get(key));
    }
    return rows.length + map.size;
  };
  let best = Infinity;
  for (let run = 0; run < ${runs}; run += 1) {
    const started = performance.now();
    once();
    best = Math.min(best, performance.now() - started);
  }
  return best;
})()`;

/**
 * The probe on the gate machine, in Node and in the page's Chrome: a little under the fastest of 40 times 9 runs seen on the Linux test machine
 * while it was running other work at a load of 35 on its 12 threads (Node 20.3 ms, Chrome 14.1 ms); a quiet machine does better, and a reference
 * that is too small only makes the relative limits more lenient, never stricter.
 */
const PROBE_GATE_MS = { node: 10, page: 8 };

/** How much slower than the gate machine this Node process runs just now: at least 1. */
export const slownessNode = () => Math.max(1, (0, eval)(probeSource(9)) / PROBE_GATE_MS.node);

/** How much slower than the gate machine `page` runs just now: at least 1. */
export const slownessOf = async (page) => Math.max(1, (await page.evaluate(probeSource(9))) / PROBE_GATE_MS.page);

/**
 * The limit a test holds a measured time to: exactly `limit` on the gate machine, `limit` times how much slower than it the machine is
 * (`slow`, from `slownessOf` / `slownessNode`) anywhere else. The test passes the slower of the factor before and after what it measured.
 */
export const allowed = (limit, slow) => (gate ? limit : limit * slow);

/** The floor (frames a second, calls a second) a test holds a measured rate to: exactly `limit` on the gate machine, `limit` divided by how much slower than it the machine is anywhere else. */
export const floorFor = (limit, slow) => (gate ? limit : limit / slow);

/** The line a test prints beside its numbers: which rule judged them. */
export const modeLine = (slow) => (gate ? "gate machine: the stated limit" : `relative: the stated limit x ${slow.toFixed(1)} (this machine's slowness, probed in the same page or process)`);

/**
 * The page counts the frames it is given for `ms` with nothing happening to it (what a frame rate means on this machine just now, at most the
 * display's own): the number a drag's frame rate is held against when the machine does not vouch for its timing.
 */
export async function idleFps(page, ms = 1_000) {
  return page.evaluate(
    (span) =>
      new Promise((resolve) => {
        const frames = [];
        const tick = (t) => {
          frames.push(t);
          if (t - frames[0] < span) requestAnimationFrame(tick);
          else resolve((frames.length - 1) / ((frames[frames.length - 1] - frames[0]) / 1000));
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );
}

/**
 * The frame rate a test of a stated floor (`floor` frames a second, the number the project states) asks for: the floor itself on the gate machine;
 * anywhere else the same share of what the idle page manages just now (`idle`, from `idleFps`) as the floor is of the display's 60 - so that a
 * machine that gives an idle page 30 frames a second is asked for 20 under the drag, and a chart that fell behind its own idle rate still fails.
 */
export const wantedFps = (floor, idle) => (gate ? floor : Math.min(floor, (floor / 60) * idle));

/**
 * The source of a script that gives the page a clock of its own for `performance.now()`, run on every new document before the page's own scripts.
 * It runs with the real clock until a test freezes it: `window.__vclock.freeze()` holds `performance.now()` where it is, `advance(ms)` moves it,
 * `thaw()` lets it run again from there (never back). What the page measures against its clock is then what the test says has passed, not what
 * a hot machine made of the real seconds in between.
 */
export const VIRTUAL_CLOCK_SOURCE = `(() => {
  const real = performance.now.bind(performance);
  let skew = 0;
  let held = null;
  const now = () => (held === null ? real() + skew : held);
  performance.now = now;
  window.__vclock = {
    now,
    freeze() { if (held === null) held = real() + skew; return held; },
    advance(ms) { if (held === null) skew += ms; else held += ms; return now(); },
    thaw() { if (held !== null) { skew = held - real(); held = null; } return now(); },
    get frozen() { return held !== null; },
  };
})();`;

/** Gives every document `page` opens from now on the clock above. Resolves with a function that takes it away again. */
export async function installVirtualClock(page) {
  const { identifier } = await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: VIRTUAL_CLOCK_SOURCE });
  return () => page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}
