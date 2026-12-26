// Movement as the layouts draw it (owner 21.12), in a real browser: five seconds of Orders in flight filmed at 60 frames a second on the
// page's own stepped clock (tests/vclock.mjs: the timers, the animation frames and every CSS and Web Animation step together, so a slow
// screenshot never drops a frame). Every comet in the air moves in every frame, by no more than twice the middle of the steps around it
// (no jump), turns with its curve, and is gone 2.7 s after it left; the tape stands from the left while its fills fit and, in a window too
// narrow for them, runs as a ring the same distance every frame, never empty, and stops under the
// pointer; and of the frames where something moves the film has no more than 0.5 % that ffmpeg's mpdecimate takes for repeats (when
// ffmpeg is there).
// With Reduce motion (Setup, Workspace) or the system's reduced motion nothing moves on Bots: no comet, no running animation, no animation
// frames beyond a still page's, the tape a list, the empty lane's dots standing.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one. KERF_SHOTS=<folder> keeps the film.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { installClock, recordFrames } from "./vclock.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("anim-smooth");
  await installClock(desk.page);
});
after(async () => {
  await desk?.stop();
});

const FPS = 60;
const ffmpeg = spawnSync("ffmpeg", ["-hide_banner", "-version"], { encoding: "utf8" }).status === 0;

/** each comet's place, its flight's time and angle, and the tape's first chip, in one frame */
function sample() {
  const ids = (window.__cometIds ??= new WeakMap());
  window.__cometNext ??= 0;
  const comets = [...document.querySelectorAll("[data-comet]")].map((el) => {
    if (!ids.has(el)) ids.set(el, (window.__cometNext += 1));
    const r = el.getBoundingClientRect();
    const flight = el.getAnimations().find((a) => a.effect?.getKeyframes().some((k) => k.transform));
    return { id: ids.get(el), x: r.left + r.width / 2, y: r.top + r.height / 2, t: Number(flight?.currentTime ?? NaN), m: getComputedStyle(el).transform };
  });
  // the tape's chips and copies on the strip (a running tape is a ring: a chip's copy comes on after the line's end)
  const strip = document.querySelector('[data-flight-tape="moving"]');
  const view = strip?.clientWidth ?? 0;
  const tape = [...document.querySelectorAll("[data-tape-chip],[data-tape-copy]")]
    .filter((el) => el.style.opacity === "1")
    .map((el) => ({ key: el.dataset.tapeChip ?? el.dataset.tapeCopy, x: new DOMMatrix(getComputedStyle(el).transform).m41, w: el.offsetWidth }))
    .filter((c) => c.x < view && c.x + c.w > 0);
  const all = [...document.querySelectorAll("[data-tape-chip],[data-tape-copy]")].map((el) => (el.dataset.tapeChip ? "" : "c") + (el.dataset.tapeChip ?? el.dataset.tapeCopy).slice(-4) + ":" + el.style.opacity + ":" + Math.round(new DOMMatrix(getComputedStyle(el).transform).m41));
  return { comets, tape, mode: strip?.dataset.tapeMode ?? "", speed: strip?.dataset.tapeSpeed ?? "", all };
}

