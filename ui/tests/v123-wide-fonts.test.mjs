// v1.2.3, the layout on the fonts the desk ships. The desk draws its text in Inter and its numbers in JetBrains Mono, both shipped with it (src/fonts.css,
// served by the binary itself), so every machine draws the same pair, wider than the Segoe UI and Cascadia Mono the first versions were fitted on: a segment
// of the ticket cut off, a main tab that no longer fits its strip, a button the width of its column no longer. This test opens the main states of the desk and
// holds each to the same layout rules the rest of the suite uses: no text cut off with no ellipsis, nothing overlapping, nothing scrolling sideways
// (tests/layout-probe.mjs and tests/v121-audit-lib.mjs), no console error. It needs no font folder (the driver's KERF_TEST_FONT_DIR hook was for the time the
// fonts were not shipped, and is gone). At 1366x768, 1280x720 and 1920x1080. Needs Chrome, Chromium or Edge.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip as noBrowser, startDesk } from "./desk-page.mjs";
import { auditLayout, failedRequests } from "./v121-audit-lib.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

const skip = noBrowser;

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-wide-fonts");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
  [1920, 1080],
];
const tag = ([w, h]) => `${w}x${h}`;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** One look at the screen as it stands: the audit's page rules, the layout probe and no console error. */
async function look(size, scene) {
  const where = `${tag(size)} ${scene}`;
  await desk.settled();
  assert.deepEqual(await desk.page.evaluate(auditLayout, null, { nested: false }), [], `${where}: the page holds the audit's rules`);
  await desk.probe(where);
  assert.deepEqual(errors(), [], `${where}: no console error`);
  assert.deepEqual(failedRequests(desk.page), [], `${where}: no failed request`);
}

const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** a long and a short, a working order, a stop, a ladder, an alert: the tables have rows */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin: "HYPE", px: 90, note: "breakout" });
  await desk.run(16);
}

