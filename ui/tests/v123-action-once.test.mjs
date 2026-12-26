// v1.2.3: one press sends one request. A button that sends something (ActionButton, ConfirmButton) and the dialog that confirms one (ConfirmModal) take their lock in
// the press itself, not from a render: a second press that reaches the page before React has drawn the first one's busy state (a script, two clicks in one tick) finds
// the lock taken. Before this, `busy` was read from the render's closure, and two clicks in one tick sent two requests. While the request is on its way the button is
// held by `aria-disabled` and `aria-busy` (never `disabled`: that would take the keyboard from it), looks busy and not pressable, a real second click and a real second
// Enter or Space send nothing, and the keyboard stays on it; when the answer comes it is itself again. The page is tests/fixtures/action-lab: the three on their own, each
// with a request the test answers. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, serve } from "./browser.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-action-lab-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "tests/fixtures/action-lab/vite.config.mjs", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the lab build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "tests/fixtures/action-lab/lab.html" } });
  page = await launch(browser, { width: 1280, height: 720 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
async function load() {
  await page.goto(`${server.url}/`);
  await page.waitFor(() => document.getElementById("lab-action") !== null, { what: "the lab" });
  await frame();
}
async function key(name, code, vk) {
  const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: vk, text });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk });
  await frame();
}
const calls = (name) => page.evaluate((n) => window.__lab.calls[n] ?? 0, name);
/** answers every request of a name that is on its way */
const answer = (name, ok) => page.evaluate(([n, good]) => (window.__lab.held[n] ?? []).splice(0).forEach((go) => go(good)), [name, ok]);
const action = '#lab-action';
// the lab's three buttons are the children of one row: the Send button, the ConfirmButton, the one that opens the dialog
const confirmSel = "#root > div > button:nth-child(2)";
const state = (find) =>
  page.evaluate(
    `(() => { const b = (${find})(); return { text: b.textContent.trim(), disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled"), busy: b.getAttribute("aria-busy"), dataBusy: b.hasAttribute("data-busy"), focused: document.activeElement === b, cursor: getComputedStyle(b).cursor }; })()`,
  );
// (the buttons come with the desk's store, which looks for a core on this page's own address and finds none, and asks its /api/health whether KERF runs again: those
// refusals are the page's, not errors of the buttons)
const errors = () => page.errors.filter((e) => !/favicon|WebSocket connection to|\/api\/health/i.test(e));

test("ActionButton: two clicks in one tick send one request; held by aria-disabled with the keyboard kept; a real click, Enter and Space send nothing; free again when answered", { skip, timeout: 120_000 }, async () => {
  await load();
  const find = `() => document.querySelector(${JSON.stringify(action)})`;
  // the clicks of one tick: the first one's busy state has not been drawn when the others arrive
  await page.evaluate((s) => {
    const b = document.querySelector(s);
    b.click();
    b.click();
    b.click();
  }, action);
  assert.equal(await calls("action"), 1, "three clicks in one tick, one request");
  await page.waitFor((s) => document.querySelector(s).hasAttribute("data-busy"), { args: [action], what: "the button on its way" });
  // a real click gives the button the keyboard (as it does in the desk); then it is held, not disabled
  await page.click((s) => document.querySelector(s), action);
  await frame();
  const during = await state(find);
  assert.deepEqual({ ...during, cursor: undefined }, { text: "Sending…", disabled: false, ariaDisabled: "true", busy: "true", dataBusy: true, focused: true, cursor: undefined }, "on its way: held (aria-disabled, aria-busy), not disabled, still the keyboard's");
  assert.equal(during.cursor, "progress", "it looks busy, not pressable: the progress cursor");
  assert.equal(await calls("action"), 1, "a real second click sent nothing");
  await key("Enter", "Enter", 13);
  await key(" ", "Space", 32);
  assert.equal(await calls("action"), 1, "a real Enter and a real Space sent nothing");
  assert.equal((await state(find)).focused, true, "and the keyboard stayed on the button");
  // the answer comes: the button is itself again, and the keyboard is where it was
  await answer("action", true);
  await page.waitFor((s) => !document.querySelector(s).hasAttribute("data-busy"), { args: [action], what: "the button back" });
  const back = await state(find);
  assert.deepEqual({ ...back, cursor: undefined }, { text: "Send", disabled: false, ariaDisabled: null, busy: null, dataBusy: false, focused: true, cursor: undefined }, "itself again, and the keyboard on it");
  assert.notEqual(back.cursor, "progress", "and no longer the busy look");
  // a refusal frees it too, and says why
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await key("Enter", "Enter", 13);
  assert.equal(await calls("action"), 2, "pressed again once answered: a new request");
  await answer("action", false);
  await page.waitFor(() => window.__lab.errors.length > 0, { what: "the refusal reported" });
  await page.waitFor((s) => !document.querySelector(s).hasAttribute("data-busy"), { args: [action], what: "the button back after a refusal" });
  assert.deepEqual(errors(), []);
});

