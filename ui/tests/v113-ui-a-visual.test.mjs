// v1.1.3 UI fixes, in headless Chrome on the sandbox (feature freeze: each test is one confirmed defect):
//   0. Cancel All is Ctrl+Shift+X and silent in any text place; Esc and a bare Shift+C cancel nothing; the old saved defaults are migrated
//   1. Instant Flatten (no confirm): off by default (the key asks, like the button); on, Ctrl+Shift+F flattens at once; the button still asks
//   2. the dead man's switch warning is an amber callout right under its switch and says what scheduleCancel removes
//   3. honest wording: no "withdrawals impossible"; a plain-file agent key is warned about
//   4. the sandbox header says SANDBOX · SIMULATED FEED, lights no MAINNET and shows no fake WS LIVE ping
//   5. ORDER ENTRY has one execute button, and SESSION FEE SAVINGS moves after a small maker fill
//   6. ORDER ENTRY at 1280x720, 1440x900 and 1920x1080 in CLEAN: Attach Exchange Stop is never cut by the foot card
//   7. the Stress test tab is a Labs tab; the markets list opens on the segment of the open market
//   8. Pairs / Carry: Funding Guard OFF by default, 8 h once on, a warning under 2 h, no ellipsis on the balances and tuning lines
//   9. a second window: the view-only banner with Take control, the controller's note, the connection header, the 409 toast
//
// Sandbox visual tests can depend on the UTC hour (the sandbox builds its history from Date.now()): nothing here reads a clock.
// KERF_SHOTS=<folder> saves a screenshot of the layouts of 6. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v113-ui-a");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const EXEC_ON = { "kerf.hotkeys": "on" };
const seedWorkspace = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const section = (name) => desk.page.evaluate((n) => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.[n] ?? null, name);
const openSetupTab = async (tab, control, advanced = false) => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
  // Basic hides the Advanced cards (the dead man's switch is one)
  if (advanced) {
    await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
    await desk.page.waitFor(() => document.querySelector("[data-setup-level]")?.dataset.setupLevel === "advanced", { what: "Advanced" });
  }
  if (control) await desk.page.waitFor((c) => document.querySelector(`[data-setup-control="${c}"]`) !== null, { args: [control], what: `the ${control} card` });
  await desk.run(2);
};
const closeSetup = async () => {
  await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

// 1. Instant Flatten

test("Instant Flatten: off by default the Flatten All key asks first; on, Ctrl+Shift+F flattens at once; the button still asks; the choice is kept", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(6);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a position" });
  await desk.clearRequests();

  // off (the default): the key opens the confirmation and sends nothing
  await press(desk, "Ctrl+Shift+F");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { what: "the confirmation" });
  assert.match(await desk.text('[role="dialog"]'), /flatten all/i);
  assert.equal((await desk.requests("/api/flatten-all")).length, 0, "the key alone closed nothing");
  await desk.press("^Cancel$", '[role="dialog"]');
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the confirmation closed" });

  // the card: off by default, no warning
  await openSetupTab("risk", "instant-flatten");
  const card = '[data-setup-control="instant-flatten"]';
  assert.match(await desk.text(`${card} [data-setting-name]`), /^Instant Flatten \(no confirm\)$/);
  assert.equal(await desk.page.evaluate((c) => document.querySelector(`${c} [role="switch"]`).getAttribute("aria-checked"), card), "false");
  assert.equal(await desk.exists(`${card} [data-callout]`), false, "off: nothing to warn about");
  assert.equal((await section("trading"))?.instant_flatten ?? false, false);

  // on: an amber warning under the switch, and the choice is saved with the other Risk settings
  await desk.page.click((c) => document.querySelector(`${c} [role="switch"]`), card);
  await desk.page.waitFor((c) => document.querySelector(`${c} [data-callout="instant-flatten"]`) !== null, { args: [card], what: "the warning" });
  const warning = await desk.page.evaluate((c) => {
    const el = document.querySelector(`${c} [data-callout="instant-flatten"]`);
    const r = el.getBoundingClientRect();
    const head = document.querySelector(`${c} [role="switch"]`).getBoundingClientRect();
    return { text: el.innerText.replace(/\s+/g, " ").trim(), shown: r.width > 0 && r.height > 0, below: r.top >= head.bottom - 1, border: getComputedStyle(el).borderTopColor };
  }, card);
  assert.match(warning.text, /Ctrl\+Shift\+F now closes every position of the account at once, without asking/);
  assert.match(warning.text, /Use it for a crash only/);
  assert.equal(warning.shown && warning.below, true, "visible, right under the switch");
  assert.match(warning.border, /^rgba?\(239, 195, 88/, "amber");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__ && JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.instant_flatten === true, { what: "the choice saved" });
  assert.equal(await desk.page.evaluate((c) => document.querySelector(`${c} [data-state]`).dataset.state, card), "on");
  await closeSetup();

  // on: the key sends FLATTEN ALL at once, with no dialog; the position is closed
  await desk.clearRequests();
  await press(desk, "Ctrl+Shift+F");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all"), { what: "FLATTEN ALL sent by the key" });
  assert.equal(await desk.exists('[role="dialog"]'), false, "no confirmation");
  await desk.run(8);
  assert.equal((await desk.state()).positions.filter((p) => Number(p.szi) !== 0).length, 0, "the position is closed");

  // the button on the screen keeps its question, with the setting on
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(6);
  await desk.clearRequests();
  await desk.press("^Flatten all$", "header");
  await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { what: "the button's own question" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0, "the first click only asks");
  await desk.press("^Confirm flatten\\?$", "header");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all"), { what: "the second click" });

  // kept: a reload shows it on
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk again" });
  await desk.run(8);
  await openSetupTab("risk", "instant-flatten");
  assert.equal(await desk.page.evaluate((c) => document.querySelector(`${c} [role="switch"]`).getAttribute("aria-checked"), card), "true", "remembered");
  assert.deepEqual(errors(), []);
});

