// The v1.2.3 UI audit: a runner, not a test (`node tests/v123-audit-run.mjs`). It walks every screen of the desk on its simulated core
// in a real browser (headless system Chrome over the DevTools protocol, tests/browser.mjs), at the sizes and device pixel ratios of the
// matrix, runs the in-page checks of tests/v123-audit-lib.mjs on each, saves a PNG of each, and writes what it found as JSON
// (raw: every finding of every scene; grouped: one line per root cause).
//
//   node tests/v123-audit-run.mjs --slice a                      the first slice: four workspaces, every bottom tab, Setup; 4 sizes, DPR 1
//   node tests/v123-audit-run.mjs --slice full                   the whole matrix: + DPR 1.5 / 2, pop-outs, dialogs, menus, states
//   node tests/v123-audit-run.mjs --slice gate                   a subset that runs in minutes (the one a gate test would use)
//   options: --sizes 1366x768,1920x1080  --dprs 1,2  --only <regex on the tour id>  --workers 2  --out <dir>  --no-shots
//            --sandbox <dir> (a built sandbox to reuse; built once into <out>/sandbox otherwise)  --rebuild  --label <name>  --list
//
// A tour opens the desk once at a size and walks several views of it (a view = one screen as it stands: probe, shot, record). What makes a
// scene non-deterministic is listed in the report (notes/report-C0.md); what this runner does about it: a fixed seed, the simulated clock
// held (`frozen=1`, it moves only by `run(n)`), animations and the caret switched off before a picture, fonts waited for, the pointer
// parked in a corner, a settle wait for finite animations.
//
// At most `--workers` Chrome instances at a time (default 2).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, serve } from "./browser.mjs";
import { Desk } from "./desk-page.mjs";
import { failedRequests } from "./v121-audit-lib.mjs";
import { DPRS, SIZES, WORKSPACES, bottomTabs, enumeration, focusState, probeAll, signature, LABS_BOTTOM, MAIN_TABS, SETUP_TABS, PANEL_KINDS, PANEL_TITLES, POP_KINDS, POP_PANELS } from "./v123-audit-lib.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";
import { popTrades } from "../src/popout.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SIZE_CORE = [
  [1366, 768],
  [1920, 1080],
];

// ---------------------------------------------------------------- arguments

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] && !args[at + 1].startsWith("--") ? args[at + 1] : fallback;
};
const SLICE = option("slice", "a");
const WORKERS = Number(option("workers", "2"));
/**
 * What a run writes and how: the command line sets it here, and a test that imports this file (the visual gate test, tests/v123-visual-lib.mjs)
 * sets it itself. `pinClock`: the page's Date follows the simulated core's clock (see PIN_CLOCK), so no wall-clock text differs between two
 * runs: what the pixel comparison needs, and not what the layout audit needs (its pictures are only looked at). `asked`: a Set that collects the tokens the
 * page's canvases read (theme.asked()), to see which colours a set of screens exercises.
 */
export const config = { out: path.resolve(option("out", path.join(os.tmpdir(), "kerf-ui-audit"))), shots: !flag("no-shots"), pinClock: flag("pin-clock"), applyTheme: null, asked: null };
const LABEL = option("label", SLICE);
const only = option("only", "") ? new RegExp(option("only", ""), "i") : null;
const sizes = option("sizes", "")
  ? option("sizes", "")
      .split(",")
      .map((s) => s.split("x").map(Number))
  : SLICE === "gate"
    ? [
        [1366, 768],
        [1920, 1080],
      ]
    : SIZES;
const dprs = option("dprs", "")
  ? option("dprs", "")
      .split(",")
      .map(Number)
  : SLICE === "full"
    ? DPRS
    : [1];

// ---------------------------------------------------------------- helpers on the desk

const workspacePrefs = (id, height) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id, viewportClass(height))), name: null } } }) });
/**
 * The chart's first-use hint ("Moving the chart", GOT IT) appears when a chart is first drawn, which for a workspace chosen after the page opened is at a time
 * the walk does not control: seen in one picture of a screen and not in the next. With the clock pinned the hint is marked as seen in the stored settings.
 */
const withChartHintSeen = (stored) => {
  const key = "kerf.sandbox.prefs";
  let doc;
  try {
    doc = JSON.parse(stored[key] ?? "null");
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== "object") doc = { schema_version: 1, sections: {} };
  doc.sections = { ...(doc.sections ?? {}), chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } };
  return { ...stored, [key]: JSON.stringify(doc) };
};
const FREEZE = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";
// with the clock pinned, what the page shows for a moment and then removes by a real timer (the DOM ladder's flash on a size jump, lasting 0.6 s) is
// there or not by a race: hidden, so that two pictures of one build are the same
const FREEZE_PINNED = ".dom-flash{display:none!important}";

export class Tour {
  constructor(id, options, run) {
    this.id = id;
    this.labs = options.labs ?? false;
    this.workspace = options.workspace ?? null; // a preset id stored as the saved workspace, or null: the fixed page (see `mode`)
    this.mode = options.mode ?? null; // a cockpit mode chosen through the switch after the fixed page has loaded
    this.firstRun = options.firstRun ?? false;
    this.slices = options.slices ?? ["a", "full"];
    this.sizes = options.sizes ?? null; // a subset of the matrix, when a tour only makes sense at some sizes
    this.real = options.real ?? false;
    this.alone = options.alone ?? null; // a panel kind alone on the screen
    this.query = options.query ?? ""; // more of the address (a pop-out)
    this.ready = options.ready ?? null; // what the page must be (instead of the main tabs / the workspace)
    this.desk = options.desk ?? null; // "modes": the new desk of v1.3 (one bar, three modes); null: the classic desk of v1.2.3
    this.hook = options.hook ?? null; // { mangle: source of a function of a core message | null }: the sandbox hook (states)
    // "full": every size at every ratio (the four workspaces); "core": every size at DPR 1, the two usual sizes at 1.5 and 2; "dpr1": every size at DPR 1
    this.ownSize = options.ownSize ?? null; // the size the desk opens this window at (src/popout.ts): used by --own-sizes
    this.matrix = options.matrix ?? (id.startsWith("ws-") ? "full" : "core");
    this.run = run;
  }
}

/** One walk of one tour at one size and ratio: opens the desk, hands the helpers to the tour. */
export class Context {
  constructor(desk, tour, size, dpr, sink, theme = null) {
    this.theme = theme; // the name of a theme the page is set to (the visual gate's theme dimension), or null: the default look
    this.desk = desk;
    this.page = desk.page;
    this.tour = tour;
    this.size = size;
    this.dpr = dpr;
    this.sink = sink;
    this.errorMark = 0;
    this.requestMark = 0;
  }

