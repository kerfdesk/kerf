// /bots, the page for bot builders, as it is built: what it says, that it asks nothing of another host, and that it fits a phone.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, SITE, serveDist } from "./dist-host.mjs";

const browser = findBrowser();
const skip = !existsSync(path.join(DIST, "bots.html")) ? "no dist/ with the bots page yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine";
let host = null;
let page = null;
const outside = [];
before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 1440, height: 900, labs: false });
  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
  page.on((message) => {
    if (message.method !== "Fetch.requestPaused") return;
    outside.push(message.params.request.url);
    void page.cdp("Fetch.failRequest", { requestId: message.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
  });
});
after(async () => {
  await page?.close();
  await host?.close();
});

test("the page's text: the address, the three worlds, the checklist of six, the bots of the picture, and a quick start on this site", { skip }, async () => {
  await page.goto(`${host.origin}/bots`);
  await page.waitFor(() => document.querySelector("[data-bots-checklist]") !== null, { what: "the bots page" });
  const seen = await page.evaluate(() => ({
    h1: document.querySelector("h1").textContent,
    worlds: [...document.querySelectorAll("#bots-worlds ~ div h3")].length,
    tabs: [...document.querySelectorAll("[data-bots-snippets] [role=tab]")].map((tab) => tab.textContent),
    checklist: document.querySelectorAll("[data-bots-checklist] li").length,
    rows: [...document.querySelectorAll("[data-bots-list] tbody tr")].map((row) => [...row.children].slice(0, 3).map((cell) => cell.textContent.trim()).join(" | ")),
    quick: [...document.querySelectorAll("a")].find((a) => a.textContent.trim() === "Connect a bot: the quick start")?.getAttribute("href"),
    current: document.querySelector('header a[aria-current="page"]')?.textContent.trim(),
    title: document.title,
  }));
  assert.equal(seen.h1, "Your bot keeps its code and changes its address");
  assert.equal(seen.worlds, 3);
  assert.deepEqual(seen.tabs, ["Freqtrade", "CCXT", "Python SDK", "TypeScript"]);
  assert.equal(seen.checklist, 6, "the checklist of the desk has six items");
  // the picture at the top shows these five, from the top down, in these states: one bot is never in two states on one page
  assert.deepEqual(seen.rows, [
    "ema-cross | live | ■ Stopped · day loss",
    "grid-eth | paper | ▲ Silent 46 s · cancel in 14 s",
    "arb-btc | paper | ◇ Moved · waiting",
    "mm-sol | replay SOL | ● On line",
    "bot-5 | paper | ○ Waiting · no request yet",
  ]);
  assert.equal(seen.quick, "/docs#connect-a-bot");
  // a word a newcomer does not know is explained where it first stands
  const said = await page.evaluate(() => document.querySelector("main").textContent);
  for (const [word, means] of [["429", "too many requests"], ["REST", "plain requests"], ["cloid", "its own order ID"]]) assert.ok(said.split(new RegExp(`\\b${word}\\b`))[1].startsWith(` (${means})`), word);
  assert.equal(seen.current, "Bots", "the header marks the page");
  assert.equal(seen.title, "KERF for Hyperliquid - connect a Freqtrade, CCXT or SDK bot");
  // each client's line names a file of the repository that is there
  for (const tab of seen.tabs) {
    await page.click((name) => [...document.querySelectorAll("[data-bots-snippets] [role=tab]")].find((b) => b.textContent === name), tab);
    const file = await page.evaluate(() => [...document.querySelectorAll("[data-bots-snippets] [role=tabpanel]:not([hidden]) a")].at(-1).getAttribute("href").split("/blob/main/")[1]);
    assert.ok(existsSync(path.join(SITE, "..", file)), `${tab}: ${file}`);
  }
  const text = readFileSync(path.join(SITE, "src", "bots", "BotsApp.tsx"), "utf8");
  assert.ok(!/guaranteed|profit|better than|faster than|the fastest|best-in-class/i.test(text), "no promise and no superlative");
});

test("a phone: the page is no wider than the screen (the list scrolls inside itself), and nothing was asked of another host", { skip }, async () => {
  await page.viewport(390, 844, { mobile: true, scale: 2 });
  await page.goto(`${host.origin}/bots`);
  await page.waitFor(() => document.querySelector("[data-bots-checklist]") !== null, { what: "the bots page on a phone" });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(wide <= 0, `the page is ${wide} px wider than the screen`);
  assert.deepEqual(outside, [], "no request left this site");
});
