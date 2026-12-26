// The page of a browser test on the desk's simulated core: builds the sandbox once, serves it, opens it in
// headless Chrome and gives the helpers the tests of the rules, the MCP panel, the cockpit and the data
// import share (open the desk at a size, run the simulated clock, press a button by its words, probe the
// layout). Not a test file itself.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];

export const browser = findBrowser();
export const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Builds the sandbox into a folder of its own and serves it; `page` is the browser tab the tests drive. */
export async function startDesk(prefix) {
  const out = mkdtempSync(path.join(os.tmpdir(), `kerf-${prefix}-`));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  // a page that runs no desk: the settings of a test are set on it (see Desk.open)
  writeFileSync(path.join(out, "no-desk.html"), "<!doctype html><meta charset=utf-8><title>no desk</title><link rel=icon href=data:,>");
  const server = await serve(out, { routes: { "/": "sandbox.html" } });
  const page = await launch(browser, { width: 1920, height: 1080 });
  // a wait is for a yes: what the function finds (an element) never has to cross over from the page
  const waitFor = page.waitFor;
  page.waitFor = (code, options = {}) => {
    const source = typeof code === "function" ? String(code) : code;
    return waitFor(`!!((${source})(...${JSON.stringify(options.args ?? [])}))`, { ...options, args: [] });
  };
  const stop = async () => {
    await page?.close();
    await server?.close();
    rmSync(out, { recursive: true, force: true });
  };
  return new Desk(server, page, stop);
}

export class Desk {
  constructor(server, page, stop) {
    this.server = server;
    this.page = page;
    this.stop = stop;
  }

  frame = () => this.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

  /** runs the simulated clock in steps the page can keep up with */
  async run(ticks) {
    for (let left = ticks; left > 0; left -= 200) {
      await this.page.evaluate((n) => window.__KERF_SANDBOX__.run(n), Math.min(200, left));
      await this.frame();
    }
  }

