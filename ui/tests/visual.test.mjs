// The desk in a real browser: the layout of the four tabs at three window sizes, the error
// boundaries, FLATTEN ALL with a broken audio device, and what a trader reads and presses (the
// numbers on a cheap and an expensive market, the order size, the kill switches, PAPER against
// LIVE, an exchange refusal, the carry preview, the chart's price axis). The page is the desk
// itself on its simulated core (src/demo, built by `npm run build:sandbox`), with a fixed seed and
// a clock that moves only when the test says so.
//
// Needs Chrome, Chromium or Edge: the usual places are searched, CHROME_PATH names another one.
// Without a browser every test here is skipped, with the reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { weekTimeAt } from "../src/weekend.ts";
import { findBrowser, launch, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];
// a main tab, and words only its panel shows
const TABS = [
  ["Edge Radar", "CROSS-DEPLOYER ARB"],
  ["Pairs / Spread", "PAIR ENTRY"],
  ["Smart Maker & Ladder", "ORDER ENTRY"],
  ["HIP-3 Guard", "PROTECTION PROFILE"],
];
const BOTTOM_TABS = ["Execution log", "Open orders", "Positions"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;
let page;

before(async () => {
  if (skip) return;
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(path.join(UI, "dist-sandbox"), { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
});

after(async () => {
  await page?.close();
  await server?.close();
});

// helpers: everything a test does to the page goes through these

/** Opens the desk with a fixed market and a stopped clock, and waits for its first state. */
async function openDesk({ width = 1920, height = 1080 } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
}

/** Moves the simulated clock and lets the page draw what came of it. */
async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === p), path_);
const text = () => page.evaluate(() => document.body.innerText);
const alerts = () => page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map((a) => a.innerText.replace(/\s+/g, " ")));

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "") => page.click(findButton, pattern, scope);
const hasButton = (pattern, scope = "") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);

async function mainTab(name, words) {
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), name);
  await page.waitFor((w) => document.querySelector("main").innerText.toUpperCase().includes(w), { args: [words], what: `the ${name} tab` });
}

/** What a busy session leaves on every tab: tasks working and done, pairs, a ladder, stops, a guard. */
async function fillTheDesk() {
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, exchange_stop: { stop_pct: 2, tp_pct: 3 }, zero_overfill: true });
  await run(240);
  const mid = (await state()).selected.ctx.mid;
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 2500, offset_ticks: 20, max_chase_bps: 500, slice_usd: 500, stealth: true });
  await post("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 2000, close_mode: "taker", funding_guard: { min_net_apr_pct: 0, sustain_ms: 900000 } });
  await post("/api/pairs/start", { kind: "spread", leg_a: "xyz:NVDA", leg_b: "io:NVDA", long_spread: true, usd_per_leg: 3000, beta: 1, tp_pct: 1, sl_pct: 1 });
  await post("/api/ladder/start", { coin: "SOL", is_buy: true, orders: 6, start_bps: 2, end_bps: 40, profile: "exponential", skew: 3, total_usd: 1200, tp_bps: 20 });
  await post("/api/twap/start", { coin: "BTC", is_buy: true, usd: 20000, duration_min: 5, slice_interval_s: 20, randomize: true, mode: "catch_up" });
  await post("/api/guard/watch", { coin: "xyz:NVDA", on: true });
  await post("/api/guard/watch", { coin: "io:NVDA", on: true });
  // 1-click trading is locked until it is unlocked, as on the desk
  await post("/api/oneclick/arm", { on: true });
  await post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: mid * 0.985, usd: 300 });
  await run(200);
  const s = await state();
  assert.ok(s.pairs.length === 2 && s.ladders.length === 1 && s.twaps.length === 1 && s.chases.length === 2 && s.guard.coins.length === 2 && s.positions.length >= 2 && s.orders.length >= 5, "the busy session did not come up as planned");
}

async function layoutDefects(busy) {
  const found = [];
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    for (const [name, words] of TABS) {
      await mainTab(name, words);
      for (const bottom of busy ? BOTTOM_TABS : BOTTOM_TABS.slice(0, 1)) {
        await press(`^${bottom}`);
        await run(1);
        for (const defect of await page.evaluate(probeLayout)) found.push(`${width}x${height} · ${name} · ${bottom}: ${defect}`);
      }
    }
  }
  return found;
}

// layout

test("layout: a fresh desk has no overflow, scroll, cut-off or overlap on any tab at 1920x1080, 1536x864 and 1280x720", { skip }, async () => {
  await openDesk();
  const defects = await layoutDefects(false);
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});

test("layout: a busy desk (tasks, pairs, a ladder, a TWAP, stops, the guard) holds the same on every tab and bottom tab", { skip }, async () => {
  await openDesk();
  await fillTheDesk();
  const defects = await layoutDefects(true);
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  const shown = await text();
  assert.ok(!/\bNaN\b|Infinity|\bundefined\b|\[object Object\]/.test(shown), "a broken number on screen");
  assert.deepEqual(page.errors, []);
});

test("layout: the probe sees each kind of defect when one is put on the page", { skip }, async () => {
  await openDesk({ width: 1280, height: 720 });
  assert.deepEqual(await page.evaluate(probeLayout), [], "the page is clean before anything is broken");
  // each break is made, seen and taken back, so one never hides behind another
  const breaks = {
    "horizontal scroll": () => {
      const wide = document.createElement("div");
      wide.id = "probe-break";
      wide.style.cssText = "position:absolute;left:0;top:0;width:1500px;height:4px";
      document.body.style.overflow = "visible";
      document.body.append(wide);
    },
    "control cut off": () => {
      const button = [...document.querySelectorAll("header button, button")].find((b) => /cancel all/i.test(b.textContent));
      button.parentElement.style.cssText += ";overflow:hidden;max-width:40px";
    },
    "controls overlap": () => {
      const [a, b] = [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')];
      b.style.marginLeft = `-${a.getBoundingClientRect().width / 2}px`;
    },
    "text truncated with no tooltip": () => {
      const label = [...document.querySelectorAll("main .label")].find((l) => l.offsetParent && l.textContent.trim().length > 8);
      label.removeAttribute("title");
      label.style.cssText += ";display:block;width:24px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    },
    "text cut off with no ellipsis": () => {
      const label = [...document.querySelectorAll("main .label")].find((l) => l.offsetParent && l.textContent.trim().length > 8);
      label.style.cssText += ";display:block;width:24px;overflow:hidden;white-space:nowrap";
    },
    "sticks out of its card sideways": async () => {
      // the title of the order entry's card, pushed out over the next card. (It used to be the market list's title; at 1280 px the left column is one panel with tabs
      // and no title of its own, and the desk opens on the Edge Radar, so the Smart Maker tab is opened first.)
      [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((tab) => /smart maker/i.test(tab.textContent)).click();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const title = document.querySelector("[data-ticket] .panel-hd .panel-title");
      title.style.cssText += ";position:relative;left:420px";
    },
    "card reaches past the window": () => {
      // the market list, taken out of the flow and put half outside the window
      document.querySelector(".panel").style.cssText += ";position:fixed;left:1100px;top:80px;width:400px;height:300px";
    },
  };
  for (const [kind, make] of Object.entries(breaks)) {
    await page.goto(`${server.url}/?seed=42&frozen=1`);
    await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4);
    await run(8);
    await page.evaluate(make);
    const defects = await page.evaluate(probeLayout);
    assert.ok(defects.some((defect) => defect.startsWith(kind)), `the probe missed "${kind}"; it reported:\n${defects.join("\n") || "(nothing)"}`);
  }
});

// error boundaries

test("error boundary: a panel that fails shows its own card, the rest of the desk works, Try again brings it back", { skip }, async () => {
  await openDesk({ width: 1536, height: 864 });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 10 });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await run(4);
  // the core sends a task without its savings: the task card cannot be drawn
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, chases: m.chases.map((c) => ({ ...c, savings: null })) } : m);
  });
  await run(4);
  let cards = await alerts();
  assert.equal(cards.length, 1, `one failed panel, not ${cards.length}: ${cards.join(" | ")}`);
  assert.match(cards[0], /^Smart Maker & Ladder failed: .+ The rest of the desk works\. Try again, or reload the page\. Try again$/i);
  // the others are all there, and they still work
  const shown = await text();
  for (const words of ["Connect wallet", "Markets", "1-CLICK", "Execution log", "Cancel all", "Flatten all"]) assert.ok(shown.includes(words), `${words} is gone with the failed panel`);
  await press("^Crypto");
  await page.click(() => [...document.querySelectorAll('div[role="button"]')].find((row) => /^(☆|★)?\s*ETH\b/.test(row.innerText)));
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().selected.coin === "ETH", { what: "the market list to select ETH" });
  // Try again on data that is still broken: the card stays, nothing else is disturbed
  await press("^try again$", '[role="alert"]');
  await run(2);
  assert.equal((await alerts()).length, 1, "the panel cannot come back on broken data");
  // the core sends good data again: Try again draws the panel
  const breakTask = await page.evaluate(() => {
    const mangle = String(window.__KERF_SANDBOX__.mangle);
    window.__KERF_SANDBOX__.mangle = null;
    return mangle;
  });
  await run(4);
  await press("^try again$", '[role="alert"]');
  await page.waitFor(() => document.querySelectorAll('[role="alert"]').length === 0 && document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the panel after Try again" });
  // the working task's card, compact: its line says what it chases and that nothing has filled yet
  assert.match((await text()).toUpperCase(), /CHASING BID\s[\s\S]*?(NOTHING FILLED YET|SAVING VS TAKER SO FAR)/, "the task card is drawn again");
  // it fails once more; another tab is not touched by that, and the header's CANCEL ALL still works
  await page.evaluate(`window.__KERF_SANDBOX__.mangle = ${breakTask}`);
  await run(4);
  assert.equal((await alerts()).length, 1, "the same broken data fails the same panel again");
  await mainTab("Edge Radar", "CROSS-DEPLOYER ARB");
  assert.deepEqual(await alerts(), [], "a failed tab does not stick to the next one");
  await press("^cancel all$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all" && r.ok), { what: "CANCEL ALL to reach the core" });
  assert.equal((await state()).chases[0].outcome, "canceled");
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  // a failed render is reported to the console, and nothing else is
  assert.ok(page.errors.length > 0 && page.errors.every((e) => /savings|filled_sz|panel failed|Cannot read properties of null|error boundary|The above error/i.test(e)), page.errors.join("\n"));
});