  tag = () => `${this.size[0]}x${this.size[1]}@${this.dpr}${this.theme ? `--theme-${this.theme}` : ""}`;
  click = (selector) => this.page.click((s) => document.querySelector(s), selector);
  appears = (selector, what = selector, timeout = 12_000) => this.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what, timeout });
  gone = (selector, what = `${selector} gone`, timeout = 12_000) => this.page.waitFor((s) => document.querySelector(s) === null, { args: [selector], what, timeout });
  gotIt = () => this.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

  /** a long and a short, a working order, a stop, a ladder, an alert, a rule and a headline: every table has a row */
  async trade(coin = this.coin ?? "HYPE") {
    const { desk } = this;
    await desk.post("/api/order/market", { coin, is_buy: true, usd: 2000 });
    await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
    await desk.run(8);
    await desk.post("/api/positions/stop", { coin, stop_pct: 2, tp_pct: 4 });
    await desk.post("/api/ladder/start", { coin, is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
    await desk.post("/api/alerts", { coin, px: 90, note: "breakout" });
    await desk.post("/api/rules/save", { rule: { name: "BTC above 1e9", coin: "BTC", match: "all", triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
    await desk.post("/api/news/test", { headline: "Spot Bitcoin ETF sees record inflow" }).catch(() => {});
    await desk.run(16);
    await desk.dismissToasts();
  }

  async bottomTab(id) {
    const strip = '[data-bottom-panel] [role="tablist"]';
    const { desk } = this;
    // a tab the strip keeps is shown: one that only exists in the DOM (a measuring copy, or cut off by the strip's edge) is in the More menu
    const shown = await this.page.evaluate((s, t) => {
      const el = document.querySelector(`${s} [data-tab="${t}"]`);
      if (!el || el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      const box = document.querySelector(s).getBoundingClientRect();
      return r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1;
    }, strip, id);
    if (shown) await this.click(`${strip} [data-tab="${id}"]`);
    else {
      await desk.press("^More", strip);
      await this.appears("[data-bottom-more-menu]", "the More menu");
      await this.click(`[data-bottom-more-menu] [data-more-item="${id}"]`);
    }
    await this.page.waitFor((t) => document.querySelector(`[data-bottom-panel] [role="tablist"] [data-tab="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab selected`, timeout: 8000 });
    await desk.run(2);
  }

  /** the workspace of a mode, the way a person gets it: the cockpit switch (the active segment again would turn the mode off, so it is only pressed when it is not on) */
  async chooseMode(id) {
    const on = await this.page.evaluate((i) => document.querySelector(`[data-cockpit-mode="${i}"]`)?.getAttribute("aria-pressed"), id);
    if (on === null) throw new Error(`no cockpit switch for ${id}`);
    if (on !== "true") await this.click(`[data-cockpit-mode="${id}"]`);
    await this.page.waitFor((i) => document.querySelector("[data-workspace]") !== null && document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === i, { args: [id], what: `the ${id} workspace`, timeout: 12_000 });
    await this.desk.run(8);
    await this.desk.settled();
  }

  async openSetup() {
    await this.click("header [data-setup-button]");
    await this.appears("[data-setup]", "Setup");
  }
  async setupTab(id) {
    await this.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
    await this.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab`, timeout: 8000 });
    await this.desk.run(2);
  }
  async setupLevel(value) {
    await this.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
    await this.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level`, timeout: 8000 });
    await this.desk.frame();
  }

  /** Runs `go` (what brings the desk to the screen) and then looks; a screen that cannot be reached is a record of its own. */
  async step(name, go, look = {}) {
    try {
      if (go) await go();
    } catch (error) {
      // a screen that is not there by design (an optional step) is a note, not an unreachable one
      if (look.optional) {
        this.sink.push({ id: `${this.tour.id}/${name}`, tour: this.tour.id, view: name, size: this.size, dpr: this.dpr, skipped: String(error.message).split("\n")[0].slice(0, 160), findings: [], errors: [] });
        await this.press("Escape").catch(() => {});
        return false;
      }
      this.sink.push({ id: `${this.tour.id}/${name}`, tour: this.tour.id, view: name, size: this.size, dpr: this.dpr, unreachable: String(error.message).split("\n")[0].slice(0, 200), findings: [], errors: [] });
      // a dialog that stayed open under the failure would spoil the next screen
      await this.press("Escape").catch(() => {});
      return false;
    }
    await this.view(name, look);
    return true;
  }

  async settle() {
    await this.desk.settled();
    await this.page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true));
    // the page's intervals (every one wakes within 100 ms with the clock pinned) read the clock of the last tick
    if (config.pinClock) await sleep(160);
  }

  async shot(name) {
    if (!config.shots) return null;
    const dir = path.join(config.out, "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${this.tour.id}--${name}-${this.tag()}.png`.replace(/[^A-Za-z0-9._@+-]+/g, "-"));
    // the pointer rests in a corner: no hover state and no tooltip in the picture (a hover is sent, not awaited: see browser.mjs)
    await this.page.mouse("mouseMoved", 3, 3);
    await sleep(60);
    await this.page.screenshot(file);
    return path.relative(config.out, file).replace(/\\/g, "/");
  }

  /** Probes the screen as it stands, takes the picture, records everything. `look`: { probe: options of probeAll, sweep: selector of a box to scroll through, shot: false } */
  async view(name, look = {}) {
    const started = Date.now();
    await this.settle();
    const probe = look.probe ?? {};
    let findings = [];
    try {
      findings = await this.page.evaluate(probeAll, probe);
      if (look.sweep) {
        // a box that scrolls (Setup's body, a dialog's body): each page of it is looked at, the picture is of the top
        const more = await this.sweepBox(look.sweep, probe);
        findings = findings.concat(more);
      }
    } catch (error) {
      findings = [{ kind: "tool-error", hook: "", tag: "", text: "", rect: null, detail: String(error.message).slice(0, 200) }];
    }
    const errors = this.page.errors.slice(this.errorMark).filter((e) => !/favicon/i.test(e));
    this.errorMark = this.page.errors.length;
    const failed = failedRequests(this.page).filter((r) => !this.seenFailed?.has(r));
    this.seenFailed = new Set([...(this.seenFailed ?? []), ...failed]);
    for (const e of errors) findings.push({ kind: "console-error", hook: "console", tag: "", text: e.slice(0, 160), rect: null, detail: e.slice(0, 300) });
    for (const r of failed) findings.push({ kind: "failed-request", hook: "network", tag: "", text: r.slice(0, 120), rect: null, detail: r });
    if (look.sweep) await this.page.evaluate((s) => document.querySelector(s)?.scrollTo(0, 0), look.sweep).catch(() => {});
    const shot = look.shot === false ? null : await this.shot(name).catch((e) => `shot failed: ${e.message}`);
    this.sink.push({ id: `${this.tour.id}/${name}`, tour: this.tour.id, view: name, size: this.size, dpr: this.dpr, theme: this.theme, ms: Date.now() - started, shot, findings, errors: [] });
  }

  async sweepBox(selector, probe) {
    const info = await this.page.evaluate((s) => {
      const el = document.querySelector(s);
      return el ? { sh: el.scrollHeight, ch: el.clientHeight } : null;
    }, selector);
    if (!info || info.sh <= info.ch + 4) return [];
    const found = [];
    const pages = Math.min(8, Math.ceil(info.sh / Math.max(1, info.ch - 40)) - 1);
    for (let i = 1; i <= pages; i += 1) {
      await this.page.evaluate((s, top) => document.querySelector(s)?.scrollTo(0, top), selector, i * (info.ch - 40));
      await this.desk.frame();
      found.push(...(await this.page.evaluate(probeAll, { ...probe, kill: false, duplicates: false })));
    }
    return found;
  }

  /** keyboard: a real key through the protocol */
  async press(key, { shift = false } = {}) {
    const codes = { Tab: 9, Escape: 27, Enter: 13 };
    const base = { key, code: key, windowsVirtualKeyCode: codes[key], modifiers: shift ? 8 : 0 };
    await this.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
    await this.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await this.desk.frame();
  }
}

// ---------------------------------------------------------------- the tours

function buildTours() {
  const tours = [];
  const tabs = bottomTabs();

  // 1. the four workspaces, empty and with positions (the desk as a clean profile has it: Labs off)
  for (const ws of WORKSPACES) {
    tours.push(
      new Tour(`ws-${ws}`, { mode: ws === "classic" ? null : ws, labs: false }, async (c) => {
        await c.step("empty", ws === "classic" ? null : () => c.chooseMode(ws));
        await c.step("positions", async () => {
          await c.trade();
          await c.desk.run(40);
        });
      }),
    );
  }

  // 2. every bottom tab of the fixed page: empty, then with positions, orders and fills (Labs on: News and Stress are Labs tabs)
  tours.push(
    new Tour("bottom-classic", { labs: true }, async (c) => {
      for (const id of tabs) await c.step(`${id}-empty`, () => c.bottomTab(id));
      await c.trade();
      for (const id of tabs) await c.step(`${id}-filled`, () => c.bottomTab(id));
    }),
  );
  // ... and the same strip as the Positions panel of the Clean workspace
  tours.push(
    new Tour("bottom-clean", { labs: true, mode: "clean", slices: ["a", "full"] }, async (c) => {
      await c.chooseMode("clean");
      await c.trade();
      // the other tabs of the fixed page's strip are panels of their own here (kindForBottomTab): not in this strip by design
      for (const id of tabs) await c.step(`${id}-filled`, () => c.bottomTab(id), { optional: true });
    }),
  );

  // 3. the main tabs of the fixed page
  tours.push(
    new Tour("main-classic", { labs: true }, async (c) => {
      const names = await c.page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((b) => b.textContent.replace(/\s+/g, " ").trim()));
      const go = (i) => async () => {
        await c.page.click((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n], i);
        await c.page.waitFor((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n]?.getAttribute("aria-selected") === "true", { args: [i], what: `main tab ${i}`, timeout: 8000 });
        await c.desk.run(4);
      };
      for (let i = 0; i < names.length; i += 1) await c.step(`tab${i + 1}-${names[i].toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-empty`, go(i));
      await c.trade();
      for (let i = 0; i < names.length; i += 1) await c.step(`tab${i + 1}-${names[i].toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-filled`, go(i));
    }),
  );

  // 4. Setup: five tabs at Basic and Advanced (the sandbox, then as a real desk), details folded and unfolded
  for (const real of [false, true]) {
    tours.push(
      new Tour(real ? "setup-real" : "setup", { labs: true, real }, async (c) => {
        if (real) await c.desk.asRealDesk();
        await c.step("open", () => c.openSetup(), { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" });
        for (const level of ["basic", "advanced"]) {
          await c.step(`${level}-level`, () => c.setupLevel(level), { probe: { scope: "[data-setup]", kill: false } });
          for (const tab of SETUP_TABS) {
            await c.step(`${tab.id}-${level}`, () => c.setupTab(tab.id), { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" });
          }
        }
        // every folded Details opened, on each tab at Advanced
        for (const tab of SETUP_TABS) {
          await c.step(`${tab.id}-advanced-open`, async () => {
            await c.setupTab(tab.id);
            await c.desk.openDetails();
          }, { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" });
        }
      }),
    );
  }
  return tours;
}

// ---------------------------------------------------------------- part B: more screens, dialogs, states

const gotItHints = `document.querySelectorAll("button").forEach((b) => (/^got it$/i.test(b.textContent.trim()) || b.hasAttribute("data-chart-hint-ok")) && b.click())`;

/** What the page does before its own scripts run: a hook on the sandbox that a state can use (mangle every message, fail every request, lose the socket). */
const HOOK_BODY = `(() => {
  window.__AUDIT__ = { sockets: [], dead: false };
  let box;
  Object.defineProperty(window, "__KERF_SANDBOX__", { configurable: true, get: () => box, set: (value) => {
    box = value;
    if (window.__AUDIT_MANGLE__) value.mangle = window.__AUDIT_MANGLE__;
    const t = value.transport;
    const realSocket = t.socket.bind(t);
    t.socket = (url) => {
      if (window.__AUDIT__.dead && window.__AUDIT__.sockets.length > 0) return { onopen: null, onclose: null, onmessage: null, close() {} };
      const s = realSocket(url);
      window.__AUDIT__.sockets.push(s);
      return s;
    };
    const realFetch = t.fetch.bind(t);
    t.fetch = (path, init) => (window.__AUDIT_FETCH__ ? window.__AUDIT_FETCH__(path, init, realFetch) : realFetch(path, init));
  } });
})();`;

/**
 * The page's clock, for pictures that must be the same twice. The simulated core starts from `Date.now()` and then moves only by the ticks the
 * test runs (`frozen=1`), so everything the page prints from the wall clock (chart time axes, "volume since 04:28:17", "Next funding 21:11", the
 * log's times) differed between two runs. With this, `Date.now()` and `new Date()` are a fixed instant until the core exists and the core's own
 * clock after it: the page reads the same time the simulation does, a run of ticks moves both, and nothing else does. Runs before the page's scripts.
 */
export const PIN_CLOCK = `(() => {
  const FIXED = Date.UTC(2026, 10, 15, 12, 0, 0);
  const Real = Date;
  const now = () => {
    try {
      const desk = window.__KERF_SANDBOX__ && window.__KERF_SANDBOX__.desk && window.__KERF_SANDBOX__.desk();
      return desk && typeof desk.now === "number" ? desk.now : FIXED;
    } catch (error) {
      return FIXED;
    }
  };
  class Pinned extends Real {
    constructor(...args) {
      if (args.length === 0) super(now());
      else super(...args);
    }
    static now() {
      return now();
    }
  }
  window.Date = Pinned;
  // a clock that only the test's ticks move is read by the page's own timers: one that wakes once a second to read it would show the clock of its
  // last wake-up, which is a race with the test's last tick. Every interval wakes at least ten times a second, so a picture is of the last tick.
  const realInterval = window.setInterval.bind(window);
  window.setInterval = (handler, delay, ...rest) => realInterval(handler, Math.min(Number(delay) || 0, 100), ...rest);
})();`;

/** The messages of the states: each is the source of a function of one message of the core (it runs in the page). */
const scaler = (f, priceDecimals, sizeFactor, sizeDecimals) => `(m) => {
  const f = ${f}, pd = ${priceDecimals}, sf = ${sizeFactor}, sd = ${sizeDecimals};
  const P = (v) => (typeof v === "number" ? v * f : typeof v === "string" && v !== "" && !isNaN(v) ? (Number(v) * f).toFixed(pd) : v);
  const S = (v) => (typeof v === "number" ? v * sf : typeof v === "string" && v !== "" && !isNaN(v) ? (Number(v) * sf).toFixed(sd) : v);
  if (m.t === "mids") return { ...m, mids: Object.fromEntries(Object.entries(m.mids).map(([k, v]) => [k, v * f])) };
  if (m.t === "book") return { ...m, bids: m.bids.map(([p, s, n]) => [P(p), S(s), n]), asks: m.asks.map(([p, s, n]) => [P(p), S(s), n]) };
  if (m.t === "markets") return { ...m, markets: m.markets.map((x) => ({ ...x, mark: P(x.mark), oracle: P(x.oracle), prev_day: P(x.prev_day), px_max_decimals: pd, sz_decimals: sd })) };
  const bar = (c) => ({ ...c, o: c.o * f, h: c.h * f, l: c.l * f, c: c.c * f });
  if (m.t === "candles_init") return { ...m, candles: m.candles.map(bar) };
  if (m.t === "candle") return { ...m, cs: m.cs.map(bar) };
  if (m.t === "state") {
    const ctx = m.selected.ctx;
    return { ...m, selected: { ...m.selected, ctx: { ...ctx, mark: P(ctx.mark), oracle: P(ctx.oracle), mid: P(ctx.mid) } },
      positions: m.positions.map((p) => ({ ...p, szi: S(p.szi), entry_px: P(p.entry_px), mark_px: P(p.mark_px) })),
      orders: m.orders.map((o) => ({ ...o, px: P(o.px), sz: S(o.sz), orig_sz: S(o.orig_sz), trigger_px: o.trigger_px === undefined ? undefined : P(o.trigger_px) })) };
  }
  return m;
}`;
const MANGLES = {
  loading: `(m) => (m.t === "hello" || m.t === "connection" ? m : { t: "noop" })`,
  "loading-no-core": `(m) => (m.t === "connection" ? m : { t: "noop" })`,
  stale: `(m) => (m.t === "state" ? { ...m, feed: { ...m.feed, connected: true, silent_ms: 42000 }, stale: { [m.selected.coin]: "no data for 42 s" } } : m)`,
  "ws-down": `(m) => (m.t === "state" ? { ...m, ws: { ...m.ws, connected: false }, feed: { ...m.feed, connected: false, silent_ms: 95000, reconnects: 3 }, stale: { [m.selected.coin]: "the market stream is down: reconnecting" } } : m)`,
  "dead-candles": `(m) => (m.t === "candles_init" ? { ...m, candles: [] } : m.t === "candle" ? { ...m, cs: [] } : m)`,
  "dead-book-asks-only": `(m) => (m.t === "candles_init" ? { ...m, candles: [] } : m.t === "candle" ? { ...m, cs: [] } : m.t === "book" ? { ...m, bids: [] } : m)`,
  "dead-book-bids-only": `(m) => (m.t === "candles_init" ? { ...m, candles: [] } : m.t === "candle" ? { ...m, cs: [] } : m.t === "book" ? { ...m, asks: [] } : m)`,
  "dead-book-empty": `(m) => (m.t === "candles_init" ? { ...m, candles: [] } : m.t === "candle" ? { ...m, cs: [] } : m.t === "book" ? { ...m, bids: [], asks: [] } : m)`,
  testnet: `(m) => (m.t === "hello" ? { ...m, network: "testnet", sandbox: false } : m)`,
  "long-accounts": `(m) => (m.t === "hello" ? { ...m, sandbox: false, account: "0x00000000000000000000000000000000000000c9", account_role: { kind: "master" }, accounts: [{ name: "A very long saved account name that keeps going and going", address: "0x00000000000000000000000000000000000000c9" }, { name: "Another-account-with-no-spaces-at-all-0123456789", address: "0x00000000000000000000000000000000000000b1" }] } : m)`,
  "px-tiny": scaler(0.00001234 / 64.1, 8, 6172.8, 0),
  "px-huge": scaler(1234567.8 / 64.1, 1, 0.00000005, 4),
  "pnl-huge": `(m) => (m.t === "state" ? { ...m, positions: m.positions.map((p, i) => ({ ...p, upnl: i % 2 === 0 ? 9999999.99 : -9999999.99, realized: i % 2 === 0 ? -9999999.99 : 9999999.99, notional: 123456789.12 })), exposure: { ...m.exposure, long_usd: 98765432.1, short_usd: 12345678.9, net_usd: 86419753.2, gross_usd: 111111111, positions: m.positions.length }, session: { ...m.session, account_value: 9999999.99, withdrawable: 9999999.99 } } : m)`,
};
// the words carry no "simulated": the gate counts that word as the sandbox announcing itself, and an injected failure is not the desk saying so
const FETCH_FAIL = `(path, init, real) => Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: "the engine did not answer this request" }) })`;
const FETCH_SLOW = `(path, init, real) => new Promise((resolve) => setTimeout(() => resolve(real(path, init)), 60000))`;

// v1.3, the tours of the new desk: an element by its selector, waited for, then clicked; and the two waits a step ends with
Context.prototype.appears = function (selector) {
  return this.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what: `${selector} on screen`, timeout: 8000 });
};
Context.prototype.gone = function (selector) {
  return this.page.waitFor((s) => document.querySelector(s) === null, { args: [selector], what: `${selector} gone`, timeout: 8000 });
};
Context.prototype.click = async function (selector) {
  await this.appears(selector);
  await this.page.click((s) => document.querySelector(s), selector);
  await this.desk.frame();
};

Context.prototype.dismissHints = async function () {
  await this.page.evaluate(gotItHints).catch(() => {});
  await this.desk.frame();
};

Context.prototype.closeAny = async function () {
  const isOpen = () => this.page.evaluate(() => document.querySelector('[role="dialog"], [data-overlay], [role="menu"], .modal, [data-setup]') !== null);
  for (let i = 0; i < 3; i += 1) {
    if (!(await isOpen())) return;
    await this.press("Escape");
  }
  await this.page.evaluate(() => document.querySelector("[data-modal-cancel], [data-modal-close], [data-setup-close]")?.click()).catch(() => {});
  await this.desk.frame();
  // the keyboard may be lost (the focus is on the page behind): a press on the veil lets go of what is left
  if (await isOpen()) {
    await this.page.mouse("mousePressed", 4, 4);
    await this.page.mouse("mouseReleased", 4, 4);
    await this.desk.frame();
  }
};

/** the keyboard walk of the dialog that is open now: focus in, Tab, Escape, focus back. Returns the findings. */
Context.prototype.keyWalk = async function (scope, { modal = true, trigger = false, killStops = true } = {}) {
  const out = [];
  const add = (kind, detail) => out.push({ kind, hook: "dialog", tag: scope, text: "", rect: null, detail });
  const first = await this.page.evaluate(focusState, scope);
  if (!first.present) return out;
  if (!first.inside) add(modal ? "dialog-no-focus" : "dialog-no-focus-popover", `the keyboard focus did not move into the dialog on opening (it is on ${first.at})`);
  const seen = new Set([first.at]);
  const seenKill = new Set();
  let leaked = null;
  // a modal dialog's focus has two more stops after its own controls: CANCEL ALL and FLATTEN ALL of the page behind its veil
  const wantKill = modal && killStops;
  const steps = Math.min(44, first.count + (wantKill ? 5 : 3));
  for (let i = 0; i < steps; i += 1) {
    await this.press("Tab");
    const now = await this.page.evaluate(focusState, scope);
    if (!now.present) break;
    seen.add(now.at);
    if (wantKill && now.killStop) {
      seenKill.add(now.at);
      continue;
    }
    if (!now.inside) {
      leaked = now.at;
      break;
    }
  }
  if (leaked !== null && modal) add("dialog-focus-leaks", `Tab leaves the modal dialog: the focus went to ${leaked} on the page behind it`);
  if (leaked === null && wantKill && first.killStops === 2 && seenKill.size < 2) add("dialog-no-kill-stops", `the two kill switches are not the last stops of the modal dialog's focus (reached ${seenKill.size} of 2)`);
  if (leaked === null) {
    const missed = first.ids.filter((id) => !seen.has(id));
    if (missed.length > 0 && first.count <= 40) add("dialog-unreachable", `${missed.length} of ${first.count} controls were not reached by Tab: ${missed.slice(0, 4).join(", ")}`);
  }
  // a menu that closes by itself when the focus leaves the page (the window's blur: Tab past its last control in a browser goes to the browser's own bar) is
  // already closed when Esc comes: there is no Esc to answer, and the focus went back to its button at that moment (popFocus.ts)
  await this.desk.settled();
  if (!modal && !(await this.page.evaluate(focusState, scope)).present) {
    await this.closeAny();
    return out;
  }
  await this.press("Escape");
  await this.desk.settled();
  const after = await this.page.evaluate(
    (s, t) => ({
      open: document.querySelector(s) !== null,
      onTrigger: t ? document.activeElement?.hasAttribute("data-audit-trigger") === true : null,
      at: document.activeElement ? `${document.activeElement.tagName.toLowerCase()} ${(document.activeElement.getAttribute("aria-label") || document.activeElement.innerText || "").replace(/\s+/g, " ").trim().slice(0, 20)}` : "none",
    }),
    scope,
    trigger,
  );
  if (after.open) {
    add("dialog-no-escape", "Escape does not close the dialog");
    await this.closeAny();
  } else if (trigger && after.onTrigger === false) add("dialog-no-return", `after Escape the focus is on ${after.at}, not back on the control that opened the dialog`);
  return out;
};

/** One dialog or menu: opened by `open`, looked at (the window alone), walked with the keyboard, closed. */
Context.prototype.dialog = async function (name, o) {
  if (o.mark) await this.page.evaluate((s) => { document.querySelectorAll("[data-audit-trigger]").forEach((e) => e.removeAttribute("data-audit-trigger")); document.querySelector(s)?.setAttribute("data-audit-trigger", "1"); }, o.mark).catch(() => {});
  const ok = await this.step(name, o.open, { probe: { scope: o.scope, kill: o.kill ?? true, duplicates: false }, sweep: o.sweep, optional: o.optional });
  if (!ok) {
    await this.closeAny();
    return false;
  }
  const record = this.sink[this.sink.length - 1];
  if (o.keys !== false) record.findings.push(...(await this.keyWalk(o.scope, { modal: o.modal ?? true, trigger: Boolean(o.mark), killStops: o.killStops ?? true })));
  await this.closeAny();
  return true;
};

/** two saved accounts, the first the active one: the header has an account menu */
const TWO = [
  { name: "Main desk", address: "0x00000000000000000000000000000000000000c9" },
  { name: "Scalps", address: "0x00000000000000000000000000000000000000b1" },
];
Context.prototype.twoAccounts = async function () {
  await this.page.evaluate((accounts) => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, accounts, account: accounts[0].address } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  }, TWO);
  await this.desk.run(4);
};
Context.prototype.tell = async function (patch) {
  await this.page.evaluate((over) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "hello" ? { ...message, ...over, builder: { ...message.builder, ...(over.builder ?? {}) } } : message);
    const core = box.desk();
    core.send(core.hello());
  }, patch);
  await this.desk.frame();
};
const READY_LIVE = { sandbox: false, network: "mainnet", exec_mode: "paper", mode: "paper", account: "0x00000000000000000000000000000000000000c9", account_role: { kind: "master" }, agent: "0x00000000000000000000000000000000000a9e17", agent_approved: true, builder: { approved_tenths: 5 }, allow_mainnet_live: true, live_blockers: [], live_ready: true };

/** the market renamed (HIP-3 style) in the simulated core before anything trades on it */
Context.prototype.renameMarket = async function (from, to) {
  await this.page.evaluate(
    (a, b) => {
      const d = window.__KERF_SANDBOX__.desk();
      const m = d.markets.find((x) => x.coin === a);
      d.byCoin.delete(a);
      m.coin = b;
      m.name = b;
      m.dex = b.split(":")[0];
      m.hip3 = true;
      d.byCoin.set(b, m);
      if (d.selected === a) d.selected = b;
      d.send(d.marketsMessage());
    },
    from,
    to,
  );
  await this.desk.post("/api/select", { coin: to });
  this.coin = to;
  await this.desk.run(6);
};

const LONG_HIP3 = "xyz:SOMELONGHIP3MARKETNAME2026";

/** the views every state is looked at in: the fixed page, its chart in Candles, the three workspaces */
async function stateWalk(c, extra) {
  if (extra) await extra(c);
  await c.step("classic");
  await c.step(
    "classic-candles",
    async () => {
      await c.desk.press("^Candles$", "main");
      await c.desk.run(4);
    },
    { optional: true },
  );
  for (const mode of ["clean", "scalper", "orderflow"]) await c.step(mode, () => c.chooseMode(mode));
}

const popReady = () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0;
const aloneWorkspace = (kind) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace({ root: { type: "stack", id: "main", panels: [kind], active: kind }, panels: { [kind]: { kind } } }), name: null } } }) });

