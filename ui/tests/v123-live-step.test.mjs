// v1.2.3, the last check before mainnet LIVE (two ticks and the word LIVE) is the LAST STEP OF THE CONNECT WALLET WINDOW, not a dialog of its own. The door is one: the top bar's LIVE
// or the palette's Unlock Live Mode opens the wizard; a desk that is connected already and only goes PAPER -> LIVE lands on the last step at once, a desk that connects walks
// to it from Connected (Go LIVE). Nothing is skipped: the two ticks and the typed word are the same words, the button is off until all three are there, Enter never answers
// the question, Esc and Cancel change nothing, a limit's link leads to its setting, a refusal of the core is said in the step; PAPER stays the default.
// (The refusals and the words are held further in tests/setup-wizard-visual.test.mjs, tests/v121-connect-wizard.test.mjs and tests/palette-keys-visual.test.mjs, which follow the step.)
// Every test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-live-step");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const LIVE_BUTTON = "^LIVE( · MAINNET| · TESTNET)?$";
const waitStep = (step) => desk.page.waitFor((s) => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === s, { args: [step], what: `the wizard on step "${step}"` });
const confirmOff = () => desk.page.evaluate(() => document.querySelector("[data-unlock-confirm]").disabled);

/** a real desk with an account and its agent in place and the mainnet lock the one thing left */
async function connectedDesk() {
  await desk.open({ width: 1536, height: 864 });
  await desk.asRealDesk();
  await desk.post("/api/onboarding/account", { address: ADDRESS });
  await desk.run(4);
  await desk.clearRequests();
}

test("a connected desk that only goes PAPER -> LIVE lands on the last step directly: no Setup, no dialog of its own, the words as they were, nothing sent before the three", { skip, timeout: 120_000 }, async () => {
  await connectedDesk();
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "PAPER is the default");
  await desk.press(LIVE_BUTTON, "header");
  await waitStep("live");
  assert.equal(await desk.exists("[data-setup]"), false, "the way is not through Setup");
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll('[role="dialog"]').length), 1, "one window: the wizard, no second dialog over it");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-wizard-stepper] [data-state='current']") === null && [...document.querySelectorAll("[data-wizard-dot]")].every((d) => d.dataset.state === "done")), true, "the steps of the header are all behind");
  // word for word
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-unlock-dialog] label")].map((l) => l.innerText.replace(/\s+/g, " ").trim())), [
    "Every order from now on is real and uses real funds on Hyperliquid mainnet",
    "I have checked the account and the limits above",
    "Type LIVE to confirm",
  ]);
  assert.equal((await desk.text("[data-unlock-dialog] [data-wizard-heading] h2")), "Unlock & go LIVE");
  // off until all three
  assert.equal(await confirmOff(), true);
  await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
  await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
  assert.equal(await confirmOff(), true, "two ticks are not enough");
  await desk.typeInto("[data-unlock-word]", "LIVE");
  assert.equal(await confirmOff(), false, "both ticks and the word");
  await desk.typeInto("[data-unlock-word]", "LIV");
  assert.equal(await confirmOff(), true, "a part of the word");
  // Enter never answers the question
  await desk.typeInto("[data-unlock-word]", "LIVE");
  await desk.key("Enter");
  assert.equal((await desk.requests("/api/live/unlock")).length, 0, "Enter sends nothing");
  // Esc closes with nothing changed
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  assert.equal((await desk.requests("/api/live/unlock")).length + (await desk.requests("/api/session")).length, 0, "nothing was sent");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().exec_mode), "paper", "still PAPER");
  assert.deepEqual(errors(), []);
});

test("Cancel is the safe button the step opens on, Back goes to the summary of what is connected and the step can be walked again; a limit's link opens its setting and leaves the wizard", { skip, timeout: 120_000 }, async () => {
  await connectedDesk();
  await desk.press(LIVE_BUTTON, "header");
  await waitStep("live");
  await desk.frame();
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => document.activeElement?.textContent.trim()), "Cancel", "the keyboard starts on Cancel");
  // Back: the Connected summary, with its own Go LIVE, which leads to the step again
  await desk.press("^Back$", "[data-unlock-dialog]");
  await waitStep("connected");
  assert.equal(await desk.exists("[data-unlock-dialog]"), false);
  await desk.page.click(() => document.querySelector("[data-wizard-go-live]"));
  await waitStep("live");
  assert.equal(await confirmOff(), true, "a new walk starts with nothing ticked");
  // a limit's link: Setup opens on the setting and the wizard goes
  await desk.page.click(() => document.querySelector('[data-unlock-limit="tilt"] button'));
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null && document.querySelector("[data-setup]") !== null && document.querySelector('[data-setup-tab-button="risk"]')?.getAttribute("aria-selected") === "true", { what: "Setup on Risk & Execution" });
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
  // Cancel closes it
  await desk.press(LIVE_BUTTON, "header");
  await waitStep("live");
  await desk.press("^Cancel$", "[data-unlock-dialog]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  assert.equal((await desk.requests("/api/live/unlock")).length, 0);
  assert.deepEqual(errors(), []);
});