test("error boundary: a failed header becomes the emergency bar; its CANCEL ALL, FLATTEN ALL and QUIT ENGINE reach the core; Try again restores the header", { skip }, async () => {
  await openDesk({ width: 1536, height: 864 });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 1000, offset_ticks: 15, max_chase_bps: 500 });
  await run(4);
  let s = await state();
  assert.ok(s.positions.length === 1 && s.orders.length === 1, "a position and a working order to act on");
  const breakHeader = () => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, exposure: null } : m);
  };
  await page.evaluate(breakHeader);
  await run(4);
  const bar = await alerts();
  assert.equal(bar.length, 1, bar.join(" | "));
  assert.match(bar[0], /^The header failed \(.+\)\. CANCEL ALL FLATTEN ALL QUIT ENGINE Try again/i);
  const shown = await text();
  assert.ok(!shown.includes("Connect wallet"), "the header itself is gone");
  for (const words of ["Markets", "1-CLICK", "Edge radar", "Execution log"]) assert.ok(shown.includes(words), `${words} went down with the header`);

  // CANCEL ALL: one click
  await press("^cancel all$", '[role="alert"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all" && r.ok), { what: "CANCEL ALL from the emergency bar" });
  await page.waitFor(() => /Cancel all: sent/.test(document.querySelector('[role="alert"]').innerText), { what: "the bar to confirm it" });
  s = await state();
  assert.equal(s.orders.length, 0, "the working order is canceled");
  assert.equal(s.positions.length, 1, "CANCEL ALL keeps the position");

  // FLATTEN ALL: two clicks, the first only arms it
  await press("^flatten all$", '[role="alert"]');
  await page.waitFor(() => /Confirm flatten all/.test(document.querySelector('[role="alert"]').innerText), { what: "the confirm step" });
  assert.equal((await requests("/api/flatten-all")).length, 0, "one click must not flatten");
  await press("^confirm flatten all$", '[role="alert"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL from the emergency bar" });
  s = await state();
  assert.deepEqual([s.positions.length, s.orders.length], [0, 0], "flat: no position, no order");

  // Try again while the data is still broken: the bar stays; with good data the header is back
  await press("^try again$", '[role="alert"]');
  await run(2);
  assert.equal((await alerts()).length, 1, "the header cannot come back on broken data");
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  await run(4);
  await press("^try again$", '[role="alert"]');
  await page.waitFor(() => document.querySelectorAll('[role="alert"]').length === 0 && document.body.innerText.includes("Connect wallet"), { what: "the header after Try again" });
  assert.ok(await hasButton("^setup$"), "the header's own buttons are back");

  // QUIT ENGINE, from a bar that failed again: the engine gets the request and stops
  await page.evaluate(breakHeader);
  await run(4);
  await press("^quit engine$", '[role="alert"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/quit" && r.ok), { what: "QUIT ENGINE from the emergency bar" });
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  // the quit of the emergency bar is the quit of the dialog: the stopped screen takes the page, and nothing knocks on the engine's port
  await page.waitFor(() => /KERF stopped/i.test(document.querySelector("[data-stopped-screen]")?.innerText ?? ""), { what: "the stopped screen after QUIT ENGINE", timeout: 10_000 });
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk() === null), true, "the engine has stopped");
  // RECONNECT finds the engine that was started again (the sandbox makes a new one when the page's socket comes back)
  await page.click(() => document.querySelector("[data-stopped-reconnect]"));
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__.desk()) && !window.__KERF_SANDBOX__.desk().stopped && document.querySelector("[data-stopped-screen]") === null, { what: "the desk again after RECONNECT", timeout: 10_000 });
});

// FLATTEN ALL must not depend on the sound it plays

// an audio device that fails as soon as a sound is started: unplugged, or a context that was closed
const BROKEN_AUDIO = `
  window.__audioThrows = 0;
  window.AudioContext = window.webkitAudioContext = class {
    constructor() { this.state = "running"; this.sampleRate = 48000; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createBuffer(channels, length) { return { sampleRate: 48000, getChannelData: () => new Float32Array(length) }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (next) => next }; }
    createBiquadFilter() { return { type: "", frequency: { setValueAtTime() {} }, Q: { setValueAtTime() {} }, connect: (next) => next }; }
    createOscillator() { return { type: "", frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (next) => next, start() {}, stop() {} }; }
    createBufferSource() {
      return { buffer: null, connect: (next) => next, stop() {}, start() { window.__audioThrows += 1; throw new DOMException("cannot call start: the device is gone", "InvalidStateError"); } };
    }
  };
`;

test("FLATTEN ALL goes out when the audio device throws: the alarm is played before the request and must not stop it", { skip }, async () => {
  const { identifier } = await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: BROKEN_AUDIO });
  try {
    await openDesk({ width: 1536, height: 864 });
    assert.equal(await page.evaluate(() => localStorage.getItem("kerf.sound")), null, "sounds are on, as on a first start");
    await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
    await run(240);
    assert.equal((await state()).positions.length, 1, "a position to flatten");
    // a cue is not repeated within 1.2 s, counted from the page's start: past that, the alarm plays
    await page.waitFor(() => performance.now() > 1400, { what: "the page to be old enough for its first alarm" });

    // the header's own switch: FLATTEN ALL, then Confirm flatten? within its three seconds
    await press("^flatten all$", "header, body");
    await press("^confirm flatten\\?$");
    await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "/api/flatten-all from the header with broken audio", timeout: 8000 });
    await run(2);
    let s = await state();
    assert.deepEqual([s.positions.length, s.orders.length], [0, 0], "the position is closed");
    assert.ok((await page.evaluate(() => window.__audioThrows)) > 0, "the alarm did try to play and the device did throw");

    // the same from the emergency bar (it plays nothing: it must stay that simple)
    await post("/api/chase/start", { coin: "HYPE", is_buy: false, usd: 1000, offset_ticks: 0 });
    await run(240);
    assert.equal((await state()).positions.length, 1);
    await page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, exposure: null } : m);
    });
    await run(4);
    const before_ = (await requests("/api/flatten-all")).length;
    await press("^flatten all$", '[role="alert"]');
    await press("^confirm flatten all$", '[role="alert"]');
    await page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/flatten-all" && r.ok).length > n, { args: [before_], what: "/api/flatten-all from the emergency bar with broken audio" });
    s = await state();
    assert.deepEqual([s.positions.length, s.orders.length], [0, 0]);
    // nothing about audio reached the console as an error, and nothing was left uncaught
    assert.ok(!page.errors.some((e) => /InvalidStateError|uncaught/i.test(e)), page.errors.join("\n"));
  } finally {
    await page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = null;
    });
  }
});

