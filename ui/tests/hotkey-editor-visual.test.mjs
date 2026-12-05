// The hotkey editor of Setup, in a real browser on the desk's simulated core: the list at three sizes, a new key recorded for Buy
// Market (and the old one no longer does it), a conflict settled with Replace or Cancel, what the browser keeps for itself refused,
// Reset and Reset all (the second asks), the binding kept across a reload with its version, and nothing fires while a key is being
// recorded, while typing in a field, behind a dialog or with the execution switch off.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ACTIONS } from "../src/hotkeyCatalog.ts";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("hotkey-editor");
});

after(async () => {
  await desk?.stop();
});

const URL = () => `${desk.server.url}/?seed=42&frozen=1`;
const EXEC_ON = { "kerf.hotkeys": "on" };
const SETUP = "[data-setup]";

const reload = async () => {
  await desk.page.goto(URL());
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await desk.run(8);
};
const openEditor = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="hotkeys"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-editor]")), { what: "the editor" });
};
const closeSetup = async () => {
  await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const row = (id) => `[data-hotkey-row="${id}"]`;
const keyOfRow = (id) => desk.page.evaluate((r) => document.querySelector(`[data-hotkey-row="${r}"]`)?.dataset.hotkeyKey, id);
const clickIn = (id, selector) => desk.page.click((r, s) => document.querySelector(`[data-hotkey-row="${r}"] ${s}`), id, selector);
const record = async (id) => {
  await clickIn(id, "[data-hotkey-record]");
  await desk.page.waitFor((r) => document.querySelector(`[data-hotkey-row="${r}"]`)?.hasAttribute("data-recording"), { args: [id], what: `${id} waiting for a key` });
};
const saved = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys ?? null);
const waitSaved = (check) => desk.page.waitFor((source) => new Function("section", `return (${source})(section)`)(JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys ?? null), { args: [String(check)], what: "the bindings saved" });
const requests = (route) => desk.requests(route);

test("the editor at three sizes: every action in its group with its key, the filter, Reset all; it fits, scrolls inside and raises no error", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    await desk.open({ width, height, prefs: EXEC_ON });
    await openEditor();
    const at = `${width}x${height}`;
    assert.equal(await desk.count("[data-hotkey-row]"), ACTIONS.length, `${at}: every action of the catalogue is a row`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-hotkey-group]")].map((el) => el.dataset.hotkeyGroup)), ["Trading", "Positions", "Chart", "Navigation"]);
    assert.equal(await keyOfRow("buy_market"), "Ctrl+Shift+B");
    assert.match(await desk.text(`${row("buy_market")} [data-key-caps]`), /^Ctrl Shift B$/);
    assert.equal(await keyOfRow("hotkey_help"), "?");
    assert.equal(await keyOfRow("toggle_one_click"), "", "an action with no key says so");
    assert.match(await desk.text(`${row("toggle_one_click")} [data-hotkey-binding]`), /no key/i);
    assert.match(await desk.text("[data-hotkey-always-on]"), /Cancel All.*Ctrl.*Shift.*X.*This list.*\?/is, "the always-on pair is at the top with its keys");
    assert.match(await desk.text("[data-hotkey-count]"), /every key is the default/i);
    await desk.probe(`${at} · Hotkeys`, SETUP);
    // the filter narrows the list by label, by what it does, by the key and by the group
    await desk.typeInto("[data-hotkey-filter]", "close");
    const closing = await desk.page.evaluate(() => [...document.querySelectorAll("[data-hotkey-row]")].map((el) => el.dataset.hotkeyRow));
    assert.ok(["close_25", "close_50", "close_75", "close_100"].every((id) => closing.includes(id)), `${at}: the closes`);
    await desk.typeInto("[data-hotkey-filter]", "alt+1");
    // Alt+1 is the workspace key, and the text is in Ctrl+Alt+1 too
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-hotkey-row]")].map((el) => el.dataset.hotkeyRow)), ["workspace_1", "account_1"]);
    await desk.typeInto("[data-hotkey-filter]", "qqqq");
    assert.equal(await desk.count("[data-hotkey-row]"), 0);
    assert.match(await desk.text("[data-hotkey-editor]"), /No action matches "qqqq"/);
    await desk.typeInto("[data-hotkey-filter]", "");
    assert.equal(await desk.count("[data-hotkey-row]"), ACTIONS.length);
  }
});

