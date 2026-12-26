// /demo on a screen narrower than 900 px: what it is, frames of the desk, a button that copies the link for a computer, and Open anyway, which
// opens the desk as it is. On a wider screen the desk opens at once and fills the first screen; the text is under it. Run after `npm run build`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, serveDist } from "./dist-host.mjs";

const browser = findBrowser();
const skip = !existsSync(path.join(DIST, "demo.html")) ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine";
let host;
let page;
before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 390, height: 844, labs: false });
  // the desk a visitor gets, not the classic one of the older tests
  page.desk = "modes";
});
after(async () => {
  await page?.close();
  await host?.close();
});

const open = async (width, height, mobile) => {
  await page.viewport(width, height, { mobile });
  await page.goto("about:blank");
  page.requests.length = 0;
  page.errors.length = 0;
  await page.goto(`${host.origin}/demo?seed=7`);
  await new Promise((resolve) => setTimeout(resolve, 500));
};
const desk = () => page.evaluate(() => Boolean(window.__KERF_SANDBOX__));
const shown = (selector) => page.evaluate((s) => { const box = document.querySelector(s).getBoundingClientRect(); return box.width > 0 && box.height > 0; }, selector);

for (const [width, height, mobile] of [[390, 844, true], [899, 700, false]]) {
  test(`${width}x${height}: the text and the frames in the desk's place, and none of the desk's files loaded`, { skip }, async () => {
    await open(width, height, mobile);
    assert.equal(await desk(), false);
    for (const selector of [".demo-page h1", "[data-demo-copy]", "[data-demo-open]", ".demo-page img"]) assert.equal(await shown(selector), true, selector);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
    const small = await page.evaluate(() => [...document.querySelectorAll(".demo-page *")].filter((el) => el.childElementCount === 0 && el.textContent.trim() && parseFloat(getComputedStyle(el).fontSize) < 14).map((el) => el.textContent));
    assert.deepEqual(small, [], "text of 14 px and up");
    assert.ok(await page.evaluate(() => document.querySelector("[data-demo-open]").getBoundingClientRect().bottom < window.innerHeight), "both buttons are on the first screen");
    assert.deepEqual(page.requests.filter((request) => /script-engine|charts-/.test(request.url)).map((request) => request.url), []);
    assert.deepEqual(page.errors, []);
  });
}

test("a phone: Copy the link copies it and says so; Open anyway opens the desk", { skip, timeout: 60_000 }, async () => {
  await open(390, 844, true);
  await page.evaluate(() => {
    window.__copied = [];
    const exec = document.execCommand.bind(document);
    document.execCommand = (command) => {
      window.__copied.push(`${command}: ${getSelection()}`);
      return exec(command);
    };
  });
  await page.click(() => document.querySelector("[data-demo-copy]"));
  assert.deepEqual(await page.evaluate(() => window.__copied), ["copy: https://kerfdesk.app/demo"]);
  assert.match(await page.evaluate(() => document.querySelector("[data-demo-status]").textContent), /^Link copied/);
  await page.click(() => document.querySelector("[data-demo-open]"));
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector('[aria-label="About this page"]') !== null, { what: "the desk" });
  assert.equal(await shown("[data-demo-open]"), false);
  assert.equal(await page.evaluate(() => Math.round(document.querySelector("#root").getBoundingClientRect().height)), 844, "the desk has the whole screen");
  assert.deepEqual(page.errors, []);
});

test("a wide screen: the desk opens at once and has the first screen to itself, no scrollbar; the text is under it", { skip, timeout: 60_000 }, async () => {
  await open(1440, 900, false);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("canvas") !== null, { what: "the desk" });
  const seen = await page.evaluate(() => ({ root: document.querySelector("#root").getBoundingClientRect().toJSON(), text: document.querySelector(".demo-page").getBoundingClientRect().top, wide: document.documentElement.clientWidth, at: scrollY }));
  assert.deepEqual([seen.root.top, seen.root.width, seen.root.height, seen.wide, seen.at], [0, 1440, 900, 1440, 0]);
  assert.ok(seen.text >= 900, `the text starts at ${seen.text}`);
  assert.equal(await shown("[data-demo-open]"), false, "the buttons of the narrow page are not there");
  // a wheel over the desk does not take the page away from it
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 500, y: 820, deltaX: 0, deltaY: 400 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await page.evaluate(() => scrollY), 0, "the page stays where it is under a wheel over the desk");
});