// what a trader reads and presses

/**
 * Everything on screen that can be read: the text of every visible node (SVG included), tooltips,
 * placeholders and the tab's title. Returns the broken tokens it finds and the numbers that are
 * not set in tabular figures. Runs in the page.
 */
function scanScreen() {
  const BAD = [
    ["NaN", /NaN/],
    ["Infinity", /Infinity/],
    ["undefined", /\bundefined\b/],
    ["null", /\bnull\b/],
    ["object", /\[object /],
    // "-0.00", "−0.0%", "-0 bps": a zero with a minus sign
    ["negative zero", /(?<![\d.,])[-−]0(?:\.0+)?(?![\d.,])/],
    // 1e-7, 1.2e+21: JavaScript's exponent notation always carries a sign
    ["exponent", /\d(?:\.\d+)?e[-+]\d/i],
  ];
  const bad = [];
  const loose = [];
  const check = (text, where) => {
    for (const [name, pattern] of BAD) {
      const hit = pattern.exec(text);
      if (hit) bad.push(`${name} in ${where}: "${text.slice(Math.max(0, hit.index - 30), hit.index + 30).replace(/\s+/g, " ")}"`);
    }
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    const text = node.nodeValue ?? "";
    if (!parent || !text.trim() || parent.closest("script, style") || parent.getClientRects().length === 0) continue;
    check(text, "text");
    if (/\d/.test(text) && !getComputedStyle(parent).fontVariantNumeric.includes("tabular-nums")) {
      loose.push(`<${parent.tagName.toLowerCase()} class="${String(parent.getAttribute("class") ?? "").slice(0, 60)}"> "${text.trim().slice(0, 30)}"`);
    }
  }
  for (const el of document.querySelectorAll("[title], [placeholder], [aria-label]")) {
    for (const attribute of ["title", "placeholder", "aria-label"]) {
      const value = el.getAttribute(attribute);
      if (value) check(value, attribute);
    }
  }
  check(document.title, "the tab title");
  return { bad: [...new Set(bad)], loose: [...new Set(loose)].slice(0, 12) };
}

/** Types into a field the way a user does: focus it, select what is there, type. */
async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  await page.cdp("Input.insertText", { text });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

// a form field by the text of its label
const fieldInput = (label) => [...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim().toLowerCase() === label.toLowerCase() && l.offsetParent !== null)?.querySelector("input");
const fieldHint = (label) => [...document.querySelectorAll("main label")].find((l) => l.querySelector(".label")?.textContent.trim().toLowerCase() === label.toLowerCase() && l.offsetParent !== null)?.querySelector(".truncate")?.textContent ?? "";

/**
 * Puts a hand on the page's requests: `hold` keeps the answers of these paths back until
 * `window.__release()`, `refuse` answers them with an error of the core, `drop` fails them like a
 * dead engine. `window.__asked` counts what the page tried to send.
 */
const intercept = (mode, paths, error) => {
  const transport = window.__KERF_SANDBOX__.transport;
  window.__realFetch ??= transport.fetch;
  const real = window.__realFetch;
  window.__asked = [];
  const held = [];
  window.__release = () => {
    transport.fetch = real;
    for (const go of held.splice(0)) go();
  };
  transport.fetch = (path, init) => {
    if (!paths.includes(path)) return real(path, init);
    window.__asked.push(path);
    if (mode === "hold") return new Promise((resolve) => held.push(() => resolve(real(path, init))));
    if (mode === "refuse") return Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error }) });
    return Promise.reject(new TypeError("Failed to fetch"));
  };
};
const asked = (path_) => page.evaluate((p) => window.__asked.filter((x) => x === p).length, path_);
const release = () => page.evaluate(() => window.__release());

test("numbers: no broken token on any tab with a cheap and an expensive market selected, and every figure is tabular", { skip }, async () => {
  await openDesk();
  const found = [];
  const sweep = async (what) => {
    for (const [name, words] of TABS) {
      await mainTab(name, words);
      for (const bottom of BOTTOM_TABS) {
        await press(`^${bottom}`);
        await run(1);
        const seen = await page.evaluate(scanScreen);
        for (const line of seen.bad) found.push(`${what} · ${name} · ${bottom}: ${line}`);
        for (const line of seen.loose) found.push(`${what} · ${name} · ${bottom}: not tabular ${line}`);
      }
    }
  };
  // a desk with nothing on it: every counter is a zero
  for (const coin of ["DOGE", "PURR/USDC", "BTC"]) {
    await post("/api/select", { coin });
    await run(4);
    await sweep(`empty desk, ${coin}`);
  }
  // tasks, fills, positions, stops and a ladder, among them on the cheap and the expensive market
  await post("/api/select", { coin: "HYPE" });
  await fillTheDesk();
  await post("/api/chase/start", { coin: "DOGE", is_buy: true, usd: 11.5, offset_ticks: 0 });
  await post("/api/chase/start", { coin: "BTC", is_buy: false, usd: 25000, offset_ticks: 0, exchange_stop: { stop_pct: 1, tp_pct: 2 } });
  await post("/api/ladder/start", { coin: "DOGE", is_buy: true, orders: 6, start_bps: 5, end_bps: 60, profile: "flat", skew: 3, total_usd: 600, tp_bps: 25 });
  await post("/api/pairs/start", { kind: "carry", leg_a: "PURR/USDC", leg_b: "PURR", usd_per_leg: 500, close_mode: "maker", funding_guard: null });
  await run(240);
  const s = await state();
  assert.ok(s.positions.some((p) => p.coin === "DOGE") && s.positions.some((p) => p.coin === "BTC"), "positions on the cheap and on the expensive market");
  for (const coin of ["DOGE", "BTC"]) {
    await post("/api/select", { coin });
    await run(4);
    await sweep(`busy desk, ${coin}`);
  }
  // the Execution Scorecard and the journal, with fills in them
  await page.click(() => document.querySelector("[data-desk-health]"));
  await page.click(() => document.querySelector('[data-health-row="fees"]'));
  await run(2);
  for (const mode of ["Scorecard", "Journal"]) {
    await press(`^${mode}$`, '[role="dialog"]');
    await page.waitFor(() => !/Loading the journal/.test(document.querySelector('[aria-label="Execution scorecard"]')?.innerText ?? "Loading the journal"), { what: `the ${mode}` });
    const seen = await page.evaluate(scanScreen);
    for (const line of [...seen.bad, ...seen.loose.map((l) => `not tabular ${l}`)]) found.push(`${mode}: ${line}`);
  }
  assert.deepEqual(found, [], `${found.length} broken numbers:\n${found.join("\n")}`);
  assert.deepEqual(page.errors, []);
});

