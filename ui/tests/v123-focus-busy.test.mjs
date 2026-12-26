// v1.2.3, focus. (1) A button that sends something (ActionButton) held the keyboard until it was pressed and lost it while the action was on its way: it was
// `disabled`, and a disabled button that has the focus gives it to the page. It is held now by `aria-disabled` and keeps the focus through busy -> done; a second press
// while it is on its way sends nothing. (2) The Connect wallet wizard drew a focus ring of its own (a 2 px accent ring on the first step's two cards): it wears the
// desk's one ring now (`--k-focus`, src/index.css), like every other control.
// Driven with the keyboard, as a person does it. Every test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-focus-busy");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const tab = async (shift = false) => {
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
  await desk.frame();
};
const keyPress = async (key, code, vk) => {
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, text: key === "Enter" ? "\r" : key === " " ? " " : undefined });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
  await desk.frame();
};

test("an action button keeps the keyboard from the press to the answer, is held without being disabled, and a second press sends nothing", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.run(4);
  const sel = "[data-ticket-action] button";
  await desk.page.waitFor((s) => document.querySelector(s) !== null && !document.querySelector(s).disabled, { args: [sel], what: "an enabled BUY button" });
  // the answer of the core is held: the action stays on its way until the test lets it go
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    // only the order's own route is held and counted: the page posts on its own as well (the book impact every few seconds, the settings), and those are not sends of the order
    const hold = (window.__hold = { waiting: [], paths: [], on: true });
    transport.fetch = (path, init) => {
      if (!hold.on || !init || String(init.method ?? "GET").toUpperCase() !== "POST" || path.split("?")[0] !== "/api/chase/start") return real(path, init);
      hold.paths.push(path);
      return new Promise((resolve) => hold.waiting.push(() => resolve(real(path, init))));
    };
  });
  // the keyboard is on the button, as Tab (or a click) leaves it
  await desk.page.evaluate((s) => document.querySelector(s).focus(), sel);
  await tab();
  await tab(true);
  assert.equal(await desk.page.evaluate((s) => document.activeElement === document.querySelector(s), sel), true, "the keyboard is on the button");
  await keyPress("Enter", "Enter", 13);
  await desk.page.waitFor((s) => document.querySelector(s)?.hasAttribute("data-busy"), { args: [sel], what: "the button on its way" });
  const during = await desk.page.evaluate((s) => {
    const b = document.querySelector(s);
    return { focused: document.activeElement === b, disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled"), busy: b.getAttribute("aria-busy"), waiting: window.__hold.waiting.length, ring: getComputedStyle(b).outlineStyle };
  }, sel);
  assert.equal(during.focused, true, "the keyboard is still on the button while the action is on its way");
  assert.equal(during.disabled, false, "it is held, not disabled");
  assert.equal(during.ariaDisabled, "true", "and it says so");
  assert.equal(during.busy, "true");
  assert.equal(during.ring, "solid", "with the desk's ring");
  // a second Enter and a Space while it is on its way send nothing
  const sent = await desk.page.evaluate(() => window.__hold.paths.slice());
  assert.deepEqual(sent, ["/api/chase/start"], "the press sent its one request, to the order's route");
  await keyPress("Enter", "Enter", 13);
  await keyPress(" ", "Space", 32);
  assert.deepEqual(await desk.page.evaluate(() => window.__hold.paths), sent, "the same requests as after the first press, however many presses");
  assert.equal(await desk.page.evaluate((s) => document.activeElement === document.querySelector(s), sel), true, "and the keyboard stays");
  // the answer comes: busy goes, the keyboard is where it was
  await desk.page.evaluate(() => {
    window.__hold.on = false;
    window.__hold.waiting.splice(0).forEach((go) => go());
  });
  await desk.page.waitFor((s) => !document.querySelector(s)?.hasAttribute("data-busy"), { args: [sel], what: "the button back" });
  const after = await desk.page.evaluate((s) => {
    const b = document.querySelector(s);
    return { focused: document.activeElement === b, ariaDisabled: b.getAttribute("aria-disabled"), busy: b.getAttribute("aria-busy") };
  }, sel);
  assert.equal(after.focused, true, "busy -> done: the keyboard is on the button");
  assert.equal(after.busy, null);
  assert.deepEqual(errors(), []);
});

test("the Connect wallet wizard's cards wear the desk's one focus ring, not a ring of their own", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await desk.page.waitFor(() => document.querySelector("[data-cockpit-switch]") !== null, { what: "the first start" });
  await desk.press("^Connect wallet$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "mode", { what: "the wizard on its first step" });
  // the keyboard moves from card to card
  await desk.page.waitFor(() => document.activeElement?.hasAttribute("data-wizard-choice"), { what: "the first card focused" });
  await tab();
  const ring = await desk.page.evaluate(() => {
    const el = document.activeElement;
    const cs = getComputedStyle(el);
    const token = getComputedStyle(document.documentElement).getPropertyValue("--k-focus").trim().split(/[\s,]+/).join(", ");
    return { choice: el.getAttribute("data-wizard-choice"), style: cs.outlineStyle, width: cs.outlineWidth, color: cs.outlineColor, token, shadow: cs.boxShadow, matches: el.matches(":focus-visible") };
  });
  assert.equal(ring.choice, "watch", "the second card has the keyboard (owner 20.12: wallet, watch, paper)");
  assert.equal(ring.matches, true);
  assert.equal(ring.style, "solid");
  assert.equal(ring.width, "2px");
  assert.equal(ring.color, `rgb(${ring.token})`, "the desk's token");
  assert.ok(!/rgba?\([^)]*\)\s+0px 0px 0px 2px/.test(ring.shadow), `no second ring drawn as a shadow (${ring.shadow})`);
  assert.deepEqual(errors(), []);
});
