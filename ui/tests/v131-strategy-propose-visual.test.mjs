// v1.3.1 (look-131, L-9): the page Strategies opens on an example that every button under it can run, and no button of it ends in a refusal
// the page could have known. The live walk of 23.12: the page opened on EMA Cross, its one lime-side button "Let it propose orders" opened a
// dialog, and Start answered "the script sets take_profit_pct: a proposal carries an exchange stop but no take-profit"; the words then stayed
// under the form after the mode was changed to Trade. In a real browser on the simulated core (the same script engine as KERF's):
//   - the example that is open proposes: the dialog, the three limits, Start, and a strategy that proposes is running, with no refusal;
//   - a script that sets a take-profit: "Let it propose orders" is off and says why before any dialog, the way that works is beside it,
//     and in that dialog Propose is off with the same reason;
//   - a refusal of Start goes away when the form changes.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-strategy-propose");
});
after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args, timeout: 20_000 });
const starts = async () => (await desk.requests("/api/script/strategy/start")).length;

async function open(size = [1440, 900]) {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, coin: "BTC" });
  await desk.key("F4", { windowsVirtualKeyCode: 115 });
  await wait(() => document.querySelector("[data-desk-automation]") !== null, "AUTOMATION");
  await click('[data-desk-page="script"]');
  await wait(() => document.querySelectorAll("[data-library-item]").length >= 6 && document.querySelector('[data-library-item][aria-pressed="true"]') !== null, "the examples, one of them open");
  await desk.frame();
}

async function limits(notional, trades, kill) {
  for (const [label, value] of [["Max notional", notional], ["Trades / hour", trades], ["Kill at loss", kill]]) {
    await desk.page.evaluate(
      (l, v) => {
        const field = [...document.querySelectorAll("[data-strategy-dialog] label")].find((el) => el.textContent.includes(l)).querySelector("input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, v);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      label,
      value,
    );
  }
  await desk.frame();
}

const mode = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll('[data-strategy-dialog] [aria-label="Mode of the strategy"] button')].map((b) => ({ name: b.textContent.trim(), on: b.getAttribute("aria-pressed") === "true", off: b.getAttribute("aria-disabled") === "true", title: b.title })),
  );
const refusal = () => desk.page.evaluate(() => document.querySelector("[data-strategy-dialog] [data-error-line]")?.innerText.trim() ?? "");

test("the example the page opens on runs with every button under it: Let it propose orders starts a strategy that proposes", { skip, timeout: 120_000 }, async () => {
  await open();
  const example = await desk.page.evaluate(() => document.querySelector('[data-library-item][aria-pressed="true"]').dataset.libraryItem);
  const source = await desk.page.evaluate(() => document.querySelector("[data-script-editor] textarea").value);
  assert.doesNotMatch(source, /^\s*take_profit_pct\s*\(/m, `${example}: the example sets no take-profit, which a proposal cannot carry`);
  assert.match(source, /enter_long|enter_short/, "and it trades");
  const buttons = await desk.page.evaluate(() => [...document.querySelectorAll("[data-strategy-run] button")].map((b) => ({ name: b.innerText.trim(), off: b.disabled })));
  assert.deepEqual(buttons, [{ name: "Put on the chart", off: false }, { name: "Let it propose orders", off: false }]);
  assert.equal(await desk.exists("[data-strategy-propose-block]"), false);

  await desk.clearRequests();
  await click("[data-strategy-open]");
  await wait(() => document.querySelector("[data-strategy-dialog]") !== null, "the dialog");
  assert.deepEqual((await mode()).map((m) => [m.name, m.on, m.off]), [["Trade", false, false], ["Propose", true, false]]);
  await limits("500", "6", "40");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), false);
  await click("[data-strategy-start]");
  await wait(() => document.querySelector("[data-strategy-dialog]") === null || (document.querySelector("[data-strategy-dialog] [data-error-line]")?.innerText ?? "").trim() !== "", "the answer to Start");
  assert.equal(await desk.exists("[data-strategy-dialog]") ? await refusal() : "", "", "Start is not refused");
  assert.equal(await starts(), 1);
  const running = (await desk.requests("/api/script/strategy/start"))[0].body;
  assert.equal(running.mode, "propose");
  assert.deepEqual(desk.page.errors, []);
});

