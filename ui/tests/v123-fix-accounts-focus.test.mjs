// v1.2.3, the Accounts window and the keyboard: its Refresh button was `disabled` while a read was on its way, and the read starts when the button is
// pressed and every 30 s while the window is open. A button that is disabled while it has the focus loses it (the browser puts it on the page's body), so
// a keyboard press of Refresh, or the 30 s read landing while Tab rested on it, left the person on the page behind the window: the gate's "Tab leaves the
// modal dialog: the focus went to body" on the accounts window (seen on the first walk of 1 gate run in 3 and 1 walk in 12 under load). Now the button is
// aria-disabled while it reads: it keeps the focus and answers no second read.
// On the simulated core as a real desk with two saved accounts, at 1366x768. Every test fails on any pageerror / console.error. Needs Chrome, Chromium or Edge.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-fix-accounts-focus");
});

after(async () => {
  await desk?.stop();
});

const TWO = [
  { name: "Main desk", address: "0x00000000000000000000000000000000000000c9" },
  { name: "Scalps", address: "0x00000000000000000000000000000000000000b1" },
];
const DIALOG = '[role="dialog"][aria-label="Accounts"]';
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The Accounts window open, its first read done; the core holds the reads that come after (`window.__reads`: how many asked, `release()` lets them go). */
async function openWindow() {
  await desk.open({ width: 1366, height: 768, labs: false });
  await desk.page.evaluate((accounts) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "hello" ? { ...message, accounts, account: accounts[0].address } : message);
    const core = box.desk();
    core.send(core.hello());
  }, TWO);
  await desk.run(4);
  await desk.page.click(() => document.querySelector("[data-hdr-account]"));
  await desk.page.waitFor(() => document.querySelector('[role="menu"]') !== null, { what: "the account menu" });
  await desk.press("^Accounts overview", '[role="menu"]');
  await desk.page.waitFor((d) => document.querySelectorAll(`${d} [data-account]`).length > 0, { args: [DIALOG], what: "the rows of the window" });
  await desk.page.waitFor((d) => [...document.querySelectorAll(`${d} button`)].some((b) => b.textContent.trim() === "Refresh" && b.getAttribute("aria-disabled") !== "true"), { args: [DIALOG], what: "the first read done" });
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    const hold = (window.__hold = { asked: 0, waiting: [], on: true });
    transport.fetch = (path, init) => {
      if (path.split("?")[0] !== "/api/accounts/overview" || !hold.on) return real(path, init);
      hold.asked += 1;
      return new Promise((resolve) => hold.waiting.push(() => resolve(real(path, init))));
    };
  });
}
const release = () =>
  desk.page.evaluate(() => {
    window.__hold.on = false;
    window.__hold.waiting.splice(0).forEach((go) => go());
  });
const refresh = () => desk.page.evaluate((d) => [...document.querySelectorAll(`${d} button`)].find((b) => b.textContent.trim() === "Refresh"), DIALOG);
const state = () =>
  desk.page.evaluate((d) => {
    const dialog = document.querySelector(d);
    const button = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Refresh");
    const at = document.activeElement;
    return { reading: button.getAttribute("aria-disabled") === "true", nativeDisabled: button.disabled, onRefresh: at === button, inside: dialog.contains(at), body: at === document.body, asked: window.__hold.asked };
  }, DIALOG);
const key = async (k, code, vk, text) => {
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk, text });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
  await desk.frame();
};

test("pressing Refresh with the keyboard: the read starts and the focus stays on the button, which asks no second read while it reads", { skip }, async () => {
  await openWindow();
  await desk.page.evaluate((d) => [...document.querySelectorAll(`${d} button`)].find((b) => b.textContent.trim() === "Refresh").focus(), DIALOG);
  assert.equal((await state()).onRefresh, true, "the focus is on Refresh");
  await key(" ", "Space", 32, " ");
  await desk.page.waitFor(() => window.__hold.asked === 1, { what: "the read the press started" });
  await desk.frame();
  const reading = await state();
  assert.deepEqual([reading.reading, reading.nativeDisabled, reading.onRefresh, reading.inside], [true, false, true, true], `it reads, the button is not disabled, and still has the focus: ${JSON.stringify(reading)}`);
  // a second press while it reads asks nothing more
  await key(" ", "Space", 32, " ");
  assert.equal((await state()).asked, 1, "a read is never doubled");
  await release();
  await desk.page.waitFor((d) => [...document.querySelectorAll(`${d} button`)].some((b) => b.textContent.trim() === "Refresh" && b.getAttribute("aria-disabled") !== "true"), { args: [DIALOG], what: "the read done" });
  const done = await state();
  assert.deepEqual([done.reading, done.onRefresh, done.inside], [false, true, true], "the read is done and the keyboard is where it was");
  assert.deepEqual(errors(), []);
});

test("the read that comes by itself while Tab rests on Refresh does not take the keyboard from the window, and Tab goes on inside it", { skip }, async () => {
  await openWindow();
  await desk.page.evaluate((d) => [...document.querySelectorAll(`${d} button`)].find((b) => b.textContent.trim() === "Refresh").focus(), DIALOG);
  // what the 30 s timer does: it asks the panel's `load` (here by the button's own click handler, which is the same function)
  await desk.page.evaluate((d) => [...document.querySelectorAll(`${d} button`)].find((b) => b.textContent.trim() === "Refresh").click(), DIALOG);
  await desk.page.waitFor(() => window.__hold.asked === 1, { what: "the read" });
  await desk.frame();
  const reading = await state();
  assert.deepEqual([reading.reading, reading.onRefresh, reading.body], [true, true, false], JSON.stringify(reading));
  // Tab while it reads: the next control of the window or the kill switches, never the page behind
  await key("Tab", "Tab", 9);
  const after = await desk.page.evaluate((d) => ({ inside: document.querySelector(d).contains(document.activeElement), kill: Boolean(document.activeElement?.closest("[data-kill-switches]")), body: document.activeElement === document.body }), DIALOG);
  assert.equal(after.body, false);
  assert.equal(after.inside || after.kill, true, JSON.stringify(after));
  await release();
  assert.deepEqual(errors(), []);
});