function buildMoreTours() {
  const tours = [];

  // the chart dock: one chart, two, four, every pane and overlay, the menus
  tours.push(
    new Tour("chart-dock", { labs: true, mode: "clean", slices: ["full"] }, async (c) => {
      await c.chooseMode("clean");
      await c.dismissHints();
      const toolsOpen = () => c.page.evaluate(() => document.querySelector("[data-chart-tools-over]") !== null);
      const toggleTools = async () => {
        await c.click("[data-chart-tools-toggle]");
        await c.desk.frame();
      };
      const pressInTools = async (label) => {
        if (!(await toolsOpen())) await toggleTools();
        await c.appears("[data-chart-tools-over]", "the tools over the chart");
        await c.page.click((t) => [...document.querySelectorAll("[data-chart-tools-over] button")].find((b) => b.textContent.trim().toUpperCase() === t.toUpperCase()), label);
        await c.desk.frame();
        await toggleTools();
        await c.desk.run(6);
      };
      await c.step("base");
      await c.step("tools-open", toggleTools, { probe: { scope: "[data-chart-tools-over]" } });
      if (await toolsOpen()) await toggleTools();
      for (const count of ["2", "4", "1"]) await c.step(`charts-${count}`, () => pressInTools(count));
      for (const label of ["CVD", "OI + FUNDING", "LEVELS", "FOOTPRINT", "VPVR", "HEATMAP", "WALLS", "WHALE LIQ", "GHOST", "WHALES", "FILLS"]) {
        await c.step(`on-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`, () => pressInTools(label));
      }
      await c.step(
        "indicators-menu",
        async () => {
          await c.page.click(() => document.querySelector('[data-strip-menu="indicators"]'));
          await c.appears('[data-strip-menu-list="indicators"]', "the indicators menu");
        },
        { probe: { scope: '[data-strip-menu-list="indicators"]' } },
      );
      await c.closeAny();
      await c.step(
        "draw-menu",
        async () => {
          await c.page.click(() => document.querySelector('[data-strip-menu="draw"]'));
          await c.appears('[data-strip-menu-list="draw"]', "the draw menu");
        },
        { probe: { scope: '[data-strip-menu-list="draw"]' } },
      );
      await c.closeAny();
    }),
  );
  tours.push(
    new Tour("chart-classic", { labs: false, slices: ["full"] }, async (c) => {
      await c.step("pulse");
      await c.step("candles", async () => {
        await c.desk.press("^Candles$", "main");
        await c.desk.run(6);
        await c.dismissHints();
      });
      // The Charts switch (1 / 2 / 4) is the seg group that follows the "Charts" label of the tools row. It is looked for there, not inside
      // [data-classic-tools-line]: that line only exists while the card is short AND shows one chart (a taller card, or two or four charts,
      // lay the tools out in their own wrapped row), so a tour that needed it never found the switch at 1920x1080 and after the first click.
      // A short card's line scrolls sideways; the click scrolls the button to the middle first, as a person's scroll or Tab would.
      const chartsButton = (t) => {
        const label = [...document.querySelectorAll("[data-chart-tools] .label")].find((l) => l.textContent.trim() === "Charts");
        return [...(label?.nextElementSibling?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === t);
      };
      for (const count of ["2", "4", "1"]) {
        await c.step(`charts-${count}`, async () => {
          await c.page.click(chartsButton, count);
          // the layout is the one asked for before the screen is looked at (a click that landed on something else must not pass as the walk)
          await c.page.waitFor(`(t) => (${chartsButton})(t)?.getAttribute("aria-pressed") === "true"`, { args: [count], what: `${count} chart${count === "1" ? "" : "s"} on the classic card`, timeout: 8000 });
          await c.desk.run(6);
        });
      }
    }),
  );

  // every panel kind alone on the screen
  for (const kind of PANEL_KINDS) {
    tours.push(
      new Tour(`panel-${kind}`, { labs: true, alone: kind, slices: ["full"] }, async (c) => {
        await c.step("alone");
        await c.trade();
        await c.step("alone-filled");
      }),
    );
  }

  // pop-out windows: every window the desk can open (the dedicated ones and the generic one with each kind)
  const pops = POP_PANELS.filter((p) => p !== "panel").map((p) => ({ id: p, request: { panel: p }, query: `&pop=${p}${p === "chart" || p === "dom" ? "&coin=HYPE" : ""}${p === "chart" ? "&interval=1m" : ""}` }));
  for (const kind of POP_KINDS) pops.push({ id: `panel-${kind}`, request: { panel: "panel", kind }, query: `&pop=panel&kind=${kind}` });
  // the size each pop-out opens at (src/popout.ts SIZES; the generic panel window is 900x640)
  const OWN = { chart: [960, 620], dom: [380, 720], positions: [1100, 420], orders: [960, 360], log: [1180, 420], analytics: [1120, 640], alerts: [960, 420] };
  for (const pop of pops) {
    tours.push(
      new Tour(`pop-${pop.id}`, { labs: true, query: pop.query, ready: popReady, slices: ["full"], ownSize: OWN[pop.id] ?? [900, 640] }, async (c) => {
        // a window where orders are sent or cancelled carries CANCEL ALL and FLATTEN ALL (v1.2.3): they are checked like the header's; a window that only reads must have none
        const kill = popTrades(pop.request) ? true : "absent";
        await c.step("empty", null, { probe: { kill } });
        await c.trade();
        await c.step("filled", null, { probe: { kill } });
      }),
    );
  }

  // dialogs and menus of the header and of the page
  tours.push(
    new Tour("dialogs-header", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      // the Quit dialog is one of the two that keep the veil whole (the desk is leaving): no kill-switch stops, no hole
      await c.dialog("quit", { mark: "header [data-quit-button]", open: async () => { await c.click("header [data-quit-button]"); await c.appears("[data-quit-dialog]"); }, scope: "[data-quit-dialog]", kill: false, killStops: false });
      await c.dialog("desk-health", { mark: "[data-desk-health]", open: async () => { await c.click("[data-desk-health]"); await c.appears('[role="dialog"][aria-label="Desk Health & Guardrails"]'); }, scope: '[role="dialog"][aria-label="Desk Health & Guardrails"]', modal: false });
      await c.dialog("palette", { open: async () => { await c.desk.palette(""); }, scope: "[data-overlay]", modal: true });
      await c.dialog("help-hotkeys", { mark: 'header [aria-label="Help and hotkeys"]', open: async () => { await c.click('header [aria-label="Help and hotkeys"]'); await c.appears("[data-hotkey-help]"); }, scope: "[data-hotkey-help]" });
      await c.dialog("demo-lock-live", { mark: 'header [aria-label="Execution mode"] button:nth-child(2)', open: async () => { await c.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]); await c.appears("[data-demo-lock]"); }, scope: "[data-demo-lock]" });
      await c.dialog("demo-lock-wallet", { mark: "[data-hdr-account]", open: async () => { await c.click("[data-hdr-account]"); await c.page.waitFor(() => document.querySelector("[data-demo-lock], [data-connect-wizard], [role=menu], [role=dialog]") !== null, { what: "what Connect wallet opens" }); }, scope: "[data-demo-lock], [data-connect-wizard], [role=menu]", optional: true });
      await c.step("flatten-armed", async () => {
        await c.desk.press("^Flatten all", "header");
        await c.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "FLATTEN ALL armed", timeout: 5000 });
      });
      await c.page.waitFor(() => ![...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "FLATTEN ALL disarmed", timeout: 8000 }).catch(() => {});
      await c.twoAccounts();
      await c.dialog("account-menu", { mark: "[data-hdr-account]", open: async () => { await c.click("[data-hdr-account]"); await c.appears('[role="menu"]'); }, scope: '[role="menu"]', modal: false });
      await c.dialog("accounts-window", { mark: "[data-hdr-account]", open: async () => { await c.click("[data-hdr-account]"); await c.desk.press("^Accounts overview", '[role="menu"]'); await c.appears('[role="dialog"][aria-label="Accounts"] [data-account]'); }, scope: '[role="dialog"][aria-label="Accounts"]' });
      await c.dialog("scorecard", { mark: "[data-desk-health]", open: async () => { await c.click("[data-desk-health]"); await c.appears('[role="dialog"][aria-label="Desk Health & Guardrails"]'); await c.click('[data-health-row="fees"]'); await c.appears('[role="dialog"][aria-label="Execution scorecard"]'); }, scope: '[role="dialog"][aria-label="Execution scorecard"]', modal: false });
    }),
  );
  tours.push(
    new Tour("dialogs-live", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.desk.asRealDesk();
      await c.tell(READY_LIVE);
      await c.page.waitFor(() => /asks first/.test(document.querySelectorAll('header [aria-label="Execution mode"] button')[1]?.title ?? ""), { what: "LIVE ready", timeout: 8000 }).catch(() => {});
      await c.dialog("go-live", { mark: 'header [aria-label="Execution mode"] button:nth-child(2)', open: async () => { await c.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]); await c.appears('[role="dialog"][aria-label="Go live"]'); }, scope: '[role="dialog"][aria-label="Go live"]' });
      await c.tell({ ...READY_LIVE, network: "testnet" });
      await c.step("testnet-header", null);
    }),
  );
  tours.push(
    new Tour("dialogs-workspace", { labs: true, mode: "clean", slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.chooseMode("clean");
      await c.dismissHints();
      const layoutsMenu = async (saved = 0) => {
        await c.click("[data-layouts-button]");
        await c.page.waitFor((n) => document.querySelector("[data-layouts-menu]") !== null && document.querySelectorAll("[data-layouts-menu] [data-layout-row]").length === n && !/Loading the saved layouts/.test(document.querySelector("[data-layouts-menu]").innerText), { args: [saved], what: "the layouts menu", timeout: 8000 });
        await c.desk.settled();
      };
      await c.dialog("layouts-menu", { mark: "[data-layouts-button]", open: () => layoutsMenu(), scope: "[data-layouts-menu]", modal: false });
      await c.dialog("layouts-manager", { mark: "[data-layouts-button]", open: async () => { await layoutsMenu(); await c.click("[data-layouts-manage]"); await c.appears('[data-ws-dialog="manager"]'); }, scope: '[data-ws-dialog="manager"]' });
      await c.dialog("layouts-save-as", { mark: "[data-layouts-button]", open: async () => { await layoutsMenu(); await c.click("[data-layouts-manage]"); await c.appears('[data-ws-dialog="manager"]'); await c.click("[data-manager-save-as]"); await c.appears('[data-ws-dialog="save"]'); }, scope: '[data-ws-dialog="save"]' });
      await c.dialog("add-panel-menu", { mark: "[data-add-panel]", open: async () => { await c.click("[data-add-panel]"); await c.appears("[data-add-panel-menu]"); }, scope: "[data-add-panel-menu]", modal: false });
      await c.dialog("market-popover", { mark: "[data-market-switch]", open: async () => { await c.click("[data-market-switch]"); await c.appears("[data-market-popover]"); }, scope: "[data-market-popover]", modal: false, optional: true });
      await c.dialog("chart-tools", { mark: "[data-chart-tools-toggle]", open: async () => { await c.click("[data-chart-tools-toggle]"); await c.appears("[data-chart-tools-over]"); }, scope: "[data-chart-tools-over]", modal: false });
      await c.dialog("chart-draw-menu", { mark: '[data-strip-menu="draw"]', open: async () => { await c.click('[data-strip-menu="draw"]'); await c.appears('[data-strip-menu-list="draw"]'); }, scope: '[data-strip-menu-list="draw"]', modal: false });
      await c.dialog("chart-indicators-menu", { mark: '[data-strip-menu="indicators"]', open: async () => { await c.click('[data-strip-menu="indicators"]'); await c.appears('[data-strip-menu-list="indicators"]'); }, scope: '[data-strip-menu-list="indicators"]', modal: false });
      await c.dialog("chart-context-menu", {
        open: async () => {
          const box = await c.page.evaluate(() => { const r = document.querySelector("[data-chart-fit] canvas, [data-ws-body-kind=chart] canvas")?.getBoundingClientRect(); return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; });
          if (!box) throw new Error("nothing to click: no chart canvas");
          await c.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "right", buttons: 2, clickCount: 1 });
          await c.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "right", buttons: 0, clickCount: 1 });
          await c.appears("[data-chart-menu]");
        },
        scope: "[data-chart-menu]",
        modal: false,
        optional: true,
      });
      await c.dialog("leverage-popover", { mark: "[data-ticket] [data-leverage-button] > button", open: async () => { await c.click("[data-ticket] [data-leverage-button] > button"); await c.appears("[data-leverage-popover]"); }, scope: "[data-leverage-popover]", modal: false });
    }),
  );
  tours.push(
    new Tour("dialogs-bottom", { labs: true, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      await c.bottomTab("rules");
      await c.dialog("rule-editor", { mark: "[data-rule-new]", open: async () => { await c.desk.press("^New rule$", "[data-rules-tab]"); await c.appears("[data-rule-editor]"); }, scope: "[data-rule-editor]" });
      await c.step(
        "rule-editor-full",
        async () => {
          await c.desk.press("^New rule$", "[data-rules-tab]");
          await c.appears("[data-rule-editor]");
          for (let i = 0; i < 5; i += 1) await c.desk.press("^Add trigger$", "[data-rule-editor]");
          for (let i = 0; i < 3; i += 1) await c.desk.press("^Add action$", "[data-rule-editor]");
        },
        { probe: { scope: "[data-rule-editor]" } },
      );
      await c.closeAny();
      await c.bottomTab("analytics");
      await c.dialog("analytics-expanded", { open: async () => { await c.desk.press("^Expand$", "[data-bottom-panel]"); await c.appears('[role="dialog"][aria-label="Analytics"]'); }, scope: '[role="dialog"][aria-label="Analytics"]' });
      await c.bottomTab("positions");
      await c.dialog("close-position", { open: async () => { await c.page.click(() => document.querySelector("[data-close-shares] [data-close-share], [data-close-group=close] button")); await c.appears("[data-close-ask]"); }, scope: '[role="dialog"]', optional: true });
      await c.dialog("reverse-position", { open: async () => { await c.page.click(() => document.querySelector("[data-more]")); await c.appears("[data-more-menu] [data-reverse]"); await c.page.click(() => document.querySelector("[data-more-menu] [data-reverse]")); await c.appears('[role="dialog"]'); }, scope: '[role="dialog"]', optional: true });
      await c.twoAccounts();
      await c.bottomTab("desks");
      await c.dialog("stop-desk", {
        open: async () => {
          await c.desk.post("/api/desks/start", { address: TWO[1].address });
          await c.desk.run(6);
          await c.page.waitFor(() => [...document.querySelectorAll("[data-desk] button")].some((b) => /^Stop$/.test(b.textContent.trim())), { what: "a Stop button" });
          await c.page.click(() => [...document.querySelectorAll("[data-desk] button")].find((b) => /^Stop$/.test(b.textContent.trim())));
          await c.appears(".modal");
        },
        scope: ".modal",
      });
    }),
  );
  tours.push(
    new Tour("dialogs-flatten", { labs: true, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      await c.desk.post("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
      await c.desk.run(300);
      await c.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().pairs.some((p) => p.config.kind === "carry" && p.state === "open"), { what: "the carry open", timeout: 15_000 });
      await c.desk.frame();
      // the FLATTEN ALL dialog is the other: it is the question the second button asks
      await c.dialog("flatten-all", { mark: "[data-kill-switches] button:nth-child(2)", open: async () => { await c.desk.press("^Flatten all", "header"); await c.appears("[data-flatten-dialog]"); }, scope: "[data-flatten-dialog]", kill: false, killStops: false });
      await c.dialog("flatten-all-naked-spot", { open: async () => { await c.desk.press("^Flatten all", "header"); await c.appears("[data-flatten-dialog]"); await c.click("[data-flatten-dialog] [data-flatten-unwind-spot]"); await c.appears("[data-flatten-dialog] [data-flatten-spot-warning]"); }, scope: "[data-flatten-dialog]", keys: false, kill: false });
      await c.step("pairs-carry-open", async () => {
        await c.desk.mainTab("Pairs / Spread", "PAIR ENTRY");
        await c.desk.press("^Spot-Perp Carry$", "main");
        await c.desk.run(6);
      });
    }),
  );
  tours.push(
    new Tour("dialogs-setup", { labs: true, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.dialog("setup", { mark: "header [data-setup-button]", open: () => c.openSetup(), scope: "[data-setup]" });
      await c.openSetup();
      await c.dialog("feeds-consent", {
        open: async () => {
          await c.setupTab("feeds");
          await c.page.evaluate(() => document.querySelector('[data-setup-control="reference-feeds"]')?.scrollIntoView({ block: "center" }));
          await c.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
          await c.appears("[data-reference-consent]");
        },
        scope: "[data-reference-consent]",
      });
      await c.closeAny();
    }),
  );
  tours.push(
    new Tour("dialogs-wizard", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      // a first launch opens no dialog since 1.2.3: the wizard is the one the CONNECT WALLET chip opens
      await c.step("first-launch", async () => { await c.click("[data-hdr-account][data-account-state=none]"); await c.appears("[data-connect-wizard]", "the wizard the CONNECT WALLET chip opens", 15_000); }, { probe: { scope: "[data-connect-wizard]", kill: false } });
      const record = c.sink[c.sink.length - 1];
      record.findings.push(...(await c.keyWalk("[data-connect-wizard]", { modal: true })));
    }),
  );
  tours.push(
    new Tour("left-panel", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      const view = async (name) => {
        if (c.size[0] <= 1366) await c.click(`[data-left-tab="${name}"]`);
        else if (name !== "markets") await c.desk.press(`^${{ book: "Book", dom: "DOM", tape: "Tape", xray: "X-Ray" }[name]}$`, "aside[data-left-column]");
        // A ladder starts on the mid of the frame it is first laid out in, for the height its list measures one frame after it is mounted (until then it counts the rows of a list of no height and follows
        // the mid at every tick). The ticks of the scene are run once the ladder fills its list (to within the row the odd count leaves): the picture is of the ladder that began on the mid before them, every time, not of a start that
        // some captures made a few ticks later (three rows lower).
        if (name === "dom") {
          await c.page.waitFor(() => {
            const rows = document.querySelectorAll("[data-dom-ladder] [data-ladder-row]");
            const list = rows[0]?.parentElement;
            const row = rows[0]?.getBoundingClientRect().height ?? 0;
            return rows.length > 8 && row > 0 && list !== undefined && list !== null && list.clientHeight - rows.length * row < 2 * row;
          }, { what: "the ladder filling its list" });
          await c.desk.frame();
        }
        await c.desk.run(4);
      };
      for (const name of ["book", "dom", "tape", "xray", "markets"]) await c.step(`left-${name}`, () => view(name));
      await c.step("markets-no-match", async () => {
        await view("markets");
        await c.desk.typeInto('input[placeholder="Search market"]', "zzzxx");
        await c.appears("[data-market-list] [data-empty-state]");
      });
      await c.step("xray-dossier", async () => {
        await view("xray");
        await c.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, { what: "the X-Ray tape" });
        await c.click("[data-xray-row]");
        await c.appears("[data-dossier]");
        // The card asks the desk for the account a moment after it is in the page, and the desk's read counts the simulated clock from that ask: ticks run before the ask landed
        // left the card on its skeleton in some captures (and moved the chart's line by a tick in others). The ticks are run once the ask is in, and the picture waits for the read
        // to be in the card (positions and trades): the same instant of the clock, the same words, every time.
        await c.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/xray/dossier"), { what: "the dossier asked for" });
        await c.desk.run(8);
        await c.page.waitFor(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelector('[data-dossier-skeleton], [data-dossier-status], [data-dossier-trades-state="loading"], [data-dossier-trades-state="waiting"]') === null, { what: "the dossier read" });
      });
    }),
  );
  tours.push(
    new Tour("banners", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      const send = (message) => c.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
      await c.step("view-only", async () => {
        await send({ t: "ui_sessions", count: 2, controller: 999 });
        await c.appears("[data-session-banner]");
      });
      await c.step("flatten-unverified", async () => {
        await c.page.evaluate(() => { window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, unread_dexs: ["xyz", ""], last: { state: "unverified", unread_dexs: ["xyz", ""] } } } : m); });
        await c.desk.run(2);
        await c.appears("[data-flatten-unverified]");
      });
    }),
  );

  // states: the desk as it looks when the data is not the ordinary kind
  const stateTour = (id, mangle, options = {}, extra = null) =>
    tours.push(
      new Tour(`state-${id}`, { labs: false, slices: ["full"], matrix: "dpr1", hook: { mangle }, ready: options.ready }, async (c) => {
        if (options.trade) await c.trade();
        await stateWalk(c, extra);
      }),
    );
  stateTour("loading", MANGLES.loading, { ready: popReady });
  stateTour("loading-no-core", MANGLES["loading-no-core"], { ready: popReady });
  stateTour("stale", MANGLES.stale, { trade: true });
  stateTour("ws-down", MANGLES["ws-down"], { trade: true });
  for (const key of ["dead-candles", "dead-book-asks-only", "dead-book-bids-only", "dead-book-empty"]) stateTour(key, MANGLES[key], { trade: false });
  stateTour("testnet", MANGLES.testnet, { trade: true });
  stateTour("long-accounts", MANGLES["long-accounts"], { trade: true });
  stateTour("px-tiny", MANGLES["px-tiny"], { trade: true });
  stateTour("px-huge", MANGLES["px-huge"], { trade: true });
  stateTour("pnl-huge", MANGLES["pnl-huge"], { trade: true }, async (c) => {
    for (const id of ["positions", "orders", "analytics"]) await c.step(`bottom-${id}`, () => c.bottomTab(id), { optional: true });
  });
  tours.push(
    new Tour("state-long-names", { labs: true, slices: ["full"], matrix: "dpr1" }, async (c) => {
      const from = await c.page.evaluate(() => window.__KERF_SANDBOX__.desk().markets.find((m) => m.hip3 && !m.spot)?.coin);
      if (!from) throw new Error("the simulated core has no HIP-3 market to rename");
      await c.renameMarket(from, LONG_HIP3);
      await c.trade();
      await stateWalk(c, async () => {
        for (const id of ["positions", "orders", "log"]) await c.step(`bottom-${id}`, () => c.bottomTab(id), { optional: true });
      });
    }),
  );
  tours.push(
    new Tour("state-link-down", { labs: false, slices: ["full"], matrix: "dpr1", hook: { mangle: null } }, async (c) => {
      await c.trade();
      await c.step("before", null);
      await c.page.evaluate(() => {
        window.__AUDIT__.dead = true;
        const s = window.__AUDIT__.sockets[0];
        s.onmessage = null;
        s.onclose && s.onclose.call(s, new Event("close"));
      });
      await c.page.waitFor(() => document.querySelector("[data-link-lost]") !== null, { what: "the lost-link bar" });
      await stateWalk(c);
    }),
  );
  tours.push(
    new Tour("state-error", { labs: true, slices: ["full"], matrix: "dpr1", hook: { mangle: null } }, async (c) => {
      await c.trade();
      await c.page.evaluate((src) => { window.__AUDIT_FETCH__ = new Function(`return (${src})`)(); }, FETCH_FAIL);
      await stateWalk(c, async () => {
        for (const id of ["analytics", "desks", "alerts", "scripts", "rules"]) await c.step(`bottom-${id}`, () => c.bottomTab(id), { optional: true });
      });
      await c.chooseMode("clean");
      await c.step("setup", () => c.openSetup(), { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" });
      await c.closeAny();
      await c.step(
        "layouts-menu",
        async () => {
          await c.click("[data-layouts-button]");
          await c.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null, { what: "the layouts menu", timeout: 6000 });
        },
        { probe: { scope: "[data-layouts-menu]" } },
      );
      await c.closeAny();
      // an order that the engine refuses: the toast and the form
      await c.step(
        "order-refused",
        async () => {
          await c.page.click(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button"));
          await c.desk.run(2);
          await c.page.waitFor(() => document.querySelector('[role="status"] > div') !== null, { what: "the refusal toast", timeout: 6000 });
        },
        { optional: true },
      );
    }),
  );
  tours.push(
    new Tour("state-slow", { labs: true, slices: ["full"], matrix: "dpr1", hook: { mangle: null } }, async (c) => {
      await c.trade();
      await c.page.evaluate((src) => { window.__AUDIT_FETCH__ = new Function(`return (${src})`)(); }, FETCH_SLOW);
      for (const id of ["analytics", "desks", "alerts", "rules"]) await c.step(`bottom-${id}-loading`, () => c.bottomTab(id), { optional: true });
      await c.step("setup-loading", () => c.openSetup(), { probe: { scope: "[data-setup]", kill: false } });
      await c.closeAny();
    }),
  );

  // v1.3: the new desk (`--slice desk`, and part of `full`): TRADING on its four layouts, empty and with positions, the ticket's states, the
  // book's signals, the menus of the bar, REVIEW and AUTOMATION page by page, the drawers, the focus mode, the palette's confirmation, the first start
  const fkey = (c, n) => c.desk.chord(`F${n}`, `F${n}`, 0, 111 + n);
  const alt = (c, letter) => c.desk.chord(letter, `Key${letter.toUpperCase()}`, 1, letter.toUpperCase().charCodeAt(0));
  const deskLayout = async (c, id) => {
    await c.click("[data-desk-layout-menu]");
    await c.appears('[data-desk-menu="layout"]');
    await c.click(`[data-desk-layout-item="${id}"]`);
    await c.page.waitFor((name) => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === name, { args: [id], what: `the ${id} layout`, timeout: 8000 });
    await c.desk.run(6);
  };
  const DESK = { desk: "modes", slices: ["desk", "full"], matrix: "dpr1" };
  tours.push(
    new Tour("desk-trading", { ...DESK, labs: false }, async (c) => {
      await c.step("trading-empty");
      for (const id of ["clean", "scalper", "orderflow"]) await c.step(`${id}-empty`, () => deskLayout(c, id));
      await c.trade();
      for (const id of ["standard", "clean", "scalper", "orderflow"]) await c.step(`${id}-positions`, () => deskLayout(c, id));
      await deskLayout(c, "standard");
      for (const tab of ["orders", "log", "positions"]) await c.step(`strip-${tab}`, () => c.click(`[data-bottom-panel] [data-tab="${tab}"]`));
    }),
  );
  tours.push(
    new Tour("desk-ticket", { ...DESK, labs: false }, async (c) => {
      await c.step("maker");
      await c.step("sell", () => c.page.click(() => [...document.querySelectorAll("[data-ticket-side] button")][1]));
      await c.step("taker", () => c.click('[data-ticket-method-option="taker"]'));
      await c.step("stop-on", () => c.click("[data-ticket-stop] [role=switch]"));
      await c.step("size-pct", () => c.click("[data-size-unit-switch]"));
      await c.click("[data-size-unit-switch]");
      await c.click("[data-ticket-stop] [role=switch]");
      await c.step("more-menu", async () => {
        await c.click('[data-ticket-method-option="more"]');
        await c.appears("[data-ticket-more-menu]");
      });
      await c.step("advanced", async () => {
        await c.click("[data-ticket-advanced-item]");
        await c.appears("[data-ticket-advanced]");
      });
      await c.click("[data-ticket-advanced-hide]");
      for (const algo of ["ladder", "twap", "iceberg", "entry"]) {
        await c.step(`algo-${algo}`, async () => {
          await c.click('[data-ticket-method-option="more"]');
          await c.appears("[data-ticket-more-menu]");
          await c.click(`[data-ticket-algo="${algo}"]`);
          await c.page.waitFor((id) => document.querySelector("[data-ticket-lean]")?.dataset.ticket === id, { args: [algo], what: `the ${algo} form`, timeout: 8000 });
          await c.desk.run(4);
        });
      }
      await c.click('[data-ticket-method-option="maker"]');
      await c.step("book-signals", () => c.click("[data-book-signals-switch]"));
      await c.step("book-dom", () => c.desk.press("^DOM$", "[data-dom-views]"));
    }),
  );
  tours.push(
    new Tour("desk-bar", { ...DESK, labs: false }, async (c) => {
      await c.step("menu-layout", async () => {
        await c.click("[data-desk-layout-menu]");
        await c.appears('[data-desk-menu="layout"]');
      });
      await c.press("Escape");
      await c.step("menu-more", async () => {
        await c.click("[data-desk-more]");
        await c.appears('[data-desk-menu="more"]');
      });
      await c.press("Escape");
      await c.step("menu-mode", async () => {
        await c.click("[data-mode-chip]");
        await c.appears("[data-mode-option]");
      });
      await c.press("Escape");
      // v1.3.1: there is no arranging mode; the Panels menu is what lists the panels
      await c.step("menu-panels", async () => {
        await c.click("[data-desk-panels-menu]");
        await c.appears('[data-desk-menu="panels"]');
      });
      await c.press("Escape");
      await c.step("compact", async () => {
        await c.click("[data-desk-layout-menu]");
        await c.appears('[data-desk-menu="layout"]');
        await c.click('[data-desk-density="compact"]');
        await c.desk.run(2);
      });
      await c.step("focus", async () => {
        await fkey(c, 9);
        await c.appears("[data-desk-focus-view]");
      });
      await c.press("Escape");
      await c.step("palette-confirm", async () => {
        await c.desk.palette("Buy Market");
        await c.appears('[data-overlay] [data-command="order:market:buy"]');
        await c.press("Enter");
        await c.appears("[data-palette-confirm-rows]");
      }, { probe: { kill: false } });
      await c.press("Escape");
      await c.press("Escape");
    }),
  );
  tours.push(
    new Tour("desk-review", { ...DESK, labs: true }, async (c) => {
      await fkey(c, 3);
      await c.appears("[data-desk-review]");
      for (const page of ["cost", "journal", "analytics", "replay"]) await c.step(`${page}-empty`, () => c.click(`[data-desk-page="${page}"]`).then(() => c.desk.run(4)));
      await c.trade();
      for (const page of ["cost", "journal", "analytics"]) await c.step(`${page}-filled`, () => c.click(`[data-desk-page="${page}"]`).then(() => c.desk.run(4)));
    }),
  );
  for (const labs of [true, false]) {
    tours.push(
      new Tour(`desk-automation${labs ? "" : "-nolabs"}`, { ...DESK, labs }, async (c) => {
        await fkey(c, 4);
        await c.appears("[data-desk-automation]");
        for (const page of ["rules", "script", "agent", "basket"]) await c.step(page, () => c.click(`[data-desk-page="${page}"]`).then(() => c.desk.run(4)));
      }),
    );
  }
  tours.push(
    new Tour("desk-drawers", { ...DESK, labs: true }, async (c) => {
      await c.trade();
      for (const [letter, id] of [["m", "markets"], ["x", "xray"], ["w", "dossier"], ["t", "top"], ["u", "pulse"], ["n", "news"]]) {
        await c.step(id, async () => {
          await alt(c, letter);
          await c.page.waitFor((name) => document.querySelector("[data-desk-drawer]")?.dataset.deskDrawer === name, { args: [id], what: `the ${id} drawer`, timeout: 8000 });
          await c.desk.run(6);
        });
      }
      await c.press("Escape");
    }),
  );
  tours.push(
    new Tour("desk-first", { ...DESK, labs: false, firstRun: true }, async (c) => {
      await c.step("questions", () => c.appears("[data-first-questions]"), { probe: { scope: "[data-first-questions]", kill: false } });
      await c.press("Escape");
      await c.step("after-skip", () => c.gone("[data-first-questions]"));
    }),
  );
  return tours;
}

// ---------------------------------------------------------------- severity and grouping

const ORDER_HOOK = /ticket|ladder|book|dom-|kill|position|order|margin|pnl|leverage|stop|size|price|hdr|exposure|account/i;
const ORDER_WORDS = /\d|\bbuy\b|\bsell\b|\blong\b|\bshort\b|cancel|flatten|close|market|limit|stop/i;

export function severityOf(f, sceneId = "") {
  const orderish = (f.hook && ORDER_HOOK.test(f.hook)) || /ticket|positions|orders|ws-(clean|scalper|orderflow)\/positions/.test(sceneId);
  const carries = ORDER_WORDS.test(f.full || f.text || "") || ORDER_WORDS.test(f.other || "");
  switch (f.kind) {
    case "crash":
    case "console-error":
    case "kill-switch":
    case "page-overflow-x":
    case "dialog-trap":
    case "dialog-no-focus":
    case "dialog-focus-leaks":
    case "dialog-no-escape":
      return "P0";
    case "failed-request":
    case "kill-switch-modal":
      return "P1";
    case "page-overflow-y":
      return "P1";
    case "text-cut":
    case "text-offscreen":
    case "control-cut":
    case "control-offscreen":
    case "overlap":
      return orderish && carries ? "P0" : "P1";
    case "text-ellipsis":
      return orderish && /\d/.test(f.full || f.text || "") ? "P1" : "P2";
    case "box-scrolls-x":
      return "P1";
    case "contrast":
      return f.disabled ? "skip" : f.sure ? "P1" : "P2";
    case "duplicate":
    case "dialog-no-return":
    case "dialog-unreachable":
    case "dialog-no-kill-stops":
    case "kill-switch-unexpected":
    case "dialog-no-focus-popover":
      return "P1";
    case "tool-error":
      return "tool";
    default:
      return "P2";
  }
}

function groupFindings(scenes) {
  const groups = new Map();
  for (const scene of scenes) {
    for (const f of scene.findings) {
      const sev = severityOf(f, scene.id);
      if (sev === "skip" || sev === "tool") continue;
      const key = signature(f);
      let g = groups.get(key);
      if (!g) {
        g = { key, kind: f.kind, sev, hook: f.hook, tag: f.tag, text: f.full || f.text, detail: f.detail, other: f.other, scenes: new Map(), sample: null, count: 0, fg: f.fg, bg: f.bg, ratio: f.ratio };
        groups.set(key, g);
      }
      g.count += 1;
      const where = `${scene.tour}/${scene.view}`;
      const sizeTag = `${scene.size[0]}x${scene.size[1]}@${scene.dpr}`;
      if (!g.scenes.has(where)) g.scenes.set(where, new Set());
      g.scenes.get(where).add(sizeTag);
      if (!g.sample && scene.shot) g.sample = { shot: scene.shot, rect: f.rect };
    }
  }
  const order = { P0: 0, P1: 1, P2: 2 };
  return [...groups.values()]
    .map((g) => ({ ...g, scenes: [...g.scenes].map(([where, tags]) => ({ where, sizes: [...tags] })) }))
    .sort((a, b) => order[a.sev] - order[b.sev] || b.count - a.count);
}

// ---------------------------------------------------------------- build, serve, run

function buildSandbox() {
  const given = option("sandbox", "");
  if (given) return path.resolve(given);
  const dir = path.join(config.out, "sandbox");
  if (existsSync(path.join(dir, "sandbox.html")) && !flag("rebuild")) return dir;
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", dir, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  return dir;
}

async function startWorker(server, browser) {
  const page = await launch(browser, { width: 1920, height: 1080 });
  const waitFor = page.waitFor;
  page.waitFor = (code, options = {}) => {
    const source = typeof code === "function" ? String(code) : code;
    return waitFor(`!!((${source})(...${JSON.stringify(options.args ?? [])}))`, { ...options, args: [] });
  };
  return new Desk(server, page, async () => page.close());
}

async function runJob(desk, tour, size, dpr, sink, theme = null) {
  const c = new Context(desk, tour, size, dpr, sink, theme);
  const hookIds = [];
  if (config.pinClock) {
    const { identifier } = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: PIN_CLOCK });
    hookIds.push(identifier);
  }
  if (tour.hook) {
    const source = `window.__AUDIT_MANGLE__ = ${tour.hook.mangle ?? "null"};${HOOK_BODY}`;
    const { identifier } = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source });
    hookIds.push(identifier);
  }
  try {
    await openAndRun(desk, tour, c, size, dpr, theme);
  } finally {
    for (const identifier of hookIds) await desk.page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
  }
}