test("Setup's step 3 opens the same step over Setup: Esc closes the wizard and leaves Setup open; the ticks and the word go through to LIVE as before", { skip, timeout: 120_000 }, async () => {
  await connectedDesk();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null && document.querySelector("[data-unlock-open]") !== null, { what: "Setup with step 3" });
  await desk.press("^Unlock & Go Live on Mainnet$", "[data-setup-tab=account]");
  await waitStep("live");
  assert.equal(await desk.exists("[data-setup]"), true, "Setup is under the wizard");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  assert.equal(await desk.exists("[data-setup]"), true, "Esc closed the wizard only, Setup stays");
  await desk.press("^Unlock & Go Live on Mainnet$", "[data-setup-tab=account]");
  await waitStep("live");
  await desk.page.click(() => document.querySelector('[data-unlock-tick="0"]'));
  await desk.page.click(() => document.querySelector('[data-unlock-tick="1"]'));
  await desk.typeInto("[data-unlock-word]", "LIVE");
  await desk.page.click(() => document.querySelector("[data-unlock-confirm]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().hello().exec_mode === "live", { what: "LIVE" });
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed after the answer" });
  assert.deepEqual((await desk.requests("/api/live/unlock")).map((r) => [r.body.confirm, r.body.expect_network, r.body.go_live]), [["LIVE", "mainnet", true]]);
  assert.deepEqual(errors(), []);
});

test("at 1280x720, the smallest window, the two ticks, the typed word and Back / Cancel / Unlock & Go LIVE are on screen together with nothing to scroll, and a whole tick row is a target of 24 px", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await desk.asRealDesk();
  await desk.post("/api/onboarding/account", { address: ADDRESS });
  await desk.run(4);
  await desk.press(LIVE_BUTTON, "header");
  await waitStep("live");
  await desk.settled();
  const at = await desk.page.evaluate(() => {
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right), height: Math.round(b.height) };
    };
    const dialog = rect(document.querySelector("[data-connect-wizard] [role=dialog]"));
    const wanted = {
      tick0: document.querySelector('[data-unlock-tick="0"]'),
      tick1: document.querySelector('[data-unlock-tick="1"]'),
      word: document.querySelector("[data-unlock-word]"),
      back: [...document.querySelectorAll("[data-connect-wizard] button")].find((b) => b.textContent.trim() === "Back"),
      cancel: [...document.querySelectorAll("[data-connect-wizard] button")].find((b) => b.textContent.trim() === "Cancel"),
      confirm: document.querySelector("[data-unlock-confirm]"),
    };
    const scrolling = [...document.querySelectorAll("[data-connect-wizard] *")].filter((el) => el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)).length;
    return { dialog, window: [innerWidth, innerHeight], scrolling, pageScrolls: document.documentElement.scrollHeight > innerHeight + 1, things: Object.fromEntries(Object.entries(wanted).map(([name, el]) => [name, el ? rect(el) : null])), tickRows: [...document.querySelectorAll("[data-unlock-tick]")].map((t) => rect(t.closest("label")).height) };
  });
  for (const [name, r] of Object.entries(at.things)) {
    assert.ok(r, `${name} is on the step`);
    assert.ok(r.top >= at.dialog.top && r.bottom <= at.dialog.bottom && r.bottom <= at.window[1], `${name} is inside the dialog and the window (${JSON.stringify(r)} in ${JSON.stringify(at.dialog)})`);
  }
  assert.equal(at.scrolling, 0, "no box of the step scrolls: the ticks and the buttons are in view together");
  assert.equal(at.pageScrolls, false);
  assert.ok(at.dialog.bottom <= at.window[1] - 40, `the dialog ends well inside the window (${at.dialog.bottom} of ${at.window[1]})`);
  assert.deepEqual(at.tickRows.map((h) => h >= 24), [true, true], `each tick's whole row is a 24 px target (${at.tickRows.join(", ")} px)`);
  assert.deepEqual(errors(), []);
});
