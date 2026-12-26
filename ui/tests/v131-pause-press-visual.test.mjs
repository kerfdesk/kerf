// "Pause all rules" and "Pause all" of the bots are a safety: a double click pauses, and does not resume with its second click (v1.3.1). Before, the
// core had answered the first click by the time of the second, and the button under the pointer already said Resume. And three words of the same
// round: Desk health opens the assistant's proposals and not the rules, the stopped screen names a HIP-3 market's dex, a basket says "1 market".
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-pause-press");
});
after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function press({ x, y }, count) {
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: count });
}
const middle = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
const count = async (route) => (await desk.requests(route)).length;
const REPEATS = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { trading: { v: 1, allow_repeat_clicks: true } } }) };

/** Desk health from the menu at the end of the bar: its own button is there only while something needs the eye. */
async function openHealth() {
  await desk.page.click(() => document.querySelector("[data-desk-more]"));
  await desk.page.click(() => document.querySelector("[data-desk-health-open]"));
}
/** Two clicks 150 ms apart, as a hand makes them; then a third of its own, which counts. `off`, `on`: how many requests each side has had. */
async function pausedByADouble(selector, off, on, at) {
  await desk.clearRequests();
  const spot = await middle(selector);
  await press(spot, 1);
  await sleep(150);
  await press(spot, 2);
  await sleep(250);
  assert.deepEqual([await off(), await on()], [1, 0], `${at}: a double click is one pause and no resume`);
  assert.match(await desk.text(selector), /Resume/, `${at}: the button offers Resume`);
  // two quick clicks the system does not call a double (another pointer, a hand that moved): the hold after the change
  await sleep(500);
  await press(await middle(selector), 1);
  await sleep(300);
  assert.equal(await on(), 1, `${at}: a press of its own resumes`);
  assert.match(await desk.text(selector), /Pause/, at);
  await sleep(500);
  await press(spot, 1);
  await sleep(120);
  await press(spot, 1);
  await sleep(250);
  assert.deepEqual([await off(), await on()], [2, 1], `${at}: a second click right after the pause does not resume, whatever the system calls it`);
}

const rulesSent = (paused) => async () => (await desk.requests("/api/rules/pause")).filter((r) => (typeof r.body === "string" ? JSON.parse(r.body) : r.body).paused === paused).length;

test("Pause all rules, on the new desk and in the tab of the classic one: a double click pauses", { skip }, async () => {
  for (const prefs of [{}, REPEATS]) {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs });
    await desk.key("F4", { windowsVirtualKeyCode: 115 });
    await desk.page.waitFor(() => document.querySelector("[data-rules-pause]") !== null, { what: "Rules" });
    await pausedByADouble("[data-rules-pause]", rulesSent(true), rulesSent(false), `the new desk${prefs === REPEATS ? ", repeat clicks allowed" : ""}`);
  }
  await desk.open({ width: 1440, height: 900 });
  await desk.bottomTab("^Rules");
  await pausedByADouble("[data-rules-pause]", rulesSent(true), rulesSent(false), "the classic desk");
  assert.deepEqual(desk.page.errors, []);
});

test("Pause all of the bots, in the list and in Desk health: a double click pauses", { skip }, async () => {
  const sent = [() => count("/api/bots/pause"), () => count("/api/bots/resume")];
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-pause-bots]") !== null, { what: "Bots" });
  await pausedByADouble("[data-pause-bots]", ...sent, "the list");
  await openHealth();
  await desk.page.waitFor(() => document.querySelector('[data-health-row="bots"] button') !== null, { what: "Desk health" });
  await sleep(500);
  if (/Resume/.test(await desk.text('[data-health-row="bots"] button'))) {
    await desk.page.click(() => document.querySelector('[data-health-row="bots"] button'));
    await sleep(300);
  }
  await pausedByADouble('[data-health-row="bots"] button', ...sent, "Desk health");
  assert.deepEqual(desk.page.errors, []);
});

test("Desk health: Open beside the assistant's proposals opens AI assistant, whatever page of Automation was open last", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await openHealth();
  await desk.page.waitFor(() => document.querySelector('[data-health-row="mcp"] button') !== null, { what: "Desk health" });
  await desk.page.click(() => document.querySelector('[data-health-row="mcp"] button'));
  await desk.page.waitFor(() => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === "agent", { what: "AI assistant" });
});

test("the stopped screen says the dex of a HIP-3 position beside its symbol", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.post("/api/order/market", { coin: "xyz:NVDA", is_buy: true, usd: 1000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 1000 });
  await desk.run(4);
  await desk.post("/api/quit", {});
  await desk.page.waitFor(() => document.querySelectorAll("[data-stopped-row]").length >= 2, { what: "the stopped screen" });
  const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-stopped-row]")].map((row) => row.innerText.replace(/\s+/g, " ").trim()));
  assert.ok(rows.some((row) => /^NVDA xyz long /.test(row)), JSON.stringify(rows));
  assert.ok(rows.some((row) => /^ETH long /.test(row)), JSON.stringify(rows));
});