test("order size: the form shows the lot-rounded size the engine sends, and a size under $100 keeps its cents", { skip }, async () => {
  await openDesk();
  await post("/api/select", { coin: "ETH" });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await run(4);
  await typeInto(fieldInput, "11.5", "Size");
  const mid = (await state()).selected.ctx.mid;
  // the lot of ETH is 0.0001: $11.50 buys 0.0068 and some, which rounds to 0.0069 and is sent as 0.0068
  assert.ok(Number((11.5 / mid).toFixed(4)) > Math.floor((11.5 / mid) * 1e4) / 1e4, `at ${mid} rounding and flooring would agree: pick another size`);
  const hint = await page.evaluate(fieldHint, "Size");
  assert.match(hint, /^~ 0\.\d{4} ETH$/, hint);
  const shown = hint.replace(/^~ | ETH$/g, "");
  assert.equal(Number(shown), Math.floor((11.5 / mid) * 1e4) / 1e4, "the hint is the size rounded down to the lot");
  let screen = await text();
  // v1.1.4: the Smart Maker has no READY TO EXECUTE card any more (its summary and button say the size): the summary names it as typed
  assert.match(screen, /Buy 0\.\d{4} ETH · \$11\.50/, "the summary names the size as typed");
  assert.ok(!/Buy \$12\b/i.test(screen) && !/ETH · \$12\b/.test(screen), "$11.50 must not read $12");
  await press("^(Buy|Sell) .* · Smart Maker$");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the start request" });
  const sent = (await requests("/api/chase/start")).at(-1);
  assert.equal(sent.body.usd, 11.5);
  assert.equal(sent.ok, true, sent.error);
  await run(2);
  assert.equal((await state()).chases.at(-1).total_sz, shown, "the engine works the size the form showed");
  screen = await text();
  assert.match(screen, /started: buy \$11\.50 of ETH/, "the toast names the size as typed");
  // $11.90 is the other size that used to read $12
  await typeInto(fieldInput, "11.9", "Size");
  assert.match(await page.evaluate(() => document.querySelector("main").innerText), /Buy 0\.\d{4} ETH · \$11\.90/, "the button names the size as typed, in dollars");
  await post("/api/cancel-all");
  await run(2);
  await press("^dismiss$", "main");
  await run(2);
  assert.match(await text(), /Buy 0\.\d{4} ETH · \$11\.90/);
  assert.deepEqual(page.errors, []);
});

test("CANCEL ALL and FLATTEN ALL show the request on its way and take no second press", { skip }, async () => {
  await openDesk({ width: 1536, height: 864 });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 0 });
  await run(240);
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 1000, offset_ticks: 15, max_chase_bps: 500 });
  await run(4);
  assert.equal((await state()).positions.length, 1, "a position to flatten");
  const killButton = (pattern) => [...document.querySelectorAll("header button")].find((b) => new RegExp(pattern, "i").test(b.textContent.trim()));
  // A button that has a request on its way is held by aria-disabled and aria-busy and is not `disabled` (a disabled button gives the keyboard up: ActionButton, ui.tsx); what keeps
  // it from sending twice is its own lock, so every press below is a press the page really received, and the count is of the requests the page started.
  const label = (pattern) =>
    page.evaluate(
      `(() => { const b = (${killButton})(${JSON.stringify(pattern)}); return b ? { text: b.textContent.trim(), disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled"), ariaBusy: b.getAttribute("aria-busy"), focused: document.activeElement === b } : null; })()`,
    );
  const key = async (name, code, vk, modifiers = 0) => {
    const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, modifiers, windowsVirtualKeyCode: vk, text });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, modifiers, windowsVirtualKeyCode: vk });
  };

  // the core takes its time: the button says so at once, keeps the keyboard it was pressed with, and takes no second press
  await page.evaluate(intercept, "hold", ["/api/cancel-all", "/api/flatten-all"]);
  await press("^cancel all$", "header");
  await page.waitFor(() => window.__asked.length === 1, { what: "CANCEL ALL to be sent" });
  assert.deepEqual(await label("^cancel"), { text: "Canceling…", disabled: false, ariaDisabled: "true", ariaBusy: "true", focused: true }, "taken, held and still the keyboard's, before the core answers");
  // a real second click, a click from script, a real Enter and a real Space on the button, and the hotkey: none of them sends again
  await press("^canceling…$", "header");
  await page.evaluate(`(${killButton})("^cancel").click()`);
  await key("Enter", "Enter", 13);
  await key(" ", "Space", 32);
  await key("X", "KeyX", 88, 10);
  await sleep(150);
  assert.equal(await asked("/api/cancel-all"), 1, "one CANCEL ALL, however often it was pressed");
  assert.equal((await requests("/api/cancel-all")).length, 0, "and the core has not seen it yet");
  assert.deepEqual(await label("^cancel"), { text: "Canceling…", disabled: false, ariaDisabled: "true", ariaBusy: "true", focused: true }, "still on its way, still held, the keyboard still on it");
  await release();
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/cancel-all" && r.ok).length === 1, { what: "the one CANCEL ALL to reach the core" });
  await page.waitFor(() => /Cancel all: 1 engine stopped/.test(document.body.innerText), { what: "the toast that says what it did" });
  assert.deepEqual(await label("^cancel"), { text: "Cancel all", disabled: false, ariaDisabled: null, ariaBusy: null, focused: true }, "itself again once the core answered, with the keyboard where it was");
  assert.equal((await requests("/api/cancel-all")).length, 1);
  // answered: Ctrl+Shift+X is a new request
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "X", code: "KeyX", modifiers: 10, windowsVirtualKeyCode: 88 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "X", code: "KeyX", modifiers: 10, windowsVirtualKeyCode: 88 });
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/cancel-all").length === 2, { what: "Ctrl+Shift+X after the answer" });

  // FLATTEN ALL: two clicks send it once; while it is on its way the button is held
  await page.evaluate(intercept, "hold", ["/api/cancel-all", "/api/flatten-all"]);
  await press("^flatten all$", "header");
  await press("^confirm flatten\\?$", "header");
  await page.waitFor(() => window.__asked.length === 1, { what: "FLATTEN ALL to be sent" });
  assert.deepEqual(await label("^flatten"), { text: "Flattening…", disabled: false, ariaDisabled: "true", ariaBusy: "true", focused: true }, "FLATTEN ALL is held the same way");
  await press("^flattening…$", "header");
  await page.evaluate(`(${killButton})("^flatten").click()`);
  await page.evaluate(`(${killButton})("^flatten").click()`);
  await key("Enter", "Enter", 13);
  await key(" ", "Space", 32);
  await sleep(150);
  assert.equal((await label("^flatten")).text, "Flattening…", "no press asked the question again");
  assert.equal(await asked("/api/flatten-all"), 1, "one FLATTEN ALL");
  assert.equal((await state()).positions.length, 1, "nothing closed before the request went out");
  await release();
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL to reach the core" });
  await run(2);
  const s = await state();
  assert.deepEqual([s.positions.length, s.orders.length], [0, 0], "flat");
  assert.equal((await requests("/api/flatten-all")).length, 1);
  assert.deepEqual(await label("^flatten"), { text: "Flatten all", disabled: false, ariaDisabled: null, ariaBusy: null, focused: true }, "itself again once the core answered");
  assert.deepEqual(page.errors, []);
});