// 2. the dead man's switch

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the dead man's switch warning is an amber callout right under its switch, in the open, and says what scheduleCancel removes`, { skip }, async () => {
    await desk.open({ width, height });
    await openSetupTab("risk", "dms", true);
    await desk.page.evaluate(() => document.querySelector('[data-setup-control="dms"]').scrollIntoView({ block: "center" }));
    await desk.settled();
    const scene = await desk.page.evaluate(() => {
      const card = document.querySelector('[data-setup-control="dms"]');
      const callout = card.querySelector('[data-callout="dms"]');
      const toggle = card.querySelector('[role="switch"]');
      const c = callout.getBoundingClientRect();
      const t = toggle.getBoundingClientRect();
      const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
      const folded = callout.closest("[data-details-body]");
      return {
        text: callout.innerText.replace(/\s+/g, " ").trim(),
        inCard: card.contains(callout),
        folded: folded ? folded.hidden : false,
        gap: Math.round(c.top - t.bottom),
        shown: c.width > 0 && c.height > 0 && c.top >= body.top - 1 && c.bottom <= body.bottom + 1,
        border: getComputedStyle(callout).borderTopColor,
        whole: callout.scrollWidth <= callout.clientWidth + 1,
      };
    });
    assert.equal(scene.inCard, true);
    assert.equal(scene.folded, false, "not folded away");
    assert.ok(scene.gap >= 0 && scene.gap < 120, `right by the switch (${scene.gap}px under it)`);
    assert.equal(scene.shown, true, "on screen in Setup's body");
    assert.match(scene.border, /^rgba?\(239, 195, 88/, "amber");
    assert.match(scene.text, /^Warning\. When scheduleCancel fires/);
    assert.match(scene.text, /ALL open orders of the account, including your protective exchange stop-losses and take-profits/);
    assert.match(scene.text, /leveraged position is then left open with no stop/);
    assert.equal(scene.whole, true);
    // the confirmation of turning it on says the same, in the same colour
    await desk.page.click(() => document.querySelector('[data-setup-control="dms"] [role="switch"]'));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]:not([data-setup-panel]) [data-callout="dms"]') !== null, { what: "the confirmation's warning" });
    assert.match(await desk.text('[role="dialog"]:not([data-setup-panel]) [data-callout="dms"]'), /scheduleCancel fires.*stop-losses and take-profits/);
    await desk.press("^Cancel$", '[role="dialog"]:not([data-setup-panel])');
    await desk.probe(`the DMS card at ${width}x${height}`, "[data-setup]");
    assert.deepEqual(errors(), []);
  });
}

// 3. honest wording

test("no trust claim says withdrawals are impossible: the strip says a leaked key can still lose funds through trades", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-trust-strip]") !== null, { what: "the strip" });
  const strip = await desk.text("[data-trust-strip]");
  assert.equal(strip, "Local engine · No telemetry · Trade-only agent (cannot withdraw; a leaked key can still lose funds through trades)");
  assert.equal(await desk.page.evaluate(() => { const el = document.querySelector("[data-trust-strip] span"); return el.scrollWidth <= el.clientWidth + 1; }), true, "the strip is whole, not cut");
  const title = await desk.page.evaluate(() => document.querySelector("[data-trust-strip]").title);
  assert.match(title, /a leaked key can still lose funds through trades.*OS keystore or on an isolated VPS \(--headless\)/);
  // the tabs that said it
  for (const tab of ["account", "feeds"]) {
    await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
    await desk.run(2);
    const words = await desk.page.evaluate(() => document.querySelector("[data-setup-body]").innerText);
    assert.doesNotMatch(words, /withdrawals (are )?impossible/i, `${tab}: no such claim`);
  }
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-setup-body]").innerText), /cannot withdraw[.;] a leaked key can still lose funds through trades/i);
  assert.deepEqual(errors(), []);
});

test("a plain-file agent key is warned about, in the open; a key in the credential store, or an older core that does not say, shows no warning", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  // the simulated account: step 2 is Verified, and the hello is the sandbox's own but for what it says of the key store
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup on Account & Mode" });
  await desk.unfoldAccount();
  await desk.typeInto("[data-address-field]", "0x00000000000000000000000000000000000000c9");
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3 after the account is bound" });
  const tell = async (patch) => {
    await desk.page.evaluate((over) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => (message.t === "hello" ? { ...message, ...over } : message);
      const core = box.desk();
      core.send(core.hello());
    }, patch);
    await desk.run(2);
  };
  const showAgent = async () => {
    await desk.page.click(() => document.querySelector('[data-rail-step="agent"]'));
    await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account] section[data-step]")?.dataset.step === "agent", { what: "the agent card" });
    await desk.run(2);
  };
  await tell({ agent_key_store: "file C:\\Users\\x\\.kerf\\agent-mainnet.key", agent_key_encrypted: false });
  await showAgent();
  const warn = '[data-setup-tab=account] [data-callout="plain-key"]';
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [warn], what: "the warning" });
  const text = await desk.text(warn);
  assert.match(text, /The agent key is in a plain file \(file C:\\Users\\x\\.kerf\\agent-mainnet\.key\), not in the OS keystore\./);
  assert.match(text, /Anyone or any program that can read that file can trade your account\./);
  assert.match(text, /isolated VPS \(--headless\)/);
  assert.equal(await desk.page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight; }, warn), true, "on screen without opening anything");
  // the credential store: nothing to warn about
  await tell({ agent_key_store: "Windows Credential Manager", agent_key_encrypted: true });
  assert.equal(await desk.exists(warn), false);
  // an older core says nothing about it: nothing is claimed
  await tell({ agent_key_store: undefined, agent_key_encrypted: undefined });
  assert.equal(await desk.exists(warn), false);
  assert.deepEqual(errors(), []);
});

// 4. the sandbox header

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the sandbox header says SANDBOX · SIMULATED FEED, lights no MAINNET and shows no WS LIVE ping; a real core's header does`, { skip }, async () => {
    await desk.open({ width, height });
    const header = () =>
      desk.page.evaluate(() => {
        const bar = document.querySelector("header");
        const network = bar.querySelector('[data-mode-switch][data-network]');
        const status = bar.querySelector("[data-sandbox-status]");
        const ws = bar.querySelector("[data-ws]");
        const savings = bar.querySelector("[data-desk-health]");
        const r = (el) => (el ? el.getBoundingClientRect() : null);
        return {
          text: bar.innerText.replace(/\s+/g, " "),
          network: network ? network.dataset.network : null,
          status: status ? status.innerText.replace(/\s+/g, " ").trim() : null,
          statusWhole: status ? status.scrollWidth <= status.clientWidth + 1 && r(status).right <= innerWidth : null,
          statusDot: status ? getComputedStyle(status.firstElementChild).backgroundColor : null,
          ws: ws ? ws.innerText.replace(/\s+/g, " ").trim() : null,
          savingsShown: savings ? r(savings).left >= 0 && r(savings).right <= innerWidth : false,
          overflow: bar.scrollWidth > bar.clientWidth + 0.5,
        };
      });
    // the sandbox: one honest status, no network lit, no ping
    let scene = await header();
    assert.equal(scene.status, "Sandbox · simulated feed");
    assert.equal(scene.network, null, "no MAINNET segment lit (or shown) in the simulation");
    assert.doesNotMatch(scene.text, /\bMAINNET\b|\bTESTNET\b/i);
    assert.doesNotMatch(scene.text, /WS live|WS silent|WS reconnecting|ping\s*\d|\d\s*ms\b/i, "no fake WS LIVE ping");
    assert.equal(scene.ws, "Sandbox · simulated feed", "the one status stands where the stream status stood");
    assert.equal(scene.statusWhole, true, "whole, inside the window");
    assert.notEqual(scene.statusDot, "rgb(243, 245, 246)", "not the green-white live dot");
    assert.equal(scene.savingsShown, true, "Desk Health, which holds the fee savings, stays on screen");
    assert.equal(scene.overflow, false, "the bar does not overflow");
    await desk.probe(`the sandbox header at ${width}x${height}`);
    // a real core in PAPER: MAINNET lit, the stream and its ping
    await desk.asRealDesk();
    await desk.run(4);
    scene = await header();
    assert.equal(scene.status, null, "a real desk has no sandbox status");
    assert.equal(scene.network, "mainnet", "the network of the core, in the mode switch");
    assert.match(scene.ws, /^\d[\d.]* ms$/, "the stream's green dot and its ping");
    assert.equal(scene.savingsShown, true);
    assert.equal(scene.overflow, false);
    assert.deepEqual(errors(), []);
  });
}

