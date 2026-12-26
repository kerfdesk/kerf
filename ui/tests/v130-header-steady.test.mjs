// The desk bar does not move under the pointer (owner 21.12): at one window size the mark, the wordmark and the four modes are where
// they were, to the pixel, on Trading, Review, Automation and Bots, and no frame in between shows them anywhere else. The Trading
// screen has more in its bar (the layout menu, the market): before 21.12 the bar's fitting reached a level there that it did not reach
// elsewhere, the wordmark went, the bar's padding and the gaps closed, and every press on a mode moved the modes. The wordmark is
// there from 1600 px on every mode, never on some. The open tab is bold: its neighbours keep their places (the width of a tab is that
// of its bold words, TabLabel.tsx). The pages of Review and of Automation are held to the same.
// Sizes 1280, 1440, 1920 and 2560 wide, 800 and 1080 high; the KERF and Night themes; the Compact and Large densities.
// KERF_SHOTS=<folder> saves the four modes at 1920x1080 (Night, Large) as header-<mode>.png.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { PALETTES } from "../src/theme/palettes.ts";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-header-steady");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const NIGHT = PALETTES.find((p) => p.id === "kerf-night").theme;
const SIZES = [1280, 1440, 1920, 2560].flatMap((width) => [800, 1080].map((height) => [width, height]));
const WALK = ["trading", "review", "automation", "bots", "trading"];

/** the desk of v1.3 with bots (the BOTS tab has its number), in a theme and a density */
async function openDesk(theme, density) {
  const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, density: { v: 1, density } } }) };
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, query: "&bots=1", prefs });
  if (theme === "night") await desk.page.evaluate((t) => window.__KERF_SANDBOX__.post("/api/theme", { theme: t }), NIGHT);
  await desk.page.waitFor((d) => document.documentElement.dataset.density === d, { args: [density], what: `the ${density} density` });
  await desk.run(8);
}

/**
 * Starts writing down, at every frame the page draws, where the parts in `selector` are (left and width, the wordmark's display), and
 * which mode and page are open. `stopFrames` ends it and gives the frames.
 */
const startFrames = (selector) =>
  desk.page.evaluate((sel) => {
    const frames = [];
    const facts = () =>
      [...document.querySelectorAll(sel)]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return `${el.dataset.deskMode ?? el.dataset.deskPage ?? (el.matches("[data-desk-wordmark]") ? "KERF" : "mark")}@${r.left}+${r.width}${r.width > 0 ? "" : " hidden"}`;
        })
        .join(" ");
    const at = () => `${document.querySelector("[data-desk-mode][aria-selected=true]")?.dataset.deskMode}/${document.querySelector("[data-desk-page][aria-selected=true]")?.dataset.deskPage ?? ""}`;
    window.__barFrames = { frames, on: true };
    const tick = () => {
      if (!window.__barFrames.on) return;
      frames.push({ at: at(), facts: facts() });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, selector);

const stopFrames = () =>
  desk.page.evaluate(() => {
    window.__barFrames.on = false;
    return window.__barFrames.frames;
  });

async function toMode(mode) {
  await desk.page.click((m) => document.querySelector(`[data-desk-mode="${m}"]`), mode);
  await desk.page.waitFor((m) => document.querySelector(`[data-desk-mode="${m}"][aria-selected="true"]`) !== null, { args: [mode], what: `the ${mode} mode` });
  await desk.run(2);
  await desk.frame();
}

async function toPage(page) {
  await desk.page.click((p) => document.querySelector(`[data-desk-pages] [data-desk-page="${p}"]`), page);
  await desk.page.waitFor((p) => document.querySelector(`[data-desk-page="${p}"][aria-selected="true"]`) !== null, { args: [page], what: `the ${page} page` });
  await desk.run(2);
  await desk.frame();
}

/** every frame says the same of the parts it measured: the first frame's facts, or which frame differs and how */
function assertSteady(frames, what) {
  assert.ok(frames.length >= 5, `${what}: frames were written down (${frames.length})`);
  const first = frames[0].facts;
  const moved = frames.find((f) => f.facts !== first);
  assert.equal(moved?.facts ?? first, first, `${what}: on ${moved?.at} the parts are not where they were on ${frames[0].at}`);
  return first;
}

const LEFT = "[data-desk-brand] svg, [data-desk-wordmark], [data-desk-modes] [data-desk-mode]";

for (const theme of ["kerf", "night"]) {
  for (const density of ["compact", "large"]) {
    test(`${theme}, ${density}: the mark, the wordmark and the four modes are where they were on every mode, at every size, in every frame`, { skip }, async () => {
      await openDesk(theme, density);
      for (const [width, height] of SIZES) {
        const at = `${theme}, ${density}, ${width}x${height}`;
        await desk.page.viewport(width, height);
        await desk.run(2);
        await toMode("trading");
        await startFrames(LEFT);
        for (const mode of WALK.slice(1)) await toMode(mode);
        const frames = await stopFrames();
        const facts = assertSteady(frames, at);
        assert.deepEqual([...new Set(frames.map((f) => f.at.split("/")[0]))].sort(), ["automation", "bots", "review", "trading"], `${at}: the walk saw the four modes`);
        // the wordmark is the window's width's: there from 1600 px, on all four modes or on none
        assert.equal(/KERF@\S+ hidden/.test(facts), width < 1600, `${at}: the wordmark ${width < 1600 ? "gives way" : "is there"}: ${facts}`);
        assert.doesNotMatch(facts.replace(/KERF@\S+ hidden/, ""), /hidden/, `${at}: the mark and every mode are drawn: ${facts}`);
        // the bar holds what it has: the menu at its end is inside the window on the screen with the most in its bar
        const more = await desk.page.evaluate(() => document.querySelector("[data-desk-more]").getBoundingClientRect().right);
        assert.ok(more <= width + 0.5, `${at}: the menu at the end of the bar is inside the window (${more})`);
      }
    });

    test(`${theme}, ${density}: the pages of Review and of Automation keep their places when one opens`, { skip }, async () => {
      await openDesk(theme, density);
      for (const [width, height] of [
        [1280, 800],
        [1920, 1080],
      ]) {
        await desk.page.viewport(width, height);
        for (const mode of ["review", "automation"]) {
          const at = `${theme}, ${density}, ${width}x${height}, ${mode}`;
          await toMode(mode);
          const pages = await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-pages] [data-desk-page]")].map((b) => b.dataset.deskPage));
          assert.ok(pages.length >= 3, `${at}: the pages (${pages})`);
          await toPage(pages[0]);
          await startFrames("[data-desk-pages] [data-desk-page]");
          for (const page of [...pages.slice(1), pages[0]]) await toPage(page);
          const frames = await stopFrames();
          assertSteady(frames, at);
          assert.equal(new Set(frames.map((f) => f.at)).size, pages.length, `${at}: the walk saw every page`);
        }
      }
    });
  }
}

test("1920x1080, Night, Large: the four modes as the owner sees them", { skip: skip || (SHOTS ? false : "KERF_SHOTS names no folder") }, async () => {
  await openDesk("night", "large");
  await desk.page.viewport(1920, 1080);
  mkdirSync(SHOTS, { recursive: true });
  for (const mode of WALK.slice(0, 4)) {
    await toMode(mode);
    await desk.run(4);
    await desk.page.screenshot(path.join(SHOTS, `header-${mode}.png`));
  }
});