test("an exchange refusal is shown with what to do, and the exchange's own words under it", { skip }, async () => {
  await openDesk();
  await post("/api/select", { coin: "ETH" });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await run(4);
  // the message without the cross that closes it
  const errorLine = () => page.evaluate(() => [...(document.querySelector("main [data-error-line]")?.innerText ?? "").split("\n")].filter((line) => line.trim() !== "×").join("\n"));
  const startTop = () => page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => /^(buy|sell) .* · smart maker$/i.test(b.textContent.trim())).getBoundingClientRect().top);
  // the button is pressed again after a refusal: it must be where it was, before the book impact
  // has its answer and after the error is on screen
  const top = await startTop();
  const refusals = [
    ["Insufficient margin to place order. asset=1", /^Not enough free margin for this order\. Lower the size, raise the leverage or add collateral\.$/],
    ["Order must have minimum value of $10. asset=1", /^The order is below Hyperliquid's \$10 minimum\./],
    ["exchange rejected the request: Builder fee has not been approved.", /^The builder fee is not approved for this account\. Open Setup/],
    ['{"status":"err","response":"Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $4290.00."}', /^The request budget of this address is used up/],
  ];
  for (const [raw, hint] of refusals) {
    await page.evaluate(intercept, "refuse", ["/api/chase/start"], raw);
    // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
    await sleep(450);
    await press("^(Buy|Sell) .* · Smart Maker$");
    await page.waitFor(() => window.__asked.length === 1 && Boolean(document.querySelector("main [data-error-line]")), { what: `the refusal "${raw.slice(0, 40)}" on screen` });
    const [first, second, ...rest] = (await errorLine()).split("\n").filter(Boolean);
    assert.match(first, hint);
    assert.match(second, /^Hyperliquid: /, "the original text stays visible");
    assert.ok(second.includes(raw.startsWith("{") ? "Too many cumulative requests sent (10001 > 10000)" : raw), second);
    assert.ok(!/[{}"]|\[object/.test(`${first}${second}`), "no raw JSON on screen");
    assert.deepEqual(rest, []);
    assert.equal(await startTop(), top, "the start button stays where it was when the error appears");
    await release();
  }
  // the engine is gone: the form says so and what to check
  await page.evaluate(intercept, "drop", ["/api/chase/start"]);
  // a person's second press: a button that has just sent holds for 0.4 s (one press, one order)
  await sleep(450);
  await press("^(Buy|Sell) .* · Smart Maker$");
  await page.waitFor(() => /No answer from the local KERF engine/.test(document.querySelector("main [data-error-line]")?.innerText ?? ""), { what: "the lost engine on screen" });
  assert.match(await errorLine(), /^No answer from the local KERF engine\. Check that kerf is still running on this computer, then try again\.\s+Browser: Failed to fetch$/);
  await release();
  // the desk's own refusal, in a toast: closing a quarter of a $30 position is under $10, and the core says so with what to do instead (it sends nothing)
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 30, offset_ticks: 0 });
  await run(240);
  assert.equal((await state()).positions.length, 1);
  await press("^Positions");
  await run(1);
  // the 25% of the Positions row (in its More popover since v1.2.3: 25 / 75 % at market, Chase Exit), not the quick size of the form
  const quarter = '[data-more-menu="ETH"] [data-close-share="0.25"]';
  const openMore = async () => {
    if (!(await page.evaluate(() => document.querySelector('[data-more-menu="ETH"]') !== null))) {
      await page.click(() => document.querySelector('section.panel tbody [data-more="ETH"]'));
      await page.waitFor(() => document.querySelector('[data-more-menu="ETH"]') !== null, { what: "the popover" });
    }
  };
  await openMore();
  const closeQuarter = async () => {
    await openMore();
    return page.click((selector) => document.querySelector(selector), quarter);
  };
  const toastOf = (what) => page.evaluate((re) => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText).find((t) => new RegExp(re).test(t)) ?? null, what);
  // the desk's own refusal: a quarter of a $30 position is under $10, so the button is off and its tooltip says what to do instead (nothing is sent)
  const off = await page.evaluate((selector) => ({ disabled: document.querySelector(selector).disabled, title: document.querySelector(selector).title }), quarter);
  assert.equal(off.disabled, true);
  assert.match(off.title, /^25% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share/);
  assert.equal((await state()).positions.length, 1, "nothing was closed");
  // a position big enough: the exchange itself refuses the same close (1-click is unlocked, so it goes at once): what to do, and the exchange's own words under it
  await post("/api/oneclick/arm", { on: true });
  await post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 300, offset_ticks: 0 });
  await run(240);
  await page.waitFor((selector) => document.querySelector(selector) && !document.querySelector(selector).disabled, { args: [quarter], what: "the 25% button on" });
  await page.evaluate(intercept, "refuse", ["/api/positions/close"], "Order must have minimum value of $10. asset=1");
  await closeQuarter();
  await page.waitFor(() => window.__asked.length === 1, { what: "the close sent" });
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Hyperliquid: Order must have minimum value of \$10/.test(t.innerText)), { what: "the exchange's refusal in a toast" });
  const exchange = await toastOf("Hyperliquid: Order must have minimum value");
  assert.match(exchange, /ETH: 25% not closed: The order is below Hyperliquid's \$10 minimum\. Raise the size to \$10 or more\.\s+Hyperliquid: Order must have minimum value of \$10/);
  await release();
  // a console error would be a second, raw copy of the refusal
  assert.deepEqual(page.errors, []);
});

test("PAPER and LIVE, TESTNET and MAINNET: LIVE is a calm amber chip in the header, with no red strip and no caption under the buttons", { skip }, async () => {
  await openDesk({ width: 1536, height: 864 });
  // the desk as the engine of a real session describes itself; the hello goes out once per
  // connection, so QUIT ENGINE drops it and the page's own reconnect brings the next one
  const session = async (execMode, network, { order = false } = {}) => {
    await page.evaluate(
      (mode, net) => {
        window.__KERF_SANDBOX__.mangle = (m) => (m.t === "hello" ? { ...m, exec_mode: mode, mode, network: net, sandbox: false } : m);
      },
      execMode,
      network,
    );
    // this desk was started before (the settings say so): a new core does not make it a first start, whose CLEAN workspace has no main tabs
    await post("/api/prefs", { section: "setup", value: { v: 1, tab: "account", level: "basic", welcomed: true } });
    // a new core for the page: QUIT ENGINE shows KERF Stopped (the page asks nothing by itself any more), Reconnect starts the next one
    await post("/api/quit").catch(() => {});
    await page.waitFor(() => document.querySelector("[data-stopped-reconnect]") !== null, { what: "the stopped screen after the quit" });
    await page.click(() => document.querySelector("[data-stopped-reconnect]"));
    await page.waitFor((mode, net) => Boolean(window.__KERF_SANDBOX__.desk()) && document.querySelector("header [data-mode-chip]")?.dataset.modeChip === mode && document.querySelector("header [role=group][data-network]")?.dataset.network === net, {
      args: [execMode, network],
      what: `the ${execMode} desk on ${network}`,
      timeout: 10_000,
    });
    await run(8);
    // a desk with no account opens no dialog by itself (v1.2.3): a wizard that is open is closed, as before
    await page.evaluate(() => document.querySelector("[data-connect-wizard] [data-wizard-close]")?.click());
    await page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "no wizard over the desk" });
    // an order in the new core's log: the line under the Smart Maker's button is the PAPER note, not the first-order hint
    if (order) {
      await post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
      await run(4);
    }
    await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    // the chip's colors settle over 120 ms
    await sleep(300);
    return page.evaluate(() => {
      const banner = document.querySelector("[data-mode-banner]");
      const lit = (group) => {
        const on = [...document.querySelectorAll(`header ${group} button`)].filter((b) => b.getAttribute("aria-pressed") === "true");
        return on.map((b) => ({ text: b.innerText.trim().toLowerCase(), framed: /239, 195, 88/.test(getComputedStyle(b).borderTopColor) }));
      };
      const rgba = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
      // red as the desk's ask colour: strong red, little green and blue
      const isRed = (css) => {
        const [r, g, b, a = 1] = rgba(css);
        return a > 0.05 && r > 170 && g < 110 && b < 110;
      };
      const chip = document.querySelector("header [data-mode-chip]");
      const chipStyle = getComputedStyle(chip);
      const note = document.querySelector("main [data-exec-note]");
      // a strip that spans the window under the header, in any color: the old LIVE strip
      const wide = [...document.querySelectorAll("#root > div > *")].filter((el) => el.getBoundingClientRect().width >= window.innerWidth * 0.9 && el.getBoundingClientRect().height < 40 && el.tagName !== "HEADER" && el.innerText.trim() !== "");
      // red LIVE words anywhere in the header or the work area
      const redLive = [...document.querySelectorAll("header *, main *")].filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && /\bLIVE\b/.test(n.nodeValue)) && isRed(getComputedStyle(el).color)).map((el) => el.textContent.trim().slice(0, 50));
      const redBackdrops = [...document.querySelectorAll("header *")].filter((el) => /live/i.test(el.getAttribute("data-mode-chip") ?? "") && isRed(getComputedStyle(el).backgroundColor));
      return {
        banner: banner ? banner.textContent : null,
        bannerKind: banner?.dataset.modeBanner ?? null,
        mode: lit("[data-exec-mode]"),
        network: document.querySelector("header [data-mode-switch]").dataset.network,
        chipDot: Boolean(chip.querySelector("[data-live-dot]")),
        chipRed: isRed(chipStyle.color) || isRed(chipStyle.backgroundColor) || redBackdrops.length > 0,
        chipColor: chipStyle.color,
        chipWhole: chip.scrollWidth <= chip.clientWidth + 0.5,
        note: note ? note.textContent : null,
        noteKind: note?.dataset.execNote ?? null,
        noteWeight: note ? Number(getComputedStyle(note).fontWeight) : 0,
        strips: wide.map((el) => el.innerText.trim().slice(0, 60)),
        redLive,
        // the line under the Smart Maker's button, whatever it holds
        underButton: document.querySelector("main [data-ticket-foot]")?.innerText.replace(/\s+/g, " ") ?? "",
      };
    });
  };

  const live = await session("live", "mainnet");
  // no full-width strip at all under the header, and no red LIVE words anywhere
  assert.equal(live.banner, null, "no strip in LIVE");
  assert.deepEqual(live.strips, [], "nothing spans the window under the header");
  assert.deepEqual(live.redLive, [], "no LIVE word is red");
  assert.deepEqual(live.mode, [{ text: "live · mainnet", framed: true }], "one mode is lit, LIVE, and it carries a thin frame: the chip says Live · mainnet in full");
  assert.equal(live.chipDot, true, "with its status dot");
  assert.equal(live.chipRed, false, "and it is not red");
  assert.equal(live.chipColor, "rgb(239, 195, 88)", "but the desk's amber");
  assert.equal(live.chipWhole, true);
  // the caption under the submit button is gone, and so is every word of it
  assert.equal(live.note, null, "no caption under the button");
  assert.doesNotMatch(live.underButton, /real orders|signed by your agent wallet|Live on mainnet/i, live.underButton);

  // before the session's first order the Smart Maker's line says what pressing the button does (v123-first-run.test.mjs); with one in the log it is the PAPER note
  const paper = await session("paper", "mainnet", { order: true });
  assert.equal(paper.banner, "Paper on mainnet market data - simulated fills, nothing is sent to the exchange");
  assert.equal(paper.bannerKind, "paper");
  assert.deepEqual(paper.mode, [{ text: "paper", framed: false }]);
  assert.equal(paper.chipDot, false, "PAPER has no LIVE dot");
  // PAPER keeps its useful notes: the strip and the line under the button
  assert.equal(paper.note, "Paper: fills on real market data");
  assert.equal(paper.noteKind, "paper");
  // the strip is drawn in capitals: the paper one must not hold the word LIVE at all
  assert.ok(!/live|▲/i.test(paper.banner) && !/live/i.test(paper.note));

  const testnet = await session("paper", "testnet");
  assert.equal(testnet.banner, "Paper on testnet market data - simulated fills, nothing is sent to the exchange");
  // the network is the mode switch's own: its data-network says it, and only LIVE carries the frame
  assert.equal(testnet.network, "testnet");
  assert.equal(paper.network, "mainnet");
  const liveTestnet = await session("live", "testnet");
  assert.equal(liveTestnet.banner, null, "no strip in LIVE on TESTNET either");
  assert.deepEqual(liveTestnet.mode, [{ text: "live · testnet", framed: true }]);
  assert.equal(liveTestnet.note, null);
  assert.deepEqual(liveTestnet.redLive, []);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
});

