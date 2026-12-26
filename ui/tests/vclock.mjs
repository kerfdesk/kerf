// A clock of the page's own that a test moves by hand, for recording movement frame by frame (owner 21.12: "if real time drops frames,
// record with stepped virtual time, so that WAAPI/CSS animations and rAF both step"). Put into a page before its scripts
// (`installClock`), it runs on real time until `hold()`: then the page's timers, its animation frames, performance.now() and Date stand
// still, and each `step(ms)` moves them all by `ms` - the timers due in the step in their order, the frames once, and every CSS animation,
// CSS transition and Web Animation of the document set to the same moment (held, its time set by hand, finished when it is over). A
// screenshot after each step is one frame of a film at an exact rate, however long the screenshot takes.

export const VCLOCK = String.raw`(() => {
  if (window.__vclock) return;
  const realNow = performance.now.bind(performance);
  const RealDate = Date;
  const realDateNow = RealDate.now;
  const realSetTimeout = window.setTimeout.bind(window);
  const realRaf = window.requestAnimationFrame.bind(window);
  const p0 = realNow();
  const d0 = realDateNow();
  let held = false;
  let v = 0;
  const now = () => (held ? v : realNow() - p0);
  performance.now = () => p0 + now();
  class VDate extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(d0 + now());
      else super(...a);
    }
    static now() {
      return d0 + now();
    }
  }
  window.Date = VDate;
  const timers = new Map();
  let tid = 0;
  window.setTimeout = (fn, ms = 0, ...args) => {
    tid += 1;
    timers.set(tid, { at: now() + Math.max(0, Number(ms) || 0), fn, args, every: 0 });
    return tid;
  };
  window.setInterval = (fn, ms = 0, ...args) => {
    tid += 1;
    const every = Math.max(1, Number(ms) || 0);
    timers.set(tid, { at: now() + every, fn, args, every });
    return tid;
  };
  window.clearTimeout = window.clearInterval = (id) => void timers.delete(id);
  const fire = (until) => {
    for (let guard = 0; guard < 100000; guard += 1) {
      let next = null;
      for (const entry of timers) if (entry[1].at <= until && (next === null || entry[1].at < next[1].at)) next = entry;
      if (next === null) return;
      const [id, t] = next;
      if (held) v = Math.max(v, t.at);
      if (t.every) t.at += t.every;
      else timers.delete(id);
      try {
        typeof t.fn === "function" ? t.fn(...t.args) : (0, eval)(String(t.fn));
      } catch (e) {
        console.error(e);
      }
    }
  };
  let frames = new Map();
  let fid = 0;
  window.requestAnimationFrame = (cb) => {
    fid += 1;
    frames.set(fid, cb);
    return fid;
  };
  window.cancelAnimationFrame = (id) => void frames.delete(id);
  const runFrames = () => {
    const list = frames;
    frames = new Map();
    const t = performance.now();
    for (const cb of list.values())
      try {
        cb(t);
      } catch (e) {
        console.error(e);
      }
  };
  // on real time: the timers and the frames of the page run from the browser's own
  const pump = () => {
    if (held) return;
    fire(now());
    realSetTimeout(pump, 2);
  };
  pump();
  const loop = () => {
    if (held) return;
    runFrames();
    realRaf(loop);
  };
  realRaf(loop);
  const starts = new WeakMap();
  const sync = () => {
    for (const a of document.getAnimations()) {
      if (!starts.has(a)) starts.set(a, v - (Number(a.currentTime) || 0));
      if (a.playState !== "paused") a.pause();
      const t = timing(a);
      const at = v - starts.get(a);
      if (Number.isFinite(t) && at >= t) {
        try {
          a.finish();
        } catch {
          a.currentTime = t;
        }
      } else a.currentTime = Math.max(0, at);
    }
  };
  const timing = (a) => {
    const c = a.effect?.getComputedTiming?.();
    return c ? c.endTime : Infinity;
  };
  window.__vclock = {
    hold() {
      if (held) return v;
      v = realNow() - p0;
      held = true;
      sync();
      return v;
    },
    step(ms) {
      const until = v + ms;
      fire(until);
      v = until;
      sync();
      runFrames();
      sync();
      return v;
    },
    // The same step, for a page whose timers set off work in microtasks: a React render of an external store (useSyncExternalStore renders in a
    // microtask), its layout effects and the Web Animations and CSS transitions they start. step() runs none of that before it sets the
    // animations' times, so such an animation is first seen one step late and its first frame is drawn twice (the slide of the calm book, its
    // bars, a pulse); stepAsync lets the microtasks run first, so it starts at the moment of its step. Resolves with the clock.
    async stepAsync(ms) {
      const until = v + ms;
      fire(until);
      v = until;
      for (let i = 0; i < 4; i += 1) await null;
      sync();
      runFrames();
      for (let i = 0; i < 4; i += 1) await null;
      sync();
      return v;
    },
    // What the step set off in tasks of its own (React's scheduler posts messages, and a message does not wait for this clock) runs, and the
    // animations it started are taken onto the clock. Without it such an animation ran on real time until the next step: a slow machine then
    // sampled it a few ms old and saw the same place again one frame later, or a jump.
    async settle() {
      for (let i = 0; i < 3; i += 1) {
        await new Promise((done) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            done();
          };
          channel.port2.postMessage(0);
        });
        sync();
      }
      return v;
    },
    now,
  };
})();`;

/** Puts the clock into every page the browser opens from now on (before the page's own scripts). */
export async function installClock(page) {
  await page.cdp("Page.enable");
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: VCLOCK });
}

/**
 * Records `frames` frames, `1000 / fps` ms of the page's clock apart, as PNG files in `dir` (frame-00000.png ...), cut to `clip` (CSS px).
 * `sample(k)`, when given, runs in the page after each step and its value is kept with the frame. Returns the samples.
 */
export async function recordFrames(page, { frames, fps = 60, clip = null, dir, sample = null, writeFile }) {
  await page.evaluate(() => window.__vclock.hold());
  const out = [];
  for (let k = 0; k < frames; k += 1) {
    await page.evaluate((ms) => {
      window.__vclock.step(ms);
      return window.__vclock.settle();
    }, 1000 / fps);
    if (sample) out.push(await page.evaluate(sample, k));
    const shot = await page.cdp("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    await writeFile(`${dir}/frame-${String(k).padStart(5, "0")}.png`, Buffer.from(shot.data, "base64"));
  }
  return out;
}