test("Orders in flight on a stepped clock: every comet moves in every frame of its flight without a jump, the tape runs evenly, the film has no repeated frames", { skip, timeout: 300_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1&flow=3", frozen: false });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.page.click(() => document.querySelector("[data-bots-view='flight']"));
  // the page opens where the most orders are at work; the film wants the market with fills on its tape
  await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the book with the bots' orders" });
  await desk.page.click(() => [...document.querySelectorAll("[data-orders-in-flight] [role='radio']")].find((b) => b.textContent.trim() === "SOL"));
  await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0 && document.querySelector('[data-flight-tape="moving"]') !== null, { what: "the book with the bots' orders and the tape in motion" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bots-page]").dataset.motion), "on");
  // the pointer away from the tape: it runs
  await desk.page.mouse("mouseMoved", 700, 120);
  const dir = process.env.KERF_SHOTS ? path.join(path.resolve(process.env.KERF_SHOTS), "anim-smooth") : mkdtempSync(path.join(tmpdir(), "kerf-anim-"));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const box = await desk.page.evaluate(() => {
    const r = document.querySelector("[data-orders-in-flight]").getBoundingClientRect();
    return { x: 0, y: Math.max(0, Math.floor(r.top) - 8), width: 1440, height: Math.min(900 - Math.max(0, Math.floor(r.top) - 8), Math.ceil(r.height) + 16) };
  });
  const frames = await recordFrames(desk.page, { frames: 5 * FPS, fps: FPS, clip: box, dir, sample, writeFile: writeFileSync });

  // the comets: in the air from 0 to 2.3 s of their flight; each frame of it moves, and no step is more than twice the middle of the 7 around it
  const paths = new Map();
  frames.forEach((f, k) => {
    for (const c of f.comets) {
      if (!(c.t > 0 && c.t < 2_300)) continue;
      if (!paths.has(c.id)) paths.set(c.id, []);
      paths.get(c.id).push({ k, x: c.x, y: c.y, t: c.t, m: c.m });
    }
  });
  const whole = [...paths.values()].filter((p) => p.length >= 20);
  assert.ok(whole.length >= 3, `at least three comets crossed in five seconds: ${paths.size} seen, ${whole.length} long enough`);
  for (const p of whole) {
    for (let i = 1; i < p.length; i += 1) assert.equal(p[i].k, p[i - 1].k + 1, "a comet in the air is in every frame");
    const steps = p.slice(1).map((s, i) => Math.hypot(s.x - p[i].x, s.y - p[i].y));
    // the least step is the last one, where the easing lands: 0.000034 of the flight's length on this clock, so 0.01 px held only for a
    // flight over 294 px. The book now has the levels its panel has room for (owner 23.12) and a flight can be shorter: the bound goes with
    // the length, and a comet that stands still (0) fails as before
    const length = steps.reduce((sum, s) => sum + s, 0);
    assert.ok(Math.min(...steps) > Math.max(0.002, length * 0.00002), `a comet moves in every frame of its flight: the least step is ${Math.min(...steps).toFixed(4)} px of ${length.toFixed(0)} px`);
    steps.forEach((s, i) => {
      const around = steps.slice(Math.max(0, i - 3), i + 4).sort((a, b) => a - b);
      const middle = around[Math.floor(around.length / 2)];
      assert.ok(s <= 2 * middle + 0.05, `no jump: step ${i} of a comet is ${s.toFixed(2)} px against ${middle.toFixed(2)} around it`);
    });
    // its time moves by one frame each frame
    const dt = p.slice(1).map((s, i) => s.t - p[i].t);
    assert.ok(dt.every((d) => Math.abs(d - 1000 / FPS) < 0.5), "the flight's clock steps by a frame");
    // the bar turns with the curve: its turn at the start and at the landing differ
    assert.notEqual(p[0].m, p.at(-1).m, "the bar is turned by the curve");
  }
  // the tape (owner 21.12): the sandbox's few fills on the market fit in the strip, so it stands from the left edge, never empty; a new fill
  // slides in from the left (a chip moves right, by no more than a step of the 280 ms slide), none ever moves left
  assert.ok(frames.every((f) => f.mode === "stand"), `the tape stands while its fills fit: ${[...new Set(frames.map((f) => f.mode))]}`);
  const strip = await desk.page.evaluate(() => document.querySelector('[data-flight-tape="moving"]').clientWidth);
  for (let k = 0; k < frames.length; k += 1) {
    assert.ok(frames[k].tape.length > 0, `frame ${k}: a fill on the tape`);
    assert.ok(Math.min(...frames[k].tape.map((c) => c.x)) <= 1, `frame ${k}: the fills sit from the left edge`);
    if (k === 0) continue;
    for (const a of frames[k - 1].tape) {
      const b = frames[k].tape.find((c) => c.key === a.key);
      // the first frame of a slide is its largest step: 1 - (1 - 16.7 / 280)^3 = 17 % of the room it makes (two fills at once: two chips),
      // never a strip's width at once
      if (b) assert.ok(b.x - a.x >= -1e-6 && b.x - a.x <= 0.18 * strip, `frame ${k}: ${a.key} moved ${(b.x - a.x).toFixed(2)} px`);
    }
  }

  // the film: repeated frames by ffmpeg's mpdecimate, at most 0.5 % (the view takes the window's height, which may be odd: the frames are padded to even for yuv420p)
  if (ffmpeg) {
    const film = path.join(dir, "orders-in-flight-5s.mp4");
    const made = spawnSync("ffmpeg", ["-hide_banner", "-y", "-framerate", String(FPS), "-i", path.join(dir, "frame-%05d.png"), "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", film], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr.slice(-400));
    const check = spawnSync("ffmpeg", ["-hide_banner", "-i", film, "-vf", "mpdecimate", "-loglevel", "debug", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const drops = (check.stderr.match(/\bdrop pts:/g) ?? []).length;
    const keeps = (check.stderr.match(/\bkeep(?: \(first\))? pts:/g) ?? []).length;
    assert.ok(drops + keeps >= frames.length - 1, `mpdecimate saw the film: ${drops} + ${keeps}`);
    // a repeat counts where something moves: a comet in the air or fading where it landed, the tape sliding; with the tape standing
    // between flights the page is still and its frames are alike (owner 21.12: counted, not a fault)
    const dropped = [...check.stderr.matchAll(/\bdrop pts:\S+ pts_time:([\d.]+)/g)].map((m) => Math.round(Number(m[1]) * FPS));
    const moving = (k) =>
      frames[k].comets.some((c) => c.t > 0 && c.t < 2_700) ||
      (k > 0 && frames[k].tape.some((c) => frames[k - 1].tape.some((a) => a.key === c.key && Math.abs(a.x - c.x) > 1e-3)));
    const inMotion = frames.map((_, k) => k).filter(moving).length;
    const bad = dropped.filter((k) => k < frames.length && moving(k));
    assert.ok(inMotion > FPS, `frames with movement: ${inMotion}`);
    // what moved in a repeated frame, for the reader of a failure: each comet's time and how far it and the tape went since the frame before
    const seen = bad.slice(0, 4).map((k) => ({
      k,
      comets: frames[k].comets.map((c) => {
        const was = frames[k - 1]?.comets.find((a) => a.id === c.id);
        return [Math.round(c.t), was ? Number(Math.hypot(c.x - was.x, c.y - was.y).toFixed(3)) : null];
      }),
      tape: Number(Math.max(0, ...frames[k].tape.map((c) => Math.abs((frames[k - 1]?.tape.find((a) => a.key === c.key)?.x ?? c.x) - c.x))).toFixed(3)),
    }));
    assert.ok(bad.length / inMotion <= 0.005, `repeated frames where something moves: ${bad.length} of ${inMotion} (${bad.slice(0, 8)}); in all ${drops} of ${drops + keeps}; ${JSON.stringify(seen)}`);
  }

  // a narrower window, where the same fills are wider than the strip: the tape runs as a ring, every chip on it by the same distance every
  // frame, and the strip is never empty (a chip's copy comes on after the line's end)
  const fit = await desk.page.evaluate(() => {
    const strip = document.querySelector('[data-flight-tape="moving"]');
    const chips = [...strip.querySelectorAll("[data-tape-chip]")].map((c) => c.offsetWidth);
    return { strip: strip.clientWidth, chip: Math.max(...chips) };
  });
  const narrow = Math.max(640, Math.round(1440 - (fit.strip - 1.6 * fit.chip)));
  await desk.page.viewport(narrow, 900);
  const after = await desk.page.evaluate(() => { const strip = document.querySelector('[data-flight-tape]'); return { strip: strip?.clientWidth, kind: strip?.dataset.flightTape, chips: [...(strip?.querySelectorAll("[data-tape-chip]") ?? [])].map((c) => c.offsetWidth), inner: innerWidth }; });
  // the page's clock is held since the film: it is stepped until the strip, now too narrow for its fills, runs
  let ran = false;
  for (let i = 0; i < 20 && !ran; i += 1) ran = (await recordFrames(desk.page, { frames: 10, fps: FPS, dir, sample, writeFile: () => {} })).at(-1).mode === "run";
  assert.ok(ran, `a running tape at ${narrow} px (${JSON.stringify({ fit, after })})`);
  await desk.page.mouse("mouseMoved", 10, 10);
  const ring = await recordFrames(desk.page, { frames: 3 * FPS, fps: FPS, dir, sample, writeFile: () => {} });
  const runs = [];
  const why = [];
  for (let k = 1; k < ring.length; k += 1) {
    assert.ok(ring[k].tape.length > 0, `frame ${k} at ${narrow} px: a fill on the tape; ${JSON.stringify(ring.slice(Math.max(0, k - 4), k + 1).map((f) => [f.mode, f.all]))}`);
    // the ring's speed is its length over 38 s: a fill that joins or leaves makes it a little faster or slower, never a jump; evenly at one speed
    if (ring[k - 1].mode !== "run" || ring[k].mode !== "run" || ring[k - 1].speed !== ring[k].speed || (k > 1 && ring[k - 2].speed !== ring[k - 1].speed)) continue;
    for (const a of ring[k - 1].tape) {
      const b = ring[k].tape.find((c) => c.key === a.key && Math.abs(a.x - c.x) < 20);
      if (b) {
        runs.push(a.x - b.x);
        why.push([k, ring[k].speed, +(a.x - b.x).toFixed(3)]);
      }
    }
  }
  assert.ok(runs.length > FPS, `the tape was followed: ${runs.length} steps`);
  const mean = runs.reduce((sum, v) => sum + v, 0) / runs.length;
  assert.ok(mean > 0.2, `the tape runs: ${mean.toFixed(3)} px a frame`);
  // each step is the ring's speed of that frame (px a second over 60)
  const off = why.filter(([, v, d]) => Math.abs(d - Number(v) / FPS) >= 0.02);
  assert.deepEqual(off, [], `evenly at its speed: ${runs.length} steps, speeds ${JSON.stringify([...new Set(ring.map((f) => f.speed))])}`);

  // a pointer over the tape stops it
  const tape = await desk.page.evaluate(() => {
    // in the narrow window the strip may be below the fold
    document.querySelector('[data-flight-tape="moving"]').scrollIntoView({ block: "center" });
    const r = document.querySelector('[data-flight-tape="moving"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await desk.page.mouse("mouseMoved", tape.x, tape.y);
  const held = await recordFrames(desk.page, { frames: 20, fps: FPS, dir, sample, writeFile: () => {} });
  const still = [];
  for (let k = 1; k < held.length; k += 1)
    for (const a of held[k - 1].tape) {
      const b = held[k].tape.find((c) => c.key === a.key && Math.abs(a.x - c.x) < 20);
      if (b) still.push(a.x - b.x);
    }
  assert.ok(still.length > 5 && still.every((d) => Math.abs(d) < 1e-6), `the pointer stops the tape: ${JSON.stringify(still.slice(0, 5))}`);
  if (!process.env.KERF_SHOTS) rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(desk.page.errors, [], "no console error");
});

/** Frames asked for by callers a still page of the desk does not have (`base`: Review, where nothing moves; the desk's own meters run there too). */
const beyond = (seen, base) => Object.entries(seen.callers).filter(([at]) => !(at in base.callers)).reduce((n, [, k]) => n + k, 0);

/** For two seconds: animation frames the page asked for, comets that took off, and the Web Animations and CSS ones that ran. */
async function stillness(page) {
  return page.evaluate(async () => {
    let frames = 0;
    const raf = window.requestAnimationFrame;
    const who = (window.__rafWho = new Map());
    window.requestAnimationFrame = (f) => {
      frames += 1;
      const at = (new Error().stack ?? "").split("\n").slice(2, 4).map((l) => l.trim().replace(/https?:\/\/[^/]+\//, "")).join(" < ");
      who.set(at, (who.get(at) ?? 0) + 1);
      return raf.call(window, f);
    };
    let comets = 0;
    const seen = new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) if (n instanceof Element && (n.matches("[data-comet]") || n.querySelector("[data-comet]"))) comets += 1;
    });
    seen.observe(document.body, { childList: true, subtree: true });
    let running = 0;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      running = Math.max(running, document.getAnimations().filter((a) => a.playState === "running" && (a.effect?.getComputedTiming().duration ?? 0) > 1).length);
    }
    seen.disconnect();
    window.requestAnimationFrame = raf;
    const page = document.querySelector("[data-bots-page]");
    const callers = Object.fromEntries(window.__rafWho);
    const top = JSON.stringify([...window.__rafWho].sort((a, b) => b[1] - a[1]).slice(0, 3));
    return { callers, top, frames, comets, running, motion: page?.dataset.motion, reduce: document.documentElement.dataset.reduceMotion ?? "", tape: document.querySelector("[data-flight-tape]")?.dataset.flightTape ?? "" };
  });
}

const REDUCED = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true }, motion: { v: 1, reduce: true } } }) };