// 5. ORDER ENTRY: one execute button, the savings counter

test("ORDER ENTRY has exactly one execute button and one summary of the order: the Smart Maker's READY TO EXECUTE card (it repeated the summary above the button) is gone, and no RUN $1,000 PAPER DEMO", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, prefs: seedWorkspace("clean"), workspace: true });
    await desk.page.waitFor(() => document.getElementById("maker-start") !== null, { what: "the ticket" });
    await desk.run(6);
    const at = `clean ${width}x${height}`;
    const scene = await desk.page.evaluate(() => {
      const panel = document.querySelector("[data-order-entry]");
      return {
        // v1.1.4: the summary above the button (SIZE, MARGIN, RISK, FEES) is the one summary; the card under it said the same words again and is gone
        ready: panel.querySelector("[data-ready-card]") !== null,
        summaries: panel.querySelectorAll("[data-ticket-summary]").length,
        lime: panel.querySelectorAll(".btn-lime").length,
        buy: panel.querySelectorAll(".btn-buy").length,
        strong: panel.querySelectorAll(".btn-strong").length,
        words: panel.innerText,
      };
    });
    assert.equal(scene.ready, false, `${at}: no second summary under the ticket`);
    assert.equal(scene.summaries, 1, `${at}: exactly one summary of the order`);
    assert.doesNotMatch(scene.words, /ready to execute/i, `${at}: no READY TO EXECUTE block`);
    // v1.2.1: the one execute button is the colour of its side (emerald on a buy), never the lime
    assert.equal(scene.lime, 0, `${at}: no lime button in the ticket`);
    assert.equal(scene.buy, 1, `${at}: one primary (emerald) execute button`);
    assert.equal(scene.strong, 0, `${at}: no second emphasized button`);
    assert.doesNotMatch(scene.words, /Run \$1,000 Paper Demo|Paper Demo/i, `${at}: the demo button is gone`);
  }
  assert.deepEqual(errors(), []);
});

test("The fee savings follow a maker fill, even a small one: a fraction of a cent shows four decimals, never +$0.00", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  // the fee savings are a row of Desk Health now: the popover is opened (once) to read it
  const header = async () => {
    if (!(await desk.exists("[data-savings-value]"))) {
      await desk.page.click(() => document.querySelector("[data-desk-health]"));
      await desk.page.waitFor(() => document.querySelector("[data-savings-value]") !== null, { what: "the fee savings row" });
    }
    return desk.page.evaluate(() => ({ shown: document.querySelector("[data-savings-value]").innerText.trim(), core: window.__KERF_SANDBOX__.desk().state().session.fee_savings_usd, fills: window.__KERF_SANDBOX__.desk().state().session.fills }));
  };
  assert.equal((await header()).shown, "$0.00", "nothing filled yet");
  // one small Smart Maker fill: about a third of a cent saved
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 11, offset_ticks: 0 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().session.fills > 0 || (window.__KERF_SANDBOX__.run(20), false), { what: "the fill" });
  await desk.run(8);
  const small = await header();
  assert.ok(small.core > 0 && small.core < 0.01, `the core's number is a fraction of a cent (${small.core})`);
  assert.notEqual(small.shown, "$0.00", "the counter moved");
  assert.match(small.shown, /^\+\$0\.00\d\d$/, "four decimals under a cent");
  assert.equal(small.shown, `+$${small.core.toFixed(4)}`);
  // the ticket's own order: cents
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().session.fee_savings_usd > 0.1 || (window.__KERF_SANDBOX__.run(20), false), { what: "the ticket's order to fill" });
  await desk.run(8);
  const big = await header();
  assert.match(big.shown, /^\+\$0\.\d\d$/, "cents again");
  assert.equal(big.shown, `+$${big.core.toFixed(2)}`);
  assert.deepEqual(errors(), []);
});

// 6. ORDER ENTRY layout: Attach Exchange Stop is never cut by the foot card

