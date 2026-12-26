// The mode control of a strategy (Trade / Propose) in the SCRIPTS tab, in a real browser on the desk's
// simulated core: the control and its one line of what each mode means, what Propose dims (a proposal
// cannot be a Scaled Entry, an IOC order or FLATTEN), what the start sends, the card of a strategy
// that proposes (its mode, no Stop & flatten), the proposal a signal becomes, and that none of it
// overflows at 1366x768 and 1280x720. On a LIVE desk a strategy that proposes is not the LIVE warning.
// The sandbox is built into a folder of its own, so this file runs next to the other browser tests.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const VIEWPORTS = [
  [1366, 768],
  [1280, 720],
];

let desk;
let page;

before(async () => {
  if (skip) return;
  desk = await startDesk("script-propose");
  page = desk.page;
});

after(async () => {
  await desk?.stop();
});

const frames = () => desk.frame();
const run = (ticks) => desk.run(ticks);
const press = (pattern, scope = "body") => desk.press(pattern, scope);
const text = (selector) => desk.text(selector);
const requests = (prefix) => desk.requests(prefix);

async function setValue(selector, value) {
  const found = await page.evaluate(
    (sel, v) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  assert.ok(found, `no field ${selector}`);
  await frames();
}

async function typeLimits(notional, trades, kill) {
  for (const [label, value] of [["Max notional", notional], ["Trades / hour", trades], ["Kill at loss", kill]]) {
    await page.evaluate(
      (l, v) => {
        const field = [...document.querySelectorAll("[data-strategy-dialog] label")].find((el) => el.textContent.includes(l)).querySelector("input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, v);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      label,
      value,
    );
  }
  await frames();
}

/** The segmented buttons of the dialog's group, as `[label, pressed, disabled]`. */
const segment = (group) =>
  page.evaluate(
    (name) =>
      [...(document.querySelector(`[data-strategy-dialog] [role="group"][aria-label="${name}"]`)?.querySelectorAll("button") ?? [])].map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed") === "true", b.getAttribute("aria-disabled") === "true"]),
    group,
  );

/** The labelled segmented group of the dialog that holds `caption` (Enter with / Leave with). */
const segmentUnder = (caption) =>
  page.evaluate(
    (c) => {
      const label = [...document.querySelectorAll("[data-strategy-dialog] .label")].find((el) => el.textContent.trim() === c);
      return [...(label?.parentElement?.querySelectorAll("button") ?? [])].map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed") === "true", b.getAttribute("aria-disabled") === "true"]);
    },
    caption,
  );

async function openStrategyDialog(source) {
  await desk.bottomTab("^Scripts");
  await page.waitFor(() => document.querySelectorAll("[data-library-item]").length === 18, { what: "the library: the engine compiled and answered" });
  await setValue("[data-script-editor] textarea", source);
  await press("^Run$");
  await page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the run" });
  await press("^Run as strategy");
  await page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the dialog" });
}

for (const [width, height] of VIEWPORTS) {
  test(`the mode control of a strategy at ${width}x${height}: Trade by default, Propose dims what a proposal cannot be, the start says it, the card shows it`, { skip }, async () => {
    await desk.open({ width, height });
    await openStrategyDialog("enter_long(close > 0)\nexit_long(close < 0)\n");

    // Trade is the default; its line says what it does; every entry and exit can be chosen
    assert.deepEqual(await segment("Mode of the strategy"), [["Trade", true, false], ["Propose", false, false]]);
    assert.match(await text("[data-strategy-mode-meaning]"), /^Places its own orders, within the three limits\.$/);
    assert.deepEqual((await segmentUnder("Enter with")).map((b) => b[2]), [false, false, false]);
    assert.deepEqual((await segmentUnder("Leave with")).map((b) => b[2]), [false, false]);
    assert.match(await text("[data-strategy-warning]"), /sandbox: the strategy trades on the simulated market/i);
    await desk.probe("the dialog, Trade", "[data-strategy-dialog]");

    // Propose: one line of what it means, the modes a proposal cannot be are dimmed and say why
    await press("^Propose$", "[data-strategy-dialog]");
    assert.deepEqual(await segment("Mode of the strategy"), [["Trade", false, false], ["Propose", true, false]]);
    assert.match(await text("[data-strategy-mode-meaning]"), /^Asks, does not place\. Each order it would place waits in PROPOSALS until you confirm it\.$/);
    assert.deepEqual(await segmentUnder("Enter with"), [["Smart Maker", true, false], ["Scaled Entry", false, true], ["IOC", false, true]]);
    assert.deepEqual(await segmentUnder("Leave with"), [["Chase Close", true, false], ["Flatten", false, true]]);
    const why = await page.evaluate(() => [...document.querySelectorAll('[data-strategy-dialog] button[aria-disabled="true"]')].map((b) => b.title));
    assert.equal(why.length, 3);
    for (const title of why) assert.match(title, /Use Trade mode for it\.$/);
    assert.match(await text("[data-strategy-dialog]"), /It never places an order\. A proposal waits in PROPOSALS/);
    assert.doesNotMatch(await text("[data-strategy-dialog]"), /FLATTENS its position/, "the list of a strategy that trades is not the one shown");
    assert.match(await text("[data-strategy-warning]"), /sandbox: its proposals wait in PROPOSALS/i);
    // a dimmed choice does not take the click
    await page.evaluate(() => [...document.querySelectorAll('[data-strategy-dialog] button[aria-disabled="true"]')][0].click());
    await frames();
    assert.deepEqual((await segmentUnder("Enter with"))[0], ["Smart Maker", true, false]);
    await desk.probe("the dialog, Propose", "[data-strategy-dialog]");

    // Trade again: the Trade words are back
    await press("^Trade$", "[data-strategy-dialog]");
    assert.match(await text("[data-strategy-mode-meaning]"), /^Places its own orders/);
    assert.deepEqual((await segmentUnder("Enter with")).map((b) => b[2]), [false, false, false]);
    await press("^Propose$", "[data-strategy-dialog]");

    // start: the request names the mode, the card shows it and has no Stop & flatten
    await typeLimits("500", "6", "40");
    assert.equal(await page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), false);
    assert.match(await text("[data-strategy-start]"), /^start strategy$/i);
    await page.click(() => document.querySelector("[data-strategy-start]"));
    await page.waitFor(() => document.querySelector("[data-strategy]") !== null, { what: "the strategy card" });
    const start = (await requests("/api/script/strategy/start")).pop();
    assert.equal(start.ok, true, start.error);
    assert.deepEqual([start.body.mode, start.body.entry, start.body.exit], ["propose", "smart_maker", "chase_close"]);
    assert.equal(await text("[data-strategy] [data-strategy-mode]"), "Proposes");
    assert.equal(await page.evaluate(() => document.querySelector("[data-strategy] [data-strategy-mode]").dataset.strategyMode), "propose");
    assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-strategy] button")].some((b) => /flatten/i.test(b.textContent))), false, "a strategy that proposes places nothing, a close included: no Stop & flatten");
    assert.ok(await page.evaluate(() => [...document.querySelectorAll("[data-strategy] button")].some((b) => b.textContent.trim() === "Stop")));
    await desk.probe("a strategy that proposes");

    // a bar closes: the signal is a proposal of the strategy, the card says so, nothing is placed
    // the simulated clock runs second by second until the bar has closed and the strategy has asked (a proposal waits 45 s: read it young);
    // the card reads the strategies on the page's own clock, so it is waited for without running the simulation on
    for (let i = 0; i < 100 && (await page.evaluate(() => window.__KERF_SANDBOX__.desk().state().proposals.pending.length)) === 0; i += 1) await run(8);
    await page.waitFor(() => /enter_long/.test(document.querySelector("[data-strategy]")?.innerText ?? ""), { what: "its action" });
    assert.match(await text("[data-strategy] [data-strategy-actions]"), /proposed \$\d+\.\d\d by Smart Maker \(pr-[0-9a-f]{8}\), waiting for a person/);
    const state = await page.evaluate(() => {
      const s = window.__KERF_SANDBOX__.desk().state();
      return { pending: s.proposals.pending.map((p) => [p.source, p.client, p.label, p.method]), positions: s.positions.filter((p) => Number(p.szi) !== 0).length, chases: s.chases.length };
    });
    assert.deepEqual(state.pending, [["script", "Strategy", "script:Strategy", "smart_maker"]]);
    assert.deepEqual([state.positions, state.chases], [0, 0], "proposed, not placed");
    // the page's notice and tab show it as an agent's proposal, with the strategy as the agent
    await page.waitFor(() => /script:Strategy/.test(document.body.innerText), { what: "the proposal on the page" });
    // the notice says what the source is: a strategy, under the name it ran as
    assert.match(await text("[data-proposal-card] [data-proposal-kind]"), /^strategy$/i);
    assert.equal(await text("[data-proposal-card] [data-proposal-source]"), "script:Strategy");
    assert.equal(await page.evaluate(() => document.querySelector("[data-proposal-card]").getAttribute("aria-label")).then((label) => /^Strategy proposal: buy /.test(label)), true);
    // (the notice of a waiting proposal is the proposals stream's and has its own layout tests: this probes the strategies panel it came from)
    await desk.probe("a proposal waits", "[data-strategies]");

    // stopping it takes the proposal back: Stop is the only button
    await page.click(() => [...document.querySelectorAll("[data-strategy] button")].find((b) => b.textContent.trim() === "Stop"));
    await page.waitFor(() => document.querySelector("[data-strategy] [data-strategy-status]")?.innerText === "Stopped", { what: "the strategy to stop" });
    await page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.pending.length === 0, { what: "the proposal taken back" });
    assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().state().proposals.finished[0].status), "cancelled");
    assert.deepEqual(page.errors, [], "no console error");
  });
}