async function openAndRun(desk, tour, c, size, dpr, theme) {
  const base = tour.alone ? aloneWorkspace(tour.alone) : tour.workspace ? workspacePrefs(tour.workspace, size[1]) : {};
  const stored = config.pinClock ? withChartHintSeen(base) : base;
  await desk.open({ width: size[0], height: size[1], labs: tour.labs, workspace: Boolean(tour.alone || tour.workspace), prefs: stored, firstRun: tour.firstRun, scale: dpr, query: tour.query, ready: tour.ready, desk: tour.desk });
  await c.gotIt();
  if (tour.workspace || tour.alone) await desk.run(8);
  await desk.page.evaluate((css) => {
    const style = document.createElement("style");
    style.id = "audit-freeze";
    style.textContent = css;
    document.head.appendChild(style);
  }, config.pinClock ? FREEZE + FREEZE_PINNED : FREEZE);
  // a theme other than the default is applied to the page the way the desk applies one, before anything is looked at
  if (theme && config.applyTheme) {
    await config.applyTheme(desk.page, theme);
    await desk.frame();
  }
  desk.page.errors.length = 0;
  await tour.run(c);
  if (config.asked) for (const name of await desk.page.evaluate(() => (window.__KERF_THEME__ ? window.__KERF_THEME__.asked() : [])).catch(() => [])) config.asked.add(name);
}

