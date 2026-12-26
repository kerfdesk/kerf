// v1.3.1 (look-131, M-8): Copy in a window that keeps the clipboard closed. The random presses of 23.12 found an error of the page nobody
// caught and nothing said to the person. In a real browser, with the clipboard refusing as such a window does (the asynchronous one
// rejects, the selection copy answers false):
//   - Copy of a bot's journal: no error of the page; the desk's dialog says what was not copied and why, the text is in a field, selected,
//     with the keys that copy it;
//   - Copy of a bot's new address (it holds the token): the same dialog over the dialog of the token, the text drawn as dots until asked;
//     Esc closes the dialog of the copy alone, the token's dialog stays (the token is shown once);
//   - with the clipboard open, the same press copies and opens nothing.
// Every other Copy of the page goes the same way: copy-out.test.mjs reads the sources for that.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("copy-by-hand");
});

after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args, timeout: 10_000 });

/** Runs in the page: the clipboard of a window that does not give it (`open` false), or one that keeps what it is given. */
const clipboard = (open) =>
  desk.page.evaluate((o) => {
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text) => (o ? Promise.resolve(void window.__copied.push(text)) : Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"))) },
    });
    document.execCommand = () => false;
  }, open);

async function openBots() {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await wait(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, "the BOTS mode");
  await click("[data-bot-row='2']");
  await wait(() => document.querySelector("[data-bot-journal] button") !== null, "the card with its journal");
  await desk.frame();
}

const dialog = () =>
  desk.page.evaluate(() => {
    const panel = document.querySelector("[data-copy-by-hand]");
    if (!panel) return null;
    const field = panel.querySelector("[data-copy-by-hand-text]");
    const veil = panel.closest("[data-overlay]");
    const r = panel.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + 12);
    return {
      title: panel.getAttribute("aria-label"),
      why: panel.querySelector("[data-copy-by-hand-why]").innerText.trim(),
      keys: panel.querySelector("[data-copy-by-hand-keys]").innerText.trim(),
      text: field.value,
      focused: document.activeElement === field,
      selected: field.selectionStart === 0 && field.selectionEnd === field.value.length && field.value.length > 0,
      readOnly: field.readOnly,
      hidden: field.hasAttribute("data-copy-by-hand-hidden"),
      dots: getComputedStyle(field).webkitTextSecurity,
      onTop: panel.contains(top),
      whole: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
      dialogs: [...document.querySelectorAll('[role="dialog"]')].map((el) => el.getAttribute("aria-label")),
      veilOnTop: veil !== null && veil === [...document.querySelectorAll("[data-overlay]")].at(-1),
    };
  });

test("Copy of a bot's journal with the clipboard closed: no error of the page, the text selected in the desk's dialog with the words to copy it", { skip, timeout: 120_000 }, async () => {
  await openBots();
  await clipboard(false);
  const journal = await desk.page.evaluate(() => document.querySelector("[data-bot-journal]").innerText);
  await desk.press("^Copy$", "[data-bot-journal]");
  await wait(() => document.querySelector("[data-copy-by-hand]") !== null, "the dialog Copy by hand");
  const at = await dialog();
  assert.equal(at.title, "Copy by hand");
  assert.equal(at.why, "The journal was not copied: this window does not let KERF write to the clipboard.");
  assert.match(at.keys, /^The text is selected below\. Press (Ctrl\+C|⌘C), or right-click it and choose Copy\.$/);
  assert.ok(at.text.length > 20 && /^\d{4}-\d\d-\d\dT/.test(at.text), `the journal as the desk wrote it: ${at.text.slice(0, 80)}`);
  assert.deepEqual({ focused: at.focused, selected: at.selected, readOnly: at.readOnly, hidden: at.hidden }, { focused: true, selected: true, readOnly: true, hidden: false });
  assert.deepEqual({ onTop: at.onTop, whole: at.whole }, { onTop: true, whole: true });
  assert.ok(journal.length > 0);
  await desk.probe("Copy by hand: a bot's journal", "[data-copy-by-hand]");
  // the selection is what Ctrl+C takes: the page's own copy event carries the whole text
  const taken = await desk.page.evaluate(() => {
    const field = document.querySelector("[data-copy-by-hand-text]");
    const said = String(window.getSelection()) || field.value.slice(field.selectionStart, field.selectionEnd);
    field.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true }));
    return said === field.value;
  });
  assert.equal(taken, true);
  await wait(() => document.querySelector("[data-copy-by-hand-said]")?.innerText.trim() === "Copied.", "the dialog says the copy");
  await click("[data-copy-by-hand-done]");
  await wait(() => document.querySelector("[data-copy-by-hand]") === null, "closed by Done");
  assert.deepEqual(desk.page.errors, [], "no error of the page");
});