for (const [width, height] of SIZES) {
  test(`CLEAN ${width}x${height}: the PROTECTION block and Attach Exchange Stop are not cut by the foot card, on screen without a scroll and fully visible once scrolled to`, { skip }, async () => {
    await desk.open({ width, height, prefs: seedWorkspace("clean"), workspace: true });
    await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-summary]") !== null, { what: "the ticket" });
    await desk.run(6);
    const toggle = () => [...document.querySelectorAll("[data-ticket-form] button")].find((b) => /Attach Exchange Stop/.test(b.textContent));
    const read = () =>
      desk.page.evaluate((find) => {
        const button = new Function(`return (${find})()`)();
        const form = document.querySelector("[data-ticket-form]");
        const foot = document.querySelector("[data-ticket-foot]");
        const group = document.querySelector('[data-ticket-group="protection"]');
        const t = button.getBoundingClientRect();
        const f = foot.getBoundingClientRect();
        const w = form.getBoundingClientRect();
        const g = group.getBoundingClientRect();
        // the toggle's own rectangle against the foot card's: the area of the overlap, and the share of the toggle it covers
        const overlapW = Math.max(0, Math.min(t.right, f.right) - Math.max(t.left, f.left));
        const overlapH = Math.max(0, Math.min(t.bottom, f.bottom) - Math.max(t.top, f.top));
        const cx = (t.left + t.right) / 2;
        const probes = [t.top + 2, (t.top + t.bottom) / 2, t.bottom - 2].map((y) => document.elementFromPoint(cx, y));
        return {
          overlap: (overlapW * overlapH) / (t.width * t.height),
          insideForm: t.top >= w.top - 0.5 && t.bottom <= w.bottom + 0.5 && t.left >= w.left - 0.5 && t.right <= w.right + 0.5,
          clearOfFoot: t.bottom <= f.top + 0.5,
          // the pixels under the toggle are the toggle's own (nothing lies over it)
          hits: probes.map((el) => button.contains(el)),
          groupInside: g.top >= w.top - 0.5 && g.bottom <= w.bottom + 0.5,
          scrollTop: form.scrollTop,
          room: form.scrollHeight - form.clientHeight,
          form: [Math.round(w.top), Math.round(w.bottom)],
          foot: [Math.round(f.top), Math.round(f.bottom)],
          toggle: [Math.round(t.top), Math.round(t.bottom)],
        };
      }, String(toggle));
    const at = `clean ${width}x${height}`;
    await desk.settled();
    // as the desk opens: the whole group is above the foot card, nothing half hidden
    let now = await read();
    assert.equal(now.groupInside, true, `${at}: the PROTECTION group is whole in the form's window without a scroll (${JSON.stringify(now)})`);
    assert.equal(now.overlap, 0, `${at}: 0% of the toggle is under the foot card`);
    assert.equal(now.insideForm && now.clearOfFoot, true, `${at}: the toggle is inside the window of the form, above the foot card`);
    assert.deepEqual(now.hits, [true, true, true], `${at}: nothing lies over the toggle`);
    await shot(`protection-clean-${width}x${height}`);
    // scrolled to: by the browser, to the end of the window and to the start of it; it is whole every time
    for (const block of ["start", "center", "end", "nearest"]) {
      await desk.page.evaluate((find, where) => new Function(`return (${find})()`)().scrollIntoView({ block: where }), String(toggle), block);
      await desk.frame();
      now = await read();
      assert.equal(now.overlap, 0, `${at} · scrollIntoView(${block}): 0% overlap (${JSON.stringify(now)})`);
      assert.equal(now.insideForm && now.clearOfFoot, true, `${at} · scrollIntoView(${block}): fully inside the scroll viewport`);
      assert.deepEqual(now.hits, [true, true, true], `${at} · scrollIntoView(${block}): nothing lies over it`);
    }
    // to the very bottom of the form: the last card is whole, and so is the toggle if it is still in view
    await desk.page.evaluate(() => {
      const form = document.querySelector("[data-ticket-form]");
      form.scrollTop = form.scrollHeight;
    });
    await desk.frame();
    const end = await desk.page.evaluate(() => {
      const form = document.querySelector("[data-ticket-form]").getBoundingClientRect();
      const foot = document.querySelector("[data-ticket-foot]").getBoundingClientRect();
      const last = [...document.querySelectorAll("[data-ticket-group]")].pop().getBoundingClientRect();
      return { lastInside: last.bottom <= form.bottom + 0.5 && last.bottom <= foot.top + 0.5 };
    });
    assert.equal(end.lastInside, true, `${at}: at the end of the scroll the last group is whole above the foot card`);
    assert.deepEqual(errors(), []);
  });
}

// 7. the Stress test tab and the markets list

test("CLEAN: the Stress test tab is a Labs tab, and the markets list opens on the segment of the open market (Crypto for HYPE), a stored choice is kept", { skip }, async () => {
  const tabs = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent.replace(/\s+/g, " ").trim()));
  const segment = () => desk.page.evaluate(() => [...document.querySelectorAll('button[aria-pressed="true"]')].map((b) => b.innerText.replace(/\s+/g, " ").trim()).find((t) => /^(HIP-3|Crypto|Spot) \d+$/i.test(t)));
  for (const [width, height] of [SIZES[0], SIZES[2]]) {
    const at = `${width}x${height}`;
    // Labs off (a clean profile): no Stress test anywhere
    await desk.open({ width, height, prefs: seedWorkspace("clean"), workspace: true, labs: false });
    await desk.run(4);
    const off = await tabs();
    assert.ok(off.length > 5, `${at}: the tabs are read`);
    assert.ok(!off.some((t) => /stress/i.test(t)), `${at}: no Stress test tab with Labs off (${off.join(" | ")})`);
    assert.equal(await desk.page.evaluate(() => /stress test/i.test(document.body.innerText)), false, `${at}: nor a word of it on the page`);
    // the markets list: the segment of HYPE
    assert.match(await segment(), /^crypto \d+$/i, `${at}: Crypto is active when HYPE is open`);
    // Labs on: the tab is back
    await desk.open({ width, height, prefs: seedWorkspace("clean"), workspace: true, labs: true });
    await desk.run(4);
    assert.ok((await tabs()).some((t) => /^stress test/i.test(t)), `${at}: the Stress test tab with Labs on`);
    // a segment the user chose is kept: HIP-3 stays when it is the stored choice
    await desk.open({ width, height, prefs: { ...seedWorkspace("clean"), "kerf.market.tab": "hip3" }, workspace: true });
    await desk.run(4);
    assert.match(await segment(), /^hip-3 \d+$/i, `${at}: a stored choice stays`);
  }
  // the classic page too
  await desk.open({ width: 1536, height: 864 });
  assert.match(await segment(), /^crypto \d+$/i);
  assert.equal(await desk.stored("kerf.market.tab"), null, "what the page worked out itself is not kept as a choice");
  assert.deepEqual(errors(), []);
});

// 8. Pairs / Carry