test("the two families are in the page from the desk's own files, not from the machine", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  const found = await desk.page.evaluate(() => {
    const loaded = (family) => [...document.fonts].filter((f) => f.family.replace(/"/g, "") === family && f.status === "loaded").map((f) => f.weight);
    const files = performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname).filter((p) => p.endsWith(".woff2"));
    const width = (family) => {
      const probe = document.createElement("span");
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:600 10px ${family}`;
      probe.textContent = "BREAKOUT ENTRY 0123456789";
      document.body.append(probe);
      const w = probe.getBoundingClientRect().width;
      probe.remove();
      return w;
    };
    return { files, inter: loaded("Inter"), mono: loaded("JetBrains Mono"), interWide: width("Inter") > width("serif") * 0.5, text: getComputedStyle(document.body).fontFamily };
  });
  // one variable file each (the Latin subset), and only that: the Latin Extended files are fetched when a character needs them
  assert.deepEqual(found.inter, ["100 900"], "Inter: the variable font, every weight in one file");
  assert.deepEqual(found.mono, ["100 800"], "JetBrains Mono: the variable font, every weight in one file");
  // the third is KERF's own word in the mark (Geologica, one cut): not a family of the desk's text
  const text = found.files.filter((p) => !/\/geologica-700-sharp-/.test(p));
  assert.equal(text.length, 2, `two font files for the text were fetched: ${found.files.join(", ")}`);
  assert.ok(found.files.length <= 3, `and at most the mark's own: ${found.files.join(", ")}`);
  assert.ok(found.files.every((p) => p.startsWith("/assets/") || p.includes("/assets/")), "from the desk's own assets folder");
  assert.match(found.text, /^Inter\b/, "the desk's text asks for Inter first");
  assert.equal(await desk.page.evaluate(() => document.fonts.check('600 10px Inter') && document.fonts.check('400 12px "JetBrains Mono"')), true);
});

for (const size of SIZES) {
  test(`${tag(size)}: the classic page on each main tab, the ticket in each of its five modes, and every tab of the bottom panel`, { skip }, async () => {
    await desk.open({ width: size[0], height: size[1], labs: true });
    await gotIt();
    const tabs = await desk.page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((b) => b.textContent.replace(/\s+/g, " ").trim()));
    assert.equal(tabs.length, 4, `the four main tabs: ${tabs.join(" | ")}`);
    for (let i = 0; i < tabs.length; i += 1) {
      await desk.page.click((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n], i);
      await desk.page.waitFor((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n]?.getAttribute("aria-selected") === "true", { args: [i], what: `main tab ${tabs[i]}` });
      await desk.run(4);
      await look(size, `main tab ${i + 1}`);
    }
    await trade();
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    // each mode of the order type: the capsule keeps every word whole and its segments equal
    const modes = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-modes] button")].map((b) => b.getAttribute("aria-label") ?? b.textContent.trim()));
    assert.equal(modes.length, 5, `the five order types: ${modes.join(", ")}`);
    for (let i = 0; i < modes.length; i += 1) {
      await desk.page.click((n) => document.querySelectorAll("[data-ticket-modes] button")[n], i);
      await desk.page.waitFor((n) => document.querySelectorAll("[data-ticket-modes] button")[n]?.getAttribute("aria-pressed") === "true", { args: [i], what: `the mode ${modes[i]}` });
      await desk.settled();
      const capsule = await desk.page.evaluate(() => {
        const buttons = [...document.querySelectorAll("[data-ticket-modes] button")];
        const widths = buttons.map((b) => b.getBoundingClientRect().width);
        return { cut: buttons.filter((b) => b.scrollWidth > b.clientWidth + 0.5).map((b) => b.getAttribute("aria-label")), spread: Math.max(...widths) - Math.min(...widths) };
      });
      assert.deepEqual(capsule.cut, [], `${tag(size)} ${modes[i]}: no label of the order type is cut off`);
      assert.ok(capsule.spread <= 2, `${tag(size)} ${modes[i]}: the segments are equal (${capsule.spread.toFixed(1)} px apart)`);
      await look(size, `order entry ${modes[i]}`);
    }
    // every tab of the bottom panel by its id, in the strip or in the More menu: the ones that do not fit are reachable, not cut off
    const strip = '[data-bottom-panel] [role="tablist"]';
    let reached = 0;
    for (const id of ["log", "orders", "positions", "proposals", "basket", "stress", "analytics", "desks", "alerts", "scripts", "rules", "news"]) {
      const where = await desk.page.evaluate((tabId) => {
        const button = document.querySelector(`[data-bottom-panel] [role="tablist"] [data-tab="${tabId}"]`);
        return !button ? "none" : button.offsetParent !== null ? "strip" : "more";
      }, id);
      if (where === "none") continue;
      if (where === "strip") await desk.page.click((s) => document.querySelector(s), `${strip} [data-tab="${id}"]`);
      else {
        await desk.press("^More", strip);
        await desk.page.waitFor(() => document.querySelector("[data-bottom-more-menu]") !== null, { what: "the More menu" });
        await desk.page.click((s) => document.querySelector(s), `[data-bottom-more-menu] [data-more-item="${id}"]`);
      }
      await desk.page.waitFor((tabId) => document.querySelector(`[data-bottom-panel] [role="tablist"] [data-tab="${tabId}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the bottom tab ${id}` });
      await desk.run(2);
      reached += 1;
      await look(size, `bottom ${id}`);
    }
    assert.ok(reached >= 8, `the bottom panel's tabs are all reachable (${reached})`);
  });

  for (const id of ["clean", "scalper", "orderflow"]) {
    test(`${tag(size)}: the ${id} workspace, empty and with positions`, { skip }, async () => {
      await desk.open({ width: size[0], height: size[1], labs: false, workspace: true, prefs: workspacePrefs(id) });
      await gotIt();
      await desk.run(8);
      await look(size, `workspace ${id} empty`);
      await trade();
      await desk.run(40);
      await look(size, `workspace ${id} with positions`);
    });
  }
}