test("on a LIVE desk a strategy that proposes is not the warning that a strategy that trades is", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, exec_mode: "live", mode: "live" } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  });
  await run(2);
  await openStrategyDialog("enter_long(close > 0)\n");
  // Trade: the warning and the amber button
  assert.match(await text("[data-strategy-warning]"), /The desk is Live: this strategy places real orders/);
  assert.match(await text("[data-strategy-start]"), /Start: places real orders/i);
  assert.match(await page.evaluate(() => document.querySelector("[data-strategy-start]").className), /btn-ask/);
  // Propose: nothing is placed until a proposal is confirmed
  await press("^Propose$", "[data-strategy-dialog]");
  assert.match(await text("[data-strategy-warning]"), /The desk is Live: nothing is placed until you confirm each proposal/);
  assert.match(await text("[data-strategy-start]"), /Start: proposes orders/i);
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-strategy-start]").className), /btn-ask/);
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-strategy-warning]").className), /text-amber/);
  await typeLimits("100", "2", "5");
  await page.click(() => document.querySelector("[data-strategy-start]"));
  await page.waitFor(() => document.querySelector("[data-strategies-chip]") !== null, { what: "the chip" });
  // the header chip says what is true: it only proposes, so it is not the LIVE warning
  assert.equal(await page.evaluate(() => document.querySelector("[data-strategies-chip]").dataset.live), "0");
  assert.match(await page.evaluate(() => document.querySelector("[data-strategies-chip]").title), /They only propose: nothing is placed until you confirm/);
  assert.doesNotMatch(await page.evaluate(() => document.querySelector("[data-strategies-chip]").className), /text-amber/);
  assert.deepEqual(page.errors, []);
});

