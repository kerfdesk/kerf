// v1.2.3, the control scale (design review DR-23, systemic point 1) measured in the real page. The desk has three heights of control (src/index.css: --ctl-h, --ctl-h-sm,
// --ctl-h-row) and every `.btn`, `.seg-group`, `.field`, `.chip-act` and `.ws-btn` takes one of them from its size class. On the main screens - the classic page and the three
// workspaces, every tab of Setup at both levels, the proposals notice, Connect your AI, and the bottom panel's tabs that hold a choice - at 1366x768 and 1920x1080:
//   * no control of the family is drawn under 24 px high (WCAG 2.2, target size), outside the allow-list of tests/v123-control-scale-lib.mjs;
//   * controls side by side in a row are one height (a segmented control beside a field, a button beside a chip);
//   * the other things that are clicked and are under 24 px (a bare button, a tab, a switch) are the ones this file counts today and no more;
//   * every segment of a segmented control is 24 px high too (the group was 24 and the border inside it left the segments 22);
//   * a tick-box (src/components/Check.tsx) has a row of 24 px to click (20 in a row of a table), words included, on every screen and dialog that holds one;
//   * a switch (`role="switch"`: `Toggle` in src/components/ui.tsx and the few others tests/v123-no-raw-switch.test.mjs lists) is a 24 px row, the track and the words one target:
//     on the ticket's five forms (Advanced execution open), the Copy panel, a position's menu, the rules, Desk Health, and every main tab of the Labs desk, at 1366x768 and 1280x720.
// The allow-list is the position row and the task cards (redesigned in the next wave); an entry that no screen ever meets fails, so the list says what is true.
// Needs Chrome, Chromium or Edge; skipped without one. The rules themselves are tested without a browser in tests/v123-control-scale-logic.test.mjs.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip as noBrowser, startDesk } from "./desk-page.mjs";
import { Context } from "./v123-audit-run.mjs";
import { ALLOW, MIN_PX, controlsInPage, describe, describeSeg, describeSwitch, describeTick, judge } from "./v123-control-scale-lib.mjs";
import { chooseIn, optionsIn } from "./select-drive.mjs";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

const skip = noBrowser;
let desk;
const met = new Set();
const seen = { heights: {}, others: new Map(), switches: 0, switchHeights: {} };

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-control-scale");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const tag = ([w, h]) => `${w}x${h}`;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const ALLOW_SELECTORS = ALLOW.map(([selector]) => selector);

/**
 * Measures the screen as it stands. A failure lists what was found with its height; `others` (a bare button, a tab, a switch under 24 px) are kept apart: they
 * are counted over all the screens and compared with the baseline below.
 */
const issues = [];
async function measure(where, atLeastSwitches = 0) {
  await desk.settled();
  const found = await desk.page.evaluate(controlsInPage, ALLOW_SELECTORS, MIN_PX);
  seen.switches += found.switches.length;
  for (const w of found.switches) seen.switchHeights[Math.round(w.h)] = (seen.switchHeights[Math.round(w.h)] ?? 0) + 1;
  // a screen that is meant to hold switches is measured with them on it: a walk that lost its way to them would pass for nothing
  if (found.switches.length < atLeastSwitches) issues.push(`${where}: ${found.switches.length} switches on the screen, ${atLeastSwitches} expected: the walk did not reach them`);
  for (const selector of found.matched) met.add(selector);
  const verdict = judge(found);
  for (const [h, n] of Object.entries(verdict.heights)) seen.heights[h] = (seen.heights[h] ?? 0) + n;
  for (const o of verdict.others) seen.others.set(`${o.hook || "no hook"} | ${o.tag} | ${o.text}`, `${where}: ${o.h}px`);
  // every screen of a test is measured and every finding is kept, so one run says all of it
  for (const c of verdict.small) issues.push(`${where}: under ${MIN_PX} px high: ${describe(c)}`);
  for (const row of verdict.rows) issues.push(`${where}: not one height side by side: ${row.map(describe).join("  +  ")}`);
  for (const tick of verdict.ticks) issues.push(`${where}: ${describeTick(tick)}`);
  for (const w of verdict.switches) issues.push(`${where}: ${describeSwitch(w)}`);
  for (const g of verdict.segs) issues.push(`${where}: ${describeSeg(g)}`);
  for (const e of errors()) issues.push(`${where}: console error: ${e}`);
  desk.page.errors.length = 0;
}

