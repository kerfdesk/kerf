// The panel effects of a theme on the page, in headless Chrome on the simulated core: `[panels] opacity` makes the panels' background translucent over
// the picture behind the desk and `[background] blur_px` blurs that picture behind them (the stylesheet draws exactly the panels that have a
// background of their own), neither is there unless the file sets them, and the frame-rate guard (src/theme/effectsGuard.ts) really counts the page's
// frames: a page that keeps its rate keeps the effects, one that loses it once they are on gets them taken off with a line in the Appearance card.
//
// The machine's own frame rate would make this test as unsteady as the machine, so the page's `requestAnimationFrame` is wrapped (before the theme
// arrives) to hand the guard's meter a clock of the test's own: the frames still come at the browser's rate, and what the meter reads as the time
// between two of them is `window.__frameMs`. 16.7 is a desk at 60 frames a second, 50 one at 20.
// At 1366x768 and 1920x1080. KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge; skipped without one.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-theme-effects");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const SETUP = "[data-overlay] .modal";
const FRAME = "section.panel[data-ws-frame]";

async function openDesk(width, height, workspace = "clean") {
  await desk.open({ width, height, labs: false, workspace: true, prefs: workspacePrefs(workspace) });
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  // the meter of the guard reads this clock: 16.7 ms a frame until a test says otherwise; a style puts a picture behind the desk (the core's own route has none here)
  await desk.page.evaluate(() => {
    window.__frameMs = 16.7;
    window.__frameOnEffects = null;
    const real = window.requestAnimationFrame.bind(window);
    // every callback of one frame is given the same time, and the time moves by __frameMs from one frame to the next
    let seen = -1;
    let t = 0;
    window.requestAnimationFrame = (callback) =>
      real((stamp) => {
        if (stamp !== seen) {
          seen = stamp;
          t += window.__frameMs;
        }
        callback(t);
      });
    // the moment the effects go on, the page gets slower, if the test asked for it
    new MutationObserver(() => {
      if (document.documentElement.hasAttribute("data-panel-opacity") && window.__frameOnEffects) window.__frameMs = window.__frameOnEffects;
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-panel-opacity"] });
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 270;
    const ctx = canvas.getContext("2d");
    const stripes = ["#c2410c", "#0e7490", "#7c3aed", "#15803d", "#be123c", "#ca8a04"];
    stripes.forEach((color, i) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, (i * canvas.height) / stripes.length, canvas.width, canvas.height / stripes.length);
    });
    ctx.fillStyle = "#fafbfc";
    for (let x = 0; x < canvas.width; x += 40) ctx.fillRect(x, 0, 6, canvas.height);
    const style = document.createElement("style");
    style.textContent = `:root[data-bg] { background-image: url(${canvas.toDataURL()}) !important; }`;
    document.head.append(style);
  });
  await desk.run(16);
}

const message = (extra, rev) => ({ theme: { background: { image: "wall.png", dim: 0.35, blur_px: 12 }, panels: { opacity: 0.78 }, ...extra }, problems: [], file: "kerf-theme.toml", source: "file", rev });
const push = (extra, rev) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), message(extra, rev));
const attr = (name) => desk.page.evaluate((n) => document.documentElement.getAttribute(n), name);
const waitAttr = (name, want, what, timeout = 20_000) => desk.page.waitFor((n, w) => document.documentElement.getAttribute(n) === w, { args: [name, want], what, timeout });

const looks = () =>
  desk.page.evaluate((frameSelector) => {
    const css = (el, p) => (el ? getComputedStyle(el)[p] : null);
    const frame = document.querySelector(frameSelector);
    const nested = document.querySelector("[data-ws-body] > .panel");
    return {
      frame: css(frame, "backgroundColor"),
      blur: css(frame, "backdropFilter"),
      header: css(document.querySelector("[data-ws-header]"), "backgroundColor"),
      nested: nested ? { bg: css(nested, "backgroundColor"), blur: css(nested, "backdropFilter") } : null,
      root: css(document.querySelector("[data-cockpit-root]"), "backgroundColor"),
      frames: document.querySelectorAll(frameSelector).length,
    };
  }, FRAME);