test("Pairs / Carry: Funding Guard is OFF by default and waits 8 h once on, under 2 h is warned about, and no line of the form ends in an ellipsis", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    // two balances in dollars and cents: the longest line of the preview
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/carry/preview" && data ? { ...data, spot_usdc_available: 100000, perps_available: 100000 } : undefined);
    });
    await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
    await desk.press("^Spot-Perp Carry$", "main");
    await desk.page.waitFor(() => document.querySelector('main [data-carry-preview="fresh"]') !== null, { what: "the carry preview" });
    await desk.run(2);
    const lines = () =>
      desk.page.evaluate(() => {
        const balances = document.querySelector("main [data-carry-balances]");
        const summary = document.querySelector("main [data-disclosure-summary]");
        const cut = (el) => (el ? el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === "ellipsis" || getComputedStyle(el).whiteSpace === "nowrap" && el.scrollWidth > el.clientWidth : null);
        return {
          balances: balances?.innerText.replace(/\s+/g, " ").trim(),
          balancesCut: cut(balances),
          balancesLines: balances ? Math.round(balances.getBoundingClientRect().height / parseFloat(getComputedStyle(balances).lineHeight)) : 0,
          summary: summary?.innerText.replace(/\s+/g, " ").trim(),
          summaryCut: cut(summary),
        };
      });
    let scene = await lines();
    assert.match(scene.balances, /perps \$100,000\.00 free$/, `${at}: the whole balances line, its end included`);
    assert.equal(scene.balancesCut, false, `${at}: the balances line is not clipped`);
    assert.match(scene.summary, /Slice \$250/, `${at}: the tuning line says its slice`);
    assert.match(scene.summary, /Funding Guard: OFF$/, `${at}: the guard is OFF by default`);
    assert.equal(scene.summaryCut, false, `${at}: the tuning line is not clipped`);
    // the guard: off, then on with an 8 h sustain
    const open = await desk.page.evaluate(() => [...document.querySelectorAll("main button[aria-expanded]")].find((b) => /Execution tuning/.test(b.textContent)).getAttribute("aria-expanded"));
    if (open !== "true") await desk.press("^Execution tuning", "main");
    const guardOf = "[...document.querySelectorAll('main [role=switch]')].find((x) => /^Funding Guard/.test(x.textContent.trim()))";
    await desk.page.waitFor((find) => new Function(`return ${find}`)() !== undefined, { args: [guardOf], what: "the guard switch" });
    const guardSwitch = () => desk.page.evaluate((find) => new Function(`return ${find}`)().getAttribute("aria-checked"), guardOf);
    assert.equal(await guardSwitch(), "false", `${at}: Funding Guard is off`);
    assert.equal(await desk.exists("main [data-guard-warning]"), false);
    await desk.page.click((find) => new Function(`return ${find}`)(), guardOf);
    await desk.page.waitFor(() => [...document.querySelectorAll("main label")].some((l) => /^sustain/i.test(l.innerText.trim())), { what: "the Sustain field" });
    const typeSustain = async (value) => {
      await desk.page.evaluate(() => {
        const field = [...document.querySelectorAll("main label")].find((l) => /^sustain/i.test(l.innerText.trim())).querySelector("input");
        field.focus();
        field.select();
      });
      await desk.page.cdp("Input.insertText", { text: value });
      await desk.frame();
    };
    const sustain = () => desk.page.evaluate(() => [...document.querySelectorAll("main label")].find((l) => /^sustain/i.test(l.innerText.trim())).querySelector("input").value);
    assert.equal(await sustain(), "480", `${at}: 8 hours once the guard is on`);
    assert.equal(await desk.exists("main [data-guard-warning]"), false, "no warning at 8 h");
    // under 2 hours: the warning, with this carry's break-even
    await typeSustain("90");
    await desk.page.waitFor(() => document.querySelector("main [data-guard-warning]") !== null, { what: "the warning under 2 h" });
    const warning = await desk.text("main [data-guard-warning]");
    assert.match(warning, /^Under 2 h: a short dip of the funding unwinds the position/);
    assert.match(warning, /needs about [\d,.]+h of funding to pay for its round trip\. Use 8 h or more\.$/);
    await typeSustain("120");
    await desk.run(1);
    assert.equal(await desk.exists("main [data-guard-warning]"), false, `${at}: 2 h is not warned about`);
    await typeSustain("15");
    await desk.page.waitFor(() => document.querySelector("main [data-guard-warning]") !== null, { what: "the warning at 15 min" });
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
    await desk.probe(`the carry form at ${at}`);
  }
  assert.deepEqual(errors(), []);
});

test("Pairs / Carry: a live preview says whose leverage the perp margin is counted at; until it is read no margin is named and START is closed with the reason", { skip }, async () => {
  const reason = "The account's leverage on HYPE is being read from Hyperliquid: the perp margin of a carry is counted at it - START opens once it is read";
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    // what a live core answers once Hyperliquid has named the account's leverage on the perp (the sandbox is a paper desk: it says "paper")
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/carry/preview" && data ? { ...data, leverage: 4, leverage_source: "account", perp_margin_usd: data.spot_usd / 4 } : undefined);
    });
    await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
    await desk.press("^Spot-Perp Carry$", "main");
    await desk.page.waitFor(() => document.querySelector('main [data-carry-preview="fresh"] [data-carry-leverage="account"]') !== null, { what: "the preview with the account's leverage" });
    await desk.run(2);
    const scene = () =>
      desk.page.evaluate(() => {
        const box = document.querySelector("main [data-carry-preview]");
        const note = box.querySelector("[data-carry-leverage]");
        const start = [...document.querySelectorAll("main button")].find((x) => /^open carry/i.test(x.textContent.trim()));
        const inside = (el) => el.getBoundingClientRect().right <= box.getBoundingClientRect().right + 1 && el.scrollWidth <= el.clientWidth + 1;
        return {
          text: box.innerText.replace(/\s+/g, " ").trim(),
          note: note?.innerText.replace(/\s+/g, " ").trim() ?? null,
          source: note?.dataset.carryLeverage ?? null,
          noteInside: note ? inside(note) : null,
          boxWide: box.scrollWidth > box.clientWidth + 1,
          blocked: start.getAttribute("aria-disabled") === "true",
          why: start.title,
        };
      });
    const read = await scene();
    assert.equal(read.note, "leverage 4x: the account's, read from Hyperliquid", at);
    assert.match(read.text, /perp margin \$[\d,.]+ at 4x /, `${at}: ${read.text}`);
    assert.deepEqual({ noteInside: read.noteInside, boxWide: read.boxWide, blocked: read.blocked, why: read.why }, { noteInside: true, boxWide: false, blocked: false, why: "" }, `${at}: the line fits the box and START is open`);
    // ...and before it has: no leverage, no margin, the core's own sentence, START closed
    await desk.page.evaluate((why) => {
      window.__previewsUnread = 0;
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => {
        if (path !== "/api/carry/preview" || !data) return undefined;
        window.__previewsUnread += 1;
        return { ...data, leverage: null, leverage_source: "unread", perp_margin_usd: null, funds_ok: false, reason: why };
      };
    }, reason);
    await desk.page.waitFor(() => document.querySelector('main [data-carry-preview="fresh"] [data-carry-leverage="unread"]') !== null, { what: "the preview of a leverage not read yet", timeout: 20_000 });
    await desk.run(2);
    const unread = await scene();
    assert.equal(unread.note, "leverage: not read from Hyperliquid yet", at);
    assert.match(unread.text, /perp margin not known yet /, `${at}: ${unread.text}`);
    assert.ok(!/NaN|at -|\$0\.00 at/.test(unread.text), `${at}: no margin at a guess: ${unread.text}`);
    assert.ok(unread.text.includes(reason), `${at}: the reason is in the box: ${unread.text}`);
    assert.deepEqual({ noteInside: unread.noteInside, boxWide: unread.boxWide, blocked: unread.blocked, why: unread.why }, { noteInside: true, boxWide: false, blocked: true, why: reason }, `${at}: START is closed and says why`);
    // the reading is a moment away: the page asks again every second while it waits, not once in 5 s
    const asked = await desk.page.evaluate(() => new Promise((resolve) => {
      const from = window.__previewsUnread;
      setTimeout(() => resolve(window.__previewsUnread - from), 3300);
    }));
    assert.ok(asked >= 2, `${at}: ${asked} previews asked in 3.3 s of waiting for the leverage`);
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
    await desk.probe(`the carry form with the leverage note at ${at}`);
  }
  assert.deepEqual(errors(), []);
});