test("ConfirmButton: the second press confirms once; on its way it is held by aria-disabled, takes no press (it does not arm again), keeps the keyboard, and is itself again when answered", { skip, timeout: 120_000 }, async () => {
  await load();
  const sel = confirmSel;
  const find = `() => document.querySelector(${JSON.stringify(sel)})`;
  // two clicks in one tick arm the button and do not confirm it: the second sees the first's render no more than a double send would
  await page.evaluate((s) => {
    const b = document.querySelector(s);
    b.click();
    b.click();
  }, sel);
  assert.equal(await calls("confirm"), 0, "nothing is sent by the first press, and a second in the same tick does not confirm");
  await page.waitFor((s) => document.querySelector(s).textContent.trim() === "Confirm?", { args: [sel], what: "the question" });
  // the confirming press, twice in one tick: one request
  await page.evaluate((s) => {
    const b = document.querySelector(s);
    b.click();
    b.click();
  }, sel);
  assert.equal(await calls("confirm"), 1, "two confirming presses in one tick, one request");
  await page.waitFor((s) => document.querySelector(s).hasAttribute("data-busy"), { args: [sel], what: "the button on its way" });
  await page.click((s) => document.querySelector(s), sel);
  await frame();
  const during = await state(find);
  assert.deepEqual({ ...during, cursor: undefined }, { text: "Working…", disabled: false, ariaDisabled: "true", busy: "true", dataBusy: true, focused: true, cursor: undefined }, "on its way: held, not disabled, the keyboard's, and not asking again");
  assert.equal(during.cursor, "progress");
  await key("Enter", "Enter", 13);
  await key(" ", "Space", 32);
  await page.click((s) => document.querySelector(s), sel);
  assert.equal(await calls("confirm"), 1, "a real click, Enter and Space sent nothing more");
  const still = await state(find);
  assert.equal(still.text, "Working…", "and none of them armed it again");
  assert.equal(still.focused, true);
  await answer("confirm", true);
  await page.waitFor((s) => !document.querySelector(s).hasAttribute("data-busy"), { args: [sel], what: "the button back" });
  const back = await state(find);
  assert.deepEqual({ text: back.text, ariaDisabled: back.ariaDisabled, busy: back.busy, dataBusy: back.dataBusy, focused: back.focused }, { text: "Close it", ariaDisabled: null, busy: null, dataBusy: false, focused: true }, "itself again, with the keyboard");
  assert.deepEqual(errors(), []);
});

test("ConfirmModal: two clicks of the confirm button in one tick send one request, and the dialog closes when it is answered", { skip, timeout: 120_000 }, async () => {
  await load();
  await page.click(() => document.querySelector("[data-lab-open]"));
  await page.waitFor(() => document.querySelector("[data-lab-confirm]") !== null, { what: "the dialog" });
  await page.evaluate(() => {
    const b = document.querySelector("[data-lab-confirm]");
    b.click();
    b.click();
  });
  assert.equal(await calls("modal"), 1, "two clicks in one tick, one request");
  await page.waitFor(() => document.querySelector("[data-lab-confirm]").disabled, { what: "the dialog held" });
  await page.click(() => document.querySelector("[data-lab-confirm]"));
  assert.equal(await calls("modal"), 1, "a real click while it is on its way sends nothing");
  await answer("modal", true);
  await page.waitFor(() => document.querySelector("[data-lab-dialog]") === null, { what: "the dialog closed" });
  assert.equal(await page.evaluate(() => window.__lab.closed), 1);
  assert.deepEqual(errors(), []);
});
