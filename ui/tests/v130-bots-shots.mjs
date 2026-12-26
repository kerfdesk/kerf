// The BOTS mode's pictures (design: v130/quant/bots-ui-design.md §7): eight states in the default dark look and in KERF Light, at 1366x768 and
// 2560x1440, on the sandbox's simulated bots (`?bots=1`, src/demo/botsDesk.ts). Not a test file: it writes the pictures and prints, per picture,
// the screen's count of controls and words and whether the page scrolls.
//
//   npm run build:sandbox && node tests/v130-bots-shots.mjs --out <folder> [--only list,stop] [--theme dark|light] [--size 1366x768]
//
// Names: bots-<state>-<dark|light>-<w>x<h>.png.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./browser.mjs";
import { loadPlaywright, options } from "./v130-desk.mjs";
import { countScreenSource } from "./v130-screen-lib.mjs";
import { PALETTES } from "../src/theme/palettes.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opts = options();
const OUT = path.resolve(opts.out ?? "bots-shots");
mkdirSync(OUT, { recursive: true });
const only = opts.only ? new Set(opts.only.split(",")) : null;
const THEMES = (opts.theme ? [opts.theme] : ["dark", "light"]).filter((t) => t === "dark" || t === "light");
const SIZES = (opts.size ? [opts.size] : ["1366x768", "2560x1440"]).map((s) => s.split("x").map(Number));
const LIGHT = PALETTES.find((p) => p.id === "kerf-light").theme;

const server = await serve(path.join(UI, "dist-sandbox"), { routes: { "/": "sandbox.html" } });
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "chrome", executablePath: process.env.CHROME_PATH || undefined, headless: true });

/** What each state does from a fresh page in the BOTS mode. */
const STATES = {
  list: async () => {},
  "card-red": async (page) => page.click("[data-bot-row='2']"),
  "card-live": async (page) => page.click("[data-bot-row='1']"),
  "move-live": async (page) => {
    await page.click("[data-bot-row='4']");
    await page.click("[data-move-live]");
    await page.waitForSelector("[data-move-live-dialog]");
  },
  stop: async (page) => {
    await page.click("[data-bot-row='3']");
    await page.click("[data-bot-card] [data-stop-menu] button");
    await page.click("[data-bot-card] [data-stop='keep']");
    await page.waitForFunction(() => /Stopped in/.test(document.querySelector("[data-bots-told]")?.textContent ?? ""));
    await page.click("[data-bot-card] [data-stop-menu] button");
  },
  // Connect a bot (v1.3.1): the one question, then the message of the first card with the box that waits for the bot
  "connect-a": async (page) => {
    await page.click("[data-bots-toolbar] [data-connect-bot]");
    await page.waitForSelector("[data-connect-screen=ask]");
  },
  "connect-b": async (page) => {
    await page.click("[data-bots-toolbar] [data-connect-bot]");
    await page.waitForSelector("[data-connect-screen=ask]");
    await page.click("[data-connect-press=ai]");
    await page.waitForSelector("[data-connect-screen=ai] [data-connect-state]");
  },
  empty: async () => {},
};

const lines = [];
for (const theme of THEMES) {
  for (const [width, height] of SIZES) {
    for (const [state, act] of Object.entries(STATES)) {
      if (only && !only.has(state)) continue;
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${server.url}/?seed=42&desk=modes&labs=0${state === "empty" ? "" : "&bots=1"}`);
      await page.waitForFunction(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-desk-bar]") !== null, null, { timeout: 30_000 });
      if (theme === "light") {
        await page.evaluate((t) => window.__KERF_SANDBOX__.post("/api/theme", { theme: t }), LIGHT);
        await page.waitForFunction(() => document.documentElement.getAttribute("data-scheme") === "light");
      }
      await page.keyboard.press("F8");
      await page.waitForSelector("[data-bots-page]");
      await page.waitForFunction(() => document.querySelector("[data-bots-loading]") === null);
      await page.waitForTimeout(600);
      await act(page);
      await page.waitForTimeout(500);
      const name = `bots-${state}-${theme}-${width}x${height}.png`;
      await page.screenshot({ path: path.join(OUT, name) });
      const count = await page.evaluate(`${countScreenSource}()`);
      const scroll = await page.evaluate(() => ({ x: document.documentElement.scrollWidth > innerWidth, y: document.documentElement.scrollHeight > innerHeight }));
      lines.push(`${name}: ${count.buttons} controls, ${count.words} words${scroll.x || scroll.y ? ` SCROLLS ${JSON.stringify(scroll)}` : ""}${errors.length ? ` ERRORS ${errors.join(" | ")}` : ""}`);
      await page.close();
    }
  }
}
await browser.close();
server.close();
console.log(lines.join("\n"));