// 9. a second window

test("a second window: view-only banner with Take control, the controller's note, the connection header on every non-GET request, and the 409 text as a toast", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
  const banner = () => desk.page.evaluate(() => ({ banner: document.querySelector("[data-session-banner]")?.innerText.replace(/\s+/g, " ").trim() ?? null, note: document.querySelector("[data-session-note]")?.innerText.trim() ?? null, headerChips: document.querySelectorAll("header [data-session-banner], header [data-session-note]").length }));
  // the sandbox: one session, nothing shown (and an older core says nothing at all)
  assert.deepEqual(await banner(), { banner: null, note: null, headerChips: 0 });
  // one window: still nothing
  await send({ t: "ui_sessions", count: 1, controller: 999 });
  await desk.frame();
  assert.deepEqual(await banner(), { banner: null, note: null, headerChips: 0 });
  // two windows, another one controls: the thin banner under the header (not a chip in it), with a button
  await send({ t: "ui_sessions", count: 2, controller: 999 });
  await desk.page.waitFor(() => document.querySelector("[data-session-banner]") !== null, { what: "the view-only banner" });
  const scene = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-session-banner]");
    const header = document.querySelector("header").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const button = [...el.querySelectorAll("button")].map((b) => b.textContent.trim());
    return { text: el.innerText.replace(/\s+/g, " ").trim(), role: el.getAttribute("role"), under: r.top >= header.bottom - 1, thin: r.height <= 40, wide: r.width >= innerWidth * 0.9, amber: getComputedStyle(el).color, button };
  });
  assert.match(scene.text, /^View-only: another KERF window has control\. You can watch, cancel and close here; new orders are blocked\. take control here$/i);
  assert.deepEqual(scene.button, ["Take Control Here"]);
  assert.equal(scene.role, "alert");
  assert.equal(scene.under && scene.thin && scene.wide, true, "a thin banner across the window, under the header");
  assert.equal(scene.amber, "rgb(222, 200, 160)", "amber: a warning");
  assert.equal((await banner()).headerChips, 0, "nothing in the header");
  // Take control: POST /api/ui/takeover { connection: <my id> }, with the header too
  await desk.clearRequests();
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.connectionHeaders.length = 0));
  await desk.press("^Take Control Here$", "[data-session-banner]");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ui/takeover"), { what: "the takeover request" });
  const taken = (await desk.requests("/api/ui/takeover"))[0];
  assert.equal(taken.method, "POST");
  assert.equal(typeof taken.body.connection, "number", "the body names this window's connection");
  const head = await desk.page.evaluate(() => window.__KERF_SANDBOX__.connectionHeaders.find((h) => h.path === "/api/ui/takeover"));
  assert.equal(head.connection, String(taken.body.connection), "and so does the header");
  // the core pushes the new controller: this window now holds the control and says so, quietly
  await send({ t: "ui_sessions", count: 2, controller: taken.body.connection });
  await desk.page.waitFor(() => document.querySelector("[data-session-note]") !== null, { what: "the controller's note" });
  assert.deepEqual(await banner(), { banner: null, note: "This window has control · 1 other KERF window is open in view-only mode.", headerChips: 0 });
  const note = await desk.page.evaluate(() => { const r = document.querySelector("[data-session-note]").getBoundingClientRect(); return r.height <= 30 && document.querySelector("[data-session-note]").querySelectorAll("button").length === 0; });
  assert.equal(note, true, "small, neutral, no button");
  // the second window closes: nothing again
  await send({ t: "ui_sessions", count: 1, controller: taken.body.connection });
  await desk.frame();
  assert.deepEqual(await banner(), { banner: null, note: null, headerChips: 0 });
  assert.deepEqual(errors(), []);
});

test("a non-GET request carries X-Kerf-Connection with this window's number; a GET does not; a view-only 409 is a toast with the core's words", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.connectionHeaders.length = 0));
  await desk.press("^Cancel all$", "header");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.connectionHeaders.some((h) => h.path === "/api/cancel-all"), { what: "Cancel All" });
  const sent = await desk.page.evaluate(() => window.__KERF_SANDBOX__.connectionHeaders.filter((h) => h.method !== "GET"));
  assert.ok(sent.length >= 1);
  for (const h of sent) assert.match(String(h.connection), /^\d+$/, `${h.method} ${h.path} carries the number of this window`);
  const gets = await desk.page.evaluate(() => window.__KERF_SANDBOX__.connectionHeaders.filter((h) => h.method === "GET"));
  for (const h of gets) assert.equal(h.connection, null, `GET ${h.path} carries none`);
  // a view-only answer: HTTP 409 {"ok": false, "error": "view_only: ..."} to a request that trades
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    const real = transport.fetch;
    transport.fetch = (path, init) =>
      path === "/api/chase/start" ? Promise.resolve({ status: 409, json: () => Promise.resolve({ ok: false, error: "view_only: another KERF window controls trading - press Take control to trade here" }) }) : real(path, init);
  });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.page.waitFor(() => /another KERF window controls trading - press Take control to trade here/.test([...document.querySelectorAll('[role="status"] > div')].map((t) => t.innerText).join(" ")), { what: "the toast with the core's words" });
  const toastText = await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] > div')].map((t) => t.innerText.replace(/\s+/g, " ").trim()).join(" | "));
  assert.doesNotMatch(toastText, /view_only:/, "without the machine prefix");
  assert.match(toastText, /View-only window/i);
  assert.equal((await desk.requests("/api/chase/start")).length, 0, "nothing reached the core");
});

// 1b. Cancel All and Esc

test("Cancel All is Ctrl+Shift+X: it fires from the page and behind a dialog, never in an input, a text area, a select or an editable box; Esc and a bare Shift+C cancel nothing", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 400, offset_ticks: 3, max_chase_bps: 5 });
  await desk.run(4);
  const cancels = () => desk.requests("/api/cancel-all");
  await desk.clearRequests();
  // the old bare keys: nothing
  await press(desk, "Shift+C");
  await desk.key("Escape");
  await desk.run(2);
  assert.equal((await cancels()).length, 0, "a bare Shift+C and a bare Esc cancel nothing");
  assert.equal((await desk.requests("/api/cancel-market")).length, 0);
  // in every place text goes into: silent
  const places = {
    input: () => Object.assign(document.createElement("input"), { id: "probe-place" }),
    textarea: () => Object.assign(document.createElement("textarea"), { id: "probe-place" }),
    select: () => {
      const select = document.createElement("select");
      select.id = "probe-place";
      select.appendChild(new Option("a", "a"));
      return select;
    },
    editable: () => {
      const box = document.createElement("div");
      box.id = "probe-place";
      box.contentEditable = "true";
      box.tabIndex = 0;
      return box;
    },
  };
  for (const [name, make] of Object.entries(places)) {
    await desk.page.evaluate((src) => {
      document.getElementById("probe-place")?.remove();
      const el = new Function(`return (${src})()`)();
      document.body.appendChild(el);
      el.focus();
    }, String(make));
    await press(desk, "Ctrl+Shift+X");
    await desk.run(2);
    assert.equal((await cancels()).length, 0, `typing in ${name}: Ctrl+Shift+X is silent`);
  }
  // from the page, and behind a dialog
  await desk.page.evaluate(() => {
    document.getElementById("probe-place")?.remove();
    document.activeElement?.blur();
  });
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all"), { what: "Cancel All from the page" });
  await desk.clearRequests();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all"), { what: "Cancel All behind Setup" });
  assert.equal(await desk.exists("[data-setup]"), true, "the dialog stays");
  assert.deepEqual(errors(), []);
});