test("Copy of a bot's new address with the clipboard closed: over the token's dialog, drawn as dots until asked, and Esc closes the copy's dialog alone", { skip, timeout: 120_000 }, async () => {
  await openBots();
  await clipboard(false);
  const open = await desk.page.evaluate(() => document.querySelector("[data-fold='token'] button[aria-expanded]")?.getAttribute("aria-expanded"));
  if (open === "false") await click("[data-fold='token'] button[aria-expanded]");
  await wait(() => document.querySelector("[data-new-token]") !== null, "Rotate token");
  await desk.page.evaluate(() => document.querySelector("[data-new-token]").scrollIntoView({ block: "center" }));
  await desk.frame();
  await click("[data-new-token]");
  await wait(() => /Click again/.test(document.querySelector("[data-new-token]").innerText), "armed");
  // (the second press of a double click is not an answer: src/pressGuard.ts)
  await sleep(700);
  await click("[data-new-token]");
  await wait(() => document.querySelector("[data-new-token-copy]") !== null, "the dialog of the new token");
  const tokenDialog = await desk.page.evaluate(() => document.querySelector("[data-new-token-copy]").closest('[role="dialog"]').getAttribute("aria-label"));
  assert.match(tokenDialog, /^New token of /);
  await click("[data-new-token-copy]");
  await wait(() => document.querySelector("[data-copy-by-hand]") !== null, "the dialog Copy by hand");
  let at = await dialog();
  assert.equal(at.why, "The bot's address was not copied: this window does not let KERF write to the clipboard.");
  assert.match(at.text, /^https?:\/\/[^\s]+\/hl\/[0-9a-zA-Z_-]{8,}/, "the address with its token is what a copy takes");
  assert.deepEqual({ hidden: at.hidden, dots: at.dots, focused: at.focused, selected: at.selected }, { hidden: true, dots: "disc", focused: true, selected: true });
  assert.equal(await desk.text("[data-copy-by-hand-secret]"), "It holds a token, so it is drawn as dots here. A copy takes the text as it is.");
  assert.deepEqual({ onTop: at.onTop, veilOnTop: at.veilOnTop, whole: at.whole }, { onTop: true, veilOnTop: true, whole: true });
  assert.equal(at.dialogs.length, 2, at.dialogs.join(" | "));
  await desk.probe("Copy by hand: a token, hidden", "[data-copy-by-hand]");
  // Show the text, and hide it again
  await click("[data-copy-by-hand-show]");
  await wait(() => !document.querySelector("[data-copy-by-hand-text]").hasAttribute("data-copy-by-hand-hidden"), "shown");
  at = await dialog();
  assert.deepEqual({ dots: at.dots, selected: at.selected }, { dots: "none", selected: true });
  // Tab stays inside this dialog
  for (let i = 0; i < 6; i += 1) {
    await desk.key("Tab", { windowsVirtualKeyCode: 9 });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-copy-by-hand]").contains(document.activeElement)), true, `Tab ${i + 1} stays in the dialog`);
  }
  // Esc: this dialog alone; the token, shown once, is still there
  await desk.key("Escape", { windowsVirtualKeyCode: 27 });
  await wait(() => document.querySelector("[data-copy-by-hand]") === null, "the copy's dialog closed");
  assert.equal(await desk.exists("[data-new-token-copy]"), true, "the dialog of the token stays");
  // the same press with the clipboard open copies and opens nothing
  await clipboard(true);
  await click("[data-new-token-copy]");
  await wait(() => window.__copied.length === 1, "the address on the clipboard");
  assert.equal(await desk.exists("[data-copy-by-hand]"), false);
  assert.deepEqual(desk.page.errors, [], "no error of the page");
});