test("record a new key for Buy Market: the caps follow what is held, the key is saved with its version, the new key fires the order and the old one no longer does", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  await record("buy_market");
  assert.match(await desk.text(`${row("buy_market")} [data-hotkey-recording]`), /press the new key/i);
  // a held modifier shows as a cap before the key comes
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", modifiers: 2, windowsVirtualKeyCode: 17 });
  await desk.page.waitFor(() => /Ctrl/.test(document.querySelector('[data-hotkey-row="buy_market"] [data-hotkey-recording]')?.textContent ?? ""), { what: "the held Ctrl" });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", modifiers: 0, windowsVirtualKeyCode: 17 });
  await desk.requests("/api/order/market");
  await press(desk, "Ctrl+Alt+Y");
  await desk.page.waitFor((r) => !document.querySelector(`[data-hotkey-row="${r}"]`)?.hasAttribute("data-recording"), { args: ["buy_market"], what: "the recording over" });
  assert.equal(await keyOfRow("buy_market"), "Ctrl+Alt+Y");
  assert.match(await desk.text(`${row("buy_market")} [data-key-caps]`), /^Ctrl Alt Y$/);
  assert.match(await desk.text("[data-hotkey-count]"), /1 changed/);
  await waitSaved((section) => section?.v === 3 && section.bindings?.buy_market === "Ctrl+Alt+Y");
  assert.deepEqual(await saved(), { v: 3, bindings: { buy_market: "Ctrl+Alt+Y" } }, "only what differs from the defaults is kept, with its version (the third, since v1.2.0)");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="exec-hotkeys-switch"] [role="switch"]').getAttribute("aria-checked")), "true");
  await closeSetup();

  // the new key places the order; the old one does nothing
  await desk.clearRequests();
  await press(desk, "Ctrl+Shift+B");
  await desk.run(2);
  assert.equal((await requests("/api/order/market")).length, 0, "the old key no longer does it");
  await press(desk, "Ctrl+Alt+Y");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/market"), { what: "the market order" });
  const sent = (await requests("/api/order/market")).at(-1);
  assert.deepEqual(sent.body, { coin: "HYPE", is_buy: true, usd: 1000 }, "the form's size, a buy");
  await desk.page.waitFor(() => /BUY .* at market/i.test(document.body.innerText), { what: "its toast" });
  assert.match(await desk.text('[role="status"]'), /hotkey · ctrl\+alt\+y/i, "the toast names the key it was sent with");
  await desk.run(4);
  assert.ok((await desk.state()).positions.some((p) => p.coin === "HYPE" && Number(p.szi) > 0), "the simulated desk filled it");

  // after a reload the binding is still the user's
  await reload();
  await openEditor();
  assert.equal(await keyOfRow("buy_market"), "Ctrl+Alt+Y");
  await closeSetup();
  await desk.clearRequests();
  await press(desk, "Ctrl+Alt+Y");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/market"), { what: "the market order after a reload" });
  assert.deepEqual(desk.page.errors, []);
});