test("saved bindings equal to the old defaults (Esc for Cancel orders on this market, Shift+C for Cancel All) are read as the new defaults", { skip }, async () => {
  const saved = JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings: { cancel_market: "Esc", cancel_all: "Shift+C" } } } });
  await desk.open({ width: 1536, height: 864, prefs: { ...EXEC_ON, "kerf.sandbox.prefs": saved } });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 400, offset_ticks: 3, max_chase_bps: 5 });
  await desk.run(4);
  await desk.clearRequests();
  await press(desk, "Shift+C");
  await desk.key("Escape");
  await desk.run(2);
  assert.equal((await desk.requests("/api/cancel-all")).length + (await desk.requests("/api/cancel-market")).length, 0, "the stale choices fire nothing");
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/cancel-all"), { what: "Cancel All on its new default" });
  // the editor shows them as they are now
  await openSetupTab("hotkeys", "hotkey-editor");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="cancel_all"]')?.dataset.hotkeyKey), "Ctrl+Shift+X");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="cancel_market"]')?.dataset.hotkeyKey), "");
  assert.deepEqual(errors(), []);
});

// 11. the core's new reports: group direction desync, the start-up check, an invalid agent, dust

/** Rewrites what the core says on its way to the page (`patch` is a function of a message, written as text so it can cross into the page). */
const feed = async (source) => {
  await desk.page.evaluate((src) => {
    const box = window.__KERF_SANDBOX__;
    const patch = new Function(`return (${src})`)();
    box.mangle = (message) => patch(message);
  }, source);
  await desk.page.evaluate(() => {
    const d = window.__KERF_SANDBOX__.desk();
    d.send(d.desks.message());
  });
  await desk.run(4);
};
const FOLLOWER = "0x00000000000000000000000000000000000000b1";

test("group direction desync: a red line for each follower on the other side of the leader, with Align (close follower's market); none in the sandbox", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.bottomTab("^Desks");
    await desk.page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the DESKS tab" });
    assert.equal(await desk.exists("[data-desync-alerts]"), false, `${at}: the sandbox has no desync`);
    await feed(`(m) => m.t === "desks" ? { ...m, copy: { running: true, leader: "0x8c967e73e7b15087c42a10d344cff4c96d877f1d", started_ms: 1, fills: 0, missed: 0, followers: [], events: [], desync: [{ follower: "${FOLLOWER}", coin: "HYPE", leader_szi: "-2.5", follower_szi: "1.5", since_ms: 4000 }, { follower: "${FOLLOWER}", coin: "@107", leader_szi: "3", follower_szi: "-0.25", since_ms: 9000 }] } } : m`);
    await desk.page.waitFor(() => document.querySelectorAll("[data-desync-row]").length === 2, { what: "two desync lines" });
    const scene = await desk.page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-desync-row]")];
      const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
      return {
        texts: rows.map((r) => r.querySelector("[data-desync-text]").innerText.replace(/\s+/g, " ").trim()),
        buttons: rows.map((r) => r.querySelector("button").textContent.trim()),
        role: document.querySelector("[data-desync-alerts]").getAttribute("role"),
        red: rows.map((r) => {
          const [cr, cg, cb] = parse(getComputedStyle(r.querySelector("[data-desync-text]")).color);
          return cr > 170 && cr - cg > 90 && cr - cb > 90; // the red of the palette, or its lighter one on a red tint (4.5:1)
        }),
        inside: rows.every((r) => { const b = r.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && r.scrollWidth <= r.clientWidth + 1; }),
      };
    });
    assert.deepEqual(scene.texts, [
      "Group direction desync: 0x0000...00b1 is long 1.5 HYPE while the leader is short 2.5",
      "Group direction desync: 0x0000...00b1 is short 0.25 HYPE/USDC while the leader is long 3",
    ]);
    assert.deepEqual(scene.buttons, ["Align (close follower's HYPE)", "Align (close follower's HYPE/USDC)"]);
    assert.equal(scene.role, "alert");
    assert.deepEqual(scene.red, [true, true], `${at}: critical, red`);
    assert.equal(scene.inside, true, `${at}: whole inside the window`);
    // the button sends the follower and the market (the sandbox refuses: it has no group to desync) and the answer is a toast
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-desync-row] button"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/copy/align"), { what: "the align request" });
    const sent = (await desk.requests("/api/copy/align"))[0];
    assert.equal(sent.method, "POST");
    assert.deepEqual(sent.body, { follower: FOLLOWER, coin: "HYPE" });
    await desk.page.waitFor(() => /Align HYPE of 0x0000\.\.\.00b1 failed/.test([...document.querySelectorAll('[role="status"] > div')].map((t) => t.innerText).join(" ")), { what: "the toast of the refusal" });
    await desk.probe(`the desync lines at ${at}`);
    // gone with the desync
    await feed(`(m) => m.t === "desks" ? { ...m, copy: { running: true, leader: "0x8c967e73e7b15087c42a10d344cff4c96d877f1d", started_ms: 1, fills: 0, missed: 0, followers: [], events: [], desync: [] } } : m`);
    await desk.page.waitFor(() => document.querySelector("[data-desync-alerts]") === null, { what: "the lines gone" });
    assert.deepEqual(errors(), []);
  }
});