test("carry: START waits for a preview of the size on screen, and says why", { skip }, async () => {
  await openDesk();
  await mainTab("Pairs / Spread", "PAIR ENTRY");
  await press("^Spot-Perp Carry$", "main");
  await page.waitFor(() => Boolean(document.querySelector('main [data-carry-preview="fresh"]')), { what: "the first carry preview" });
  const start = () =>
    page.evaluate(() => {
      const b = [...document.querySelectorAll("main button")].find((x) => /^open carry/i.test(x.textContent.trim()));
      return { blocked: b.getAttribute("aria-disabled") === "true", why: b.title, preview: document.querySelector("main [data-carry-preview]")?.dataset.carryPreview ?? "none" };
    });
  assert.deepEqual(await start(), { blocked: false, why: "", preview: "fresh" }, "with a fresh preview START is open");

  // another size, and the engine has not answered for it yet
  await page.evaluate(intercept, "hold", ["/api/carry/preview"]);
  await typeInto(fieldInput, "2000", "Size per leg");
  await page.waitFor(() => window.__asked.length >= 1, { what: "the preview of the new size to be asked" });
  let now = await start();
  assert.equal(now.blocked, true, "no preview of this size: START must not look ready");
  assert.match(now.why, /^Waiting for the carry preview: /);
  assert.equal(now.preview, "stale", "the preview of the size before is marked out of date");
  // pressed anyway: the reason, and nothing sent
  await press("^open carry", "main");
  await page.waitFor(() => /Waiting for the carry preview/.test(document.querySelector("main [data-error-line]")?.innerText ?? ""), { what: "the reason under the button" });
  assert.equal((await requests("/api/pairs/start")).length, 0);
  await release();
  await page.waitFor(() => document.querySelector("main [data-carry-preview]")?.dataset.carryPreview === "fresh", { what: "the preview of the new size" });
  now = await start();
  assert.deepEqual([now.blocked, now.preview], [false, "fresh"]);

  // the engine stops answering: START says there is no preview and why
  await page.evaluate(intercept, "drop", ["/api/carry/preview"]);
  await typeInto(fieldInput, "3000", "Size per leg");
  await page.waitFor(() => /^No carry preview: No answer from the local KERF engine/.test([...document.querySelectorAll("main button")].find((x) => /^open carry/i.test(x.textContent.trim())).title), { what: "the failed preview on the button" });
  assert.equal((await start()).blocked, true);
  await release();
});

test("pair cards: spread PnL, funding, fees by leg, net and the realized APR fit at every size", { skip }, async () => {
  await openDesk();
  await post("/api/pairs/start", { kind: "carry", leg_a: "@107", leg_b: "HYPE", usd_per_leg: 2000, close_mode: "taker", funding_guard: null });
  await post("/api/pairs/start", { kind: "spread", leg_a: "xyz:NVDA", leg_b: "io:NVDA", long_spread: true, usd_per_leg: 3000, beta: 1, tp_pct: null, sl_pct: null });
  // the sandbox settles a funding hour every simulated minute
  await run(1200);
  const s = await state();
  const carry = s.pairs.find((p) => p.config.kind === "carry");
  assert.ok(carry.funding_payments >= 1, `no payment on the carry: ${JSON.stringify(carry)}`);
  await mainTab("Pairs / Spread", "PAIR ENTRY");
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await run(1);
    const lines = await page.evaluate(() => [...document.querySelectorAll("main [data-pair-ledger]")].map((n) => n.innerText.replace(/\s+/g, " ").trim()));
    assert.equal(lines.length, 2, `${width}x${height}: ${JSON.stringify(lines)}`);
    // v1.2.1: the ledger is a row of tiles, each with its name in sentence case over its value
    const card = lines.find((line) => line.includes("Net carry PnL"));
    assert.match(card, /^Spread PnL [+-]\$[\d.,]+ Funding accrued [+-]\$[\d.]+ Fees \$[\d.,]+ Net carry PnL [+-]\$[\d.,]+ Fees by leg spot \$[\d.]+ \+ perp \$[\d.]+ \+ builder \$[\d.]+ Realized funding [+-]\d+\.\d% APR, \d+ payments?$/, card);
    assert.ok(lines.some((line) => /Net PnL .* Fees by leg A \$[\d.]+ \+ B \$[\d.]+ \+ builder/.test(line)), JSON.stringify(lines));
    const defects = await page.evaluate(probeLayout);
    assert.deepEqual(defects, [], `${width}x${height}: ${defects.join("\n")}`);
  }
  assert.ok(!/\bNaN\b|Infinity|\bundefined\b/.test(await text()), "a broken number on screen");
  assert.deepEqual(page.errors, []);
});