for (const [how, prefs, system] of [
  ["Setup's Reduce motion", REDUCED, false],
  ["the system's reduced motion", {}, true],
])
  test(`with ${how}, nothing moves on Bots: no comet, no running animation, no animation frames, the tape and the empty lane stand still`, { skip, timeout: 120_000 }, async () => {
    await desk.page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: system ? "reduce" : "no-preference" }] });
    try {
      await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1&flow=3", frozen: false, prefs });
      await desk.key("F8", { windowsVirtualKeyCode: 119 });
      await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
      // the desk counts its frames on every page (Crash Mode's meter, src/crashMode.ts; and the theme's, once, for 5 s after it opens): meters,
      // not movement. What a still page asks for (Review) is the base; Bots asks for nothing beyond it
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
      await desk.page.waitFor(() => document.querySelector("[data-desk-review]") !== null, { what: "REVIEW" });
      const base = await stillness(desk.page);
      await desk.key("F8", { windowsVirtualKeyCode: 119 });
      await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode again" });
      const lanes = await stillness(desk.page);
      assert.equal(lanes.motion, "off", "the Motion switch is off");
      assert.equal(lanes.reduce, "on");
      assert.equal(lanes.running, 0, "no animation runs on the lanes");
      assert.ok(beyond(lanes, base) <= 2, `the lanes ask for no animation frames (${beyond(lanes, base)} in 2 s beyond a still page: ${lanes.top})`);
      await desk.page.click(() => document.querySelector("[data-bots-view='flight']"));
      await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the book with the bots' orders" });
      const flight = await stillness(desk.page);
      assert.equal(flight.comets, 0, "no comet takes off");
      assert.equal(flight.running, 0, "no animation runs in Orders in flight");
      assert.ok(beyond(flight, base) <= 2, `Orders in flight asks for no animation frames (${beyond(flight, base)} in 2 s beyond a still page: ${flight.top})`);
      assert.ok(flight.tape === "still" || flight.tape === "", `the tape stands as a list (${flight.tape})`);
      // the empty screen is the four cards of Connect a bot: nothing moves on it, and the dot of "Waiting for your bot" stands
      await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=", frozen: false, prefs });
      await desk.key("F8", { windowsVirtualKeyCode: 119 });
      await desk.page.waitFor(() => document.querySelector("[data-bots-empty] [data-connect-press='code']") !== null, { what: "the empty Bots screen" });
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const empty = await stillness(desk.page);
      assert.equal(empty.running, 0, "nothing moves on the empty screen");
      await desk.page.click(() => document.querySelector("[data-bots-empty] [data-connect-press='code']"));
      await desk.page.waitFor(() => document.querySelector("[data-connect-state='waiting'] [data-connect-dot]") !== null, { what: "Waiting for your bot" });
      const waiting = await stillness(desk.page);
      assert.equal(waiting.running, 0, "the waiting dot stands");
      const dot = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-connect-dot]")).opacity);
      assert.ok(Number(dot) > 0.9, `the dot is seen, standing (${dot})`);
    } finally {
      await desk.page.cdp("Emulation.setEmulatedMedia", { features: [] });
    }
  });