  /**
   * The page behaves as a real desk would: the core's hello says it is not the sandbox, so the lockdown of the /demo page (the modal
   * that stands in for the wallet and for LIVE, see src/demoLock.ts) is off. What the simulated core does underneath stays. A hello
   * goes out at once, and every one after it carries the flag too.
   */
  async asRealDesk() {
    await this.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "hello" ? { ...out, sandbox: false } : out;
      };
      const core = box.desk();
      core.send(core.hello());
    });
    // the sandbox's one mark (the bar's chip, a pop-out's chip) is gone once the core's hello says the desk is a real one
    await this.page.waitFor(() => window.__KERF_SANDBOX__.desk() !== null && !document.querySelector("[data-sandbox-status], [data-sandbox-chip]"), { what: "the page to take the desk for a real one" });
    await this.frame();
  }

  post = (route, body = {}) => this.page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), route, body);

  /** Setup, Account with no account: the wizard is in sight and the rest is two folded rows (owner 23.12). Opens both; nothing where an account is connected. */
  unfoldAccount = async () => {
    for (const selector of ['[data-manual-way][data-manual-open="0"] [data-manual-toggle]', '[data-path-fold][data-fold-open="0"] [data-fold-toggle]'])
      await this.page.evaluate((s) => document.querySelector(s)?.click(), selector);
    await this.frame();
  };

  /**
   * A new core for the page, the way a person gets one: QUIT ENGINE (every window of the desk shows KERF Stopped and asks nothing, since
   * v1.2.1), then Reconnect. What the test put in `__KERF_SANDBOX__.mangle` stays: the page is not loaded again.
   */
  async restartCore() {
    await this.post("/api/quit").catch(() => {});
    await this.page.waitFor(() => document.querySelector("[data-stopped-reconnect]") !== null, { what: "the stopped screen after the quit" });
    await this.page.click(() => document.querySelector("[data-stopped-reconnect]"));
    await this.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-stopped-screen]") === null, { what: "the new core" });
  }
  state = () => this.page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
  requests = (route) => this.page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), route);
  clearRequests = () => this.page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));
  stored = (key) => this.page.evaluate((k) => localStorage.getItem(k), key);
  text = (selector) => this.page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector);
  count = (selector) => this.page.evaluate((s) => document.querySelectorAll(s).length, selector);
  exists = (selector) => this.page.evaluate((s) => document.querySelector(s) !== null, selector);

  /**
   * Opens the desk (a fixed market, the clock held unless `frozen` is false), preferences already stored in the browser.
   * `workspace`: the desk opens on a free workspace (stored in the settings), which has no main tabs to wait for.
   * `labs`: the Experimental / Labs modules (KERF Script, News-to-Trade, Pairs / Spread, the Edge Radar) are on, as the tests that walk them need
   * (the one helper, see `withLabs` in browser.mjs); `labs: false` is the desk of a clean profile, which has two main tabs and none of them.
   * `scale`: the device pixel ratio the window is emulated at (the UI audit walks 1, 1.5 and 2); set before the desk loads.
   * `query`: more of the address (`&pop=chart`, a pop-out); `ready`: a function the page must answer yes to in place of the main tabs / the workspace
   * (a pop-out, a desk that is held in its loading state has none of them); the simulated clock is then still run for 8 ticks.
   * `desk`: "modes" opens the new desk of v1.3 (one bar, the three modes); without it the page is the classic desk of v1.2.3, which the
   * tests written for its screens walk (see `withDesk` in browser.mjs).
   * `logView`: the execution log's saved view where the settings have none. The demo page opens the log on ORDERS AND FILLS (v1.3.1), and the tests
   * written before that read every kind of line: their desk has "all" saved, as a desk whose person chose it. `logView: null` saves nothing (the
   * tests of the log's own default).
   */
  async open({ width = 1920, height = 1080, prefs = {}, coin = "HYPE", frozen = true, workspace = false, firstRun = false, labs = true, scale = 1, query = "", ready = null, desk = null, level = "advanced", logView = "all" } = {}) {
    const { page } = this;
    page.errors.length = 0;
    page.requests.length = 0;
    await page.viewport(width, height, { scale });
    const url = `${this.server.url}/?seed=42${frozen ? "&frozen=1" : ""}${firstRun ? "&firstrun=1" : ""}${desk ? `&desk=${desk}` : ""}${query}`;
    // the settings are cleared and set on a page of the server that runs no desk: a desk that is still alive (the one of
    // the test before, a workspace saving itself) would write its own back after them
    await page.goto(`${this.server.url}/no-desk.html`);
    await page.evaluate(
      (values, welcomed, level, logView) => {
        localStorage.clear();
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
        // The first start of a desk with no account puts it on the CLEAN workspace (a test that turns the simulated desk into a real one,
        // `asRealDesk` or a mangled hello, is such a desk). Only the tests of that first start want it (`firstRun`): for every other the
        // desk has been started before, as the settings say it (`setup.welcomed`).
        if (!welcomed) return;
        const KEY = "kerf.sandbox.prefs";
        let saved;
        try {
          saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
        } catch {
          saved = null;
        }
        if (saved === null || typeof saved !== "object") saved = { schema_version: 1, sections: {} };
        if (typeof saved.sections !== "object" || saved.sections === null) saved.sections = {};
        if (logView && saved.sections.logview === undefined) saved.sections.logview = { v: 1, view: logView };
        const setup = saved.sections.setup;
        if (!(setup && typeof setup === "object" && "welcomed" in setup)) saved.sections.setup = { v: 1, tab: "account", level, ...(setup && typeof setup === "object" ? setup : {}), welcomed: true };
        localStorage.setItem(KEY, JSON.stringify(saved));
      },
      prefs,
      !firstRun,
      // a test that opens Setup goes for one setting: All settings has every one. The Basic view has tests of its own (`level: "basic"`)
      level,
      logView,
    );
    await page.goto(url, { labs });
    await page.waitFor(
      ready
        ? ready
        : desk === "modes"
        ? () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-desk-bar]") !== null && document.querySelector("[data-workspace], [data-desk-review], [data-desk-automation]") !== null
        : workspace || firstRun
        ? () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-workspace]") !== null
        : (tabs) => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === tabs,
      { what: "the desk on its simulated core", args: [labs ? 4 : 2] },
    );
    await this.run(8);
    if (coin !== "HYPE") await this.post("/api/select", { coin });
  }

  async mainTab(name, words) {
    await this.page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), name);
    await this.page.waitFor((w) => document.querySelector("main").innerText.toUpperCase().includes(w), { args: [words], what: `the ${name} tab` });
  }

  /** a tab of the bottom panel by its words: in the strip, or, when the window is too narrow for all of them, in its More menu */
  async bottomTab(pattern) {
    const strip = '[role="tablist"]:has(> [data-bottom-tabs])';
    if (await this.has(pattern, strip)) await this.press(pattern, strip);
    else {
      await this.press("^More", strip);
      await this.press(pattern, "[data-bottom-more-menu]");
    }
    await this.run(2);
  }

  /** Unfolds every folded Details (and returns how many it opened) inside `scope`: what a row keeps in them is on screen after it. */
  async openDetails(scope = "[data-setup-body]") {
    const opened = await this.page.evaluate((s) => {
      const buttons = [...document.querySelectorAll(`${s} [data-details-toggle][aria-expanded="false"]`)].filter((b) => b.offsetParent !== null);
      for (const button of buttons) button.click();
      return buttons.length;
    }, scope);
    await this.frame();
    return opened;
  }

  /** a button of the page by its words, the shortest text first */
  async press(pattern, scope = "main") {
    await this.page.click(findButton, pattern, scope);
    await this.frame();
  }

  has = (pattern, scope = "main") => this.page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);

  async typeInto(selector, value) {
    const found = await this.page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      el.focus();
      el.select();
      return true;
    }, selector);
    assert.ok(found, `no field: ${selector}`);
    if (value === "") await this.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
    else await this.page.cdp("Input.insertText", { text: value });
    await this.frame();
  }

  async key(name, extra = {}) {
    const codes = { Enter: 13, Escape: 27, k: 75 };
    await this.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], text: name === "Enter" ? "\r" : undefined, ...extra });
    await this.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], ...extra });
    await this.frame();
  }

  /** the toasts sit over the bottom right of the page: a click on one lets it go, so the control under it can be pressed */
  async dismissToasts() {
    await this.page.evaluate(() => document.querySelectorAll('[role="status"] > div').forEach((toast) => toast.click()));
    await this.frame();
  }

  /** a key with modifiers (Alt 1, Ctrl 2, Meta 4, Shift 8), as the browser reports it */
  async chord(key, code, modifiers, vk) {
    await this.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, modifiers, windowsVirtualKeyCode: vk });
    await this.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk });
    await this.frame();
  }

  /** Ctrl+K and a search; the palette stays open */
  async palette(query) {
    if (!(await this.exists('[data-overlay] input[placeholder^="Search"]'))) {
      await this.chord("k", "KeyK", 2, 75);
      await this.page.waitFor(() => Boolean(document.querySelector('[data-overlay] input[placeholder^="Search"]')), { what: "the palette" });
    }
    await this.page.evaluate(() => {
      const field = document.querySelector('[data-overlay] input[placeholder^="Search"]');
      field.focus();
      field.select();
    });
    await this.page.cdp("Input.insertText", { text: query });
    await this.frame();
  }

  /** The rows the palette lists now: id, its words, and whether it is off */
  paletteRows = () => this.page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-command]")].map((el) => ({ id: el.dataset.command, text: el.textContent.replace(/\s+/g, " ").trim(), off: el.getAttribute("aria-disabled") === "true" })));

  /**
   * Waits until the page's finite animations and transitions are over, then a frame. What slides in (the dossier card's body moves
   * 16 px over 140 ms, from the frame it appears in) is laid out off its place until then, and a probe that measures it on the way
   * reports controls "cut off" that sit where they should in the end. An animation that never ends (a pulse) is none to wait for.
   * The wait is capped, so an animation that begins again and again cannot hold a test.
   */
  settled = () =>
    this.page.evaluate(async () => {
      // a frame, or the timer when the page makes none
      const frame = () => new Promise((resolve) => (requestAnimationFrame(() => resolve(true)), setTimeout(resolve, 100)));
      const deadline = performance.now() + 2000;
      for (;;) {
        const running = document.getAnimations().filter((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime));
        if (running.length === 0 || performance.now() > deadline) break;
        await Promise.race([Promise.allSettled(running.map((a) => a.finished)), new Promise((resolve) => setTimeout(resolve, 500))]);
        await frame();
      }
      await frame();
      return true;
    });

  /** The layout holds: nothing overflows or overlaps (`scope` probes one window alone), no console error, no Error Boundary. */
  async probe(where, scope) {
    await this.settled();
    const defects = await this.page.evaluate(probeLayout, scope);
    assert.deepEqual(defects, [], `${where}: the layout holds`);
    assert.deepEqual(this.page.errors, [], `${where}: no console error`);
    const boundary = await this.page.evaluate(() => /something went wrong|error boundary/i.test(document.body.innerText));
    assert.equal(boundary, false, `${where}: no panel tripped its Error Boundary`);
  }

  /** puts a file with `text` on an element as a drop, as the page's drop zone receives it */
  dropFile(selector, name, text) {
    return this.page.evaluate(
      (s, n, t) => {
        const zone = document.querySelector(s);
        const data = new DataTransfer();
        data.items.add(new File([t], n, { type: "text/plain" }));
        zone.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
      },
      selector,
      name,
      text,
    );
  }
}

export const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="switch"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && (re.test(b.textContent.trim()) || (b.getAttribute("role") === "switch" && re.test(b.getAttribute("aria-label") ?? "")))).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};

/** a CSV of one-minute bars */
export const csvOf = (count, start = Date.UTC(2026, 10, 1)) => {
  const rows = ["time,open,high,low,close,volume"];
  let px = 100;
  for (let i = 0; i < count; i += 1) {
    const open = px;
    px *= 1 + Math.sin(i / 7) * 0.004 + 0.0008;
    rows.push(`${new Date(start + i * 60_000).toISOString()},${open.toFixed(3)},${(Math.max(open, px) * 1.001).toFixed(3)},${(Math.min(open, px) * 0.999).toFixed(3)},${px.toFixed(3)},${10 + (i % 9)}`);
  }
  return rows.join("\n");
};
