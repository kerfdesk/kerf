// v1.3.1 (look-131, M-9): Remove on a bot's card asks in the desk's own dialog. It asked in the browser's (window.confirm): the one question
// of the desk that was a grey system box. In a real browser: the press opens the desk's dialog with the bot's name and what removing does;
// Cancel sends nothing; "Remove the bot" sends one request and the bot leaves the list.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bot-remove");
});

after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-bot-row]")].map((el) => el.dataset.botRow));
const removals = async () => (await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.method === "DELETE" && /^\/api\/bots\/\d+$/.test(r.path)))).length;

test("Remove asks in the desk's dialog: Cancel sends nothing, the answer removes the bot once", { skip, timeout: 90_000 }, async () => {
  await desk.open({ width: 1366, height: 768, desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  const before = await rows();
  assert.ok(before.length >= 2, `the sandbox's bots: ${before.join(", ")}`);
  const id = before[before.length - 1];
  await click(`[data-bot-row='${id}']`);
  await desk.page.waitFor(() => document.querySelector("[data-remove-bot]") !== null, { what: "the card with its Remove" });
  const name = await desk.page.evaluate((i) => document.querySelector(`[data-bot-row='${i}']`).innerText.split("\n")[0].trim(), id);
  await desk.page.evaluate(() => document.querySelector("[data-remove-bot]").scrollIntoView({ block: "center" }));
  await desk.frame();

  // a browser's own confirm would stop the page here: the press would never come back
  await click("[data-remove-bot]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { timeout: 8_000, what: "the desk's dialog" });
  const dialog = await desk.page.evaluate(() => {
    const el = document.querySelector('[role="dialog"]');
    return { name: el.getAttribute("aria-label") ?? el.querySelector("h2, h3, [data-modal-title]")?.innerText ?? "", text: el.innerText.replace(/\s+/g, " ").trim(), buttons: [...el.querySelectorAll("button")].map((b) => b.innerText.trim()).filter(Boolean) };
  });
  assert.match(dialog.text, /Remove /);
  assert.ok(dialog.text.includes(name.split(" ")[0]), `the dialog names the bot (${name}): ${dialog.text}`);
  // the words of the question are botsDesk.ts `removeAsks` (v130-bots-desk.test.mjs): a bot of the desk leaves its position with its stops, one in a practice world of its own is closed
  assert.match(dialog.text, /The token dies at once and its sockets close\. (Its resting orders are canceled; the stops of a position it leaves stay with the position on the account\.|All its orders are canceled and its position is closed at market: it trades in a practice world of its own, where nobody else could close it\.)/);
  assert.ok(dialog.buttons.includes("Cancel") && dialog.buttons.includes("Remove the bot"), dialog.buttons.join(" | "));
  await desk.probe("the question of Remove", '[role="dialog"]');

  // Cancel: nothing is sent, the bot stays
  await click('[role="dialog"] [data-modal-cancel]');
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the dialog closed" });
  assert.equal(await removals(), 0);
  assert.deepEqual(await rows(), before);

  // the answer: one request, and the bot is gone
  await desk.page.evaluate(() => document.querySelector("[data-remove-bot]").scrollIntoView({ block: "center" }));
  await click("[data-remove-bot]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { what: "the desk's dialog again" });
  await desk.press("^Remove the bot$", '[role="dialog"]');
  await desk.page.waitFor((i) => !document.querySelector(`[data-bot-row='${i}']`), { args: [id], what: "the bot gone from the list" });
  assert.equal(await removals(), 1);
  assert.deepEqual(desk.page.errors, []);
});