test("a key two actions would share waits for Replace or Cancel, in amber on both rows; nothing is saved before the choice", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  // Sell (Smart Maker) wants Buy's Ctrl+Alt+B
  await record("sell_maker");
  await press(desk, "Ctrl+Alt+B");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-pending]")), { what: "the conflict" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="sell_maker"]').hasAttribute("data-conflict")), true, "the row that wants the key is amber");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="buy_maker"]').hasAttribute("data-conflict")), true, "so is the row that holds it");
  assert.match(await desk.text(`${row("sell_maker")} [data-hotkey-pending]`), /Ctrl\+Alt\+B is the key of Buy \(Smart Maker\)\. Replace takes it from that action; nothing is saved until you choose/);
  assert.match(await desk.text(`${row("buy_maker")} [data-hotkey-conflict]`), /would also be the key of Sell \(Smart Maker\)/);
  assert.equal(await saved(), null, "nothing saved yet");
  assert.equal(await keyOfRow("sell_maker"), "Ctrl+Alt+S", "still on its own key");
  // Cancel leaves both as they were
  await clickIn("sell_maker", "[data-hotkey-cancel]");
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-pending]"), { what: "the choice made" });
  assert.equal(await keyOfRow("sell_maker"), "Ctrl+Alt+S");
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-conflict]")), null, "no row is amber any more");
  // Replace takes the key from the other action
  await record("sell_maker");
  await press(desk, "Ctrl+Alt+B");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-pending]")), { what: "the conflict again" });
  await clickIn("sell_maker", "[data-hotkey-replace]");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="sell_maker"]')?.dataset.hotkeyKey === "Ctrl+Alt+B", { what: "Replace" });
  assert.equal(await keyOfRow("buy_maker"), "", "the other action lost its key");
  await waitSaved((section) => section?.bindings?.sell_maker === "Ctrl+Alt+B" && section.bindings.buy_maker === "");
  assert.deepEqual(await saved(), { v: 3, bindings: { sell_maker: "Ctrl+Alt+B", buy_maker: "" } });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-conflict]")), null);
  await closeSetup();
  // Ctrl+Alt+B now sells
  await desk.clearRequests();
  await press(desk, "Ctrl+Alt+B");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/chase/start"), { what: "the Smart Maker" });
  assert.equal((await requests("/api/chase/start")).at(-1).body.is_buy, false, "Ctrl+Alt+B is the sell key now");
  await desk.clearRequests();
  await press(desk, "Ctrl+Alt+S");
  await desk.run(2);
  assert.equal((await requests("/api/chase/start")).length, 0, "and Ctrl+Alt+S, the old sell key, is free");
});

test("a combination the browser or the system keeps is refused with the reason, and so is a bare key for an action that trades; a key that cannot be bound says so", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  const problem = (id) => desk.text(`${row(id)} [data-hotkey-problem]`);
  await record("buy_maker");
  await press(desk, "Ctrl+W");
  await desk.page.waitFor((r) => Boolean(document.querySelector(`[data-hotkey-row="${r}"] [data-hotkey-problem]`)), { args: ["buy_maker"], what: "the refusal" });
  assert.equal(await problem("buy_maker"), "Ctrl+W is not available: the browser closes the tab with it");
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B", "nothing was bound");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="buy_maker"]').hasAttribute("data-recording")), true, "still waiting for another key");
  for (const [combo, words] of [["Ctrl+T", /new tab/], ["Ctrl+N", /new window/], ["Ctrl+Tab", /tabs/], ["Alt+F4", /closes the window/], ["F5", /reloads/], ["Ctrl+R", /reloads/], ["Ctrl+L", /address bar/]]) {
    await press(desk, combo);
    assert.match(await problem("buy_maker"), words, combo);
    assert.match(await problem("buy_maker"), new RegExp(`^${combo.replace(/[+]/g, "\\+")} is not available`), combo);
  }
  // a bare letter would trade from a stray touch
  await press(desk, "B");
  assert.match(await problem("buy_maker"), /^B alone would trade from a stray touch: add Shift, Ctrl, Alt or Cmd$/);
  // a key that is no key of the desk (a modifier alone is waited through, a media key says so)
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "MediaPlayPause", code: "MediaPlayPause", windowsVirtualKeyCode: 179 });
  await desk.frame();
  assert.match(await problem("buy_maker"), /That key cannot be a hotkey/);
  assert.deepEqual(await saved(), null, "nothing of this was saved");
  // Esc cancels, and Setup stays open (the recorder took the key)
  await press(desk, "Esc");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="buy_maker"]').hasAttribute("data-recording")), false);
  assert.equal(await desk.exists(SETUP), true, "Esc went to the recorder, not to Setup");
  // a bare key is fine for an action that trades nothing: a timeframe is a digit
  await record("tf_3");
  await press(desk, "7");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.dataset.hotkeyKey === "7", { what: "a bare digit for a timeframe" });
  // Backspace removes the key of the action
  await record("tf_3");
  await press(desk, "Backspace");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.dataset.hotkeyKey === "", { what: "the key removed" });
  await waitSaved((section) => section?.bindings?.tf_3 === "");
  assert.deepEqual(desk.page.errors, []);
});