test("start-up check: an amber dismissible banner under the header when the exchange holds something, with PAUSE BOTS said; nothing when it is clean, absent or closed", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const banner = () => desk.page.evaluate(() => {
    const el = document.querySelector("[data-startup-banner]");
    if (!el) return null;
    const header = document.querySelector("header").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { text: el.querySelector("[data-startup-text]").innerText.replace(/\s+/g, " ").trim(), under: r.top >= header.bottom - 1, thin: r.height <= 44, color: getComputedStyle(el).color, button: el.querySelector("button").textContent.trim(), inHeader: document.querySelector("header [data-startup-banner]") !== null };
  });
  assert.equal(await banner(), null, "the sandbox says nothing of a start-up check");
  const check = (extra) => `(m) => m.t === "state" ? { ...m, startup: { t_ms: 1, positions: 2, orders: 3, stops: 1, interrupted: 1, bots_paused: false, clean: false, ...${JSON.stringify(extra)} } } : m`;
  await feed(check({}));
  await desk.page.waitFor(() => document.querySelector("[data-startup-banner]") !== null, { what: "the banner" });
  let now = await banner();
  assert.equal(now.text, "Start-up check: Hyperliquid holds 2 position(s), 3 resting order(s), 1 exchange stop(s). No algorithm of the last session was resumed - compare before trading.");
  assert.equal(now.under && now.thin, true, "a thin banner under the header");
  assert.equal(now.inHeader, false, "not a header chip");
  assert.equal(now.color, "rgb(222, 200, 160)", "amber");
  assert.equal(now.button, "Dismiss");
  // with the automation API on PAUSE BOTS
  await feed(check({ bots_paused: true }));
  await desk.page.waitFor(() => /PAUSE BOTS/.test(document.querySelector("[data-startup-text]")?.innerText ?? ""), { what: "PAUSE BOTS said" });
  assert.match((await banner()).text, /compare before trading\. The automation API is on PAUSE BOTS\.$/);
  // dismissed for this page load: it stays closed while the core keeps saying it
  await desk.page.click(() => document.querySelector("[data-startup-dismiss]"));
  await desk.page.waitFor(() => document.querySelector("[data-startup-banner]") === null, { what: "the banner closed" });
  await desk.run(8);
  assert.equal(await banner(), null, "closed stays closed");
  // clean: nothing, from the start
  await desk.open({ width: 1536, height: 864 });
  await feed(check({ clean: true }));
  assert.equal(await banner(), null, "a clean check says nothing");
  assert.deepEqual(errors(), []);
});

test("an invalid agent wallet: a red banner under the header that says the desk stopped sending orders, with the button that opens Setup on the account tab", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const banner = () => desk.page.evaluate(() => {
    const el = document.querySelector("[data-agent-invalid-banner]");
    if (!el) return null;
    const header = document.querySelector("header").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
    const [cr, cg, cb] = parse(getComputedStyle(el).borderBottomColor);
    return { text: el.querySelector("[data-banner-text]").innerText.replace(/\s+/g, " ").trim(), role: el.getAttribute("role"), under: r.top >= header.bottom - 1, red: cr > 170 && cg < 120 && cb < 120, button: el.querySelector("button").textContent.trim() };
  });
  assert.equal(await banner(), null);
  await feed(`(m) => m.t === "state" ? { ...m, agent_invalid: true, clock_skew_ms: 1200 } : m`);
  await desk.page.waitFor(() => document.querySelector("[data-agent-invalid-banner]") !== null, { what: "the banner" });
  const now = await banner();
  assert.equal(now.text, "Your agent wallet is not valid, so KERF has stopped sending orders. Approve it again in Setup, under Account.");
  assert.deepEqual([now.role, now.under, now.red, now.button], ["alert", true, true, "Open Setup"]);
  await desk.page.click(() => document.querySelector("[data-agent-invalid-setup]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null && document.querySelector("[data-setup-tab=account]") !== null, { what: "Setup on the account tab" });
  assert.equal(await desk.exists("[data-setup-tab=account]"), true);
  // valid again: the banner goes
  await feed(`(m) => m.t === "state" ? { ...m, agent_invalid: false } : m`);
  await desk.page.waitFor(() => document.querySelector("[data-agent-invalid-banner]") === null, { what: "the banner gone" });
  assert.deepEqual(errors(), []);
});

test("FLATTEN residual: only dust is a calm amber DUST (< $10) status with no FORCE FLATTEN; one normal row keeps the red alert", { skip }, async () => {
  for (const [width, height] of [SIZES[0], SIZES[2]]) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    const residual = (rows) => `(m) => m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, residual_cap_pct: 3, residual: ${JSON.stringify(rows)} } } : m`;
    const strip = () => desk.page.evaluate(() => {
      const el = document.querySelector("[data-residual-alert]");
      if (!el) return null;
      const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
      const title = el.querySelector("[data-residual-title]");
      const [r, g, b] = parse(getComputedStyle(title).color);
      return {
        kind: el.dataset.residualKind,
        role: el.getAttribute("role"),
        title: title.innerText.trim(),
        why: el.querySelector("[data-residual-why]").innerText.replace(/\s+/g, " ").trim(),
        force: el.querySelector("[data-force-flatten]") !== null,
        // the warning banner's own ink: the amber of the palette, or the paler amber the banner's words are written in
        amber: r > 200 && g > 140 && g < 235 && r - b > 60,
        // the red alert is a red frame around white words (v1.2.1): the frame's line is what is red
        red: (() => {
          const [fr, fg, fb] = parse(getComputedStyle(el).borderBottomColor);
          return (r > 170 && g < 120 && b < 120) || (fr > 170 && fg < 120 && fb < 120);
        })(),
        whole: el.scrollWidth <= el.clientWidth + 1,
      };
    });
    await feed(residual([{ coin: "HYPE", szi: "0.1", usd: 6.4, confirmed: true, dust: true }]));
    await desk.page.waitFor(() => document.querySelector("[data-residual-alert]") !== null, { what: "the strip" });
    let now = await strip();
    assert.deepEqual([now.kind, now.role, now.title, now.force, now.amber, now.red, now.whole], ["dust", "status", "Dust (< $10)", false, true, false, true], `${at}: calm amber dust`);
    assert.equal(now.why, "under Hyperliquid's $10 minimum order - nothing more is sent for it; close it from the position row or leave it");
    assert.match(await desk.text("[data-residual-rows]"), /HYPE 0\.1 long ~\$6/, "the position and what it is worth are still listed");
    await desk.probe(`dust at ${at}`);
    // one real residual among them: red, with FORCE FLATTEN
    await feed(residual([{ coin: "HYPE", szi: "0.1", usd: 6.4, confirmed: true, dust: true }, { coin: "BTC", szi: "-0.05", usd: 5200, confirmed: true, dust: false }]));
    await desk.page.waitFor(() => document.querySelector("[data-residual-alert]")?.dataset.residualKind === "residual", { what: "the red alert" });
    now = await strip();
    assert.deepEqual([now.kind, now.role, now.title, now.force, now.red], ["residual", "alert", "Residual position remains", true, true], `${at}: a normal row keeps the red alert`);
    // an older core sends no `dust`: a real residual
    await feed(residual([{ coin: "BTC", szi: "-0.05", usd: 5200, confirmed: true }]));
    await desk.page.waitFor(() => document.querySelector("[data-residual-alert]")?.dataset.residualKind === "residual", { what: "the red alert again" });
    assert.equal((await strip()).force, true);
    assert.deepEqual(errors(), []);
  }
});