for (const size of [
  [1366, 768],
  [1920, 1080],
]) {
  const tag = `${size[0]}x${size[1]}`;

  test(`${tag}: a theme with no panel effects draws opaque panels, with or without a picture, and nothing is measured`, { skip }, async () => {
    await openDesk(size[0], size[1]);
    const plain = await looks();
    assert.ok(plain.frames > 0, "the workspace has panels");
    assert.equal(plain.frame, "rgb(18, 20, 23)", "an opaque panel is the panel colour");
    assert.equal(plain.blur, "none");
    assert.equal(plain.root, "rgb(9, 10, 12)", "the desk's root is the canvas");
    // a picture and a dimming but no opacity: the picture is behind the desk, the panels are as they were
    await push({ panels: undefined, background: { image: "wall.png", dim: 0.35 } }, 20);
    await waitAttr("data-bg", "1", "the picture");
    await desk.run(8);
    const picture = await looks();
    assert.equal(picture.frame, "rgb(18, 20, 23)");
    assert.equal(picture.blur, "none");
    assert.equal(picture.root, "rgba(0, 0, 0, 0)", "with a picture the desk's root lets it through (it was a wall of the canvas colour before)");
    assert.equal(await attr("data-panel-opacity"), null);
    assert.equal(await attr("data-panel-blur"), null);
    await shot(`theme-effects-${tag}-picture-opaque`);
    // opacity 1: an opaque panel, whatever else is in the file
    await push({ panels: { opacity: 1 } }, 21);
    await desk.run(8);
    assert.equal(await attr("data-panel-opacity"), null);
    assert.equal(await attr("data-panel-blur"), null);
    assert.deepEqual(desk.page.errors.filter((e) => !/favicon|\/api\/theme\/background/i.test(e)), []);
  });

  test(`${tag}: panel opacity and the blur behind the panels are drawn on the panels that have a background of their own, after the guard has counted frames, and the card has nothing to say`, { skip }, async () => {
    await openDesk(size[0], size[1]);
    await push({}, 30);
    // the first second is the baseline: the theme is drawn without the effects
    await desk.run(2);
    assert.equal(await attr("data-panel-opacity"), null, "not yet: the page counts its frames first");
    await waitAttr("data-panel-opacity", "1", "the effects after the baseline");
    assert.equal(await attr("data-panel-blur"), "1");
    await desk.frame();
    const on = await looks();
    assert.equal(on.frame, "rgba(18, 20, 23, 0.78)", "the panel colour at the file's opacity");
    assert.equal(on.header, "rgba(34, 37, 42, 0.78)", "the workspace panel's header too");
    assert.equal(on.blur, "blur(12px)", "the blur is on the panel, over the picture");
    if (on.nested) {
      assert.equal(on.nested.bg, "rgba(0, 0, 0, 0)", "a card that is the whole of a panel has no background of its own: the opacity is not laid on twice");
      assert.equal(on.nested.blur, "none", "and no second blur");
    }
    assert.equal(on.root, "rgba(0, 0, 0, 0)");
    await shot(`theme-effects-${tag}-opacity-blur-on`);
    // the guard keeps them (the page held its rate: 16.7 ms a frame all along): after the measure there is still no note, and they are still on
    await desk.page.waitFor(() => window.__KERF_THEME__ !== undefined, { what: "the page" });
    await desk.page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 5_500)));
    assert.equal(await attr("data-panel-opacity"), "1", "kept");
    assert.equal(await attr("data-panel-blur"), "1");
    // a file with the opacity alone: translucent panels, no blur property at all
    await push({ background: { image: "wall.png", dim: 0.35 } }, 31);
    await waitAttr("data-panel-opacity", "1", "opacity alone");
    assert.equal(await attr("data-panel-blur"), null);
    assert.equal((await looks()).blur, "none");
    await shot(`theme-effects-${tag}-opacity-only`);
    // the file takes both away: opaque again at once, nothing left on the page
    await push({ panels: undefined, background: { image: "wall.png", dim: 0.35 } }, 32);
    await waitAttr("data-panel-opacity", null, "no opacity", 5_000);
    const back = await looks();
    assert.equal(back.frame, "rgb(18, 20, 23)");
    assert.equal(back.blur, "none");
    assert.equal(await desk.page.evaluate(() => document.documentElement.style.getPropertyValue("--k-panel-opacity")), "");
    assert.deepEqual(desk.page.errors.filter((e) => !/favicon|\/api\/theme\/background/i.test(e)), []);
  });
}

test("1366x768: a page that loses its frame rate once the effects are on gets them taken off by itself: the Appearance card says so, one line goes to the log, and they stay off until the file changes", { skip }, async () => {
  await openDesk(1366, 768);
  const lines = [];
  await desk.page.evaluate(() => {
    window.__warned = [];
    const was = console.warn;
    console.warn = (...args) => {
      window.__warned.push(args.join(" "));
      was.apply(console, args);
    };
    // 60 frames a second without the effects, 22 with them
    window.__frameOnEffects = 45;
  });
  await push({}, 40);
  await waitAttr("data-panel-opacity", "1", "the effects go on after the baseline");
  // ...and are taken off by the guard after the measure
  await waitAttr("data-panel-opacity", null, "the effects taken off", 25_000);
  assert.equal(await attr("data-panel-blur"), null);
  const off = await looks();
  assert.equal(off.frame, "rgb(18, 20, 23)", "the panels are opaque again");
  assert.equal(off.blur, "none");
  const warned = await desk.page.evaluate(() => window.__warned.filter((l) => /switched off/.test(l)));
  assert.equal(warned.length, 1, `one line in the log: ${warned.join(" | ")}`);
  assert.match(warned[0], /the desk ran at 22 frames a second with them and 60 without/);
  lines.push(...warned);
  // the card
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Workspace", SETUP);
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="appearance"]')), { what: "the Appearance card" });
  await desk.page.evaluate(() => document.querySelector('[data-setup-control="appearance"]').scrollIntoView({ block: "start" }));
  await desk.settled();
  const notes = await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="appearance"] [data-theme-note]')].map((li) => (li.lastElementChild ?? li).textContent.replace(/\s+/g, " ").trim()));
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0], "The desk switched off the panel opacity and blur: it ran at 22 frames a second with them (60 without), under the 40 it keeps. They stay off until the theme file changes.");
  await shot("theme-effects-1366x768-switched-off-card");
  // the same file again (the core sends it after a hello): still off, still one note, no second measure and no second line
  await push({}, 40);
  await desk.run(8);
  assert.equal(await attr("data-panel-opacity"), null);
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll('[data-setup-control="appearance"] [data-theme-note]').length), 1);
  assert.equal(await desk.page.evaluate(() => window.__warned.filter((l) => /switched off/.test(l)).length), 1);
  // the file changes (a new revision): the page counts again, and a page that keeps its rate this time keeps the effects
  await desk.page.evaluate(() => {
    window.__frameMs = 16.7;
    window.__frameOnEffects = null;
  });
  await push({}, 41);
  await waitAttr("data-panel-opacity", "1", "the effects again, on a new revision", 20_000);
  await desk.page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 5_500)));
  assert.equal(await attr("data-panel-opacity"), "1", "kept this time");
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll('[data-setup-control="appearance"] [data-theme-note]').length), 0, "the note went with the file that earned it");
  assert.equal(lines.length, 1);
});
