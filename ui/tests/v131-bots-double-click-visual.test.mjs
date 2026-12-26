// A double click does not pass "Click again" (the screen audit of 1.3.0, N-1), in a real browser on the desk's simulated core. Five buttons of
// Bots arm on the first press and send on the second: Stop and close and Stop, cancel all in a bot's Stop menu, Stop all in the head of the
// list, Rotate token and Start over on the card. The two clicks of a double click were those two presses: the request left before a person
// could read what the second press does. The second click of a double is not a press now, whatever "Allow repeat clicks" says: a
// confirmation is a second look, and no setting takes it away. A press after that sends, once.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots-double");
});

after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const textOf = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? null, selector);
const sent = async (route) => (await desk.requests(route)).length;
const stops = async () => (await Promise.all([1, 2, 3, 4, 5].map((id) => sent(`/api/bots/${id}/stop`)))).reduce((a, b) => a + b, 0);

const middle = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);

/** A press of the left button; `count` is what the system says of it: 2 for the second click of a double. */
async function press({ x, y }, count = 1) {
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: count });
}

/** A double click as a hand makes it: 150 ms between its clicks. */
async function doubleClick(selector) {
  const at = await middle(selector);
  await press(at, 1);
  await sleep(150);
  await press(at, 2);
  await sleep(300);
}

async function openBots(prefs = {}) {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1", prefs });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.frame();
}

const fold = async (name) => {
  const open = await desk.page.evaluate((n) => document.querySelector(`[data-fold='${n}'] button[aria-expanded]`)?.getAttribute("aria-expanded"), name);
  if (open === "false") await click(`[data-fold='${name}'] button[aria-expanded]`);
  await desk.frame();
};

for (const [way, label, menu] of [
  ["close", "Stop and close", "row"],
  ["cancel", "Stop, cancel all", "card"],
]) {
  test(`a double click on "${label}" (the ${menu}'s Stop menu) arms it and sends nothing; the press after it stops the bot, once`, { skip }, async () => {
    await openBots();
    await click("[data-bot-row='2']");
    await click(menu === "row" ? "[data-row-stop='2'] button" : "[data-bot-card] [data-stop-menu] button");
    await desk.page.waitFor((w) => document.querySelector(`[data-stop='${w}']`) !== null, { what: "the Stop menu", args: [way] });
    const before = await sent("/api/bots/2/stop");
    await doubleClick(`[data-stop='${way}']`);
    assert.equal((await sent("/api/bots/2/stop")) - before, 0, "a double click is the first press only");
    assert.match(await textOf(`[data-stop='${way}']`), /^Click again: /, "and the row says what the next press does");
    // the hand comes back for the second look: one press, one request
    await sleep(500);
    await click(`[data-stop='${way}']`);
    await desk.page.waitFor(() => /Stopped in/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the report" });
    assert.equal((await sent("/api/bots/2/stop")) - before, 1);
  });
}

test('a double click on the plain "Stop" of the menu (no second look: the stops stay) sends one request, not two', { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await click("[data-bot-card] [data-stop-menu] button");
  await desk.page.waitFor(() => document.querySelector("[data-stop='keep']") !== null, { what: "the Stop menu" });
  const before = await sent("/api/bots/2/stop");
  await doubleClick("[data-stop='keep']");
  await desk.page.waitFor(() => /Stopped in/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the report" });
  assert.equal((await sent("/api/bots/2/stop")) - before, 1);
});

test('a double click on "Stop all" arms it and stops no bot; the press after it stops them', { skip }, async () => {
  await openBots();
  const before = await stops();
  await doubleClick("[data-stop-all]");
  assert.equal((await stops()) - before, 0, "a double click is the first press only");
  assert.equal(await textOf("[data-stop-all]"), "Click again: stop all");
  await sleep(500);
  await click("[data-stop-all]");
  await desk.page.waitFor(() => /stopped/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the report" });
  assert.equal((await stops()) - before, 5, "one request a bot");
});

test('a double click on "Rotate token" arms it and the old token lives; the press after it makes the new one', { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await fold("token");
  const before = await sent("/api/bots/2/token");
  await doubleClick("[data-new-token]");
  assert.equal((await sent("/api/bots/2/token")) - before, 0, "a double click is the first press only");
  assert.equal(await textOf("[data-new-token]"), "Click again: the old token stops");
  assert.equal(await desk.exists("[data-new-token-dialog]"), false);
  await sleep(500);
  await click("[data-new-token]");
  await desk.page.waitFor(() => document.querySelector("[data-new-token-dialog]") !== null, { what: "the new token" });
  assert.equal((await sent("/api/bots/2/token")) - before, 1);
});

test('a double click on "Start over" arms it and the checklist stays; the press after it starts it from 0', { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await fold("checklist");
  const before = await sent("/api/bots/2/checklist/reset");
  await doubleClick("[data-start-over]");
  assert.equal((await sent("/api/bots/2/checklist/reset")) - before, 0, "a double click is the first press only");
  assert.match(await textOf("[data-start-over]"), /^Start grid-eth's checklist from 0$/);
  await sleep(500);
  await click("[data-start-over]");
  await desk.page.waitFor(() => /starts from 0/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the start over" });
  assert.equal((await sent("/api/bots/2/checklist/reset")) - before, 1);
});

test("with Allow repeat clicks on, a double click still does not pass a second look", { skip }, async () => {
  await openBots({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { trading: { v: 1, allow_repeat_clicks: true } } }) });
  const allowed = await desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") ?? "{}").sections?.trading?.allow_repeat_clicks ?? null);
  assert.equal(allowed, true, "the setting is on");
  const before = await stops();
  await doubleClick("[data-stop-all]");
  assert.equal((await stops()) - before, 0, `a double click is the first press only (allow_repeat_clicks: ${allowed})`);
  assert.equal(await textOf("[data-stop-all]"), "Click again: stop all");
});
