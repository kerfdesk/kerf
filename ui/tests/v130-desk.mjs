// A desk opened in a real browser through Playwright, for the 1.3 baseline walkers (v130-tasks.mjs,
// v130-screen.mjs): finds playwright-core, signs the page in, and keeps count of what a walker does
// the way a person would do it (clicks, key chords, fields typed into). Not a test file itself.
//
// playwright-core is not a dependency of this package: the walkers are measuring tools, not part of
// the gate. It is looked for in KERF_PLAYWRIGHT (a folder with node_modules/playwright-core), then
// in ~/kerf-tools/pw, then here. The system's Chrome is driven (CHROME_PATH names another one).

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadPlaywright() {
  for (const root of [process.env.KERF_PLAYWRIGHT, path.join(os.homedir(), "kerf-tools", "pw"), UI].filter(Boolean)) {
    try {
      return createRequire(path.join(root, "package.json"))("playwright-core");
    } catch {
      // the next place
    }
  }
  throw new Error("playwright-core was not found: run `npm i playwright-core` in a folder of its own and set KERF_PLAYWRIGHT to that folder");
}

/** `--name value` pairs of the command line. */
export function options(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? "1" : argv[(i += 1)];
  return out;
}

/**
 * Opens the desk at `url` (a real desk needs `secret`: the path of its kerf-ui-<port>.secret; the
 * sandbox needs none) in a window of `width` x `height`. Resolves with the page, the list of the
 * desk requests the page makes from now on, and `close`.
 */
export async function openDesk({ url, secret = null, width = 1600, height = 900, scale = 1 }) {
  const { chromium } = loadPlaywright();
  const executablePath = process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : undefined;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: "chrome" }), headless: true, args: process.platform === "linux" ? ["--no-sandbox"] : [] });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  const page = await context.newPage();
  const requests = [];
  page.on("request", (request) => {
    const at = new URL(request.url());
    if (request.method() !== "POST" || !at.pathname.startsWith("/api/")) return;
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {
      // not JSON: the path is enough
    }
    const entry = { path: at.pathname, body, at: Date.now(), ok: null };
    requests.push(entry);
    request.response().then((answer) => (entry.ok = answer ? answer.ok() : false)).catch(() => (entry.ok = false));
  });
  const key = secret ? readFileSync(secret, "utf8").trim() : null;
  // (not the load event: the desk draws itself once its scripts ran, and its own signs are waited for below)
  await page.goto(key ? `${url}/?k=${key}` : url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  // the desk is up when its title names a market's price (a real desk) or its bar is drawn (the sandbox)
  await page.waitForFunction(() => /\d/.test(document.title) || document.querySelector("header, [data-sandbox-status]") !== null, null, { timeout: 60_000 });
  await page.waitForTimeout(2_500);
  // 1.3: a first start asks three questions once. A walk measures the desk a trader works on, so they are skipped the way a person
  // skips them (one key), and that key is not part of any task.
  if (await page.locator("[data-first-questions]").isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(600);
  }
  const get = async (route) => {
    const answer = await context.request.get(new URL(route, url).href);
    const json = await answer.json().catch(() => null);
    return json?.data ?? json;
  };
  const post = async (route, body = {}) => {
    const answer = await context.request.post(new URL(route, url).href, { data: body });
    const json = await answer.json().catch(() => null);
    if (!answer.ok()) throw new Error(`${route}: ${json?.error ?? answer.status()}`);
    return json?.data ?? json;
  };
  /** 1.3: whether this is the new desk (one bar, three modes) or the classic one of 1.2.3 */
  const modes = await page.locator("[data-desk-bar]").isVisible().catch(() => false);
  /** puts the new desk on a layout of TRADING through its menu ("standard", "clean", "scalper", "orderflow"; "trading" is Standard's old name); false when the menu has no such layout */
  const deskLayout = async (asked) => {
    const name = asked === "trading" ? "standard" : asked;
    const menu = page.locator("[data-desk-layout-menu]");
    if (!(await menu.isVisible().catch(() => false))) return false;
    if ((await menu.getAttribute("data-desk-layout")) === name) return true;
    await menu.click();
    const item = page.locator(`[data-desk-layout-item="${name}"]`);
    if (!(await item.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape");
      return false;
    }
    await item.click();
    await page.waitForTimeout(1_200);
    return true;
  };
  return { page, requests, get, post, modes, deskLayout, close: () => browser.close() };
}

/** Counts what is done to the page the way a person does it. A field typed into is one action, whatever its length. */
export class Walk {
  constructor(page) {
    this.page = page;
    this.reset();
  }

  reset() {
    this.clicks = 0;
    this.chords = 0;
    this.fields = 0;
    this.typed = 0;
    this.steps = [];
    this.started = null;
  }

  get actions() {
    return this.clicks + this.chords + this.fields;
  }

  tally() {
    return { actions: this.actions, clicks: this.clicks, keys: this.chords, fields: this.fields, typed_chars: this.typed, steps: [...this.steps] };
  }

  async click(locator, what) {
    this.started ??= Date.now();
    await locator.click({ timeout: 5_000 });
    this.clicks += 1;
    this.steps.push(`click ${what}`);
  }

  async press(chord) {
    this.started ??= Date.now();
    await this.page.keyboard.press(chord);
    this.chords += 1;
    this.steps.push(`key ${chord}`);
  }

  /** types into whatever has the focus */
  async type(text) {
    this.started ??= Date.now();
    await this.page.keyboard.type(text, { delay: 25 });
    this.fields += 1;
    this.typed += text.length;
    this.steps.push(`type "${text}"`);
  }

  /** a click into the field, then its value replaced */
  async fill(locator, text, what) {
    this.started ??= Date.now();
    await locator.click({ timeout: 5_000 });
    this.clicks += 1;
    await locator.fill(text);
    this.fields += 1;
    this.typed += text.length;
    this.steps.push(`click ${what}`, `type "${text}"`);
  }
}

/** The first of the locators that is on screen within `timeout`, or null. */
export async function firstVisible(locators, timeout = 1_500) {
  const until = Date.now() + timeout;
  for (;;) {
    for (const locator of locators) {
      const one = locator.first();
      if (await one.isVisible().catch(() => false)) return one;
    }
    if (Date.now() > until) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Waits for a desk request the page made at or after index `from` that `test` accepts; null when none comes. */
export async function seen(requests, from, pattern, test = () => true, timeout = 6_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const found = requests.slice(from).find((r) => pattern.test(r.path) && test(r.body ?? {}));
    if (found && found.ok !== null) return found;
    if (Date.now() > until) return found ?? null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