test("take-profit ladder and trail: the stop fields, the position row and the protect popover hold at 1280x720 and 1920x1080", { skip }, async () => {
  const defects = [];
  const probe = async (where) => {
    for (const [width, height] of [
      [1280, 720],
      [1920, 1080],
    ]) {
      await page.viewport(width, height);
      await run(1);
      for (const defect of await page.evaluate(probeLayout)) defects.push(`${width}x${height} · ${where}: ${defect}`);
    }
  };
  const clickText = (label, titleStart) => page.click((l, t) => [...document.querySelectorAll("main button, [data-overlay] button")].find((b) => b.offsetParent !== null && b.textContent.trim() === l && (b.title ?? "").startsWith(t)), label, titleStart);
  await openDesk({ width: 1280, height: 720 });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  // the stop fields: a ladder of three rungs by default, a fourth added, never a fifth
  await press("^Attach Exchange Stop");
  await clickText("ladder", "up to");
  await run(1);
  assert.equal(await page.evaluate(() => document.querySelectorAll("main [data-tp-ladder] input").length), 6, "three rungs of distance and share");
  await press("^\\+ rung$", "main");
  await run(1);
  assert.equal(await page.evaluate(() => document.querySelectorAll("main [data-tp-ladder] input").length), 8);
  assert.equal(await hasButton("^\\+ rung$", "main"), false, "a fifth rung cannot be added");
  // the first three close the whole position: the fourth asks for a share taken from them
  assert.match(await text(), /rung 4: the share must be above 0/);
  await probe("stop fields with four rungs");
  await page.click(() => [...document.querySelectorAll("main [data-tp-ladder] button")].find((b) => b.title === "Remove rung 4"));
  await run(1);
  assert.match(await text(), /100% closed by rungs/);

  // a position with a ladder: the row shows it, Set SL offers it again
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: 0, exchange_stop: { stop_pct: 5, tp_ladder: [{ pct: 2, share_pct: 30 }, { pct: 4, share_pct: 30 }, { pct: 6, share_pct: 40 }] } });
  await run(240);
  const s = await state();
  assert.equal(s.orders.filter((o) => o.tpsl === "tp" && o.rung).length, 3, "one take-profit order per rung, each tagged with its rung");
  await press("^Positions");
  await run(1);
  assert.equal(await page.evaluate(() => document.querySelector("[data-ladder-state]")?.textContent), "TP x3");
  await press("^(Set|Move) SL$");
  await run(1);
  assert.equal(await page.evaluate(() => document.querySelectorAll("td [data-tp-ladder] input").length), 6, "the resting ladder is offered as it is");
  await probe("positions with a ladder and Set SL open");
  await page.click(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Arm stop")?.parentElement.querySelector("button.btn-ghost"));
  await run(1);

  // a popover lies over the page by design: it must fit the window, its own controls apart and its names whole
  // (the popover is looked at in the window it was opened in: from v1.2.3 the row's actions stand in another place at 1280 and at 1920, so a change of window
  // draws the row again and closes its popover; the layout of the page is probed at both sizes by `probe`)
  const fitPopover = async (where) => {
    for (const [width, height] of [await page.evaluate(() => [window.innerWidth, window.innerHeight])]) {
      await page.viewport(width, height);
      await run(1);
      const found = await page.evaluate(() => {
        const pop = document.querySelector("[data-overlay]");
        if (!pop) return ["the popover is gone"];
        const out = [];
        const r = pop.getBoundingClientRect();
        if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) out.push(`the popover reaches past the window (${Math.round(r.left)}, ${Math.round(r.top)}, ${Math.round(r.right)}, ${Math.round(r.bottom)})`);
        const controls = [...pop.querySelectorAll("button, input")].filter((el) => el.offsetParent !== null);
        for (const [i, a] of controls.entries()) {
          for (const b of controls.slice(i + 1)) {
            const x = a.getBoundingClientRect();
            const y = b.getBoundingClientRect();
            if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1.5 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1.5) out.push(`"${a.textContent || a.value}" lies on "${b.textContent || b.value}"`);
          }
        }
        for (const label of pop.querySelectorAll(".label")) if (label.scrollWidth > label.clientWidth + 1) out.push(`"${label.textContent}" is cut off`);
        return out;
      });
      for (const defect of found) defects.push(`${width}x${height} · ${where}: ${defect}`);
    }
  };
  const popover = () => page.evaluate(() => document.querySelector("[data-overlay]")?.innerText.replace(/\s+/g, " ") ?? "");
  const typeField = (index, value) =>
    page.evaluate(
      (i, v) => {
        const input = document.querySelectorAll("[data-overlay] [data-auto-be-fields] input")[i];
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      },
      index,
      value,
    );

  // the protect popover opens on Auto-BE: the trigger in % or bps, After TP1, the offset beyond the fee breakeven, and the stop they make
  await press("^Protect$");
  await run(1);
  assert.match(await popover(), /Trigger % bps .*After TP1.*Offset bps beyond fee BE/i);
  assert.match(await popover(), /stop to \$[\d,.]+ \(entry \$[\d,.]+ \+ fees\) once the exchange mark reaches \$[\d,.]+ · now \$[\d,.]+/);
  assert.equal(await page.evaluate(() => document.querySelector("[data-overlay] [data-auto-be-fields] input").value), "0.8");
  await clickText("bps", "the profit in basis points");
  await run(1);
  assert.equal(await page.evaluate(() => document.querySelector("[data-overlay] [data-auto-be-fields] input").value), "80", "0.8% is 80 bps");
  await page.click(() => [...document.querySelectorAll("[data-overlay] [role=switch]")].find((b) => b.textContent.includes("After TP1")));
  await run(1);
  assert.match(await popover(), /once the exchange mark reaches \$[\d,.]+ or the first take-profit fills/);
  assert.doesNotMatch(await popover(), /no take-profit is set/, "the position has a ladder");
  await typeField(1, "25");
  await run(1);
  // v1.2.0: breakeven itself is the core's own price (position.be, the one a click on BE sets); the Auto-BE's offset is said on top of it,
  // not folded into a second price worked out by the page
  assert.match(await popover(), /stop to breakeven \$[\d,.]+ \+ 25 bps \(entry \$[\d,.]+ \+ fees \+ 25 bps\)/);
  await fitPopover("Auto-BE popover");
  // the first take-profit alone: nothing in the trigger field, no level to reach
  await typeField(0, "");
  await run(1);
  assert.match(await popover(), /^.*stop to breakeven \$[\d,.]+ \+ 25 bps \(entry \$[\d,.]+ \+ fees \+ 25 bps\) once the first take-profit fills/);
  // a trigger the core would refuse is named, nothing is previewed
  await clickText("%", "the profit in %");
  await typeField(0, "150");
  await run(1);
  assert.match(await popover(), /Trigger: 0\.01 to 100%, or empty for the first take-profit alone/);
  await press("^Cancel$", "[data-overlay]");
  await run(1);

  // the protect popover: a trail in bps that starts at once
  await press("^Protect$");
  await run(1);
  await press("^Step Trailing$");
  await clickText("now", "Trails from the first mark");
  await clickText("bps", "Distance in basis points");
  await run(1);
  assert.match(await page.evaluate(() => document.querySelector("[data-overlay]")?.innerText ?? ""), /stop 50 bps behind the best mark from now/);
  await fitPopover("trail popover");
  await press("^Arm$");
  await run(4);
  assert.equal((await state()).protectors.find((p) => p.coin === "HYPE")?.badge, "TRAILING");
  assert.deepEqual(defects, [], `${defects.length} layout defects:\n${defects.join("\n")}`);
  assert.deepEqual(page.errors, []);
});

test("chart: a price of the axis grid is never written under a tag", { skip }, async () => {
  await openDesk();
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  // a position with a stop and a take-profit, and a resting order: more tags on the axis
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, exchange_stop: { stop_pct: 0.4, tp_pct: 0.4 } });
  await run(240);
  await press("^Candles$", "main");
  let left = 0;
  let charts = 0;
  try {
    for (const coin of ["HYPE", "BTC", "ETH", "SOL", "DOGE", "xyz:NVDA", "xyz:GOLD", "PURR/USDC", "XRP", "SUI"]) {
      for (const interval of ["1m", "5m"]) {
        await post("/api/select", { coin });
        await press(`^${interval}$`, "main");
        await run(2);
        const rows = await page.waitFor((market) => (window.__KERF_SANDBOX__.desk().state().selected.coin === market ? document.querySelector("main [data-axis-rows]")?.dataset.axisRows : ""), { args: [coin], what: `the candle chart of ${coin}` });
        const [written, hidden, tags] = rows.split("|").map((part) => (part ? part.split(",").map(Number) : []));
        assert.ok(tags.length >= 1, `${coin}: the last price has its tag`);
        for (const y of written) assert.ok(tags.every((tag) => Math.abs(tag - y) >= 13), `${coin} ${interval}: the grid price at ${y} px is written ${Math.min(...tags.map((tag) => Math.abs(tag - y)))} px from a tag (${tags.join(", ")})`);
        for (const y of hidden) assert.ok(tags.some((tag) => Math.abs(tag - y) < 13), `${coin} ${interval}: the grid price at ${y} px is left out with no tag near it`);
        assert.ok(written.length + hidden.length >= 2, `${coin} ${interval}: the axis has a grid`);
        left += hidden.length;
        charts += 1;
      }
    }
  } finally {
    // the chart mode is remembered in the browser: back to the default for whoever comes next
    await page.evaluate(() => {
      localStorage.removeItem("kerf.pulseChart");
      localStorage.removeItem("kerf.candleInterval");
    });
  }
  assert.ok(left > 0, `on ${charts} charts no grid price ever came near a tag: the check saw nothing`);
  assert.deepEqual(page.errors, []);
});

