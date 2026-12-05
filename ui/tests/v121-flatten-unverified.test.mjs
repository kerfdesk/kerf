// FLATTEN ALL that could not read a dex of the account (v1.2.1): the core ends such a run as UNVERIFIED and keeps the dexes in
// `state.flatten.unread_dexs` until they are read (crates/kerf/src/core_v121.rs). The page must not let that pass for "flat": an amber
// strip under the header says FLATTEN ALL unverified and names the dexes; it is gone when the core's list is empty, it does not show
// while a run is still closing, and a residual (the red strip with FORCE FLATTEN) takes its place when there is one.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-flatten-unverified");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const STRIP = "[data-flatten-unverified]";

/** the simulated core's `state.flatten` as a live core would send it after such a run */
const sayFlatten = (patch) =>
  desk.page.evaluate((fields) => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, ...fields } } : m);
  }, patch);

for (const [width, height] of [
  [1920, 1080],
  [1280, 720],
]) {
  test(`${width}x${height}: a run that could not read a dex is said as FLATTEN ALL unverified, with the dexes by name, until they are read`, { skip }, async () => {
    await desk.open({ width, height });
    assert.equal(await desk.exists(STRIP), false, "nothing while the core names no dex");

    await sayFlatten({ unread_dexs: ["xyz", ""], last: { state: "unverified", unread_dexs: ["xyz", ""] } });
    await desk.run(2);
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [STRIP], what: "the strip" });
    const strip = await desk.page.evaluate((s) => {
      const el = document.querySelector(s);
      const style = getComputedStyle(el);
      const header = document.querySelector("header").getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return { role: el.getAttribute("role"), text: el.innerText.replace(/\s+/g, " ").trim(), dexs: el.dataset.unreadDexs, under: box.top >= header.bottom - 1, wide: el.scrollWidth <= el.clientWidth + 1, border: style.borderBottomColor };
    }, STRIP);
    assert.equal(strip.role, "alert");
    assert.match(strip.text, /^FLATTEN ALL unverified KERF could not read the xyz dex, Hyperliquid's own perps, so a position may still be open there\. Check it on Hyperliquid, or press FLATTEN ALL again\.$/);
    assert.equal(strip.dexs, "xyz,");
    assert.equal(strip.under, true, "under the header");
    assert.equal(strip.wide, true, "no horizontal scroll in the strip");
    assert.equal(await desk.exists("[data-force-flatten]"), false, "no FORCE FLATTEN: there is nothing the desk saw to close");
    await desk.probe(`${width}x${height} FLATTEN ALL unverified`);

    // a run under way: the strip waits for how it ends
    await sayFlatten({ unread_dexs: ["xyz"], running: { since_ms: 0, round: 1, rounds: 3, cap_pct: 3, positions: 0, forced: false } });
    await desk.run(2);
    await desk.page.waitFor((s) => document.querySelector(s) === null, { args: [STRIP], what: "no strip while a run is closing" });

    // the dex was read at last: the core's list is empty and so is the page
    await sayFlatten({ unread_dexs: [], running: null });
    await desk.run(2);
    await desk.page.waitFor((s) => document.querySelector(s) === null, { args: [STRIP], what: "the strip gone once the dexes are read" });

    // an older core names no dex at all: nothing, and nothing breaks
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (m) => {
        if (m.t !== "state" || !m.flatten) return m;
        const { unread_dexs: _left, ...flatten } = m.flatten;
        return { ...m, flatten };
      };
    });
    await desk.run(2);
    assert.equal(await desk.exists(STRIP), false);
    assert.deepEqual(errors(), [], "no console error");
  });
}