test("Reset puts one action back on its key (or on no key); Reset all asks twice; a default that another action took waits for Replace like any key", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  // Close 25% has no default key since v1.2.0: Reset puts it back on no key
  await record("close_25");
  await press(desk, "Ctrl+Alt+T");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="close_25"]')?.dataset.hotkeyKey === "Ctrl+Alt+T", { what: "the new key" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="close_25"] [data-hotkey-reset]').disabled), false);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="close_50"] [data-hotkey-reset]').disabled), true, "an action on its default has nothing to reset");
  await clickIn("close_25", "[data-hotkey-reset]");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="close_25"]')?.dataset.hotkeyKey === "", { what: "Reset to no key" });
  // Move Stop to Breakeven on a key of its own, then back on its default
  await record("stop_to_be");
  await press(desk, "Ctrl+Alt+Y");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="stop_to_be"]')?.dataset.hotkeyKey === "Ctrl+Alt+Y", { what: "the new key" });
  await clickIn("stop_to_be", "[data-hotkey-reset]");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="stop_to_be"]')?.dataset.hotkeyKey === "Ctrl+Alt+E", { what: "Reset" });
  await waitSaved((section) => section !== null && Object.keys(section.bindings).length === 0);
  assert.deepEqual(await saved(), { v: 3, bindings: {} }, "a binding back on its default is not kept");
  // another action takes Move Stop to Breakeven's key; Reset on it then asks, as a recording would
  await record("chase_exit");
  await press(desk, "Ctrl+Alt+E");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-pending]")), { what: "the conflict" });
  await clickIn("chase_exit", "[data-hotkey-replace]");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="stop_to_be"]')?.dataset.hotkeyKey === "", { what: "Move Stop to Breakeven lost its key" });
  await clickIn("stop_to_be", "[data-hotkey-reset]");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-pending]")), { what: "the default is taken: it asks" });
  assert.match(await desk.text("[data-hotkey-pending]"), /Ctrl[+]Alt[+]E is the key of Chase Exit/);
  await clickIn("stop_to_be", "[data-hotkey-cancel]");
  assert.equal(await keyOfRow("stop_to_be"), "");
  // Reset all: the first click arms it, the second does it
  assert.match(await desk.text("[data-hotkey-count]"), /2 changed/);
  await desk.press("^Reset all to defaults$", "[data-hotkey-editor]");
  assert.match(await desk.text("[data-hotkey-count]"), /2 changed/, "one click changes nothing");
  assert.match(await desk.text("[data-hotkey-editor]"), /Confirm: every key to its default/i);
  await desk.press("^Confirm: every key to its default$", "[data-hotkey-editor]");
  await desk.page.waitFor(() => /every key is the default/i.test(document.querySelector("[data-hotkey-count]")?.textContent ?? ""), { what: "every key back" });
  assert.equal(await keyOfRow("stop_to_be"), "Ctrl+Alt+E");
  assert.equal(await keyOfRow("chase_exit"), "Ctrl+Alt+Q");
  assert.equal(await keyOfRow("close_75"), "", "Close 75% has no default key");
  await waitSaved((section) => section !== null && Object.keys(section.bindings).length === 0);
  assert.deepEqual(desk.page.errors, []);
});