/** the end of a scene's test: what was found on its screens fails it */
function done() {
  const found = issues.splice(0);
  assert.deepEqual(found, [], "the control scale is not held");
}

async function open(size, options = {}) {
  await desk.open({ width: size[0], height: size[1], labs: true, ...options });
  const c = new Context(desk, { id: "ctl" }, size, 1, [], null);
  await c.gotIt();
  // no animation: a popover that is still scaling in measures a fraction of a pixel short
  await desk.page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
  }, "*,*::before,*::after{animation:none!important;transition:none!important}");
  await desk.asRealDesk();
  return c;
}

/** the desk made lively: a long and a short, a stop, a ladder (a task working), an alert, a rule */
async function lively(c) {
  await c.trade();
  await c.dismissHints();
  await desk.dismissToasts();
}

for (const size of SIZES) {
  test(`${tag(size)}: the classic page, lively, and the bottom panel's tabs that hold a choice`, { skip }, async () => {
    const c = await open(size);
    await c.dismissHints();
    await desk.dismissToasts();
    await measure(`${tag(size)} classic flat`);
    await lively(c);
    await measure(`${tag(size)} classic lively`);
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await measure(`${tag(size)} classic smart maker and ladder (the task cards)`);
    for (const id of ["log", "orders", "positions", "proposals", "basket", "stress", "analytics", "desks", "alerts", "scripts", "rules", "news"]) {
      await c.bottomTab(id).catch(() => {});
      await measure(`${tag(size)} classic bottom ${id}`);
    }
    done();
  });

  for (const id of ["clean", "scalper", "orderflow"]) {
    test(`${tag(size)}: the ${id} workspace, lively`, { skip }, async () => {
      const c = await open(size, { workspace: true, prefs: workspacePrefs(id) });
      await c.dismissHints();
      await desk.dismissToasts();
      await lively(c);
      await measure(`${tag(size)} ${id}`);
      // the chart's menus: every row of them is a 24 px row (Indicators and Draw hold dozens of rows that were 23.6 px)
      for (const menu of ["INDICATORS", "DRAW", "TOOLS"]) {
        const opened = await desk.page.evaluate((name) => {
          const button = [...document.querySelectorAll("main button")].find((b) => b.offsetParent !== null && b.textContent.trim().toUpperCase().startsWith(name));
          button?.click();
          return Boolean(button);
        }, menu);
        if (!opened) continue;
        await desk.run(2);
        await measure(`${tag(size)} ${id} chart menu ${menu}`);
        await desk.page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        await desk.run(1);
      }
      done();
    });
  }

  test(`${tag(size)}: every tab of Setup, at Basic and at Advanced`, { skip }, async () => {
    const c = await open(size);
    await c.openSetup();
    for (const level of ["basic", "advanced"]) {
      await c.setupLevel(level);
      for (const tab of SETUP_TABS) {
        await c.setupTab(tab.id);
        await measure(`${tag(size)} setup ${tab.id} ${level}`);
      }
    }
    done();
  });

  test(`${tag(size)}: the proposals notice, and Connect your AI`, { skip }, async () => {
    const c = await open(size, { workspace: true, prefs: workspacePrefs("clean") });
    await c.dismissHints();
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "BTC", side: "buy", size_usd: 30, reason: "the book leans bid", client: "cursor" }));
    await desk.page.waitFor(() => document.querySelector("[data-proposal-notice], [data-proposals-toast], [data-desk-layer]") !== null, { what: "the notice", timeout: 10_000 });
    await desk.run(2);
    await measure(`${tag(size)} proposals notice`);
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "ETH", side: "sell", size_usd: 45, reason: "funding turned", client: "cursor" }));
    await desk.run(2);
    await measure(`${tag(size)} proposals notice, two`);
    await desk.dismissToasts();
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"]') !== null, { what: "the entry in Desk Health" });
    await desk.page.click(() => document.querySelector('[data-health-row="connect-ai"]'));
    await desk.page.waitFor(() => document.querySelector('[data-connect-ai] [data-connect-step="check"]') !== null, { what: "the Connect your AI panel" });
    await measure(`${tag(size)} connect your AI`);
    done();
  });
}