test("a script with a take-profit: Let it propose orders is off and says why before any dialog; Run as strategy is beside it, and its dialog has Propose off with the reason", { skip, timeout: 120_000 }, async () => {
  for (const size of [[1280, 720], [1440, 900]]) {
    await open(size);
    await click('[data-library-item="ema_cross"]');
    await wait(() => document.querySelector("[data-strategy-propose-block]") !== null, "the reason under the buttons");
    const block = await desk.text("[data-strategy-propose-block]");
    assert.match(block, /^This script sets take_profit_pct: a proposal carries an exchange stop but no take-profit\. Take that line out and let exit_long \/ exit_short close the trade, or run the script in Trade mode\.\s+Run as strategy…$/);
    const button = await desk.page.evaluate(() => {
      const b = document.querySelector("[data-strategy-open]");
      return { name: b.innerText.trim(), off: b.disabled, title: b.title };
    });
    assert.equal(button.name, "Let it propose orders", "the button stays in its place");
    assert.equal(button.off, true);
    assert.match(button.title, /take_profit_pct/);
    // the line is whole inside the step, and the step inside the page
    const box = await desk.page.evaluate(() => {
      const line = document.querySelector("[data-strategy-propose-block]");
      const step = document.querySelector("[data-strategy-run]").getBoundingClientRect();
      const r = line.getBoundingClientRect();
      return { in: r.top >= step.top - 0.5 && r.bottom <= step.bottom + 0.5 && r.left >= step.left - 0.5 && r.right <= step.right + 0.5, cut: line.scrollWidth > line.clientWidth + 1 || line.scrollHeight > line.clientHeight + 1, page: step.bottom <= window.innerHeight + 0.5 };
    });
    assert.deepEqual(box, { in: true, cut: false, page: true }, `${size.join("x")}: the reason is whole on the page`);
    await desk.probe(`a script that cannot propose, ${size.join("x")}`, "[data-desk-automation]");

    await desk.clearRequests();
    await click("[data-strategy-open-trade]");
    await wait(() => document.querySelector("[data-strategy-dialog]") !== null, "the dialog");
    const modes = await mode();
    assert.deepEqual(modes.map((m) => [m.name, m.on, m.off]), [["Trade", true, false], ["Propose", false, true]]);
    assert.match(modes[1].title, /take_profit_pct/);
    assert.match(await desk.text("[data-strategy-propose-off]"), /^Propose is off\. This script sets take_profit_pct/);
    // a press on the dimmed choice changes nothing
    await desk.page.evaluate(() => [...document.querySelectorAll('[data-strategy-dialog] [aria-label="Mode of the strategy"] button')][1].click());
    await desk.frame();
    assert.equal((await mode())[0].on, true);
    assert.equal(await starts(), 0, "nothing is sent before Start");
    await desk.key("Escape", { windowsVirtualKeyCode: 27 });
    await wait(() => document.querySelector("[data-strategy-dialog]") === null, "closed");
    // taking the line out of the text gives the button back
    await desk.page.evaluate(() => {
      const field = document.querySelector("[data-script-editor] textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, field.value.replace(/^take_profit_pct\(.*\)\n/m, ""));
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await wait(() => document.querySelector("[data-strategy-propose-block]") === null && document.querySelector("[data-strategy-open]")?.disabled === false, "the button back");
  }
  assert.deepEqual(desk.page.errors, []);
});

test("what Start was refused for goes away when the form changes: it does not stand under a form it no longer describes", { skip, timeout: 120_000 }, async () => {
  await open();
  // KERF's answer to this start: a refusal (the same way as script-propose-visual.test.mjs gives a view-only window's)
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const real = box.transport.fetch.bind(box.transport);
    box.transport.fetch = (path, init) =>
      path === "/api/script/strategy/start" ? Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "a strategy already trades this market" }) }) : real(path, init);
  });
  await click("[data-strategy-open]");
  await wait(() => document.querySelector("[data-strategy-dialog]") !== null, "the dialog");
  await limits("500", "6", "40");
  await click("[data-strategy-start]");
  await wait(() => /already trades this market/.test(document.querySelector("[data-strategy-dialog]")?.innerText ?? ""), "the refusal in the dialog");
  await desk.dismissToasts();
  await desk.press("^Trade$", "[data-strategy-dialog]");
  await wait(() => !/already trades this market/.test(document.querySelector("[data-strategy-dialog]")?.innerText ?? ""), "the refusal gone with the change of the mode");
  assert.equal((await mode())[0].on, true);
  assert.deepEqual(desk.page.errors, []);
});