test("in a window that does not control the desk the start is refused like the other controller-only starts, in both modes, and nothing starts", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  // the core's answer to a window beside the controlling one (the sandbox has one window: its transport says what a second window is told)
  await page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const real = box.transport.fetch.bind(box.transport);
    window.__starts = 0;
    box.transport.fetch = (path, init) =>
      path === "/api/script/strategy/start"
        ? (window.__starts += 1, Promise.resolve({ status: 409, json: () => Promise.resolve({ ok: false, error: "view_only: another KERF window controls this desk. Press Take Control Here first (cancels and closes always work)", code: "view_only" }) }))
        : real(path, init);
  });
  await openStrategyDialog("enter_long(close > 0)\n");
  await typeLimits("500", "6", "40");
  for (const mode of ["Trade", "Propose"]) {
    await press(`^${mode}$`, "[data-strategy-dialog]");
    await desk.dismissToasts();
    const sent = await page.evaluate(() => window.__starts);
    // a click where the last start was sent, within 0.5 s of it, is no second start (src/pressGuard.ts)
    await new Promise((done) => setTimeout(done, 550));
    await page.click(() => document.querySelector("[data-strategy-start]"));
    // the dialog stays, with its form and the core's words; the page says whose window it is, in a toast, once
    await page.waitFor(() => /Take Control Here/.test(document.querySelector("[data-strategy-dialog]")?.innerText ?? ""), { what: `${mode}: the refusal in the dialog` });
    assert.doesNotMatch(await desk.text("[data-strategy-dialog]"), /view_only/, `${mode}: the core's words, without the code a program reads`);
    // the page tells whose window it is once for a burst of refusals (3 s): the first one carries the toast
    if (mode === "Trade") await page.waitFor(() => /view-only window/i.test(document.body.innerText), { what: "the toast" });
    assert.equal(await desk.exists("[data-strategy]"), false, `${mode}: no strategy was started`);
    assert.equal(await page.evaluate(() => window.__starts), sent + 1, `${mode}: the start was sent once and refused`);
    assert.equal(await page.evaluate(() => document.querySelector("[data-strategy-start]").disabled), false, "the form can be sent again once the window has the control");
  }
  assert.deepEqual(page.errors, []);
});