// ---- the switches: the screens that hold them, at the two small windows ----
const SWITCH_SIZES = [
  [1366, 768],
  [1280, 720],
];

/** the ticket's form of an order type (the mode tabs are one capsule: each button is named by the type) */
async function ticketMode(pattern) {
  await desk.page.evaluate((source) => {
    const re = new RegExp(source, "i");
    const button = [...document.querySelectorAll("[data-ticket-modes] button")].find((b) => re.test(b.getAttribute("aria-label") ?? b.textContent));
    if (!button) throw new Error(`no order type like ${source}`);
    button.click();
  }, pattern);
  await desk.run(3);
}

for (const size of SWITCH_SIZES) {
  test(`${tag(size)}: the switches of the ticket's five forms, Advanced execution open, on the classic page and in the Clean workspace`, { skip }, async () => {
    for (const where of ["classic", "clean"]) {
      const c = await open(size, { prefs: { "kerf.open.maker-advanced": "1" }, ...(where === "clean" ? { workspace: true, prefs: { ...workspacePrefs("clean"), "kerf.open.maker-advanced": "1" } } : {}) });
      await c.dismissHints();
      await desk.dismissToasts();
      // on the classic page the ticket has its own main tab
      if (where === "classic") await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
      for (const [mode, least] of [["maker", 4], ["ladder", 1], ["twap", 1], ["breakout|entry", 1], ["iceberg", 1]]) {
        await ticketMode(mode);
        await measure(`${tag(size)} ${where} ticket, ${mode}`, least);
      }
    }
    done();
  });

  test(`${tag(size)}: the switches of the Copy panel (a follower's, the group's), a position's menu, the rules and Desk Health`, { skip }, async () => {
    const c = await open(size);
    await c.dismissHints();
    await lively(c);
    // Copy: a leader and two followers, so a follower's row is on the screen
    await c.bottomTab("desks");
    await desk.page.waitFor(() => document.querySelector("[data-copy]") !== null, { what: "the Multi-Account Desk" });
    await chooseIn(desk.page, '[data-copy] [data-select][aria-label="Leader"]', "0x0000000000000000000000000000000000000000");
    for (const n of [1, 2]) {
      await desk.press("^Add follower$", "[data-copy]");
      const picker = `[data-copy] [data-select][aria-label="Account of follower ${n}"]`;
      const pick = (await optionsIn(desk.page, picker)).find((o) => o.value && !o.disabled && !o.selected);
      if (pick) await chooseIn(desk.page, picker, pick.value);
    }
    await measure(`${tag(size)} copy panel, two followers`, 3);
    // a position's menu holds Keep stop
    await c.bottomTab("positions");
    await desk.page.click(() => [...document.querySelectorAll("[data-bottom-panel] button")].find((b) => /^More actions for/.test(b.getAttribute("aria-label") ?? "") && b.offsetParent !== null));
    await desk.page.waitFor(() => document.querySelector("[data-more-section='turn'] [role='switch']") !== null, { what: "Keep stop in the position's menu" });
    await measure(`${tag(size)} a position's menu`, 1);
    await desk.page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await c.bottomTab("rules");
    await measure(`${tag(size)} rules`, 1);
    await desk.dismissToasts();
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor(() => document.querySelector("[data-health-row]") !== null, { what: "Desk Health" });
    await measure(`${tag(size)} desk health`, 1);
    done();
  });

  test(`${tag(size)}: every main tab of the Labs desk (Replay Lab, Pairs, Backtest, the guards and the rest hold switches)`, { skip }, async () => {
    const c = await open(size);
    await c.dismissHints();
    await desk.dismissToasts();
    const names = await desk.page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((b) => b.textContent.trim()));
    assert.ok(names.length >= 4, `the Labs desk has its main tabs: ${names.join(", ")}`);
    for (const [i, name] of names.entries()) {
      await desk.page.evaluate((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n].click(), i);
      await desk.run(3);
      await measure(`${tag(size)} main tab ${name}`);
    }
    done();
  });
}