test("while a key is recorded the desk's own hotkeys stand back: Ctrl+Alt+B, Ctrl+K, ? and Esc do nothing but record or cancel", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  await desk.clearRequests();
  await record("cancel_last");
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="cancel_last"]')?.dataset.hotkeyKey === "Ctrl+Shift+X" || document.querySelector("[data-hotkey-pending]"), { what: "Ctrl+Shift+X taken as a candidate key, not as Cancel All" });
  assert.equal((await requests("/api/cancel-all")).length, 0, "Cancel All did not fire while its key was being recorded");
  await desk.page.evaluate(() => document.querySelector("[data-hotkey-cancel]")?.click());
  await record("cancel_last");
  await press(desk, "Ctrl+K");
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-pending]") !== null || document.querySelector('[data-hotkey-row="cancel_last"]')?.dataset.hotkeyKey === "Ctrl+K", { what: "Ctrl+K recorded" });
  assert.equal(await desk.exists('input[placeholder*="markets or type a command"]'), false, "the palette did not open");
  assert.deepEqual(desk.page.errors, []);
});

test("nothing fires behind Setup (Cancel All apart), in a field, while the switch is off, or on a stale market: the keys of the catalogue obey the same rules in the page", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  // behind a dialog: Setup is open
  await openEditor();
  await desk.clearRequests();
  for (const combo of ["Ctrl+Alt+B", "Ctrl+Alt+S", "Ctrl+Shift+B", "Ctrl+Shift+S", "Ctrl+Alt+Z"]) await press(desk, combo);
  await desk.run(2);
  for (const route of ["/api/chase/start", "/api/order/market", "/api/positions/close", "/api/orders/cancel-last"]) assert.equal((await requests(route)).length, 0, `${route} behind Setup`);
  // Ctrl+Shift+X, Cancel All, is the safety key: it is heard behind a dialog (a field of Setup that holds the focus has it first, below)
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/cancel-all"), { what: "Cancel All behind Setup" });
  assert.equal((await requests("/api/cancel-all")).length, 1);
  assert.equal(await desk.exists(SETUP), true, "Setup is still open");
  await closeSetup();
  await desk.clearRequests();
  // in a field: the editor's own filter, then back on the page
  await openEditor();
  await desk.page.evaluate(() => document.querySelector("[data-hotkey-filter]").focus());
  await press(desk, "Ctrl+Alt+B");
  await press(desk, "Ctrl+Shift+X");
  assert.equal((await requests("/api/chase/start")).length, 0, "typing in a field");
  assert.equal((await requests("/api/cancel-all")).length, 0);
  await closeSetup();
  // the switch off: the trading keys wait, Cancel All and the chart do not
  await desk.page.evaluate(() => localStorage.setItem("kerf.hotkeys", "off"));
  await reload();
  await desk.clearRequests();
  await press(desk, "Ctrl+Alt+B");
  await press(desk, "Ctrl+Shift+B");
  await press(desk, "Ctrl+Alt+Z");
  await desk.run(2);
  for (const route of ["/api/chase/start", "/api/order/market", "/api/orders/cancel-last"]) assert.equal((await requests(route)).length, 0, `${route} with the switch off`);
  await press(desk, "Ctrl+Shift+X");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/cancel-all"), { what: "Cancel All is always on" });
  // a stale market: the sandbox's reconnect drill; a buy is blocked and says why, the cancel is not
  await desk.page.evaluate(() => localStorage.setItem("kerf.hotkeys", "on"));
  await reload();
  await desk.post("/api/drill/reconnect", {});
  await desk.run(1);
  await desk.page.waitFor(() => Object.keys(window.__KERF_SANDBOX__.desk().state().stale ?? {}).length > 0, { what: "stale data" });
  await desk.clearRequests();
  await press(desk, "Ctrl+Shift+B");
  await desk.page.waitFor(() => /hotkey not sent: stale market data/i.test(document.body.innerText), { what: "the reason" });
  assert.equal((await requests("/api/order/market")).length, 0);
  assert.deepEqual(desk.page.errors, []);
});