/**
 * Runs `jobs` ({ tour, size, dpr }) on `workers` Chrome instances against the built sandbox in `sandboxDir` and returns the scenes
 * (one record per screen: findings, the picture's path under `config.out`). `onJob(scenes)` is called after each job.
 */
export async function runJobs(jobs, { workers = WORKERS, sandboxDir, log = console.log, onJob = null } = {}) {
  const browser = findBrowser();
  if (!browser) throw new Error("no Chrome, Chromium or Edge on this machine (set CHROME_PATH)");
  const server = await serve(sandboxDir, { routes: { "/": "sandbox.html" } });
  // a page that runs no desk: the settings of a test are set on it (see Desk.open)
  writeFileSync(path.join(sandboxDir, "no-desk.html"), "<!doctype html><meta charset=utf-8><title>no desk</title><link rel=icon href=data:,>");
  const scenes = [];
  let next = 0;
  let done = 0;
  const worker = async (index) => {
    let desk = await startWorker(server, browser);
    try {
      for (;;) {
        const job = jobs[next++];
        if (!job) break;
        const t0 = Date.now();
        try {
          await runJob(desk, job.tour, job.size, job.dpr, scenes, job.theme ?? null);
        } catch (error) {
          scenes.push({ id: `${job.tour.id}/*`, tour: job.tour.id, view: "*", size: job.size, dpr: job.dpr, unreachable: `tour failed: ${String(error.message).split("\n")[0].slice(0, 200)}`, findings: [], errors: [] });
          // the browser may be in an odd state: a new one
          await desk.stop().catch(() => {});
          desk = await startWorker(server, browser);
        }
        done += 1;
        log(`[w${index}] ${done}/${jobs.length} ${job.tour.id} ${job.size.join("x")}@${job.dpr}${job.theme ? ` theme ${job.theme}` : ""} ${Math.round((Date.now() - t0) / 1000)}s (${scenes.length} scenes)`);
        if (onJob) onJob(scenes);
      }
    } finally {
      await desk.stop().catch(() => {});
    }
  };
  try {
    await Promise.all(Array.from({ length: workers }, (_, i) => worker(i + 1)));
  } finally {
    await server.close();
  }
  return scenes;
}