test("compact density: the normal control is 26 px, the small control stays 24, and no control is under 24 or off its row's height", { skip }, async () => {
  const size = [1366, 768];
  const c = await open(size);
  await c.dismissHints();
  await lively(c);
  const heights = () =>
    desk.page.evaluate(() => {
      const h = (el) => (el ? Math.round(el.getBoundingClientRect().height * 10) / 10 : null);
      const root = getComputedStyle(document.documentElement);
      return { token: [root.getPropertyValue("--ctl-h").trim(), root.getPropertyValue("--ctl-h-sm").trim(), root.getPropertyValue("--ctl-h-row").trim()], normal: h(document.querySelector("header .btn:not(.btn-sm):not(.btn-icon)")), small: h(document.querySelector("[data-bottom-panel] .btn-sm")) };
    });
  const comfortable = await heights();
  assert.deepEqual(comfortable.token, ["28px", "24px", "20px"]);
  assert.equal(comfortable.normal, 28, "a normal button of the header is 28");
  await desk.page.evaluate(() => document.documentElement.setAttribute("data-density", "compact"));
  await desk.settled();
  const compact = await heights();
  assert.deepEqual(compact.token, ["26px", "24px", "20px"]);
  assert.equal(compact.normal, 26, "compact: the normal control is 26");
  assert.equal(compact.small, comfortable.small, "the small control does not move with the density");
  await measure(`${tag(size)} classic lively, compact`);
  await c.openSetup();
  await c.setupTab("risk");
  await measure(`${tag(size)} setup risk, compact`);
  done();
});

test("every place the allow-list names is met by a screen above (the list says what is true)", { skip }, () => {
  const stale = ALLOW_SELECTORS.filter((selector) => !met.has(selector));
  assert.deepEqual(stale, [], "an allow-list entry that no screen meets is stale: take it out");
});

test("the other clicked things under 24 px are the ones counted today, and no more", { skip }, () => {
  // Counted, not fixed here: a bare button of a chart, a link chip, a toggle's own words. Each is named by its hook, its tag and its words. A new one fails.
  const known = BASELINE_OTHERS;
  const now = [...seen.others.keys()].sort();
  const fresh = now.filter((key) => !known.includes(key));
  assert.deepEqual(fresh, [], `new clicked things under ${MIN_PX} px high (first seen at: ${fresh.map((key) => seen.others.get(key)).join("; ")})`);
});

test("the switches were reached, and none of them is a target under 24 px", { skip }, () => {
  // The walks above stop on a switch under 24 px (a finding of its screen); here the count says they met enough of them for that to mean something.
  const heights = Object.keys(seen.switchHeights).map(Number).sort((a, b) => a - b);
  console.log(`# switches seen: ${seen.switches}, heights ${heights.map((h) => `${h}px x${seen.switchHeights[h]}`).join(", ")}`);
  assert.ok(seen.switches >= 40, `${seen.switches} switches seen over all the screens`);
  assert.ok(heights.every((h) => h >= 24), `a switch under 24 px: ${heights.join(", ")}`);
});

test("the census: the heights of the controls of the scale on all these screens", { skip }, () => {
  // Only the three tokens (and what a content-sized control makes of one): 28, 24 and 20 for the allowed rows; a seg-group's padding adds its own 4 px to a segment.
  const rounded = Object.keys(seen.heights).map(Number).sort((a, b) => a - b);
  console.log(`# control heights seen: ${rounded.map((h) => `${h}px x${seen.heights[h]}`).join(", ")}`);
  assert.ok(rounded.length > 0, "the screens were measured");
});

/** The bare clicked things under 24 px that the screens above hold today (see the report of W1-CTL): empty at first, filled from the first run. */
const BASELINE_OTHERS = [];
