// Open pair sends the pair its button was pressed on (v1.3.1). Its size takes Max and a percent from the core like the ticket's (v131-press-held-visual),
// but it is not the ticket's button: the core's answer came under the press, and the release opened a pair of another size. And it asks for the pair's
// statistics before it sends: a desk that went Live meanwhile got the Paper desk's pair.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-pair-press");
});
after(async () => {
  await desk?.stop();
});

const LIVE = { exec_mode: "live", mode: "live", network: "mainnet", sandbox: false };
/** where the button Open pair is, scrolled into the window */
const at = () =>
  desk.page.evaluate(() => {
    const button = [...document.querySelectorAll("main button")].find((b) => /^Open pair/.test(b.textContent.trim()));
    button.scrollIntoView({ block: "center" });
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, words: button.textContent.trim() };
  });
/** the core's answer to this route waits for `window.__answer()` */
const hold = (route) =>
  desk.page.evaluate((held) => {
    const box = window.__KERF_SANDBOX__;
    const real = box.transport.fetch.bind(box.transport);
    window.__answer = null;
    box.transport.fetch = (path, init) => (path === held ? new Promise((resolve) => (window.__answer = () => resolve(real(path, init)))) : real(path, init));
  }, route);
const asked = (what) => desk.page.waitFor(() => typeof window.__answer === "function", { what });
const said = (pattern) => desk.page.waitFor((source) => new RegExp(source).test(document.querySelector("main").innerText), { args: [pattern], what: pattern });

async function open() {
  await desk.open({ width: 1920, height: 1080 });
  await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
  await desk.run(6);
  await desk.clearRequests();
}

test("the size that 50% asked for comes under the press: nothing is sent, and it says so", { skip, timeout: 120_000 }, async () => {
  await open();
  await hold("/api/size-pct");
  await desk.press("^50%$");
  await asked("the question about 50%");
  const where = await at();
  await desk.page.mouse("mouseMoved", where.x, where.y);
  await desk.page.mouse("mousePressed", where.x, where.y);
  await desk.page.evaluate(() => window.__answer());
  await desk.page.waitFor((was) => [...document.querySelectorAll("main button")].some((b) => /^Open pair/.test(b.textContent.trim()) && b.textContent.trim() !== was), { args: [where.words], what: "the new size on the button" });
  await desk.page.mouse("mouseReleased", where.x, where.y);
  await said("The order changed under your press: nothing was sent\\.");
  assert.deepEqual(await desk.requests("/api/pairs/start"), []);
  assert.deepEqual(desk.page.errors, []);
});

test("the desk goes Live while the statistics are asked for: the pair of the Paper desk is not sent", { skip, timeout: 120_000 }, async () => {
  await open();
  await hold("/api/pairs/stats");
  const where = await at();
  await desk.page.mouse("mouseMoved", where.x, where.y);
  await desk.page.mouse("mousePressed", where.x, where.y);
  await desk.page.mouse("mouseReleased", where.x, where.y);
  await asked("the question about the statistics");
  await desk.page.evaluate((p) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "hello" ? { ...message, ...p } : message);
    box.desk().send(box.desk().hello());
  }, LIVE);
  await desk.run(3);
  await desk.page.evaluate(() => window.__answer());
  await said("he desk is Live now, nothing was sent");
  assert.deepEqual(await desk.requests("/api/pairs/start"), []);
});