async function main() {
  const browser = findBrowser();
  if (!browser) throw new Error("no Chrome, Chromium or Edge on this machine (set CHROME_PATH)");
  mkdirSync(config.out, { recursive: true });
  const all = [...buildTours(), ...buildMoreTours()];
  if (flag("list")) {
    console.log(JSON.stringify({ tours: all.map((t) => t.id), enumeration: enumeration() }, null, 2));
    return;
  }
  // the gate subset (--slice gate): the tours that cover the most in the least time, at the two usual sizes
  const GATE = new Set(["ws-classic", "ws-clean", "ws-scalper", "ws-orderflow", "bottom-classic", "setup", "dialogs-header", "dialogs-workspace", "dialogs-setup", "state-loading", "state-stale", "state-dead-candles", "state-error", "panel-positions", "pop-panel-order"]);
  const tours = all.filter((t) => (SLICE === "full" ? true : SLICE === "gate" ? GATE.has(t.id) : t.slices.includes(SLICE)) && (!only || only.test(t.id)));
  const jobs = [];
  const allowed = (tour, size, dpr) => tour.matrix === "full" || dpr === 1 || (tour.matrix === "core" && SIZE_CORE.some(([w, h]) => w === size[0] && h === size[1]));
  if (flag("own-sizes")) for (const tour of tours) if (tour.ownSize) jobs.push({ tour, size: tour.ownSize, dpr: 1 });
  for (const tour of flag("own-sizes") ? [] : tours) for (const dpr of dprs) for (const size of sizes) if ((!tour.sizes || tour.sizes.some(([w, h]) => w === size[0] && h === size[1])) && allowed(tour, size, dpr)) jobs.push({ tour, size, dpr });
  console.log(`slice ${SLICE}: ${tours.length} tours, ${jobs.length} jobs at ${sizes.map((s) => s.join("x")).join(", ")} x DPR ${dprs.join(", ")}, ${WORKERS} Chrome instance(s); out ${config.out}`);
  const sandboxDir = buildSandbox();
  const started = Date.now();
  const save = (scenes) => {
    mkdirSync(path.join(config.out, "raw"), { recursive: true });
    writeFileSync(path.join(config.out, "raw", `${LABEL}.json`), JSON.stringify({ meta: { slice: SLICE, at: new Date().toISOString(), sizes, dprs, seconds: Math.round((Date.now() - started) / 1000) }, enumeration: enumeration(), scenes }, null, 1));
  };
  const scenes = await runJobs(jobs, { workers: WORKERS, sandboxDir, onJob: save });
  save(scenes);
  const grouped = groupFindings(scenes);
  writeFileSync(path.join(config.out, "raw", `${LABEL}-grouped.json`), JSON.stringify(grouped, null, 1));
  const count = (s) => grouped.filter((g) => g.sev === s).length;
  console.log(`done in ${Math.round((Date.now() - started) / 1000)}s: ${scenes.length} scenes, ${scenes.filter((s) => s.unreachable).length} unreachable; groups P0 ${count("P0")}, P1 ${count("P1")}, P2 ${count("P2")}`);
  const failOn = option("fail-on", "");
  if (failOn && grouped.some((g) => g.sev === "P0" || (failOn === "P1" && g.sev === "P1"))) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { buildMoreTours, buildTours, buildSandbox, groupFindings, startWorker };