test("weekend AUTO: the countdown sits in a tight top bar and the Guard tab, ticks, and the switch at the window shows", { skip }, async () => {
  await openDesk({ width: 1280, height: 720 });
  await fillTheDesk();
  const header = () =>
    page.evaluate(() => {
      const bar = document.querySelector("header");
      const chip = bar.querySelector("[data-weekend-countdown]");
      const kill = [...bar.querySelectorAll("button")].filter((b) => /cancel all|flatten all/i.test(b.textContent));
      return {
        chip: chip && chip.offsetParent !== null ? chip.getAttribute("aria-label") : null,
        lines: chip?.innerText.split("\n").map((line) => line.trim()) ?? [],
        color: chip ? getComputedStyle(chip.lastElementChild).color : null,
        right: bar.getBoundingClientRect().right,
        kill: kill.map((b) => b.getBoundingClientRect().right),
        setup: [...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "Setup")?.getBoundingClientRect().right ?? 0,
      };
    });
  const before = await header();
  assert.equal(before.chip, null, "no countdown while the mode is OFF");
  // the sandbox runs on the visitor's clock: a window three hours from now, whatever the day
  const opens = (await state()).now + 3 * 3_600_000;
  await post("/api/guard/weekend", { mode: "auto", start: weekTimeAt(opens), end: weekTimeAt(opens + 86_400_000) });
  await run(2);
  const shown = await header();
  assert.match(shown.chip, /^Weekend strict in (2h 59m|3h 0m)$/);
  assert.deepEqual(shown.lines, ["Weekend strict", shown.chip.slice("Weekend strict ".length)], "two lines, like the bar's other readouts");
  assert.ok(shown.kill.length === 2 && shown.setup <= shown.right + 0.5, "the kill switches and Setup stay in the bar");
  assert.notEqual(shown.color, "rgb(184, 255, 44)", "quiet, not lime");
  assert.notEqual(shown.color, "rgb(236, 97, 107)", "quiet, not red");
  const defects = await layoutDefects(false);
  assert.deepEqual(defects, [], `${defects.length} layout defects with the countdown shown:\n${defects.join("\n")}`);

  // A window that opens in a minute and a half: the switch, both countdowns, the reason on the tab.
  await page.viewport(1280, 720);
  const now = (await state()).now;
  await post("/api/guard/weekend", { start: weekTimeAt(now + 90_000), end: weekTimeAt(now + 6 * 60_000) });
  await mainTab("HIP-3 Guard", "PROTECTION PROFILE");
  await run(8 * 100);
  const guard = (await state()).guard;
  assert.equal(guard.profile, "weekend_strict");
  assert.equal(guard.weekend.strict, true);
  const inside = await header();
  assert.match(inside.chip, /^Weekend strict - ends in [34]m \d\ds$/);
  await run(8);
  const later = await header();
  assert.notEqual(later.chip, inside.chip, "it ticks with the core's clock");
  const tab = await page.evaluate(() => ({
    reason: document.querySelector("main [data-weekend-in-force]")?.innerText.replace(/\s+/g, " ") ?? "",
    pressed: [...document.querySelectorAll("main button[aria-pressed='true']")].map((b) => b.textContent.trim()),
  }));
  assert.match(tab.reason, /^Weekend strict - ends in \dm \d\ds Weekend strict in force: the weekend window runs until \w{3} \d\d:\d\d UTC\. Then Standard comes back/);
  assert.ok(tab.pressed.includes("WEEKEND STRICT") && tab.pressed.includes("Auto"), JSON.stringify(tab.pressed));
  const shownText = await text();
  assert.match(shownText, /WEEKEND STRICT in force: the weekend window opened/, "the switch is in the logs");
  const insideDefects = [];
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await run(1);
    for (const defect of await page.evaluate(probeLayout)) insideDefects.push(`${width}x${height}: ${defect}`);
  }
  assert.deepEqual(insideDefects, [], insideDefects.join("\n"));
  // The countdown is the first chip of the bar and the last to leave it (src/headerFit.ts drops the other chips first, and they stay in Desk Health):
  // the dead man's switch held for a stop and the rate guard slowing down still leave room for the countdown at 1280 px.
  await page.viewport(1280, 720);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, dms: { ...m.dms, enabled: true, held_for_stop: true }, rate_guard: { ...m.rate_guard, state: "budget-low" } } : m);
  });
  await run(3);
  const compact = await header();
  assert.match(compact.chip, /^Weekend strict - ends in /, "the countdown stays while the compact bar holds it");
  assert.ok(compact.kill.length === 2 && compact.setup <= compact.right + 0.5, "and the kill switches and Setup are in the bar");
  assert.deepEqual(await page.evaluate(probeLayout), [], "whole");
  // The widest state chips together (those two, the reference feeds, a recorder that dropped records) and an account in the bar: the other chips
  // leave the bar before the countdown does, nothing overflows, the kill switches stay in it.
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) =>
      m.t === "state"
        ? { ...m, dms: { ...m.dms, enabled: true, held_for_stop: true }, rate_guard: { ...m.rate_guard, state: "budget-low" }, reference: { allowed: true, quotes: [] }, recording: { ...m.recording, dropped: 3 }, keep_awake: { on: true, display: true, active: true, method: "x", error: null } }
        : m;
    const core = window.__KERF_SANDBOX__.desk();
    core.send({ ...core.hello(), sandbox: false, account: "0x1234567890abcdef1234567890abcdef12345678", account_role: { kind: "master" }, accounts: [{ name: "Main desk account", address: "0x1234567890abcdef1234567890abcdef12345678" }] });
  });
  await run(2);
  await run(1);
  const crowded = await header();
  // the toast of the account change keeps its Dismiss button off every control, and re-reads the page every 400 ms: the layout is looked at once it has
  // settled (a state: no defect), for up to two seconds, so the 21 px the sandbox's strip no longer takes do not turn that re-read into a defect
  let crowdedDefects = await page.evaluate(probeLayout);
  for (let waited = 0; crowdedDefects.length > 0 && waited < 2000; waited += 100) {
    await sleep(100);
    crowdedDefects = await page.evaluate(probeLayout);
  }
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
    // the desk is the sandbox again: no account, no chips
    const core = window.__KERF_SANDBOX__.desk();
    core.send(core.hello());
  });
  assert.deepEqual(crowdedDefects, [], crowdedDefects.join("\n"));
  assert.ok(crowded.kill.length === 2 && crowded.setup <= crowded.right + 0.5);
  assert.match(crowded.chip, /^Weekend strict - ends in /, "the other chips leave the bar before the countdown does");
  await run(2);
  await run(1);
  assert.match((await header()).chip, /^Weekend strict - ends in /, "and it is there after the desk is quiet again");
  // a click on the countdown opens the Guard tab from anywhere
  await mainTab("Edge Radar", "CROSS-DEPLOYER ARB");
  await page.click(() => document.querySelector("header [data-weekend-countdown]"));
  await page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("PROTECTION PROFILE"), { what: "the Guard tab" });
  await post("/api/guard/weekend", { mode: "off" });
  await run(2);
  assert.equal((await header()).chip, null);
  assert.deepEqual(page.errors, []);
});
